import { createHash, randomBytes } from "node:crypto";

const path = "/api/team-hub/v1";

/** Run by the operator, once per member. Store `token` only in that member's
 * Muse credential storage; put only `tokenSha256` in the enrollment. */
export function createTeamHubToken() {
  const token = "thm_" + randomBytes(32).toString("base64url");
  return { token, tokenSha256: createHash("sha256").update(token).digest("hex") };
}

/** Drafts and reads only. The manager confirms, assigns and claims in person
 * at the returned `webUrl`, signed in with their own EdgeEver account. */
export function createTeamHubClient({ origin, token }, fetcher = fetch) {
  const base = new URL(origin);
  if (base.protocol !== "https:" || base.origin !== origin) throw new Error("An exact HTTPS origin is required.");
  if (typeof token !== "string" || !/^thm_[A-Za-z0-9_-]{43}$/.test(token)) throw new Error("This member's Team Hub token is required.");
  const id = (value, prefix) => {
    if (!new RegExp("^" + prefix + "_[a-f0-9]{32}$").test(value)) throw new Error("Invalid Team Hub ID.");
    return value;
  };
  async function request(method, route, payload) {
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    if (body && Buffer.byteLength(body) > 16_384) throw new Error("Team Hub request is too large.");
    let response;
    try {
      response = await fetcher(origin + path + route, { method, redirect: "error", credentials: "omit", signal: AbortSignal.timeout(15_000),
        headers: { Authorization: "Bearer " + token, ...(body ? { "Content-Type": "application/json" } : {}) }, body });
      if (response.ok) return await response.json();
    } catch {
      throw new Error("Team Hub result is unknown. Sending the same draft again is safe; it is stored once.");
    }
    throw new Error("Team Hub request was not accepted (HTTP " + response.status + "). Read the current status; do not start work.");
  }
  return Object.freeze({
    submitDraft: (draft) => request("POST", "/drafts", draft),
    getDraft: (draftId) => request("GET", "/drafts/" + id(draftId, "thd")),
    recoverSource: (sourceMessageId) => request("POST", "/tasks/recover", { sourceMessageId }),
    getTask: (taskId) => request("GET", "/tasks/" + id(taskId, "th")),
    listTasks: (after) => request("GET", after === undefined ? "/tasks" : "/tasks/after/" + id(after, "th")),
  });
}
