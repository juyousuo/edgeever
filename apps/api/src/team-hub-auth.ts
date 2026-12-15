import type { Bindings } from "./api-context";
import { isDemoModeEnabled } from "./demo-mode";
import { isUnauthenticatedAccessEnabled } from "./auth-state";
import { sha256 } from "./hash-utils";
import { parseTeamHubEnrollment, TEAM_HUB_PATH, type TeamHubActor } from "./team-hub-policy";

export const TEAM_HUB_MAX_BODY = 16_384;
const decode = (value: string) => Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function readBody(request: Request) {
  if (request.headers.has("content-encoding")) return null;
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d{1,5}$/.test(declared) || Number(declared) > TEAM_HUB_MAX_BODY)) return null;
  if (!request.body) return "";
  const reader = request.body.getReader(), buffer = new Uint8Array(TEAM_HUB_MAX_BODY);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, offset));
      if (offset + value.length > buffer.length) { void reader.cancel().catch(() => {}); return null; }
      buffer.set(value, offset); offset += value.length;
    }
  } catch { return null; }
}

/** Only a separately enrolled Muse key can enter. No cookie, API token,
 * OAuth grant, display name or native-approval device is accepted here. */
export async function authenticateTeamHub(request: Request, env: Bindings): Promise<(TeamHubActor & { body: string }) | null> {
  const url = new URL(request.url);
  const enrollment = parseTeamHubEnrollment(env.EDGE_EVER_TEAM_HUB_ENROLLMENT);
  if (!enrollment || isDemoModeEnabled(env.EDGE_EVER_DEMO_MODE)
      || isUnauthenticatedAccessEnabled(env.EDGE_EVER_ALLOW_UNAUTHENTICATED)
      || url.protocol !== "https:" || url.origin !== env.EDGE_EVER_TEAM_HUB_ORIGIN
      || !url.pathname.startsWith(TEAM_HUB_PATH + "/") || url.search
      || !["GET", "POST"].includes(request.method)
      || request.headers.has("authorization") || request.headers.has("cookie")
      || request.headers.get("content-type") !== "application/json") return null;
  const museId = request.headers.get("x-team-hub-muse");
  const at = request.headers.get("x-team-hub-created") ?? "";
  const nonce = request.headers.get("x-team-hub-nonce") ?? "";
  const signature = request.headers.get("x-team-hub-signature") ?? "";
  const member = enrollment.members.find((m) => m.museId === museId);
  const now = Math.floor(Date.now() / 1000);
  if (!member || !/^\d{10}$/.test(at) || Number(at) < now - 30 || Number(at) > now + 5
      || !/^[A-Za-z0-9_-]{22}$/.test(nonce) || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return null;
  const body = await readBody(request);
  if (body === null || (request.method === "GET" && body !== "")) return null;
  try {
    const publicKey = decode(member.publicKey), proof = decode(signature);
    if (publicKey.length !== 32 || encode(publicKey) !== member.publicKey || encode(proof) !== signature) return null;
    const key = await crypto.subtle.importKey("raw", publicKey, "Ed25519", false, ["verify"]);
    // Fixed field order, JSON escaping and a distinct domain bind the exact
    // route, authority, member, freshness, nonce and body bytes.
    const signed = JSON.stringify(["edgeever-team-hub-v1", request.method, url.href, "application/json", enrollment.projectId, member.museId, at, nonce, await sha256(body)]);
    if (!await crypto.subtle.verify("Ed25519", key, proof, new TextEncoder().encode(signed))) return null;
  } catch { return null; }
  const db = env.storage.db;
  if (request.method === "GET") {
    // Replaying a signed read within its short validity window cannot mutate
    // anything. Recheck live suspension, without writing on every status poll.
    const active = await db.prepare("SELECT id FROM users WHERE id=? AND is_disabled=0").bind(member.userId).first();
    return active ? { enrollment, member, body } : null;
  }
  // Check live suspension in the same statement that consumes the proof.
  // Bounded cleanup uses an expiry index and never scans personal data.
  const [, accepted] = await db.batch([
    db.prepare("DELETE FROM team_hub_request_proofs WHERE rowid IN (SELECT rowid FROM team_hub_request_proofs WHERE expires_at < ? ORDER BY expires_at LIMIT 64)").bind(now),
    db.prepare("INSERT INTO team_hub_request_proofs(project_id,muse_id,nonce,expires_at) " +
      "SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM users WHERE id=? AND is_disabled=0) " +
      "AND (SELECT COUNT(*) FROM team_hub_request_proofs WHERE project_id=? AND muse_id=? AND expires_at>=?) < 128 " +
      "ON CONFLICT DO NOTHING")
      .bind(enrollment.projectId, member.museId, nonce, Number(at) + 30, member.userId, enrollment.projectId, member.museId, now),
  ]);
  if (Number(accepted?.meta.changes ?? 0) !== 1) return null;
  return { enrollment, member, body };
}
