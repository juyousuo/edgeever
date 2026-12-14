import type { AuthContext, Bindings } from "./api-context";
import { isDedicatedWorkItemScope, validWorkItemReceiptId, WORK_ITEM_NATIVE_LIFETIME_MS, WORK_ITEM_NATIVE_MODE, WORK_ITEM_NATIVE_SCOPE, WORK_ITEM_PILOT_SCOPE, WORK_ITEM_STATUS_SCOPE } from "./work-item-status-policy";

type Db = Bindings["storage"]["db"];

export type Enrollment = {
  workspaceId: string;
  ownerId: string;
  executorId: string;
  requesterTokenId: string;
  statusTokenId?: string;
  mode?: "workitem-pilot" | typeof WORK_ITEM_NATIVE_MODE;
  nativeDeadlineMs?: number;
  nativeLease?: NativeLaneLease;
  taskId: string;
  taskRevision: number;
  instructionSha: string;
  summary: string;
};
export type WorkItem = { taskId: string; taskRevision: number; instructionSha: string };
export type Decision = "approve" | "deny";
export type ReceiptRow = {
  id: string; task_id: string; task_revision: number; instruction_sha: string;
  display_summary: string; expires_at: number;
  decision: Decision | null; decided_at: number | null; consumed_at: number | null;
};

const opaqueId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/;
const sha256 = /^[a-f0-9]{64}$/;
const cleanDisplay = /^[^\p{C}]+$/u;
const validSummary = (value: unknown): value is string =>
  typeof value === "string" && value === value.trim() && value.length <= 500 && cleanDisplay.test(value);
export const validRequestId = validWorkItemReceiptId;
const lifetimeMs = 15 * 60_000;

export function parseWorkItem(value: unknown): WorkItem | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const { taskId, taskRevision, instructionSha } = row;
  if (Object.keys(row).some(k => !["taskId","taskRevision","instructionSha"].includes(k))
    || typeof taskId !== "string" || !opaqueId.test(taskId)
    || typeof taskRevision !== "number" || !Number.isSafeInteger(taskRevision) || taskRevision <= 0
    || typeof instructionSha !== "string" || !sha256.test(instructionSha)) return null;
  return { taskId, taskRevision, instructionSha };
}

type ApprovalActors = Pick<Enrollment, "workspaceId" | "ownerId" | "executorId" | "requesterTokenId" | "statusTokenId" | "mode">;
export type ApprovalOwner = Pick<Enrollment,"workspaceId"|"ownerId">;
export type NativeLaneLease = {workspaceId:string; ownerId:string; laneId:string; revision:string; device?:boolean};
export type NativeLaneIdentity = ApprovalOwner & {laneId:string};
export type NativeLane = ApprovalActors & {mode: typeof WORK_ITEM_NATIVE_MODE; statusTokenId: string; nativeLease?:NativeLaneLease};
const nativeExecutorPrefix = "native-lane:";
const submitCooldownMs = 10_000;

/** Only the operator may configure this lane; the caller supplies no identities or lifetime. */
export function parseNativeLane(value: string | undefined): NativeLane | NativeLaneIdentity | null {
  if (!value || value.length > 1000) return null;
  try {
    const row = JSON.parse(value);
    const base = ["workspaceId", "ownerId", "laneId"] as const;
    const fields = [...base, "requesterTokenId", "statusTokenId"] as const;
    if (!row || typeof row !== "object" || Array.isArray(row)
        || base.some(k => !Object.hasOwn(row, k) || typeof row[k] !== "string" || !opaqueId.test(row[k]))
        || row.laneId.length > 64) return null;
    if (Object.keys(row).length === base.length)
      return {workspaceId:row.workspaceId,ownerId:row.ownerId,laneId:row.laneId};
    if (Object.keys(row).length !== fields.length
        || fields.some(k => !Object.hasOwn(row, k) || typeof row[k] !== "string" || !opaqueId.test(row[k]))
        || row.requesterTokenId === row.statusTokenId) return null;
    return {
      workspaceId: row.workspaceId, ownerId: row.ownerId,
      executorId: nativeExecutorPrefix + row.laneId,
      requesterTokenId: row.requesterTokenId, statusTokenId: row.statusTokenId, mode: WORK_ITEM_NATIVE_MODE,
    };
  } catch { return null; }
}

export function managedNativeLane(identity: NativeLaneIdentity, pair: {requester_token_id:string;status_token_id:string;revision:string}, device=false): NativeLane {
  return {workspaceId:identity.workspaceId, ownerId:identity.ownerId, executorId:nativeExecutorPrefix+identity.laneId+":"+pair.revision,
    requesterTokenId:pair.requester_token_id,statusTokenId:pair.status_token_id,mode:WORK_ITEM_NATIVE_MODE,
    nativeLease:{...identity,revision:pair.revision,device}};
}

const leaseSql = (lease: NativeLaneLease | undefined) => {
  if (!lease) return "";
  if (!lease.device)
    return " AND EXISTS (SELECT 1 FROM work_item_native_pairs p WHERE p.workspace_id=? AND p.owner_id=? AND p.lane_id=? AND p.revision=? " +
      "AND NOT EXISTS (SELECT 1 FROM work_item_native_device_pairs d WHERE d.workspace_id=p.workspace_id AND d.owner_id=p.owner_id AND d.lane_id=p.lane_id))";
  return " AND EXISTS (SELECT 1 FROM work_item_native_device_pairs d " +
    "JOIN workspace_members m ON m.workspace_id=d.workspace_id AND m.user_id=d.owner_id " +
    "JOIN users u ON u.id=d.owner_id WHERE d.workspace_id=? AND d.owner_id=? AND d.lane_id=? AND d.revision=? " +
    "AND d.revoked_at IS NULL AND m.role='owner' AND u.is_disabled=0)";
};
const leaseArgs = (lease: NativeLaneLease | undefined) => lease
  ? [lease.workspaceId,lease.ownerId,lease.laneId,lease.revision] : [];

export type NativeLaneWork = WorkItem & { summary: string; deadlineMs: number };

export function parseNativeLaneWork(value: unknown): NativeLaneWork | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const {summary, deadlineMs, ...exact} = value as Record<string, unknown>;
  const item = parseWorkItem(exact);
  // The UI escapes this client-supplied summary and labels it as such. Never put credentials here.
  if (!item || typeof deadlineMs !== "number" || !Number.isSafeInteger(deadlineMs) || deadlineMs <= 0
      || !validSummary(summary) || /\b(?:eev_[\w-]{8,}|bearer\s+[\w-]{8,})/i.test(summary)) return null;
  return {...item, summary, deadlineMs};
}

export function bindNativeLane(lane: NativeLane, t: WorkItem & {summary: string}, deadline: number): Enrollment {
  return {...lane, taskId:t.taskId, taskRevision:t.taskRevision, instructionSha:t.instructionSha, summary:t.summary, nativeDeadlineMs:deadline};
}

/** Registration is managed by the service operator, not by request payloads or shared Wiki content. */
export function parseEnrollment(value: string | undefined): Enrollment | null {
  if (!value || value.length > 1600) return null;
  try {
    const row = JSON.parse(value);
    const names = ["workspaceId", "ownerId", "executorId", "requesterTokenId", "taskId"] as const;
    const keys = new Set<string>([...names, "taskRevision", "instructionSha", "summary", "statusTokenId", "mode", "nativeDeadlineMs"]);
    if (!row || typeof row !== "object" || Array.isArray(row) || Object.keys(row).some(k => !keys.has(k))
      || names.some(k => typeof row[k] !== "string" || !opaqueId.test(row[k])) || row.executorId.startsWith(nativeExecutorPrefix)
      || !Number.isSafeInteger(row.taskRevision) || row.taskRevision <= 0 || typeof row.instructionSha !== "string" || !sha256.test(row.instructionSha) || !validSummary(row.summary)) return null;
    if (Object.hasOwn(row, "statusTokenId")
        && (typeof row.statusTokenId !== "string" || !opaqueId.test(row.statusTokenId) || row.statusTokenId === row.requesterTokenId)) return null;
    if (Object.hasOwn(row, "mode") && (!["workitem-pilot", WORK_ITEM_NATIVE_MODE].includes(row.mode) || !row.statusTokenId)) return null;
    if (row.mode === WORK_ITEM_NATIVE_MODE
      ? !Number.isSafeInteger(row.nativeDeadlineMs) || row.nativeDeadlineMs <= 0
      : Object.hasOwn(row, "nativeDeadlineMs")) return null;
    return { workspaceId: row.workspaceId, ownerId: row.ownerId, executorId: row.executorId, requesterTokenId: row.requesterTokenId, taskId: row.taskId, taskRevision: row.taskRevision, instructionSha: row.instructionSha, summary: row.summary,
      ...(row.statusTokenId ? { statusTokenId: row.statusTokenId } : {}), ...(row.mode ? { mode: row.mode } : {}),
      ...(row.mode === WORK_ITEM_NATIVE_MODE ? { nativeDeadlineMs: row.nativeDeadlineMs } : {}) };
  } catch { return null; }
}

export const isEnrolledRequester = (a: AuthContext | undefined, e: ApprovalActors) =>
  a?.kind === "agent" && a.actorType === "agent"
  && a.workspaceId === e.workspaceId && a.tokenId === e.requesterTokenId
  && Array.isArray(a.scopes)
  && (e.mode === "workitem-pilot"
    ? a.scopes.length === 1 && a.scopes[0] === WORK_ITEM_PILOT_SCOPE
    : e.mode === WORK_ITEM_NATIVE_MODE
      ? a.scopes.length === 1 && a.scopes[0] === WORK_ITEM_NATIVE_SCOPE
      : !a.scopes.some(isDedicatedWorkItemScope));

export const isEnrolledStatusObserver = (a: AuthContext | undefined, e: ApprovalActors) =>
  a?.kind === "agent" && a.actorType === "agent" && a.workspaceId === e.workspaceId
  && Boolean(e.statusTokenId) && a.tokenId === e.statusTokenId
  && Array.isArray(a.scopes) && a.scopes.length === 1 && a.scopes[0] === WORK_ITEM_STATUS_SCOPE;

export function isEnrolledBrowserOwner(a: AuthContext | undefined, e: ApprovalOwner, request: Request): boolean {
  return a?.kind === "user" && a.actorType === "user" && a.role === "owner"
    && a.workspaceId === e.workspaceId && a.actorId === e.ownerId && !!a.sessionId && !a.mfaRestricted
    && !request.headers.has("authorization")
    && (request.headers.get("cookie")?.split(";").filter(part => /^edgeever_session=[^\s=][^;]*$/.test(part.trim())).length === 1);
}

const columns = "id,task_id,task_revision,instruction_sha,display_summary,expires_at,decision,decided_at,consumed_at";

export const isEnrolledTask = (t: WorkItem, e: Enrollment) =>
  t.taskId === e.taskId && t.taskRevision === e.taskRevision && t.instructionSha === e.instructionSha;

export async function issueApproval(db: Db, e: Enrollment, t: WorkItem, now: number) {
  if (!isEnrolledTask(t,e)) return null;
  const nativeEnd = e.nativeDeadlineMs ?? 0;
  if (e.mode === WORK_ITEM_NATIVE_MODE && (nativeEnd <= now || nativeEnd > now + WORK_ITEM_NATIVE_LIFETIME_MS)) return null;
  const expiresAt = e.mode === WORK_ITEM_NATIVE_MODE ? nativeEnd : now+lifetimeMs;
  const id = "wi-" + crypto.randomUUID();
  await db.prepare("INSERT INTO work_item_approvals " +
    "(id, workspace_id, owner_id, executor_id, requester_token_id, task_id, task_revision, instruction_sha, display_summary, created_at, expires_at) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id,task_id,task_revision) DO NOTHING")
    .bind(id,e.workspaceId,e.ownerId,e.executorId,e.requesterTokenId,t.taskId,t.taskRevision,t.instructionSha,e.summary,now,expiresAt).run();
  const row = await db.prepare("SELECT " + columns + " FROM work_item_approvals " +
    "WHERE workspace_id=? AND owner_id=? AND executor_id=? AND requester_token_id=? AND task_id=? AND task_revision=? AND instruction_sha=? AND display_summary=?")
    .bind(e.workspaceId,e.ownerId,e.executorId,e.requesterTokenId,t.taskId,t.taskRevision,t.instructionSha,e.summary).first<ReceiptRow>();
  // Same idempotent request may be reopened or inspected; its lifetime is never extended.
  return row;
}

/** One native request in flight per configured lane. The admission check and insert are one statement. */
export async function issueNativeLaneApproval(db: Db, lane: NativeLane, item: NativeLaneWork, now: number) {
  const deadline = item.deadlineMs;
  if (deadline < now + 15_000 || deadline > now + WORK_ITEM_NATIVE_LIFETIME_MS) return null;
  const row = bindNativeLane(lane, item, deadline);
  await db.prepare("INSERT INTO work_item_approvals " +
    "(id, workspace_id, owner_id, executor_id, requester_token_id, task_id, task_revision, instruction_sha, display_summary, created_at, expires_at) " +
    "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (" +
    "SELECT 1 FROM work_item_approvals WHERE workspace_id=? AND owner_id=? AND executor_id=? AND requester_token_id=? " +
    "AND expires_at>? AND ((consumed_at IS NULL AND (decision IS NULL OR decision='approve')) OR created_at>?)" +
    ")" + leaseSql(lane.nativeLease) + " ON CONFLICT (workspace_id,task_id,task_revision) DO NOTHING")
    .bind("wi-" + crypto.randomUUID(), lane.workspaceId, lane.ownerId, lane.executorId, lane.requesterTokenId,
      item.taskId, item.taskRevision, item.instructionSha, row.summary, now, deadline,
      lane.workspaceId, lane.ownerId, lane.executorId, lane.requesterTokenId, now, now - submitCooldownMs,...leaseArgs(lane.nativeLease)).run();
  // Return only the same immutable request, including on a duplicate. A duplicate never extends a deadline.
  return db.prepare("SELECT " + columns + " FROM work_item_approvals " +
    "WHERE workspace_id=? AND owner_id=? AND executor_id=? AND requester_token_id=? " +
    "AND task_id=? AND task_revision=? AND instruction_sha=? AND display_summary=? AND expires_at=? AND expires_at>?" + leaseSql(lane.nativeLease))
    .bind(lane.workspaceId,lane.ownerId,lane.executorId,lane.requesterTokenId,
      item.taskId,item.taskRevision,item.instructionSha,row.summary,deadline,now,...leaseArgs(lane.nativeLease)).first<ReceiptRow>();
}

/** Owner's fixed landing page exposes exactly the still-pending, current-pair receipt link. */
export function readPendingNativeLaneLink(db: Db, lane: NativeLane, now: number, nowIso: string) {
  if (!lane.nativeLease) return Promise.resolve(null);
  const tokenCheck = lane.nativeLease.device ? "" : " AND EXISTS (SELECT 1 FROM api_tokens WHERE id=? AND workspace_id=? " +
    "AND scopes_json=? AND is_revoked=0 AND expires_at>?)";
  const tokenArgs = lane.nativeLease.device ? [] : [lane.requesterTokenId,lane.workspaceId,JSON.stringify([WORK_ITEM_NATIVE_SCOPE]),nowIso];
  return db.prepare("SELECT id FROM work_item_approvals " +
    "WHERE workspace_id=? AND owner_id=? AND executor_id=? AND requester_token_id=? " +
    "AND expires_at>? AND decision IS NULL AND consumed_at IS NULL" + leaseSql(lane.nativeLease) + tokenCheck + " LIMIT 1")
    .bind(lane.workspaceId,lane.ownerId,lane.executorId,lane.requesterTokenId,now,...leaseArgs(lane.nativeLease),...tokenArgs)
    .first<{id:string}>();
}

export function readNativeLaneApproval(db: Db, lane: NativeLane, id: string) {
  return db.prepare("SELECT " + columns + " FROM work_item_approvals " +
    "WHERE id=? AND workspace_id=? AND owner_id=? AND executor_id=? AND requester_token_id=?" + leaseSql(lane.nativeLease))
    .bind(id,lane.workspaceId,lane.ownerId,lane.executorId,lane.requesterTokenId,...leaseArgs(lane.nativeLease)).first<ReceiptRow>();
}

export function readApproval(db: Db, e: Enrollment, id: string) {
  return db.prepare("SELECT " + columns + " FROM work_item_approvals WHERE id=? AND workspace_id=? AND owner_id=? AND executor_id=? AND requester_token_id=? AND task_id=? AND task_revision=? AND instruction_sha=? AND display_summary=?")
    .bind(id,e.workspaceId,e.ownerId,e.executorId,e.requesterTokenId,e.taskId,e.taskRevision,e.instructionSha,e.summary).first<ReceiptRow>();
}

export function decideApproval(db: Db, e: Enrollment, id: string, revision: number, digest: string, decision: Decision, now: number) {
  if (revision !== e.taskRevision || digest !== e.instructionSha) return Promise.resolve(null);
  return db.prepare("UPDATE work_item_approvals SET decision=?, decided_at=? WHERE id=? AND workspace_id=? AND owner_id=? " +
    "AND executor_id=? AND requester_token_id=? AND task_id=? AND task_revision=? AND instruction_sha=? AND display_summary=? AND created_at<=? AND expires_at>? AND decision IS NULL" + leaseSql(e.nativeLease) + " RETURNING id")
    .bind(decision,now,id,e.workspaceId,e.ownerId,e.executorId,e.requesterTokenId,e.taskId,revision,digest,e.summary,now,now,...leaseArgs(e.nativeLease)).first<{id: string}>();
}

/** Claim a receipt only. The caller must separately CAS its WorkItem revision; never retries business work after ambiguity. */
export function claimApproval(db: Db, e: Enrollment, id: string, t: WorkItem, now: number) {
  if (!isEnrolledTask(t,e)) return Promise.resolve(null);
  return db.prepare("UPDATE work_item_approvals SET consumed_at=? WHERE id=? AND workspace_id=? AND owner_id=? AND executor_id=? " +
    "AND requester_token_id=? AND task_id=? AND task_revision=? AND instruction_sha=? AND display_summary=? AND expires_at>? AND decision='approve' " +
    "AND decided_at<=? AND consumed_at IS NULL" + leaseSql(e.nativeLease) + " RETURNING id,task_id,task_revision,instruction_sha,decided_at" +
    (e.mode ? ",expires_at" : ""))
    .bind(now,id,e.workspaceId,e.ownerId,e.executorId,e.requesterTokenId,t.taskId,t.taskRevision,t.instructionSha,e.summary,now,now,...leaseArgs(e.nativeLease))
    .first<{id: string; task_id: string; task_revision: number; instruction_sha: string; decided_at: number; expires_at?: number}>();
}
