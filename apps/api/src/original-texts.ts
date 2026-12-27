import type { AuditActor } from "./api-context";
import { AppError } from "./app-error";
import { auditStatement } from "./audit";
import { matchesDatabaseError } from "./database-errors";
import type { DatabaseAdapter, PreparedStatementAdapter } from "./storage-contract";

/**
 * Original texts are sources whose wording counts, such as laws, contracts and official
 * letters. A person or an agent can mark a notebook or a single note. From then on agents
 * can read, quote and add originals, but not change, move out, merge or delete them.
 * People still can, on the site. The fact index and its overviews leave originals out:
 * they hold what was decided or learned, not the sources.
 */

/** The marked notebooks and everything below them, for a WITH RECURSIVE. */
export const ORIGINALS_SQL = `originals(id) AS (
    SELECT notebook_id FROM original_notebooks
    UNION
    SELECT n.id FROM originals o CROSS JOIN notebooks n INDEXED BY idx_notebooks_parent ON n.parent_id = o.id
  )`;

/** Whether a notebook, given by a column or a bind, is marked or stands below a marked one. Reads only the notebooks above it. */
const inOriginalSql = (notebook: string) => `EXISTS (
    WITH RECURSIVE above(id) AS (
      SELECT ${notebook}
      UNION
      SELECT n.parent_id FROM above a CROSS JOIN notebooks n ON n.id = a.id WHERE n.parent_id IS NOT NULL
    ) SELECT 1 FROM above a CROSS JOIN original_notebooks o ON o.notebook_id = a.id
  )`;

/** Whether a note is an original, for a row of memos under this alias. Takes no binds. */
export const isOriginalSql = (memo: string) =>
  `(EXISTS (SELECT 1 FROM original_memos o WHERE o.memo_id = ${memo}.id) OR ${inOriginalSql(`${memo}.notebook_id`)})`;

const refusal = (what = "This is kept as an original text. Agents can read, quote and add originals, but not change, move out, merge or delete them, or delete their notebooks. A person can, on the site. A long text that takes several steps can be written in another notebook and moved here when it is complete.") =>
  new AppError("original_text", what, 403);

type Actor = Pick<AuditActor, "actorType" | "viaTool">;
/** Whoever writes for a queued render, a sync or a public form: no person decides about this note at that moment. */
export const unattended = <T extends Actor>(actor: T): T => ({ ...actor, viaTool: true });
/** With a token, or through the tools with a person's sign-in, as the desktop app's agents and the assistant do. */
export const isAgent = (actor: Actor) => actor.actorType === "agent" || actor.viaTool === true;
export type Touched = { sql: string; binds: (string | null)[] };

/**
 * The guards below go first into the transaction that changes something. For an agent they
 * let it fail as a whole when an original would be touched, also when the mark was set only
 * a moment before. For a person they are empty.
 */
const guard = (db: DatabaseAdapter, actor: Actor, { sql, binds }: Touched): PreparedStatementAdapter[] =>
  isAgent(actor) ? [db.prepare(`INSERT INTO original_text_guard (kept) SELECT 0 WHERE EXISTS (${sql})`).bind(...binds)] : [];

/** Asked before work is queued, and for a preview. */
const refuse = async (db: DatabaseAdapter, actor: Actor, { sql, binds }: Touched) => {
  if (isAgent(actor) && await db.prepare(sql).bind(...binds).first()) throw refusal();
};

const notes = (workspaceId: string, memoIds: string[]): Touched => ({
  sql: `SELECT 1 FROM json_each(?) item CROSS JOIN memos m ON m.id = item.value WHERE m.workspace_id = ? AND ${isOriginalSql("m")}`,
  binds: [JSON.stringify(memoIds), workspaceId],
});
const trash = (workspaceId: string): Touched => ({
  sql: `SELECT 1 FROM memos m WHERE m.workspace_id = ? AND m.is_deleted = 1 AND ${isOriginalSql("m")}`,
  binds: [workspaceId],
});
const file = (resourceId: string): Touched => ({
  sql: `SELECT 1 FROM resources r CROSS JOIN memos m ON m.id = r.memo_id WHERE r.id = ? AND ${isOriginalSql("m")}`,
  binds: [resourceId],
});

/** Before these notes or their files are changed or deleted. */
export const keepOriginals = (db: DatabaseAdapter, workspaceId: string, actor: Actor, memoIds: string[]) => guard(db, actor, notes(workspaceId, memoIds));
export const refuseOriginals = (db: DatabaseAdapter, workspaceId: string, actor: Actor, memoIds: string[]) => refuse(db, actor, notes(workspaceId, memoIds));

/** Before the trash is emptied. */
export const keepOriginalsInTrash = (db: DatabaseAdapter, workspaceId: string, actor: Actor) => guard(db, actor, trash(workspaceId));
/** Before a file is replaced or deleted, whichever note it belongs to by then. */
export const keepOriginalFile = (db: DatabaseAdapter, actor: Actor, resourceId: string) => guard(db, actor, file(resourceId));

/** Before these notes move to another notebook. A note that is marked itself stays an original anywhere. */
export const keepOriginalsInPlace = (db: DatabaseAdapter, workspaceId: string, actor: Actor, memoIds: string[], notebookId: string) =>
  guard(db, actor, {
    sql: `SELECT 1 FROM json_each(?) item CROSS JOIN memos m ON m.id = item.value
      WHERE m.workspace_id = ? AND ${isOriginalSql("m")} AND NOT EXISTS (SELECT 1 FROM original_memos o WHERE o.memo_id = m.id) AND NOT ${inOriginalSql("?")}`,
    binds: [JSON.stringify(memoIds), workspaceId, notebookId],
  });

/** Before a notebook moves below another one. A notebook that is marked itself stays marked anywhere. */
export const keepOriginalNotebookInPlace = (db: DatabaseAdapter, actor: Actor, notebookId: string, parentId: string | null) =>
  guard(db, actor, {
    sql: `SELECT 1 WHERE ${inOriginalSql("?")} AND ? NOT IN (SELECT notebook_id FROM original_notebooks) AND NOT ${inOriginalSql("?")}`,
    binds: [notebookId, notebookId, parentId],
  });

const TREE = `WITH RECURSIVE tree(id) AS (
    SELECT id FROM notebooks WHERE id = ? AND workspace_id = ?
    UNION
    SELECT n.id FROM tree t CROSS JOIN notebooks n INDEXED BY idx_notebooks_parent ON n.parent_id = t.id
  )`;

/** A notebook with everything below it: marked ones, ones that stand below a marked one, and marked notes, also in the trash. */
const below = (workspaceId: string, notebookId: string): Touched => ({
  sql: `${TREE} SELECT 1 FROM tree t WHERE ${inOriginalSql("t.id")} OR EXISTS (
    SELECT 1 FROM memos m CROSS JOIN original_memos o ON o.memo_id = m.id WHERE m.workspace_id = ? AND m.notebook_id = t.id)`,
  binds: [notebookId, workspaceId, workspaceId],
});

/** Before a notebook is deleted, empty or with everything in it. */
export const keepOriginalsBelow = (db: DatabaseAdapter, workspaceId: string, actor: Actor, notebookId: string) => guard(db, actor, below(workspaceId, notebookId));
export const refuseOriginalsBelow = (db: DatabaseAdapter, workspaceId: string, actor: Actor, notebookId: string) => refuse(db, actor, below(workspaceId, notebookId));

/** Says in words why a guarded transaction failed. */
export const explainOriginal = (error: unknown) => matchesDatabaseError(error, /\boriginal_text_kept\b/) ? refusal() : error;

/** Runs a write with one of the guards. */
export const guarded = async <T>(write: Promise<T>) => {
  try {
    return await write;
  } catch (error) {
    throw explainOriginal(error);
  }
};

const mark = (db: DatabaseAdapter, workspaceId: string, kind: "notebook" | "memo", id: string) =>
  db.prepare(`INSERT OR IGNORE INTO original_${kind}s (${kind}_id) SELECT id FROM ${kind}s WHERE id = ? AND workspace_id = ?`).bind(id, workspaceId);

/** The statement that marks or unmarks. An agent can only mark, and not what the fact index works with. */
export const markOriginal = async (
  db: DatabaseAdapter, workspaceId: string, actor: AuditActor, target: { notebookId: string } | { memoId: string }, original: boolean,
) => {
  const [kind, id] = "notebookId" in target ? ["notebook" as const, target.notebookId] : ["memo" as const, target.memoId];
  if (isAgent(actor)) {
    if (!original) throw refusal("Only a person can take the mark off, on the site.");
    const working = await db.prepare("notebookId" in target
      ? `${TREE} SELECT m.title FROM table_fact_sources s CROSS JOIN memos m ON m.id = s.table_id WHERE m.is_deleted = 0 AND m.notebook_id IN (SELECT id FROM tree) LIMIT 1`
      : `SELECT m.title FROM table_fact_sources s CROSS JOIN memos m ON m.id = s.table_id WHERE m.id = ? AND m.workspace_id = ?`,
    ).bind(id, workspaceId).first<{ title: string | null }>();
    if (working) {
      throw new AppError("fact_index_in_use", `The table "${working.title ?? ""}" has a fact index, so agents keep records in it. As an original it could not be written any more.`, 409);
    }
  }
  return original ? mark(db, workspaceId, kind, id)
    : db.prepare(`DELETE FROM original_${kind}s WHERE ${kind}_id IN (SELECT id FROM ${kind}s WHERE id = ? AND workspace_id = ?)`).bind(id, workspaceId);
};

type OriginalState = {
  /** Marked itself. */
  marked: boolean;
  /** An original, by its own mark or through a notebook. */
  original: boolean;
};

/** Null when the note does not exist. */
export const readOriginalState = async (db: DatabaseAdapter, workspaceId: string, memoId: string): Promise<OriginalState & { notebookId: string } | null> => {
  const row = await db.prepare(
    `SELECT m.notebook_id, m.id IN (SELECT memo_id FROM original_memos) AS marked, ${isOriginalSql("m")} AS original
     FROM memos m WHERE m.id = ? AND m.workspace_id = ? AND m.is_deleted = 0`,
  ).bind(memoId, workspaceId).first<{ notebook_id: string; marked: number; original: number }>();
  return row && { notebookId: row.notebook_id, marked: row.marked === 1, original: row.original === 1 };
};

export const setMemoOriginal = async (db: DatabaseAdapter, workspaceId: string, memoId: string, original: boolean, actor: AuditActor): Promise<OriginalState> => {
  if (!await readOriginalState(db, workspaceId, memoId)) throw new AppError("not_found", "Memo not found", 404);
  await db.batch([
    await markOriginal(db, workspaceId, actor, { memoId }, original),
    auditStatement(db, actor.actorType, actor.actorId, original ? "memo.original_mark" : "memo.original_unmark", "memo", memoId, {}),
  ]);
  const state = await readOriginalState(db, workspaceId, memoId);
  if (!state) throw new AppError("not_found", "Memo not found", 404);
  return { marked: state.marked, original: state.original };
};

/** A restored backup brings its marks along. It never takes one off. */
export const restoredMarks = (db: DatabaseAdapter, workspaceId: string, kind: "notebook" | "memo", items: { id: string; markedOriginal?: boolean }[]) =>
  items.filter((item) => item.markedOriginal).map((item) => mark(db, workspaceId, kind, item.id));
