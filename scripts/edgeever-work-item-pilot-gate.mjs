
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { isWorkItemCredential, readLocalWorkItemCredential } from "./edgeever-work-item-local-credential.mjs";

const MODE = "workitem-pilot";
const PREFIX = "/api/v1/work-item-approvals/";
const RECEIPT = /^wi-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const TASK = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/;
const SHA = /^[a-f0-9]{64}$/;
const statusValues = new Set(["pending", "approved", "denied", "expired", "claimed"]);
const terminal = new Set(["released", "denied", "expired", "needs-reconciliation"]);
const cap = 4096;

/** One app workflow gate, not a native approval port. No command/session input exists. */
export function pilotBinding({ origin, receiptId, taskId, version, instructionSha }) {
  let url;
  try { url = new URL(origin); } catch { throw Error("An exact pilot HTTPS origin is required"); }
  if (url.protocol !== "https:" || url.origin !== origin) throw Error("An exact pilot HTTPS origin is required");
  if (typeof receiptId !== "string" || !RECEIPT.test(receiptId) || typeof taskId !== "string" || !TASK.test(taskId)
      || !Number.isSafeInteger(version) || version <= 0 || typeof instructionSha !== "string" || !SHA.test(instructionSha)) {
    throw Error("An exact WorkItem revision and instruction digest are required");
  }
  const bindingHash = createHash("sha256").update(JSON.stringify([MODE, origin, receiptId, taskId, version, instructionSha])).digest("hex");
  return Object.freeze({ origin, receiptId, taskId, version, instructionSha, bindingHash });
}

const matches = (binding, value) => value && value.mode === MODE && value.id === binding.receiptId
  && value.taskId === binding.taskId && value.version === binding.version;
const safeIntegerTime = value => Number.isSafeInteger(value) && value > 0;

async function readJson(response) {
  if (response.status !== 200 || response.headers.get("content-type")?.split(";")[0] !== "application/json" || !response.body) {
    throw Error("Pilot endpoint unavailable");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0, text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > cap) { await reader.cancel(); throw Error("Oversized response"); }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally { reader.releaseLock(); }
}

export function createPilotReceiptClient(binding, credential, send = globalThis.fetch) {
  if (!isWorkItemCredential(credential)) throw Error("A dedicated pilot credential is required");
  const base = new URL(PREFIX + binding.receiptId, binding.origin);
  const request = async (suffix, body) => {
    const headers = { Accept: "application/json", Authorization: "Bearer " + credential };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    return readJson(await send(new URL(base.href+suffix), {
      method: body === undefined ? "GET" : "POST", redirect: "error", credentials: "omit", cache: "no-store", headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5_000),
    }));
  };
  return Object.freeze({
    status: () => request("/status"),
    claimOnce: () => request("/claim", { taskId: binding.taskId, taskRevision: binding.version, instructionSha: binding.instructionSha }),
  });
}

function validateJournalPath(path) {
  if (typeof path !== "string" || !isAbsolute(path) || path.startsWith("\\\\") || path.split(/[\\/]/).includes("..")) {
    throw Error("The pilot gate requires an operator-chosen local journal, not a request path");
  }
}

export async function openPilotGate(path, binding, { readOnly = false } = {}) {
  validateJournalPath(path);
  const alt = typeof Bun !== "undefined";
  const { DatabaseSync, Database } = alt ? await import("bun:sqlite") : await import("node:sqlite");
  const db = alt ? new Database(path, { readonly: readOnly, create: !readOnly, strict: true }) : new DatabaseSync(path, { readOnly });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
    if (tables.some(row => row.name !== "work_item_pilot_gate")) throw Error("Journal is not dedicated to the WorkItem pilot");
    if (!readOnly) {
      db.exec("PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
      db.exec("CREATE TABLE IF NOT EXISTS work_item_pilot_gate("+
        "slot INTEGER PRIMARY KEY CHECK(slot=1), binding TEXT NOT NULL, "+
        "state TEXT NOT NULL CHECK(state IN ('waiting','claiming','released','needs-reconciliation')), "+
        "updated_ms INTEGER NOT NULL, decided_ms INTEGER) STRICT");
      db.prepare("INSERT INTO work_item_pilot_gate VALUES(1,?,'waiting',?,NULL) ON CONFLICT(slot) DO NOTHING").run(binding.bindingHash,Date.now());
    }
    const get = db.prepare("SELECT binding,state,updated_ms,decided_ms FROM work_item_pilot_gate WHERE slot=1");
    const state = () => {
      const row=get.get();
      if (row?.binding !== binding.bindingHash) throw Error("Journal already belongs to a different WorkItem binding");
      return Object.freeze({ state: row.state, decidedAt: row.decided_ms ?? null });
    };
    state();
    const normalize = value => Number(value.changes) === 1;
    if (readOnly) return Object.freeze({ state, close:()=>db.close() });
    const transition = db.prepare("UPDATE work_item_pilot_gate SET state=?,updated_ms=?,decided_ms=? WHERE slot=1 AND binding=? AND state=?");
    return Object.freeze({
      state,
      reserve: now => normalize(transition.run("claiming",now,null,binding.bindingHash,"waiting")),
      release: (decidedAt,now) => normalize(transition.run("released",now,decidedAt,binding.bindingHash,"claiming")),
      reconcile: now => normalize(transition.run("needs-reconciliation",now,null,binding.bindingHash,"claiming")),
      close:()=>db.close(),
    });
  } catch (error) { db.close(); throw error; }
}

const pilotResult = (binding, state) => ({ mode: MODE, taskId: binding.taskId, receiptId: binding.receiptId, version: binding.version, state, nativeAction: false });

export async function checkPilotGate({ binding, store, client, clock = Date.now }) {
  const result = state => pilotResult(binding,state);
  const current = store.state().state;
  if (current === "released") return result(current);
  if (current !== "waiting") return result("needs-reconciliation");
  let snapshot;
  try { snapshot = await client.status(); } catch { return result("status-unavailable"); }
  if (!matches(binding,snapshot) || snapshot.statusOnly !== true || !statusValues.has(snapshot.state)) return result("status-unavailable");
  if (snapshot.state !== "approved") return result(snapshot.state==="claimed"?"needs-reconciliation":snapshot.state);
  const now=clock();
  if (!safeIntegerTime(snapshot.decidedAt) || snapshot.decidedAt>now) return result("status-unavailable");
  if (!store.reserve(now)) return result(store.state().state==="released"?"released":"needs-reconciliation");
  try {
    const receipt = await client.claimOnce();
    const finished = clock();
    if (!matches(binding,receipt) || receipt.source !== "edgeever-owner" || receipt.decision !== "approve"
        || receipt.instructionSha !== binding.instructionSha || receipt.decidedAt !== snapshot.decidedAt
        || !safeIntegerTime(receipt.expiresAt) || receipt.expiresAt<=finished) throw Error("Missing or stale bound receipt");
    if (!store.release(receipt.decidedAt,finished)) throw Error("Local gate did not settle");
    return result("released");
  } catch {
    // Never repeat the remote claim. A lost response or stale local gate requires explicit operator reconciliation.
    store.reconcile(clock());
    return result("needs-reconciliation");
  }
}

async function main() {
  const [op,other] = process.argv.slice(2);
  if (!["--status","--tick","--watch","--prompt-once"].includes(op) || other !== undefined) throw Error("Choose a single pilot gate operation");
  const env = process.env;
  const b = pilotBinding({
    origin:env.EDGE_EVER_PILOT_ORIGIN,receiptId:env.EDGE_EVER_PILOT_RECEIPT_ID,taskId:env.EDGE_EVER_PILOT_TASK_ID,
    version:Number(env.EDGE_EVER_PILOT_VERSION),instructionSha:env.EDGE_EVER_PILOT_INSTRUCTION_SHA,
  });
  validateJournalPath(env.EDGE_EVER_PILOT_JOURNAL);
  const readOnly = op === "--status";
  let client = null;
  if (op === "--prompt-once") {
    if (Object.hasOwn(env, "EDGE_EVER_PILOT_TOKEN")) throw Error("Do not supply a preset credential in interactive mode");
    const entered = await readLocalWorkItemCredential(b);
    if (!entered) {
      process.stderr.write("Local credential entry cancelled or invalid; no request was sent.\n");
      process.exitCode = 2;
      return;
    }
    client = createPilotReceiptClient(b, entered);
  } else if (!readOnly) {
    client = createPilotReceiptClient(b,env.EDGE_EVER_PILOT_TOKEN);
  }
  if (!readOnly && process.platform!=="win32") process.umask(0o077);
  const gate = await openPilotGate(env.EDGE_EVER_PILOT_JOURNAL,b,{readOnly});
  try {
    let result = pilotResult(b,gate.state().state);
    if (!readOnly) {
      const until = Date.now() + (op==="--watch"?15*60_000:0);
      do {
        result = await checkPilotGate({binding:b,store:gate,client});
        if (op!=="--watch" || terminal.has(result.state) || Date.now()>=until) break;
        await sleep(3000);
      } while (Date.now() < until);
    }
    console.log(JSON.stringify(result));
  } finally {gate.close();}
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try { await main(); } catch { process.stderr.write("The fixed WorkItem pilot could not be verified. No native action was attempted.\n"); process.exitCode=2; }
}
