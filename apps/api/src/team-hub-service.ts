import { AppError } from "./app-error";
import { createId, isoNow } from "./entity-utils";
import { sha256 } from "./hash-utils";
import type { DatabaseAdapter } from "./storage-contract";
import type { TeamHubActor, TeamHubAssign, TeamHubDraftInput, TeamHubOperation } from "./team-hub-policy";

/** Bounds what a leaked Muse token can leave behind. */
const MAX_PENDING_DRAFTS = 50;
type Draft = {
  id: string; project_id: string; author_id: string; source_message_id: string; content_sha256: string;
  title: string; description: string; assignee_id: string | null; collaborator_ids_json: string;
  status: "pending" | "confirmed" | "declined"; created_at: string; decided_at: string | null; task_id: string | null;
};
type Task = {
  id: string; project_id: string; sender_id: string; source_message_id: string; draft_id: string;
  title: string; description: string;
  assignee_id: string | null; status: "unassigned" | "assigned" | "claimed";
  revision: number; last_write_id: string; created_at: string; updated_at: string;
};
type Operation = { actor_id: string; payload_sha256: string };
const missing = () => new AppError("team_hub_not_found", "Task or operation not found.", 404);
const conflict = () => new AppError("team_hub_conflict", "State changed, or this report already has a task. Read the current status before continuing.", 409);
const forbidden = () => new AppError("team_hub_forbidden", "This member cannot perform that operation.", 403);

function requireIntake(actor: TeamHubActor) {
  if (!actor.enrollment.intakeEnabled) throw new AppError("team_hub_paused", "Team Hub intake is paused. Existing records remain readable.", 409);
}
function requireInvited(actor: TeamHubActor, ids: string[]) {
  if (ids.some((id) => !actor.enrollment.members.some((m) => m.userId === id))) throw forbidden();
}
/** Only managers take tasks. Checked again on claim, so losing the role also
 * ends an existing assignment's claim permission until a manager reassigns it. */
function requireManagerAssignee(actor: TeamHubActor, id: string | null) {
  if (id && !actor.enrollment.members.some((m) => m.userId === id && m.manager)) throw forbidden();
}
function activeGuard(ids: string[]) {
  const unique = [...new Set(ids)];
  return {
    sql: `(SELECT COUNT(*) FROM users WHERE id IN (${unique.map(() => "?").join(",")}) AND is_disabled=0)=?`,
    values: [...unique, unique.length],
  };
}
const publicDraft = (draft: Draft) => ({
  id: draft.id, status: draft.status, title: draft.title, description: draft.description,
  assigneeId: draft.assignee_id, collaboratorIds: JSON.parse(draft.collaborator_ids_json) as string[],
  sourceMessageId: draft.source_message_id,
  // The task for this report, including one another manager confirmed first.
  taskId: draft.task_id, createdAt: draft.created_at, decidedAt: draft.decided_at,
});
const publicTask = (task: Task) => ({
  id: task.id, projectId: task.project_id, senderId: task.sender_id,
  sourceMessageId: task.source_message_id, draftId: task.draft_id,
  title: task.title, description: task.description, assigneeId: task.assignee_id,
  status: task.status, revision: task.revision, createdAt: task.created_at, updatedAt: task.updated_at,
});

const selectDraft = "SELECT d.*,(SELECT t.id FROM team_hub_tasks t WHERE t.project_id=d.project_id AND t.source_message_id=d.source_message_id) AS task_id " +
  "FROM team_hub_drafts d WHERE d.project_id=? AND d.author_id=? AND ";
async function ownDraft(db: DatabaseAdapter, actor: TeamHubActor, id: string) {
  const draft = await db.prepare(selectDraft + "d.id=?").bind(actor.enrollment.projectId, actor.member.userId, id).first<Draft>();
  if (!draft) throw missing();
  return draft;
}
async function visibleTask(db: DatabaseAdapter, actor: TeamHubActor, id: string) {
  const task = await db.prepare("SELECT t.* FROM team_hub_tasks t WHERE t.project_id=? AND t.id=? " +
    "AND EXISTS(SELECT 1 FROM users WHERE id=? AND is_disabled=0) " +
    "AND (?=1 OR EXISTS(SELECT 1 FROM team_hub_task_members m WHERE m.project_id=t.project_id AND m.task_id=t.id AND m.member_id=?))")
    .bind(actor.enrollment.projectId, id, actor.member.userId, Number(actor.member.manager), actor.member.userId).first<Task>();
  if (!task) throw missing();
  return task;
}
async function operation(db: DatabaseAdapter, projectId: string, taskId: string, requestId: string) {
  return db.prepare("SELECT actor_id,payload_sha256 FROM team_hub_events WHERE project_id=? AND task_id=? AND operation_id=?")
    .bind(projectId, taskId, requestId).first<Operation>();
}
function eventStatement(db: DatabaseAdapter, actor: TeamHubActor, taskId: string, requestId: string, writeId: string, action: string, digest: string) {
  return db.prepare("INSERT INTO team_hub_events(project_id,task_id,operation_id,actor_id,action,payload_sha256,revision,status,created_at) " +
    "SELECT project_id,id,?,?,?,?,revision,status,updated_at FROM team_hub_tasks " +
    "WHERE project_id=? AND id=? AND last_write_id=?")
    .bind(requestId, actor.member.userId, action, digest, actor.enrollment.projectId, taskId, writeId);
}

export async function getTeamHubTask(db: DatabaseAdapter, actor: TeamHubActor, id: string) {
  const task = await visibleTask(db, actor, id);
  const members = await db.prepare("SELECT member_id FROM team_hub_task_members WHERE project_id=? AND task_id=? AND relationship='collaborator' ORDER BY member_id")
    .bind(actor.enrollment.projectId, id).all<{ member_id: string }>();
  return { ...publicTask(task), collaboratorIds: members.results.map((m) => m.member_id) };
}

export async function listTeamHubTasks(db: DatabaseAdapter, actor: TeamHubActor, after = "") {
  const { projectId } = actor.enrollment, { userId, manager } = actor.member;
  const active = "EXISTS(SELECT 1 FROM users WHERE id=? AND is_disabled=0)";
  // Both paths use their paging index. No COUNT or full-project scan on each poll.
  const query = manager
    ? `SELECT t.* FROM team_hub_tasks t WHERE project_id=? AND id>? AND ${active} ORDER BY id LIMIT 51`
    : `SELECT t.* FROM team_hub_task_members m JOIN team_hub_tasks t ON t.project_id=m.project_id AND t.id=m.task_id
       WHERE m.project_id=? AND m.member_id=? AND m.task_id>? AND ${active} GROUP BY m.task_id ORDER BY m.task_id LIMIT 51`;
  const rows = await db.prepare(query).bind(...(manager ? [projectId, after, userId] : [projectId, userId, after, userId])).all<Task>();
  const page = rows.results.slice(0, 50);
  return { tasks: page.map(publicTask), nextCursor: rows.results.length > 50 ? page.at(-1)!.id : null };
}

export async function recoverTeamHubTask(db: DatabaseAdapter, actor: TeamHubActor, sourceMessageId: string) {
  // getTeamHubTask applies the same visibility check as a read by task ID.
  const task = await db.prepare("SELECT id FROM team_hub_tasks WHERE project_id=? AND source_message_id=?")
    .bind(actor.enrollment.projectId, sourceMessageId).first<{ id: string }>();
  if (!task) throw missing();
  return getTeamHubTask(db, actor, task.id);
}

/** Who did what, newest first. */
export async function listTeamHubHistory(db: DatabaseAdapter, actor: TeamHubActor, taskId: string) {
  await visibleTask(db, actor, taskId);
  const rows = await db.prepare("SELECT actor_id AS actorId,action,revision,created_at AS createdAt FROM team_hub_events " +
    "WHERE project_id=? AND task_id=? ORDER BY revision DESC LIMIT 20").bind(actor.enrollment.projectId, taskId)
    .all<{ actorId: string; action: "created" | "assigned" | "claimed"; revision: number; createdAt: string }>();
  return rows.results;
}

/** All a Muse token can write. Nothing is created until its manager confirms. */
export async function submitTeamHubDraft(db: DatabaseAdapter, actor: TeamHubActor, input: TeamHubDraftInput) {
  requireIntake(actor);
  const { member, enrollment: { projectId } } = actor, { source } = input;
  // The report may come from an employee with no enrollment. Its sender is
  // required but not stored; trace it through the source message.
  if (!member.manager || source.conversationId !== member.conversationId) throw forbidden();
  requireInvited(actor, input.collaboratorIds);
  requireManagerAssignee(actor, input.assigneeId);
  const collaboratorIds = [...input.collaboratorIds].sort();
  const digest = await sha256(JSON.stringify({ ...input, collaboratorIds }));
  const inserted = await db.prepare("INSERT INTO team_hub_drafts(id,project_id,author_id,muse_id,source_message_id,content_sha256,title,description,assignee_id,collaborator_ids_json,status,created_at) " +
    "SELECT ?,?,?,?,?,?,?,?,?,?,'pending',? WHERE NOT EXISTS(SELECT 1 FROM team_hub_tasks WHERE project_id=? AND source_message_id=?) " +
    "AND (SELECT COUNT(*) FROM team_hub_drafts WHERE project_id=? AND author_id=? AND status='pending')<? ON CONFLICT DO NOTHING")
    .bind(createId("thd"), projectId, member.userId, member.museId, source.messageId, digest, input.title, input.description, input.assigneeId,
      JSON.stringify(collaboratorIds), isoNow(), projectId, source.messageId, projectId, member.userId, MAX_PENDING_DRAFTS).run();
  const draft = await db.prepare(selectDraft + "d.source_message_id=? AND d.content_sha256=?")
    .bind(projectId, member.userId, source.messageId, digest).first<Draft>();
  if (draft) return { draft: publicDraft(draft), replayed: Number(inserted.meta.changes ?? 0) !== 1 };
  const task = await db.prepare("SELECT id FROM team_hub_tasks WHERE project_id=? AND source_message_id=?").bind(projectId, source.messageId).first();
  if (task) throw conflict();
  throw new AppError("team_hub_draft_limit", "Too many drafts are waiting. The manager must confirm or decline some first.", 429);
}

export async function getTeamHubDraft(db: DatabaseAdapter, actor: TeamHubActor, id: string) {
  return publicDraft(await ownDraft(db, actor, id));
}

export async function listPendingTeamHubDrafts(db: DatabaseAdapter, actor: TeamHubActor) {
  const rows = await db.prepare(selectDraft + "d.status='pending' ORDER BY d.created_at LIMIT ?")
    .bind(actor.enrollment.projectId, actor.member.userId, MAX_PENDING_DRAFTS).all<Draft>();
  return rows.results.map(publicDraft);
}

/** Call only for the signed-in member. Repeating the same decision is safe. */
export async function decideTeamHubDraft(db: DatabaseAdapter, actor: TeamHubActor, id: string, decision: "confirm" | "decline") {
  const draft = await ownDraft(db, actor, id);
  if (draft.status === "pending" && decision === "decline") {
    await db.prepare("UPDATE team_hub_drafts SET status='declined',decided_at=? WHERE id=? AND status='pending'").bind(isoNow(), id).run();
  } else if (draft.status === "pending") {
    await createTask(db, actor, draft);
  }
  const decided = await ownDraft(db, actor, id);
  if (decided.status !== (decision === "confirm" ? "confirmed" : "declined")) throw conflict();
  return publicDraft(decided);
}

async function createTask(db: DatabaseAdapter, actor: TeamHubActor, draft: Draft) {
  requireIntake(actor);
  const { member, enrollment: { projectId } } = actor, collaboratorIds = JSON.parse(draft.collaborator_ids_json) as string[];
  // Roles and invitations may have changed since the Muse sent the draft.
  if (!member.manager) throw forbidden();
  requireInvited(actor, collaboratorIds);
  requireManagerAssignee(actor, draft.assignee_id);
  const id = createId("th"), now = isoNow();
  const guard = activeGuard([member.userId, ...collaboratorIds, ...(draft.assignee_id ? [draft.assignee_id] : [])]);
  // One report is one task, whichever manager confirms first: the loser's
  // insert does nothing and that draft stays pending.
  const statements = [db.prepare("INSERT INTO team_hub_tasks(id,project_id,sender_id,source_message_id,draft_id,title,description,assignee_id,status,revision,last_write_id,created_at,updated_at) " +
    `SELECT ?,project_id,author_id,source_message_id,id,title,description,assignee_id,?,1,id,?,? FROM team_hub_drafts WHERE id=? AND status='pending' AND ${guard.sql} ON CONFLICT DO NOTHING`)
    .bind(id, draft.assignee_id ? "assigned" : "unassigned", now, now, draft.id, ...guard.values)];
  const relations: [string, string][] = [[member.userId, "sender"], ...collaboratorIds.map((v): [string, string] => [v, "collaborator"])];
  if (draft.assignee_id) relations.push([draft.assignee_id, "assignee"]);
  for (const [userId, relationship] of relations) {
    statements.push(db.prepare("INSERT INTO team_hub_task_members(project_id,task_id,member_id,relationship) " +
      "SELECT project_id,id,?,? FROM team_hub_tasks WHERE project_id=? AND id=?")
      .bind(userId, relationship, projectId, id));
  }
  statements.push(eventStatement(db, actor, id, draft.id, draft.id, "created", draft.content_sha256));
  statements.push(db.prepare("UPDATE team_hub_drafts SET status='confirmed',decided_at=? WHERE id=? AND EXISTS(SELECT 1 FROM team_hub_tasks WHERE id=?)")
    .bind(now, draft.id, id));
  await db.batch(statements);
}

/** Call only for the signed-in member. Assignment and claim are independent
 * permissions: any manager may assign, only the assigned manager may claim.
 * Claim records ownership; it does not authorize or execute a Coding Agent. */
export async function mutateTeamHubTask(db: DatabaseAdapter, actor: TeamHubActor, taskId: string, action: "assigned" | "claimed", input: TeamHubOperation | TeamHubAssign) {
  requireIntake(actor);
  const current = await visibleTask(db, actor, taskId);
  if (action === "claimed" ? current.assignee_id !== actor.member.userId
    : !actor.member.manager) throw forbidden();
  const digest = await sha256(JSON.stringify({ action, ...input }));
  const previous = await operation(db, actor.enrollment.projectId, taskId, input.requestId);
  const validateReplay = (recorded: Operation) => {
    if (recorded.actor_id !== actor.member.userId || recorded.payload_sha256 !== digest) throw conflict();
  };
  if (previous) {
    validateReplay(previous);
    return getTeamHubTask(db, actor, taskId);
  }
  const assigneeId = action === "assigned" ? (input as TeamHubAssign).assigneeId : current.assignee_id;
  requireManagerAssignee(actor, assigneeId);
  const guard = activeGuard([actor.member.userId, ...(assigneeId ? [assigneeId] : [])]);
  // A request ID identifies the logical operation, not this attempt. A failed
  // racing attempt must never reuse the winner's membership/event write guard.
  const writeId = crypto.randomUUID();
  const status = action === "claimed" ? "claimed" : assigneeId ? "assigned" : "unassigned";
  const where = action === "claimed" ? "status='assigned' AND assignee_id=?" : "status IN ('assigned','unassigned')";
  const statements = [db.prepare("UPDATE team_hub_tasks SET assignee_id=?,status=?,revision=revision+1,last_write_id=?,updated_at=? " +
    `WHERE project_id=? AND id=? AND revision=? AND ${where} AND ${guard.sql} ` +
    "AND NOT EXISTS(SELECT 1 FROM team_hub_events WHERE project_id=? AND task_id=? AND operation_id=?)")
    .bind(assigneeId, status, writeId, isoNow(), actor.enrollment.projectId, taskId, input.expectedRevision,
      ...(action === "claimed" ? [actor.member.userId] : []), ...guard.values, actor.enrollment.projectId, taskId, input.requestId)];
  if (action === "assigned") {
    statements.push(db.prepare("DELETE FROM team_hub_task_members WHERE project_id=? AND task_id=? AND relationship='assignee' " +
      "AND EXISTS(SELECT 1 FROM team_hub_tasks WHERE project_id=? AND id=? AND last_write_id=?)")
      .bind(actor.enrollment.projectId, taskId, actor.enrollment.projectId, taskId, writeId));
    if (assigneeId) statements.push(db.prepare("INSERT INTO team_hub_task_members(project_id,task_id,member_id,relationship) " +
      "SELECT project_id,id,?,'assignee' FROM team_hub_tasks WHERE project_id=? AND id=? AND last_write_id=? ON CONFLICT DO NOTHING")
      .bind(assigneeId, actor.enrollment.projectId, taskId, writeId));
  }
  statements.push(eventStatement(db, actor, taskId, input.requestId, writeId, action, digest));
  await db.batch(statements);
  const recorded = await operation(db, actor.enrollment.projectId, taskId, input.requestId);
  if (!recorded) throw conflict();
  validateReplay(recorded);
  return getTeamHubTask(db, actor, taskId);
}
