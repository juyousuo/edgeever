import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const RECEIPT_ID = /^wi-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/;
const STATES = new Set(["pending", "approved", "denied", "expired", "claimed"]);
const NATIVE_APPROVAL_VIEW = "hermes-native-once";
const TOOL_NAME = "get_enrolled_work_item_status";
const NO_ACCESS = "WorkItem status access is unavailable: it may have expired or been revoked. The saved decision is unknown to this client. No new approval is requested; no action was attempted.";

class WorkItemStatusAccessError extends Error {}

const readJson = async (response) => {
  if (!response.body || response.headers.get("content-type")?.split(";")[0] !== "application/json") throw Error("Unexpected status response");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0, text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 4096) {
        await reader.cancel();
        throw Error("Oversized status response");
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    reader.releaseLock();
  }
};

/** Trusted process enrollment is fixed at startup; no tool argument can choose a server, receipt, or action. */
export function createWorkItemStatusReader(config, fetchStatus = globalThis.fetch) {
  let target;
  try { target = new URL(config.origin); } catch { throw Error("An exact HTTPS origin is required"); }
  if (target.protocol !== "https:" || target.origin !== config.origin) throw Error("An exact HTTPS origin is required");
  if (!RECEIPT_ID.test(config.receiptId) || !TASK_ID.test(config.taskId)
    || !Number.isSafeInteger(config.version) || config.version <= 0) throw Error("An exact work item enrollment is required");
  if (typeof config.credential !== "string" || !/^eev_[A-Za-z0-9_-]{12,160}$/.test(config.credential)) throw Error("A dedicated status credential is required");
  const { receiptId, taskId, version, credential, approvalView } = config;
  if (approvalView !== undefined && approvalView !== NATIVE_APPROVAL_VIEW) throw Error("Unsupported approval view");
  const url = new URL("/api/v1/work-item-approvals/" + receiptId + "/status", target.origin);
  return async () => {
    const response = await fetchStatus(url, {
      method: "GET", redirect: "error", cache: "no-store", credentials: "omit",
      headers: { Accept: "application/json", Authorization: "Bearer " + credential },
      signal: AbortSignal.timeout(5_000),
    });
    if ([401, 403, 410].includes(response.status)) throw new WorkItemStatusAccessError(NO_ACCESS);
    if (response.status !== 200) throw Error("The enrolled status is unavailable");
    const value = await readJson(response);
    if (!value || value.id !== receiptId || value.taskId !== taskId || value.version !== version
        || value.statusOnly !== true || !STATES.has(value.state)
        || (value.decidedAt !== null && (!Number.isSafeInteger(value.decidedAt) || value.decidedAt <= 0))) {
      throw Error("The status does not match the enrolled work item");
    }
    if (approvalView && value.mode !== approvalView) throw Error("This receipt is not a native approval");
    // Reconstruct from the trusted enrollment, never an untrusted response URL. Only the owner browser can decide.
    const approvalUrl = approvalView && value.state === "pending"
      ? new URL("/api/v1/work-item-approvals/" + receiptId, target.origin).href : undefined;
    // "claimed" is receipt consumption, not proof of native completion.
    return { id: receiptId, taskId, version, state: value.state, decidedAt: value.decidedAt, statusOnly: true,
      ...(approvalUrl ? { ownerApprovalUrl: approvalUrl } : {}) };
  };
}

export const statusTool = {
  name: TOOL_NAME,
  description: "Read the current EdgeEver decision/receipt state for the one configured work item. Does not approve, claim, resume or establish whether native execution finished.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};

export function describeWorkItemStatus(state) {
  switch (state) {
    case "pending": return "等待擁有者核准。";
    case "approved": return "已核准，等待 Hermes 領取回執。";
    case "claimed": return "核准回執已領取；原任務是否續跑待原生回執確認。";
    case "denied": return "擁有者已拒絕。";
    case "expired": return "本筆核准已過期。";
    default: return "工作單狀態未確認。";
  }
}

export async function serveWorkItemStatus({ read, input, output, clock = Date.now }) {
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.length > 16_384) continue;
    let packet;
    try { packet = JSON.parse(line); } catch { continue; }
    if (!packet || packet.jsonrpc !== "2.0" || !["string", "number"].includes(typeof packet.id)) continue;
    const reply = (content) => output.write(JSON.stringify({ jsonrpc: "2.0", id: packet.id, ...content }) + "\n");
    if (packet.method === "initialize") {
      const requested = packet.params?.protocolVersion;
      reply({ result: {
        protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18"].includes(requested) ? requested : "2024-11-05",
        capabilities: { tools: {} }, serverInfo: { name: "edgeever-work-item-status", version: "1.0.0" },
      } });
    } else if (packet.method === "ping") {
      reply({ result: {} });
    } else if (packet.method === "tools/list") {
      reply({ result: { tools: [statusTool] } });
    } else if (packet.method === "tools/call" && packet.params?.name === TOOL_NAME) {
      const args = packet.params.arguments ?? {};
      if (typeof args !== "object" || Array.isArray(args) || Object.keys(args).length) {
        reply({ error: { code: -32602, message: "This status tool does not take arguments." } });
        continue;
      }
      try {
        const value = await read();
        reply({ result: { content: [{ type: "text", text: JSON.stringify({ ...value, observedAt: new Date(clock()).toISOString() }) }, { type: "text", text: describeWorkItemStatus(value.state) }] } });
      } catch (error) {
        const message = error instanceof WorkItemStatusAccessError ? NO_ACCESS : "Enrolled status is unavailable. No action was attempted.";
        reply({ result: { content: [{ type: "text", text: message }], isError: true } });
      }
    } else {
      reply({ error: { code: -32601, message: "Only WorkItem status reads are supported." } });
    }
  }
}

async function main() {
  let read;
  try {
    read = createWorkItemStatusReader({
      origin: process.env.EDGE_EVER_WORK_ITEM_STATUS_ORIGIN,
      receiptId: process.env.EDGE_EVER_WORK_ITEM_STATUS_RECEIPT_ID,
      taskId: process.env.EDGE_EVER_WORK_ITEM_STATUS_TASK_ID,
      version: Number(process.env.EDGE_EVER_WORK_ITEM_STATUS_VERSION),
      credential: process.env.EDGE_EVER_WORK_ITEM_STATUS_TOKEN,
      approvalView: process.env.EDGE_EVER_WORK_ITEM_STATUS_APPROVAL_VIEW,
    });
  } catch {
    process.stderr.write("WorkItem status connector requires a private, fixed enrollment.\n");
    process.exitCode = 2;
    return;
  }
  await serveWorkItemStatus({ read, input: process.stdin, output: process.stdout });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
