import type { AppContext, Bindings } from "./api-context";
import { authenticateSession } from "./auth-service";
import { isUnauthenticatedAccessEnabled } from "./auth-state";
import { isDemoModeEnabled } from "./demo-mode";
import { sha256 } from "./hash-utils";
import { parseTeamHubEnrollment, TEAM_HUB_TOKEN, type TeamHubActor, type TeamHubEnrollment } from "./team-hub-policy";

const MAX_BODY = 16_384;

/** Returns null when the body is encoded, too large or not UTF-8. */
export async function readTeamHubBody(request: Request) {
  if (request.headers.has("content-encoding")) return null;
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d{1,5}$/.test(declared) || Number(declared) > MAX_BODY)) return null;
  if (!request.body) return "";
  const reader = request.body.getReader(), buffer = new Uint8Array(MAX_BODY);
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

/** The hub exists only at its exact configured HTTPS origin, with valid
 * enrollment, and never where login is optional. */
export function openTeamHub(request: Request, env: Bindings): TeamHubEnrollment | null {
  const { protocol, origin } = new URL(request.url);
  if (protocol !== "https:" || origin !== env.EDGE_EVER_TEAM_HUB_ORIGIN
    || isDemoModeEnabled(env.EDGE_EVER_DEMO_MODE)
    || isUnauthenticatedAccessEnabled(env.EDGE_EVER_ALLOW_UNAUTHENTICATED)) return null;
  return parseTeamHubEnrollment(env.EDGE_EVER_TEAM_HUB_ENROLLMENT);
}

/** One enrolled member's Muse token: it can add drafts and read, nothing more.
 * Note tokens and OAuth grants are not accepted, and cookies are not read. */
export async function authenticateTeamHubMuse(request: Request, env: Bindings, enrollment: TeamHubEnrollment): Promise<TeamHubActor | null> {
  const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  if (!token || !TEAM_HUB_TOKEN.test(token)) return null;
  const digest = await sha256(token), member = enrollment.members.find((m) => m.tokenSha256 === digest);
  if (!member) return null;
  const active = await env.storage.db.prepare("SELECT id FROM users WHERE id=? AND is_disabled=0").bind(member.userId).first();
  return active ? { enrollment, member } : null;
}

/** The member in person: their own EdgeEver login in a browser. A Muse token is
 * never read here, so it cannot confirm, assign or claim. */
export async function authenticateTeamHubPerson(c: AppContext, enrollment: TeamHubEnrollment) {
  const session = await authenticateSession(c, true);
  if (!session?.actorId) return "signed-out";
  const member = enrollment.members.find((m) => m.userId === session.actorId);
  return member ? { enrollment, member } satisfies TeamHubActor : "not-enrolled";
}
