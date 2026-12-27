import type { AuditActor } from "./api-context";
import { AppError } from "./app-error";
import { auditStatement } from "./audit";
import { matchesDatabaseError } from "./database-errors";
import { createId, isoNow } from "./entity-utils";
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
const isAgent = (actor: Actor) => actor.actorType === "agent" || actor.viaTool === true;
type Touched = { sql: string; binds: (string | null)[] };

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
/** Before a file is replaced, whichever note it belongs to by then. */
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

/*
 * A deleted file does not come back when a transaction is rolled back, so a guard alone is not
 * enough where files go first. An agent's deletion therefore holds its notes and files while it
 * runs. It gets the hold only if none of them is an original. Whatever could make one of them an
 * original asks for holds in its own transaction and fails while there is one. So either the mark
 * is first and nothing is deleted, or the deletion is first and the mark waits for its end.
 */
const HOLD = "delete_files_";
const HOLD_END = "delete_files`";
// Only a server that stopped half way leaves a hold behind. It is renewed long before it ends.
const HOLD_MS = 15 * 60_000;
const HELD_FILES_PER_CALL = 100;
/** The id of the note or file that a row holds. */
const HELD = "substr(l.name, length(l.owner_id) + 2)";

export type FileHold = {
  /** For a WHERE on resources r. An agent deletes only files that it holds, and not one that came in later. */
  sql: string;
  binds: string[];
  /** How many files may go before the next call of keep, and what to call before each of these portions. */
  portion?: number;
  keep?: () => Promise<void>;
};

const holding = async <T>(db: DatabaseAdapter, actor: Actor, touched: Touched, ids: Touched, run: (hold: FileHold) => Promise<T>): Promise<T> => {
  if (!isAgent(actor)) return run({ sql: "", binds: [] });
  const owner = createId(HOLD.slice(0, -1));
  const until = () => new Date(Date.now() + HOLD_MS).toISOString();
  let renewed = Date.now();
  // The row without an id says that the hold was given, also when there is no file.
  const given = await db.prepare(
    `INSERT INTO maintenance_leases (name, owner_id, acquired_at, expires_at)
     SELECT ? || ':' || id, ?, ?, ? FROM (SELECT '' AS id UNION ALL ${ids.sql}) WHERE NOT EXISTS (${touched.sql})`,
  ).bind(owner, owner, isoNow(), until(), ...ids.binds, ...touched.binds).run();
  if (!given.meta.changes) throw refusal();
  try {
    return await run({
      sql: "AND EXISTS (SELECT 1 FROM maintenance_leases l WHERE l.name = ? || ':' || r.id)", binds: [owner], portion: HELD_FILES_PER_CALL,
      keep: async () => {
        if (Date.now() - renewed < HOLD_MS / 3) return;
        const now = Date.now();
        const kept = await db.prepare("UPDATE maintenance_leases SET expires_at = ? WHERE name >= ? AND name < ? AND expires_at > ?")
          .bind(until(), `${owner}:`, `${owner};`, isoNow()).run();
        if (!kept.meta.changes) throw new AppError("delete_interrupted", "The deletion took too long and stopped. Start it again.", 409);
        renewed = now;
      },
    });
  } finally {
    // One that stays because this fails ends by itself.
    await db.prepare("DELETE FROM maintenance_leases WHERE name >= ? AND name < ? AND (owner_id = ? OR expires_at <= ?)")
      .bind(HOLD, HOLD_END, owner, isoNow()).run().catch(() => undefined);
  }
};

/** Deletes one stored file of a note. */
export const whileFileIsNoOriginal = <T>(db: DatabaseAdapter, actor: Actor, resourceId: string, run: (hold: FileHold) => Promise<T>) =>
  holding(db, actor, file(resourceId), { sql: "SELECT ?", binds: [resourceId] }, run);

const inTrash = "m.workspace_id = ? AND m.is_deleted = 1";
/** All of these notes and their files, if there is a file. */
const withFiles = (condition: string, binds: string[]): Touched => {
  const files = `SELECT r.id FROM memos m CROSS JOIN resources r ON r.memo_id = m.id WHERE ${condition}`;
  return { sql: `SELECT m.id FROM memos m WHERE ${condition} AND EXISTS (${files}) UNION ALL ${files}`, binds: [...binds, ...binds, ...binds] };
};
/** Deletes notes in the trash for good, with their files. Without ids it is the whole trash. */
export const whileTrashIsNoOriginal = <T>(db: DatabaseAdapter, workspaceId: string, actor: Actor, memoIds: string[] | null, run: (hold: FileHold) => Promise<T>) =>
  memoIds
    ? holding(db, actor, notes(workspaceId, memoIds), withFiles(`${inTrash} AND m.id IN (SELECT value FROM json_each(?))`, [workspaceId, JSON.stringify(memoIds)]), run)
    : holding(db, actor, trash(workspaceId), withFiles(inTrash, [workspaceId]), run);

/** Goes last into every transaction that can make a note an original: by a mark, by a move, by a merge or from a backup. */
export const notWhileDeleting = (db: DatabaseAdapter): PreparedStatementAdapter => db.prepare(
  `INSERT INTO original_text_guard (kept) SELECT NULL WHERE EXISTS (
     SELECT 1 FROM maintenance_leases l CROSS JOIN memos m ON m.id = COALESCE((SELECT r.memo_id FROM resources r WHERE r.id = ${HELD}), ${HELD})
     WHERE l.name >= ? AND l.name < ? AND l.expires_at > ? AND ${isOriginalSql("m")})`,
).bind(HOLD, HOLD_END, isoNow());

/** Says in words why a guarded transaction failed. */
export const explainOriginal = (error: unknown) => {
  if (matchesDatabaseError(error, /\boriginal_text_kept\b/)) return refusal();
  return matchesDatabaseError(error, /\boriginal_text_guard\.kept\b/)
    ? new AppError("original_text_busy", "Notes or files here are being deleted at this moment, so they cannot become an original text. Try again shortly.", 409)
    : error;
};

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
  await guarded(db.batch([
    await markOriginal(db, workspaceId, actor, { memoId }, original),
    auditStatement(db, actor.actorType, actor.actorId, original ? "memo.original_mark" : "memo.original_unmark", "memo", memoId, {}),
    ...(original ? [notWhileDeleting(db)] : []),
  ]));
  const state = await readOriginalState(db, workspaceId, memoId);
  if (!state) throw new AppError("not_found", "Memo not found", 404);
  return { marked: state.marked, original: state.original };
};

/** A restored backup brings its marks along. It never takes one off. */
export const restoredMarks = (db: DatabaseAdapter, workspaceId: string, kind: "notebook" | "memo", items: { id: string; markedOriginal?: boolean }[]) =>
  items.filter((item) => item.markedOriginal).map((item) => mark(db, workspaceId, kind, item.id));
