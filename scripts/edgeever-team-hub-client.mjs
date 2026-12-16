import { createHash, createPrivateKey, createPublicKey, randomBytes, sign } from "node:crypto";

const path = "/api/team-hub/v1";
const hash = (text) => createHash("sha256").update(text).digest("hex");

/** The trusted Muse host owns the signer and independently verifies the
 * Messenger account, designated conversation and explicit confirmation event.
 * Do not expose this capability as an arbitrary untrusted-agent HTTP signer. */
export function createTeamHubClient({ origin, projectId, museId, privateKey }, fetcher = fetch) {
  const base = new URL(origin);
  if (base.protocol !== "https:" || base.origin !== origin || base.username || base.password
      || typeof projectId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(projectId)
      || typeof museId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(museId)) {
    throw new Error("An exact HTTPS origin, project ID and enrolled Muse ID are required.");
  }
  const key = createPrivateKey(privateKey);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("An Ed25519 Muse key is required.");
  const taskPath = (id) => {
    if (!/^th_[a-f0-9]{32}$/.test(id)) throw new Error("Invalid Team Hub task ID.");
    return "/tasks/" + id;
  };
  const requestId = (value) => {
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)) throw new Error("Invalid operation ID.");
    return value;
  };
  async function request(method, route, payload) {
    const body = payload === undefined ? "" : JSON.stringify(payload);
    if (Buffer.byteLength(body) > 16_384) throw new Error("Team Hub request is too large.");
    const url = origin + path + route;
    const at = String(Math.floor(Date.now() / 1000)), nonce = randomBytes(16).toString("base64url");
    const proof = JSON.stringify(["edgeever-team-hub-v1", method, url, "application/json", projectId, museId, at, nonce, hash(body)]);
    let response;
    try {
      response = await fetcher(url, { method, redirect: "error", credentials: "omit", signal: AbortSignal.timeout(15_000),
        headers: { "Content-Type": "application/json", "x-team-hub-muse": museId,
          "x-team-hub-created": at, "x-team-hub-nonce": nonce, "x-team-hub-signature": sign(null, Buffer.from(proof), key).toString("base64url") },
        ...(body ? { body } : {}) });
      if (response.ok) return await response.json();
    } catch {
      throw new Error("Team Hub result is unknown. Read the original source/task/operation status before retrying; do not create a new request ID.");
    }
    throw new Error("Team Hub request was not accepted (HTTP " + response.status + "). Read current status; do not start work.");
  }
  return Object.freeze({
    publicKey: createPublicKey(key).export({ type: "spki", format: "der" }).subarray(-32).toString("base64url"),
    createConfirmedTask: (confirmedEvent) => request("POST", "/tasks", confirmedEvent),
    recoverSource: (sourceMessageId) => request("POST", "/tasks/recover", { sourceMessageId }),
    getTask: (id) => request("GET", taskPath(id)),
    getOperation: (id, operationId) => request("GET", taskPath(id) + "/operations/" + requestId(operationId)),
    listTasks: (after) => request("GET", after === undefined ? "/tasks" : "/tasks/after/" + taskPath(after).slice("/tasks/".length)),
    assignTask: (id, op) => request("POST", taskPath(id) + "/assign", { requestId: requestId(op.requestId), expectedRevision: op.expectedRevision, assigneeId: op.assigneeId }),
    claimTask: (id, op) => request("POST", taskPath(id) + "/claim", { requestId: requestId(op.requestId), expectedRevision: op.expectedRevision }),
  });
}

/** Calculate before showing the draft to the manager. This helper does not
 * create a confirmation or establish who sent a Messenger message. */
export function teamHubDraftSha256({ title, description, assigneeId, collaboratorIds }) {
  return hash(JSON.stringify({ title: title.trim(), description: description.trim(), assigneeId, collaboratorIds: [...collaboratorIds].sort() }));
}
