import type { AuthContext, Bindings } from "./api-context";

type Db = Bindings["storage"]["db"];
type CanaryOwner = { id: string; workspaceId: string };
type Decision = "approve" | "deny";
export type Canary = {
  id: string;
  request_version: number;
  subject: string;
  action_summary: string;
  expires_at: number;
  decision: Decision | null;
  decided_at: number | null;
  decided_version: number | null;
};

export const CANARY_PATH = "/api/v1/approval-canary";
export const isCanaryId = (value: string) => /^test-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
export const fixedTestAction = "只記錄這張測試單的決定；不執行任何正式操作。";
export const fixtureSubject = "跨平台核准測試";

/** Opt-in only, exactly one HTTPS origin; no header- or preview-based identity. */
export function approvalCanaryEnabled(value: string | undefined, href: string): boolean {
  if (!value) return false;
  try {
    const allowed = new URL(value);
    const actual = new URL(href);
    return value === allowed.origin && allowed.protocol === "https:"
      && allowed.origin === actual.origin && !["localhost", "127.0.0.1", "[::1]"].includes(allowed.hostname);
  } catch {
    return false;
  }
}

export function canaryReceipt(row: Canary) {
  if (!row.decision || !row.decided_at || row.decided_version !== row.request_version) return null;
  return {
    kind: "edgeever.approval.canary.v1",
    recordId: row.id,
    version: row.decided_version,
    decision: row.decision,
    decidedAt: new Date(row.decided_at).toISOString(),
    dedupeKey: `edgeever:approval-canary:${row.id}:v${row.decided_version}`,
    permitsExecution: false,
  } as const;
}

/** Requires the authenticated browser login, not an API/OAuth bearer token or auth-disabled synthetic owner. */
export function interactiveCanaryOwner(auth: AuthContext | undefined, request: Request): CanaryOwner | null {
  const cookie = request.headers.get("cookie");
  if (request.headers.has("authorization") || !cookie?.split(";").some((part) => /^edgeever_session=[^\s=][^;]*$/.test(part.trim()))
      || auth?.kind !== "user" || auth.actorType !== "user" || auth.role !== "owner"
      || !auth.actorId || !auth.sessionId || !auth.workspaceId || auth.mfaRestricted) {
    return null;
  }
  return { id: auth.actorId, workspaceId: auth.workspaceId };
}

export function isSameOriginForm(request: Request): boolean {
  return request.method === "POST"
    && request.headers.get("origin") === new URL(request.url).origin
    && ["same-origin", null].includes(request.headers.get("sec-fetch-site"))
    && request.headers.get("content-type")?.split(";")[0]?.trim() === "application/x-www-form-urlencoded";
}

export function parseCanaryChoice(body: string): { version: number; decision: Decision } | null {
  if (body.length > 256) return null;
  const params = new URLSearchParams(body);
  if ([...params.keys()].length !== 2 || params.getAll("version").length !== 1 || params.getAll("decision").length !== 1) return null;
  const rawVersion = params.get("version");
  if (!rawVersion || !/^[1-9]\d{0,15}$/.test(rawVersion)) return null;
  const version = Number(rawVersion);
  const decision = params.get("decision");
  return Number.isSafeInteger(version) && version > 0 && (decision === "approve" || decision === "deny")
    ? { version, decision } : null;
}

export async function createCanary(db: Db, owner: CanaryOwner, now: number): Promise<string | null> {
  const id = `test-${crypto.randomUUID()}`;
  // One unexpired canary per owner/workspace. The check and insert share a D1 statement.
  const created = await db.prepare(`INSERT INTO approval_canaries
    (id, workspace_id, owner_id, request_version, subject, action_summary, created_at, expires_at)
    SELECT ?, ?, ?, 1, ?, ?, ?, ? WHERE NOT EXISTS (
      SELECT 1 FROM approval_canaries WHERE workspace_id = ? AND owner_id = ? AND expires_at > ?
    ) RETURNING id`)
    .bind(id, owner.workspaceId, owner.id, fixtureSubject, fixedTestAction, now, now + 30 * 60_000,
      owner.workspaceId, owner.id, now).first<{ id: string }>();
  if (created) return created.id;
  return (await db.prepare(`SELECT id FROM approval_canaries
    WHERE workspace_id = ? AND owner_id = ? AND expires_at > ? ORDER BY expires_at DESC LIMIT 1`)
    .bind(owner.workspaceId, owner.id, now).first<{ id: string }>())?.id ?? null;
}

export function readCanary(db: Db, owner: CanaryOwner, id: string): Promise<Canary | null> {
  return db.prepare(`SELECT id, request_version, subject, action_summary, expires_at,
      decision, decided_at, decided_version
    FROM approval_canaries WHERE id = ? AND workspace_id = ? AND owner_id = ?`)
    .bind(id, owner.workspaceId, owner.id).first<Canary>();
}

/** One guarded write: no split authorization receipt, no second execution side effect. */
export function decideCanary(
  db: Db, owner: CanaryOwner, id: string, version: number, decision: Decision, now: number,
): Promise<{ id: string } | null> {
  return db.prepare(`UPDATE approval_canaries
    SET decision = ?, decided_by = ?, decided_at = ?, decided_version = ?
    WHERE id = ? AND workspace_id = ? AND owner_id = ?
    AND request_version = ? AND decision IS NULL AND created_at <= ? AND expires_at > ?
    RETURNING id`).bind(decision, owner.id, now, version, id, owner.workspaceId, owner.id, version, now, now)
    .first<{ id: string }>();
}
