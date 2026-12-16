import { AppError } from "./app-error";
import { createId, isoNow } from "./entity-utils";
import { sha256 } from "./hash-utils";
import type { DatabaseAdapter } from "./storage-contract";
import { teamHubDraftDigest, type TeamHubActor, type TeamHubAssign, type TeamHubCreate, type TeamHubOperation } from "./team-hub-policy";

type Task = {
  id: string; project_id: string; sender_id: string; source_message_id: string;
  confirmation_message_id: string; creation_sha256: string; title: string; description: string;
  assignee_id: string | null; status: "unassigned" | "assigned" | "claimed";
  revision: number; last_write_id: string; created_at: string; updated_at: string;
};
type Operation = {
  operation_id: string; actor_id: string; muse_id: string; action: string;
  payload_sha256: string; revision: number; status: string; created_at: string;
};
const missing = () => new AppError("team_hub_not_found", "Task or operation not found.", 404);
const conflict = () => new AppError("team_hub_conflict", "State changed or request ID was reused. Read task and operation status before continuing.", 409);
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
const publicTask = (task: Task) => ({
  id: task.id, projectId: task.project_id, senderId: task.sender_id,
  sourceMessageId: task.source_message_id, confirmationMessageId: task.confirmation_message_id,
  title: task.title, description: task.description, assigneeId: task.assignee_id,
  status: task.status, revision: task.revision, createdAt: task.created_at, updatedAt: task.updated_at,
});
const publicOperation = (op: Operation) => ({
  requestId: op.operation_id, actorId: op.actor_id, museId: op.muse_id, action: op.action,
  revision: op.revision, status: op.status, createdAt: op.created_at,
});

async function visibleTask(db: DatabaseAdapter, actor: TeamHubActor, id: string) {
  const task = await db.prepare("SELECT t.* FROM team_hub_tasks t WHERE t.project_id=? AND t.id=? " +
    "AND EXISTS(SELECT 1 FROM users WHERE id=? AND is_disabled=0) " +
    "AND (?=1 OR EXISTS(SELECT 1 FROM team_hub_task_members m WHERE m.project_id=t.project_id AND m.task_id=t.id AND m.member_id=?))")
    .bind(actor.enrollment.projectId, id, actor.member.userId, Number(actor.member.manager), actor.member.userId).first<Task>();
  if (!task) throw missing();
  return task;
}
async function operation(db: DatabaseAdapter, projectId: string, taskId: string, requestId: string) {
  return db.prepare("SELECT * FROM team_hub_events WHERE project_id=? AND task_id=? AND operation_id=?")
    .bind(projectId, taskId, requestId).first<Operation>();
}
function eventStatement(db: DatabaseAdapter, actor: TeamHubActor, taskId: string, requestId: string, writeId: string, action: string, digest: string) {
  return db.prepare("INSERT INTO team_hub_events(project_id,task_id,operation_id,actor_id,muse_id,action,payload_sha256,revision,status,created_at) " +
    "SELECT project_id,id,?,?,?, ?,?,revision,status,updated_at FROM team_hub_tasks " +
    "WHERE project_id=? AND id=? AND last_write_id=?")
    .bind(requestId, actor.member.userId, actor.member.museId, action, digest, actor.enrollment.projectId, taskId, writeId);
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

export async function getTeamHubOperation(db: DatabaseAdapter, actor: TeamHubActor, taskId: string, requestId: string) {
  await visibleTask(db, actor, taskId);
  const recorded = await operation(db, actor.enrollment.projectId, taskId, requestId);
  if (!recorded) throw missing();
  return publicOperation(recorded);
}

export async function createTeamHubTask(db: DatabaseAdapter, actor: TeamHubActor, input: TeamHubCreate) {
  requireIntake(actor);
  const { member, enrollment } = actor;
  // The report may come from an employee with no enrollment. Authority comes
  // from the manager's own signature, limited to their designated conversation.
  if (!member.manager || input.source.conversationId !== member.conversationId) throw forbidden();
  if (input.confirmation.messageId === input.source.messageId || input.confirmation.draftSha256 !== await teamHubDraftDigest(input)) {
    throw new AppError("team_hub_confirmation_required", "A distinct confirmation of this exact draft is required.", 400);
  }
  const targets = [...input.collaboratorIds, ...(input.assigneeId ? [input.assigneeId] : [])];
  requireInvited(actor, input.collaboratorIds);
  requireManagerAssignee(actor, input.assigneeId);
  const normalized = { ...input, collaboratorIds: [...input.collaboratorIds].sort() };
  const digest = await sha256(JSON.stringify(normalized));
  const id = createId("th"), requestId = crypto.randomUUID(), now = isoNow();
  const guard = activeGuard([member.userId, ...targets]);
  const statements = [db.prepare("INSERT INTO team_hub_tasks(id,project_id,sender_id,source_message_id,confirmation_message_id,creation_sha256,title,description,assignee_id,status,revision,last_write_id,created_at,updated_at) " +
    `SELECT ?,?,?,?,?,?,?,?,?,?,1,?,?,? WHERE ${guard.sql} ON CONFLICT(project_id,source_message_id) DO NOTHING`)
    .bind(id, enrollment.projectId, member.userId, input.source.messageId, input.confirmation.messageId, digest,
      input.title, input.description, input.assigneeId, input.assigneeId ? "assigned" : "unassigned", requestId, now, now, ...guard.values)];
  const relations: [string, string][] = [[member.userId, "sender"], ...input.collaboratorIds.map((v): [string, string] => [v, "collaborator"])];
  if (input.assigneeId) relations.push([input.assigneeId, "assignee"]);
  for (const [userId, relationship] of relations) {
    statements.push(db.prepare("INSERT INTO team_hub_task_members(project_id,task_id,member_id,relationship) " +
      "SELECT project_id,id,?,? FROM team_hub_tasks WHERE project_id=? AND id=?")
      .bind(userId, relationship, enrollment.projectId, id));
  }
  statements.push(eventStatement(db, actor, id, requestId, requestId, "created", digest));
  const [inserted] = await db.batch(statements);
  // One report is one task, whichever manager confirmed it first. A different
  // summary of the same report conflicts; the other manager recovers the original.
  const result = await db.prepare("SELECT * FROM team_hub_tasks WHERE project_id=? AND source_message_id=?")
    .bind(enrollment.projectId, input.source.messageId).first<Task>();
  if (!result || result.creation_sha256 !== digest) throw conflict();
  return { task: await getTeamHubTask(db, actor, result.id), replayed: Number(inserted.meta.changes ?? 0) !== 1 };
}

/** Assignment and claim are independent permissions: any manager may assign,
 * only the assigned manager may claim. Claim records ownership; it does not
 * authorize or execute a Coding Agent. */
export async function mutateTeamHubTask(db: DatabaseAdapter, actor: TeamHubActor, taskId: string, action: "assigned" | "claimed", input: TeamHubOperation | TeamHubAssign) {
  requireIntake(actor);
  const current = await visibleTask(db, actor, taskId);
  if (action === "claimed" ? current.assignee_id !== actor.member.userId
    : !actor.member.manager) throw forbidden();
  const digest = await sha256(JSON.stringify({ action, ...input }));
  const previous = await operation(db, actor.enrollment.projectId, taskId, input.requestId);
  const validateReplay = (recorded: Operation) => {
    if (recorded.actor_id !== actor.member.userId || recorded.muse_id !== actor.member.museId || recorded.payload_sha256 !== digest) throw conflict();
  };
  if (previous) {
    validateReplay(previous);
    return { task: await getTeamHubTask(db, actor, taskId), operation: publicOperation(previous), replayed: true };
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
  const [changed] = await db.batch(statements);
  const recorded = await operation(db, actor.enrollment.projectId, taskId, input.requestId);
  if (!recorded) throw conflict();
  validateReplay(recorded);
  return { task: await getTeamHubTask(db, actor, taskId), operation: publicOperation(recorded), replayed: Number(changed.meta.changes ?? 0) !== 1 };
}
