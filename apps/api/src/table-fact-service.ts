import { parseTableDocument, type TableDocument } from "@edgeever/shared";
import { AppError } from "./app-error";
import { clampNumber } from "./entity-utils";
import { getTableMemoSource } from "./memo-service";
import { isOriginalSql, readOriginalState } from "./original-texts";
import { SharedTableStore } from "./shared-table-store";
import type { DatabaseAdapter, PreparedStatementAdapter } from "./storage-contract";
import {
  factKey, formatFactTime, layoutFollowsRules, mappingOffset, missingMappedFields, parseTableFactMapping, parseWholeFactTime, tableFactEntry, tableFactLayout,
  type TableFactEntry, type TableFactMapping,
} from "./table-fact-rules";
import { memoNotebookAccessSql, notebookAccessBinds, type NotebookAccess } from "./token-notebook-access";

const TABLE_LIMIT = 50;
/** Change pages of 50 records read before a full read of the table is the cheaper way. */
const CHANGE_PAGE_LIMIT = 6;
const WRITE_CHUNK = 100;
const DEFAULT_LIMIT = 10;
const RESULT_LIMIT = 100;
/** Times a question is started over because a table changed while it was answered. */
const ATTEMPTS = 3;
const REPLACEMENTS_SHOWN = 5;
/** Characters of a value that a glance at an entry shows. The record itself holds the rest. */
const GLANCE_LENGTH = 120;

/** Whose question it is. Every statement that reads or writes for it applies the same access. */
export type Caller = { workspaceId: string; access: NotebookAccess | undefined };

export type FactSource = {
  table_id: string;
  title: string | null;
  mapping_json: string;
  built_layout: string | null;
  built_version: string | null;
  revision: number;
  shared_table_revision: number | null;
  header_json: string | null;
};

const accessSql = (access: NotebookAccess | undefined, level: "read" | "write") =>
  access?.restricted ? `AND ${memoNotebookAccessSql("m.notebook_id", access, level)}` : "";
/** The notes that facts may come from: those the caller can reach, without original texts. Binds like accessSql. */
export const factAccessSql = (access: NotebookAccess | undefined, level: "read" | "write") =>
  `AND NOT ${isOriginalSql("m")} ${accessSql(access, level)}`;
export const accessBinds = (access: NotebookAccess | undefined, level: "read" | "write") =>
  access?.restricted ? notebookAccessBinds(access, level) : [];

// CROSS JOIN keeps the order as written: from the few indexed tables to their notes. SQLite may
// otherwise start from the notes, and then every query reads all notes of the workspace.
const listSources = async (
  db: DatabaseAdapter, { workspaceId, access }: Caller, tableId: string | null,
): Promise<FactSource[]> => (await db.prepare(
  `SELECT s.table_id, m.title, s.mapping_json, s.built_layout, s.built_version, c.revision, c.shared_table_revision, h.header_json
   FROM table_fact_sources s
   CROSS JOIN memos m ON m.id = s.table_id AND m.workspace_id = s.workspace_id
   JOIN memo_contents_for_read c ON c.memo_id = m.id
   LEFT JOIN ee_table_heads h ON h.workspace_id = m.workspace_id AND h.table_id = m.id AND h.revision = c.shared_table_revision
   WHERE s.workspace_id = ? AND m.is_deleted = 0 AND (? IS NULL OR s.table_id = ?)
     ${factAccessSql(access, "read")}
   ORDER BY s.table_id LIMIT ${TABLE_LIMIT}`,
).bind(workspaceId, tableId, tableId, ...accessBinds(access, "read")).all<FactSource>()).results;

// Table revisions and memo revisions are counted apart, and a table can move from one storage to the other.
const versionOf = (source: Pick<FactSource, "revision" | "shared_table_revision">) =>
  source.shared_table_revision === null ? `memo:${source.revision}` : `table:${source.shared_table_revision}`;
/** The revision that a table is at now. */
export const VERSION_SQL = `CASE WHEN c.shared_table_revision IS NULL THEN 'memo:' || c.revision ELSE 'table:' || c.shared_table_revision END`;

/**
 * Writes only what differs, in one transaction. It writes nothing when another build
 * finished first, the mapping changed, or the caller can no longer read the table.
 */
const writeEntries = async (
  db: DatabaseAdapter, caller: Caller, source: FactSource, layout: string, entries: TableFactEntry[], changedIds: string[] | null,
) => {
  const table = source.table_id;
  const stillCurrent = `EXISTS (SELECT 1 FROM table_fact_sources s CROSS JOIN memos m ON m.id = s.table_id AND m.workspace_id = s.workspace_id
    WHERE s.table_id = ? AND s.mapping_json = ? AND s.built_version IS ? AND s.workspace_id = ? AND m.is_deleted = 0 ${factAccessSql(caller.access, "read")})`;
  const guard = [table, source.mapping_json, source.built_version, caller.workspaceId, ...accessBinds(caller.access, "read")];
  const ids = JSON.stringify(entries.map((entry) => entry.recordId));
  const statements: PreparedStatementAdapter[] = [
    db.prepare(
      `DELETE FROM table_fact_entries WHERE table_id = ? AND record_id NOT IN (SELECT value FROM json_each(?))
         ${changedIds ? "AND record_id IN (SELECT value FROM json_each(?))" : ""} AND ${stillCurrent}`,
    ).bind(table, ids, ...(changedIds ? [JSON.stringify(changedIds)] : []), ...guard),
    db.prepare(
      `DELETE FROM table_fact_replacements WHERE table_id = ? AND record_id IN (SELECT value FROM json_each(?))
         AND (record_id, replaces_key) NOT IN (SELECT value ->> 0, value ->> 1 FROM json_each(?)) AND ${stillCurrent}`,
    ).bind(table, ids, JSON.stringify(entries.flatMap((entry) => entry.replaces.map((key) => [entry.recordId, key]))), ...guard),
  ];
  for (let offset = 0; offset < entries.length; offset += WRITE_CHUNK) {
    const chunk = entries.slice(offset, offset + WRITE_CHUNK);
    const columns = ["entry", "entry_key", "subject", "subject_key", "facts_json", "status", "state", "valid_from", "valid_from_day", "valid_from_unreadable"];
    statements.push(
      db.prepare(
        `INSERT INTO table_fact_entries (table_id, record_id, ${columns.join(", ")})
         SELECT ?, value ->> 0, ${columns.map((_, index) => `value ->> ${index + 1}`).join(", ")}
         FROM json_each(?) WHERE ${stillCurrent}
         ON CONFLICT(table_id, record_id) DO UPDATE SET ${columns.map((name) => `${name} = excluded.${name}`).join(", ")}
         WHERE ${columns.map((name) => `${name} IS NOT excluded.${name}`).join(" OR ")}`,
      ).bind(table, JSON.stringify(chunk.map((entry) => [
        entry.recordId, entry.entry, entry.entryKey, entry.subject, entry.subjectKey, JSON.stringify(entry.facts),
        entry.status, entry.state, entry.validFrom, Number(entry.validFromDay), Number(entry.validFromUnreadable),
      ])), ...guard),
      db.prepare(
        `INSERT OR IGNORE INTO table_fact_replacements (table_id, record_id, replaces_key)
         SELECT ?, value ->> 0, value ->> 1 FROM json_each(?) WHERE ${stillCurrent}`,
      ).bind(table, JSON.stringify(chunk.flatMap((entry) => entry.replaces.map((key) => [entry.recordId, key]))), ...guard),
    );
  }
  statements.push(db.prepare(
    `UPDATE table_fact_sources SET built_layout = ?, built_version = ? WHERE table_id = ? AND ${stillCurrent}`,
  ).bind(layout, versionOf(source), table, ...guard));
  await db.batch(statements);
};

/** Records changed since the last build, or null when the whole table has to be read. */
const readChanges = async (db: DatabaseAdapter, workspaceId: string, source: FactSource) => {
  const built = /^table:(\d+)$/.exec(source.built_version ?? "");
  const through = source.shared_table_revision;
  if (!built || through === null || Number(built[1]) < 1 || Number(built[1]) > through) return null;
  const store = new SharedTableStore(db);
  const latest = new Map<string, Record<string, never> | null>();
  let after: { revision: number; recordId: string } | undefined;
  for (let page = 0; page < CHANGE_PAGE_LIMIT; page++) {
    const result = await store.changes(workspaceId, source.table_id, { since: Number(built[1]), through, after });
    for (const change of result.changes) latest.set(change.id, change.deleted ? null : change.cells);
    if (!result.next) return latest;
    after = result.next;
  }
  return null;
};

/** What a table was read with. Without a layout the memo is no table any more. */
type Refreshed = { version: string; layout: string | null };

/** Brings one table's entries up to its current revision. Returns null when the table went out of the caller's reach. */
const refreshSource = async (db: DatabaseAdapter, caller: Caller, source: FactSource): Promise<Refreshed | null> => {
  const mapping = JSON.parse(source.mapping_json) as TableFactMapping;
  const header = source.header_json ? JSON.parse(source.header_json) as TableDocument : null;
  const version = versionOf(source);
  if (header && source.built_layout === tableFactLayout(header, mapping)) {
    if (source.built_version === version) return { version, layout: source.built_layout };
    const changes = await readChanges(db, caller.workspaceId, source);
    if (changes) {
      const entries = [...changes].flatMap(([id, cells]) => (cells && tableFactEntry(header, { id, cells }, mapping)) || []);
      await writeEntries(db, caller, source, source.built_layout, entries, [...changes.keys()]);
      return { version, layout: source.built_layout };
    }
  } else if (!header && source.built_layout && source.built_version === version && layoutFollowsRules(source.built_layout, source.mapping_json)) {
    // Without table storage the field names are part of the memo body, so an unchanged revision covers them.
    return { version, layout: source.built_layout };
  }
  const memo = await getTableMemoSource(db, caller.workspaceId, source.table_id);
  if (!memo || (caller.access?.restricted && !caller.access.readableNotebookIds.includes(memo.notebookId))) return null;
  const read = { ...source, revision: memo.revision, shared_table_revision: memo.shared_table_revision ?? null };
  const document = parseTableDocument(memo.contentMarkdown);
  if (!document) return { version: versionOf(read), layout: null };
  const layout = tableFactLayout(document, mapping);
  const entries = document.records.flatMap((record) => tableFactEntry(document, record, mapping) ?? []);
  await writeEntries(db, caller, read, layout, entries, null);
  return { version: versionOf(read), layout };
};

type Scope = {
  /**
   * WITH items for the statement that reads the answer: `scope` holds the tables to read
   * from, `gone` the memos that are no table any more. Both hold only what the caller can
   * read and what still is as it was read.
   */
  sql: string;
  /** Counts both. The answer stands only when this equals `expected`. */
  count: string;
  expected: number;
  binds: (string | number | null)[];
  mappings: Map<string, TableFactMapping>;
  /** How each table was read. Memos that are no table any more are missing. */
  layouts: Map<string, string>;
};

/**
 * Refreshes the entries and reads from them. Tables, mappings and permissions can
 * change in between, so the statement that reads the answer checks all of them again,
 * for the tables it reports as broken too. If one does not come back as it was read,
 * the answer is dropped and everything starts over.
 */
export const readCurrentFacts = async <T>(
  db: DatabaseAdapter,
  caller: Caller,
  options: { memoId?: string | null; at?: (mapping: TableFactMapping) => string; mappingJson?: string },
  read: (scope: Scope) => Promise<{ tables: number; answer: T }>,
): Promise<{ answer: T; layouts: Map<string, string>; unreadable: string[] }> => {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const sources = await listSources(db, caller, options.memoId ?? null);
    if (options.mappingJson !== undefined && sources[0] && sources[0].mapping_json !== options.mappingJson) {
      throw new AppError("mapping_conflict", "Another caller has set a different mapping for this table since. Theirs is in use. Agree on one, then set it again.", 409);
    }
    if (!sources.length) {
      throw new AppError("not_found", options.memoId
        ? "This table has no fact index. Set one with set_table_fact_index."
        : "No table has a fact index yet. Set one with set_table_fact_index.", 404);
    }
    const mappings = new Map(sources.map((source) => [source.table_id, JSON.parse(source.mapping_json) as TableFactMapping]));
    const times = new Map([...mappings].map(([id, mapping]) => [id, options.at?.(mapping) ?? null]));
    const layouts = new Map<string, string>();
    const gone = new Map<string, string>();
    try {
      for (const source of sources) {
        const refreshed = await refreshSource(db, caller, source);
        if (refreshed?.layout) layouts.set(source.table_id, refreshed.layout);
        else if (refreshed) gone.set(source.table_id, refreshed.version);
      }
    } catch (error) {
      // The table was written, deleted or moved while its rows were read.
      if (!(error instanceof AppError) || !["revision_conflict", "not_found"].includes(error.code)) throw error;
      continue;
    }
    if (layouts.size + gone.size < sources.length) continue;
    const readable = `CROSS JOIN memos m ON m.id = s.table_id AND m.workspace_id = s.workspace_id
        JOIN memo_contents_for_read c ON c.memo_id = m.id
        WHERE s.workspace_id = ? AND m.is_deleted = 0 ${factAccessSql(caller.access, "read")}`;
    const readableBinds = [caller.workspaceId, ...accessBinds(caller.access, "read")];
    const { tables, answer } = await read({
      mappings,
      layouts,
      expected: sources.length,
      count: "(SELECT COUNT(*) FROM scope) + (SELECT COUNT(*) FROM gone)",
      sql: `scope AS MATERIALIZED (
        SELECT s.table_id, item.value ->> 2 AS at FROM json_each(?) item
        CROSS JOIN table_fact_sources s ON s.table_id = item.value ->> 0 AND s.built_layout = item.value ->> 1
        ${readable} AND s.built_version = ${VERSION_SQL}
      ), gone AS MATERIALIZED (
        SELECT s.table_id FROM json_each(?) item
        CROSS JOIN table_fact_sources s ON s.table_id = item.value ->> 0
        ${readable} AND item.value ->> 1 = ${VERSION_SQL}
      )`,
      binds: [
        JSON.stringify([...layouts].map(([id, layout]) => [id, layout, times.get(id)])), ...readableBinds,
        JSON.stringify([...gone]), ...readableBinds,
      ],
    });
    if (tables === sources.length) return { answer, layouts, unreadable: [...gone.keys()] };
  }
  throw new AppError("table_changing", options.mappingJson === undefined
    ? "A table kept changing while it was read, so no answer is given. Try again."
    : "The mapping is saved, but the table kept changing while it was read, so there is no summary. Try again.", 409);
};

/** Sets or removes the mapping of a table, builds its entries and says how the records were read. */
export const setTableFactIndex = async (
  db: DatabaseAdapter, workspaceId: string, memoId: string, document: TableDocument, mappingInput: unknown, notebookAccess?: NotebookAccess,
) => {
  // Asked again with each write: the table can be moved or deleted after the caller was checked.
  const writable = (access: typeof accessSql) => `SELECT m.id FROM memos m WHERE m.id = ? AND m.workspace_id = ? AND m.is_deleted = 0 ${access(notebookAccess, "write")}`;
  const writableBinds = [memoId, workspaceId, ...accessBinds(notebookAccess, "write")];
  if (mappingInput === null) {
    const removed = await db.prepare(`DELETE FROM table_fact_sources WHERE table_id IN (${writable(accessSql)}) RETURNING table_id`)
      .bind(...writableBinds).all();
    return { memoId, removed: removed.results.length > 0 };
  }
  const mapping = parseTableFactMapping(mappingInput, document);
  const mappingJson = JSON.stringify(mapping);
  const caller = { workspaceId, access: notebookAccess };
  const others = await db.prepare(`SELECT COUNT(*) AS n FROM table_fact_sources WHERE workspace_id = ? AND table_id <> ?`)
    .bind(workspaceId, memoId).first<{ n: number }>();
  if ((others?.n ?? 0) >= TABLE_LIMIT) throw new AppError("fact_index_limit", `At most ${TABLE_LIMIT} tables can have a fact index`, 409);
  const saved = await db.prepare(
    `INSERT INTO table_fact_sources (table_id, workspace_id, mapping_json) SELECT id, ?, ? FROM (${writable(factAccessSql)}) WHERE true
     ON CONFLICT(table_id) DO UPDATE SET mapping_json = excluded.mapping_json, built_layout = NULL, built_version = NULL
     RETURNING table_id`,
  ).bind(workspaceId, mappingJson, ...writableBinds).all();
  if (!saved.results.length) {
    throw (await readOriginalState(db, workspaceId, memoId))?.original
      ? new AppError("original_text", "This is kept as an original text. A fact index holds what was decided or learned, so it leaves originals out. Keep the records in a table of their own, and quote the original there.", 409)
      : new AppError("not_found", "Memo not found", 404);
  }
  // Made from the mapping that was just replaced.
  await db.prepare("DELETE FROM table_fact_overviews WHERE table_id = ?").bind(memoId).run();
  type Row = {
    tables: number; status: string | null; state: TableFactEntry["state"]; n: number; undated: number; unreadable: number; unnamed: number;
    repeated: number; replaced: number; unknown: number;
  };
  // The summary belongs to this mapping. If someone else sets another one meanwhile, there is a conflict and no summary.
  const { answer: rows, layouts, unreadable } = await readCurrentFacts(db, caller, { memoId, mappingJson }, async (scope) => {
    const found = (await db.prepare(
      `WITH ${scope.sql},
       entries AS (SELECT e.* FROM scope s JOIN table_fact_entries e ON e.table_id = s.table_id),
       named AS (SELECT r.replaces_key FROM scope s JOIN table_fact_replacements r ON r.table_id = s.table_id)
       SELECT ${scope.count} AS tables, groups.*,
         (SELECT COUNT(*) FROM entries WHERE entry_key <> '' AND entry_key IN (SELECT entry_key FROM entries GROUP BY entry_key HAVING COUNT(*) > 1)) AS repeated,
         (SELECT COUNT(*) FROM entries WHERE entry_key <> '' AND entry_key IN (SELECT replaces_key FROM named)) AS replaced,
         (SELECT COUNT(DISTINCT replaces_key) FROM named WHERE replaces_key NOT IN (SELECT entry_key FROM entries)) AS unknown
       FROM (SELECT 1) LEFT JOIN (
         SELECT status, state, COUNT(*) AS n, SUM(valid_from IS NULL AND NOT valid_from_unreadable) AS undated,
           SUM(valid_from_unreadable) AS unreadable, SUM(subject_key = '') AS unnamed
         FROM entries GROUP BY status, state
       ) groups ORDER BY n DESC`,
    ).bind(...scope.binds).all<Row>()).results;
    return { tables: found[0]?.tables ?? 0, answer: found };
  });
  if (unreadable.length) throw new AppError("not_table", "This memo stopped being a structured table meanwhile, so there is nothing to index", 409);
  const missingFieldIds = missingMappedFields(layouts.get(memoId)!);
  const groups = rows.filter((row) => row.status !== null);
  const sum = (key: "n" | "undated" | "unreadable" | "unnamed") => groups.reduce((total, row) => total + row[key], 0);
  const { repeated = 0, replaced = 0, unknown = 0 } = rows[0] ?? {};
  return {
    memoId,
    mapping,
    entries: sum("n"),
    ...(mapping.statusFieldId ? { statuses: groups.map((row) => ({ status: row.status, readAs: row.state, entries: row.n })) } : {}),
    ...(mapping.validFromFieldId ? { entriesWithoutDate: sum("undated") } : {}),
    ...(sum("unreadable") ? { entriesWithUnreadableDate: sum("unreadable") } : {}),
    ...(sum("unnamed") ? { entriesWithoutSubject: sum("unnamed") } : {}),
    ...(repeated ? { entriesWithSameNumber: repeated } : {}),
    // A cell that holds a number can also hold other words, so only record IDs show for sure that a record is missing.
    ...(mapping.textMarks?.replaces ? { replacedEntries: replaced, ...(unknown ? { replacedRecordsNotFound: unknown } : {}) } : {}),
    ...(missingFieldIds.length ? { missingFieldIds } : {}),
  };
};

/**
 * WITH items ending in `name`, which say for the entries in `from(table_id, record_id)` when each
 * ended and whether it applies at the time of its scope. Every answer uses them, so all of them
 * mean the same by "applies". Binds the present time once.
 */
export const judgedSql = (from: string, name: string) => `-- Entries that replace this one: first those that give its end, then undated ones, then those dated before its start.
  ${name}_linked AS MATERIALIZED (
    SELECT e.*, s.at, (
      SELECT json_group_array(json_array(name, ends_at, valid_from_day, rank)) FROM (
        SELECT COALESCE(NULLIF(newer.entry, ''), newer.record_id) AS name, newer.valid_from_day,
          CASE WHEN newer.valid_from IS NULL THEN 1
            WHEN newer.valid_from >= e.valid_from OR e.valid_from IS NULL THEN 0
            -- Only a day is given, and the replaced entry started during it.
            WHEN newer.valid_from_day AND e.valid_from < strftime('%Y-%m-%dT%H:%M:%fZ', newer.valid_from, '+1 day') THEN 0
            ELSE 2 END AS rank,
          MAX(newer.valid_from, COALESCE(e.valid_from, newer.valid_from)) AS ends_at
        FROM table_fact_replacements r
        JOIN table_fact_entries newer ON newer.table_id = r.table_id AND newer.record_id = r.record_id
        WHERE r.table_id = e.table_id AND r.replaces_key = e.entry_key AND newer.record_id <> e.record_id
          AND newer.state IS NOT 'other'
        ORDER BY rank, ends_at, name LIMIT ${REPLACEMENTS_SHOWN}
      )
    ) AS replacements
    -- CROSS JOIN keeps this order. Otherwise SQLite starts from the table and reads every entry of it.
    FROM (SELECT DISTINCT table_id, record_id FROM ${from}) f CROSS JOIN scope s ON s.table_id = f.table_id
    CROSS JOIN table_fact_entries e ON e.table_id = f.table_id AND e.record_id = f.record_id
  ),
  ${name}_dated AS (
    SELECT *, valid_from IS NULL OR valid_from <= at AS started,
      CASE WHEN replacements ->> '$[0][3]' = 0 THEN replacements ->> '$[0][1]' END AS valid_to
    FROM ${name}_linked
  ),
  -- A status tells how things stand today. An end that nobody recorded is therefore in the past, at some unknown time.
  ${name} AS (
    SELECT *, started AND state IS NOT 'other' AND (
      state IS 'current' OR (state IS NULL AND replacements = '[]') OR NOT ended
    ) AS in_force
    FROM (SELECT *, COALESCE(valid_to <= at, at >= ?) AS ended FROM ${name}_dated)
  )`;

type FactDetails = {
  /** Attribute name to value. */
  facts: Record<string, string | number | boolean>;
  entry?: string;
  status?: string;
  validFrom?: string;
  validTo?: string;
  replacedBy?: string;
  /** What the source table leaves open, so that a reader does not take a guess for a fact. */
  note?: string;
  recordId: string;
};

export type TableFact = FactDetails & {
  subject: string;
  /** Only in a history, where entries in force and older ones stand together. */
  current?: boolean;
  /** This entry does not match the question itself. One that it replaced, or that replaces it, does. */
  foundThrough?: "older entry" | "newer entry";
  /** The entries that this one replaced directly, latest first, with shortened values. subject only when it was another one. */
  previous?: (FactDetails & { subject?: string })[];
  previousNotShown?: number;
  memoId: string;
};

/** One entry as judgedSql returns it. */
export type JudgedRow = {
  table_id: string | null; record_id: string; entry: string; subject: string; facts_json: string; status: string; state: TableFactEntry["state"];
  in_force: number | null; started: number; ended: number | null; valid_from: string | null; valid_from_day: number; valid_from_unreadable: number;
  replacements: string; valid_to: string | null;
};
type FactRow = JudgedRow & {
  tables: number; matched: number; total: number; starting_later: number; replaced_total: number; pending_total: number;
  way: number; previous_json: string; previous_total: number | null;
};
const JUDGED_COLUMNS = [
  "table_id", "record_id", "entry", "subject", "facts_json", "status", "state", "in_force", "started", "ended",
  "valid_from", "valid_from_day", "valid_from_unreadable", "replacements", "valid_to",
] satisfies (keyof JudgedRow)[];

/** A long text on one line, cut to what a glance needs. */
export const glance = <T extends string | number | boolean>(value: T): T | string => {
  if (typeof value !== "string") return value;
  const text = [...value.replace(/\s+/g, " ")];
  return text.length > GLANCE_LENGTH ? `${text.slice(0, GLANCE_LENGTH - 1).join("").trimEnd()}…` : text.join("");
};

const words = (value: string) => value.split(/\s+/).map(factKey).filter(Boolean).slice(0, 8);

/** Name, end that it gives, whether that is only a day, and how well it fits: 0 gives the end, 1 has no date, 2 starts earlier. */
type Replacement = [string, string | null, number, number];

/** What the table leaves open or gets wrong about when an entry applies. */
export const openPoints = (row: JudgedRow, mapping: TableFactMapping) => {
  const newer = JSON.parse(row.replacements) as Replacement[];
  const [first, ...others] = newer.map(([name]) => name);
  const startsEarlier = newer[0]?.[3] === 2;
  const ended = row.ended !== 0;
  return [
    row.valid_from_unreadable ? "start date cannot be read" : row.valid_from === null && mapping.validFromFieldId ? "start not recorded" : "",
    !row.started && row.state !== "other" ? "not in force yet" : "",
    row.state === "other" && !mapping.statusFieldId ? "marked as pending" : "",
    row.state === "current" && first && ended ? `marked as in force, but ${first} replaces it` : "",
    row.state === "replaced" || (row.state === null && first)
      ? startsEarlier ? `${first} replaces it but starts earlier, so the end is not certain` : row.valid_to ? "" : "end not recorded"
      : "",
    others.length ? `also replaced by ${others.join(", ")}` : "",
  ].filter(Boolean).join("; ");
};

export const queryTableFacts = async (
  db: DatabaseAdapter,
  workspaceId: string,
  options: {
    notebookAccess?: NotebookAccess;
    memoId?: string | null;
    subject?: string | null;
    attributes?: string[];
    text?: string | null;
    /** A day or a time. Left out, the answer is what applies now. */
    at?: string | null;
    history?: boolean;
    limit?: number;
    offset?: number;
  },
) => {
  if (options.at && options.history) throw new AppError("invalid_params", "Pass either at or history", 400);
  const subject = options.subject?.trim() ? options.subject : null;
  const subjectKey = subject ? factKey(subject) : null;
  if (subject && !subjectKey) throw new AppError("invalid_params", "subject holds no letters or digits", 400);
  const text = (options.text ?? "").split(/\s+/).filter(Boolean).slice(0, 8);
  const limit = clampNumber(options.limit ?? DEFAULT_LIMIT, 1, RESULT_LIMIT);
  const offset = clampNumber(options.offset ?? 0, 0, 100_000);
  const now = new Date().toISOString();
  const at = (mapping: TableFactMapping) => {
    if (!options.at) return now;
    const time = parseWholeFactTime(options.at, mappingOffset(mapping));
    if (!time) throw new AppError("invalid_params", 'at must be a day or a time, such as "2026-01-31" or "2026-01-31 09:30"', 400);
    // A day means how things stood when that day ended.
    return time.day ? new Date(Date.parse(time.at) + 86_399_999).toISOString() : time.at;
  };

  const caller = { workspaceId, access: options.notebookAccess };
  // From entries that match, along the links to newer entries (1) and to older ones (-1).
  const follow = (name: string, links = "") => `UNION
         SELECT f.table_id, r.record_id, 1 FROM ${name} f
         CROSS JOIN table_fact_entries e ON e.table_id = f.table_id AND e.record_id = f.record_id
         CROSS JOIN table_fact_replacements r ON r.table_id = e.table_id AND r.replaces_key = e.entry_key ${links}
         WHERE f.direction >= 0 AND e.entry_key <> ''
         UNION
         SELECT f.table_id, old.record_id, -1 FROM ${name} f
         CROSS JOIN table_fact_replacements r ON r.table_id = f.table_id AND r.record_id = f.record_id ${links}
         CROSS JOIN table_fact_entries old ON old.table_id = r.table_id AND old.entry_key = r.replaces_key
         WHERE f.direction <= 0`;
  // A pending entry has not replaced anything, so what it names does not lead from one decision to another.
  const settledLinks = `CROSS JOIN table_fact_entries by_entry
           ON by_entry.table_id = r.table_id AND by_entry.record_id = r.record_id AND by_entry.state IS NOT 'other'`;
  const way = (name: string) =>
    `(SELECT w.direction FROM ${name} w WHERE w.table_id = page.table_id AND w.record_id = page.record_id ORDER BY abs(w.direction) LIMIT 1)`;
  // Words can also stand only in an entry that no longer applies, or does not yet. The answer is then the entry in force.
  const leads = text.length > 0 && !options.history;
  const { answer, layouts, unreadable } = await readCurrentFacts(db, caller, { memoId: options.memoId, at }, async (scope) => {
    // A topic can be renamed when an entry replaces an older one. The old name
    // therefore also finds the newer entries, and the new name the older ones.
    const find = async (terms: string[] | null) => (await db.prepare(
      `WITH RECURSIVE ${scope.sql},
       found(table_id, record_id, direction) AS (
         SELECT e.table_id, e.record_id, 0 FROM scope s CROSS JOIN table_fact_entries e ON e.table_id = s.table_id
         WHERE ${terms ? terms.map(() => "instr(e.subject_key, ?) > 0").join(" AND ") : subject ? "e.subject_key = ?" : "1 = 1"}
         ${subject ? follow("found") : ""}
       ),
       ${judgedSql("found", "judged")},
       result AS MATERIALIZED (
         SELECT *, ${text.map(() => `(instr(lower(subject), lower(?)) > 0
           OR EXISTS (SELECT 1 FROM json_each(facts_json) fact WHERE instr(lower(fact.value), lower(?)) > 0))`).join(" AND ") || "1"} AS hit
         FROM judged
       ),
       ${leads ? `led(table_id, record_id, direction) AS (
         SELECT table_id, record_id, CASE WHEN started OR state IS 'other' THEN 1 ELSE -1 END FROM result WHERE hit AND NOT in_force
         ${follow("led", settledLinks)}
       ),` : ""}
       listed AS MATERIALIZED (
         SELECT * FROM result WHERE ${options.history ? "hit" : `in_force AND (hit${leads ? " OR (table_id, record_id) IN (SELECT table_id, record_id FROM led)" : ""})`}
       ),
       page AS MATERIALIZED (
         SELECT * FROM listed ORDER BY valid_from IS NULL, valid_from DESC, entry DESC, record_id LIMIT ? OFFSET ?
       ),
       -- What the entries on this page replaced. A pending entry has not replaced anything.
       older AS MATERIALIZED (
         SELECT * FROM (
           SELECT old.table_id, old.record_id, page.record_id AS newer_id, COUNT(*) OVER (PARTITION BY page.table_id, page.record_id) AS amount,
             ROW_NUMBER() OVER (PARTITION BY page.table_id, page.record_id ORDER BY old.valid_from IS NULL, old.valid_from DESC, old.record_id) AS nth
           FROM page CROSS JOIN table_fact_replacements r ON r.table_id = page.table_id AND r.record_id = page.record_id
           -- Named, because SQLite would otherwise read all entries of the table here.
           CROSS JOIN table_fact_entries old INDEXED BY idx_table_fact_entries_entry ON old.table_id = r.table_id AND old.entry_key = r.replaces_key
           WHERE page.state IS NOT 'other'
         ) WHERE nth <= ${REPLACEMENTS_SHOWN}
       ),
       ${judgedSql("older", "previous")}
       SELECT ${scope.count} AS tables, EXISTS (SELECT 1 FROM found) AS matched, (SELECT COUNT(*) FROM listed) AS total,
         counts.*, page.*,
         CASE WHEN page.hit THEN ${subject ? way("found") : "0"} ELSE ${leads ? way("led") : "0"} END AS way,
         (SELECT MAX(o.amount) FROM older o WHERE o.table_id = page.table_id AND o.newer_id = page.record_id) AS previous_total,
         (SELECT json_group_array(json(entry)) FROM (
           SELECT json_object(${JUDGED_COLUMNS.map((name) => `'${name}', p.${name}`).join(", ")}) AS entry
           FROM older o JOIN previous p ON p.table_id = o.table_id AND p.record_id = o.record_id
           WHERE o.table_id = page.table_id AND o.newer_id = page.record_id ORDER BY o.nth
         )) AS previous_json
       FROM (
         SELECT COALESCE(SUM(NOT started AND state IS NOT 'other'), 0) AS starting_later,
           COALESCE(SUM(started AND NOT in_force AND state IS NOT 'other'), 0) AS replaced_total, COALESCE(SUM(state IS 'other'), 0) AS pending_total
         FROM result WHERE hit
       ) counts LEFT JOIN page ORDER BY page.valid_from IS NULL, page.valid_from DESC, page.entry DESC, page.record_id`,
    ).bind(
      ...scope.binds, ...(terms ?? (subjectKey ? [subjectKey] : [])), now, ...text.flatMap((word) => [word, word]), limit, offset, now,
    ).all<FactRow>()).results;
    let rows = await find(null);
    // An exact subject is an index lookup. Only without one are subjects searched by their words.
    const exact = !subject || Boolean(rows[0]?.matched);
    if (!exact && rows[0]?.tables === scope.expected) rows = await find(words(subject));
    return { tables: rows[0]?.tables ?? 0, answer: { rows, exact, mappings: scope.mappings } };
  });
  const { rows, exact, mappings } = answer;

  const wanted = options.attributes && new Set(options.attributes.map(factKey));
  /** `newest` is the entry that lists this one as previous. What it already says is not repeated, and values are shortened. */
  const details = (row: JudgedRow, mapping: TableFactMapping, newest?: JudgedRow): FactDetails => {
    const zone = mappingOffset(mapping);
    const newer = JSON.parse(row.replacements) as Replacement[];
    const all = Object.entries(JSON.parse(row.facts_json) as FactDetails["facts"]);
    const note = openPoints(row, mapping);
    const showsEnd = row.valid_to && (row.state !== "current" || !row.ended);
    return {
      facts: Object.fromEntries((wanted ? all.filter(([name]) => wanted.has(factKey(name))) : all)
        .map(([name, value]) => [name, newest ? glance(value) : value])),
      ...(row.entry ? { entry: row.entry } : {}),
      ...(row.status && !(newest && row.state === "replaced") ? { status: row.status } : {}),
      ...(row.valid_from ? { validFrom: formatFactTime(row.valid_from, Boolean(row.valid_from_day), zone) } : {}),
      ...(showsEnd ? { validTo: formatFactTime(row.valid_to!, Boolean(newer[0][2]), zone) } : {}),
      ...(newer.length && newer[0][0] !== (newest && (newest.entry || newest.record_id)) ? { replacedBy: newer[0][0] } : {}),
      ...(note ? { note } : {}),
      recordId: row.record_id,
    };
  };
  const facts = rows.flatMap((row): TableFact[] => {
    if (row.table_id === null) return [];
    const mapping = mappings.get(row.table_id)!;
    const previous = JSON.parse(row.previous_json) as JudgedRow[];
    const { recordId, ...rest } = details(row, mapping);
    return [{
      subject: row.subject,
      ...rest,
      ...(options.history ? { current: Boolean(row.in_force) } : {}),
      ...(row.way ? { foundThrough: row.way > 0 ? "older entry" : "newer entry" } : {}),
      ...(previous.length ? { previous: previous.map((old) => ({ ...(old.subject === row.subject ? {} : { subject: old.subject }), ...details(old, mapping, row) })) } : {}),
      ...(row.previous_total! > previous.length ? { previousNotShown: row.previous_total! - previous.length } : {}),
      memoId: row.table_id,
      recordId,
    }];
  });
  const total = rows[0]?.total ?? 0;
  const broken = [
    ...[...layouts].map(([memoId, layout]) => ({ memoId, missingFieldIds: missingMappedFields(layout) })).filter((item) => item.missingFieldIds.length),
    ...unreadable.map((memoId) => ({ memoId, reason: "This memo is not a table any more." })),
  ];
  return {
    asOf: options.history ? "history" : options.at ?? "now",
    ...(subject ? { match: exact ? "exact" : "words" } : {}),
    facts,
    total,
    // Without this, an entry that is already in the table but starts later would seem to be missing.
    ...(!options.history && rows[0]?.starting_later ? { startingLater: rows[0].starting_later } : {}),
    // The same for a topic whose entries were all replaced or are only proposed.
    ...(!options.history && rows[0]?.replaced_total ? { replacedEntries: rows[0].replaced_total } : {}),
    ...(!options.history && rows[0]?.pending_total ? { pendingEntries: rows[0].pending_total } : {}),
    ...(offset + facts.length < total && facts.length ? { nextOffset: offset + facts.length } : {}),
    ...(broken.length ? { brokenMappings: broken } : {}),
  };
};
