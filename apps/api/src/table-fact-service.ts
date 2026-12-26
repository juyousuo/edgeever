import { parseTableDocument, type TableDocument } from "@edgeever/shared";
import { AppError } from "./app-error";
import { clampNumber } from "./entity-utils";
import { getTableMemoSource } from "./memo-service";
import { SharedTableStore } from "./shared-table-store";
import type { DatabaseAdapter, PreparedStatementAdapter } from "./storage-contract";
import {
  factKey, formatFactTime, mappingOffset, missingMappedFields, parseFactTime, parseTableFactMapping, tableFactEntry, tableFactLayout,
  type FactState, type TableFactEntry, type TableFactMapping,
} from "./table-fact-rules";
import { memoNotebookAccessSql, notebookAccessBinds, type NotebookAccess } from "./token-notebook-access";

const TABLE_LIMIT = 50;
/** Change pages of 50 records read before a full read of the table is the cheaper way. */
const CHANGE_PAGE_LIMIT = 6;
const WRITE_CHUNK = 100;
const DEFAULT_LIMIT = 10;
const RESULT_LIMIT = 100;

type FactSource = {
  table_id: string;
  title: string | null;
  mapping_json: string;
  built_layout: string | null;
  built_version: string | null;
  revision: number;
  shared_table_revision: number | null;
  header_json: string | null;
};

const listSources = async (
  db: DatabaseAdapter, workspaceId: string, access: NotebookAccess | undefined, tableId: string | null,
): Promise<FactSource[]> => (await db.prepare(
  `SELECT s.table_id, m.title, s.mapping_json, s.built_layout, s.built_version, c.revision, c.shared_table_revision, h.header_json
   FROM table_fact_sources s
   JOIN memos m ON m.id = s.table_id AND m.workspace_id = s.workspace_id
   JOIN memo_contents_for_read c ON c.memo_id = m.id
   LEFT JOIN ee_table_heads h ON h.workspace_id = m.workspace_id AND h.table_id = m.id AND h.revision = c.shared_table_revision
   WHERE s.workspace_id = ? AND m.is_deleted = 0 AND (? IS NULL OR s.table_id = ?)
     ${access?.restricted ? `AND ${memoNotebookAccessSql("m.notebook_id", access, "read")}` : ""}
   ORDER BY s.table_id LIMIT ${TABLE_LIMIT}`,
).bind(workspaceId, tableId, tableId, ...(access?.restricted ? notebookAccessBinds(access, "read") : [])).all<FactSource>()).results;

// Table revisions and memo revisions are counted apart, and a table can move from one storage to the other.
const versionOf = (source: Pick<FactSource, "revision" | "shared_table_revision">) =>
  source.shared_table_revision === null ? `memo:${source.revision}` : `table:${source.shared_table_revision}`;

/** Writes only what differs, in one transaction that gives way to any build that finished first. */
const writeEntries = async (
  db: DatabaseAdapter, source: FactSource, layout: string, entries: TableFactEntry[], changedIds: string[] | null,
) => {
  const table = source.table_id;
  const stillCurrent = `EXISTS (SELECT 1 FROM table_fact_sources WHERE table_id = ? AND mapping_json = ? AND built_version IS ?)`;
  const guard = [table, source.mapping_json, source.built_version];
  const ids = JSON.stringify(entries.map((entry) => entry.recordId));
  const statements: PreparedStatementAdapter[] = [
    db.prepare(
      `DELETE FROM table_fact_entries WHERE table_id = ? AND record_id NOT IN (SELECT value FROM json_each(?))
         AND (? IS NULL OR record_id IN (SELECT value FROM json_each(?))) AND ${stillCurrent}`,
    ).bind(table, ids, changedIds && 1, JSON.stringify(changedIds ?? []), ...guard),
    db.prepare(
      `DELETE FROM table_fact_replacements WHERE table_id = ? AND record_id IN (SELECT value FROM json_each(?))
         AND (record_id, replaces_key) NOT IN (SELECT value ->> 0, value ->> 1 FROM json_each(?)) AND ${stillCurrent}`,
    ).bind(table, ids, JSON.stringify(entries.flatMap((entry) => entry.replaces.map((key) => [entry.recordId, key]))), ...guard),
  ];
  for (let offset = 0; offset < entries.length; offset += WRITE_CHUNK) {
    const chunk = entries.slice(offset, offset + WRITE_CHUNK);
    const columns = ["entry", "entry_key", "subject", "subject_key", "facts_json", "status", "state", "valid_from", "valid_from_day"];
    statements.push(
      db.prepare(
        `INSERT INTO table_fact_entries (table_id, record_id, ${columns.join(", ")})
         SELECT ?, value ->> 0, ${columns.map((_, index) => `value ->> ${index + 1}`).join(", ")}
         FROM json_each(?) WHERE ${stillCurrent}
         ON CONFLICT(table_id, record_id) DO UPDATE SET ${columns.map((name) => `${name} = excluded.${name}`).join(", ")}
         WHERE ${columns.map((name) => `${name} IS NOT excluded.${name}`).join(" OR ")}`,
      ).bind(table, JSON.stringify(chunk.map((entry) => [
        entry.recordId, entry.entry, entry.entryKey, entry.subject, entry.subjectKey, JSON.stringify(entry.facts),
        entry.status, entry.state, entry.validFrom, Number(entry.validFromDay),
      ])), ...guard),
      db.prepare(
        `INSERT OR IGNORE INTO table_fact_replacements (table_id, record_id, replaces_key)
         SELECT ?, value ->> 0, value ->> 1 FROM json_each(?) WHERE ${stillCurrent}`,
      ).bind(table, JSON.stringify(chunk.flatMap((entry) => entry.replaces.map((key) => [entry.recordId, key]))), ...guard),
    );
  }
  statements.push(db.prepare(
    `UPDATE table_fact_sources SET built_layout = ?, built_version = ? WHERE table_id = ? AND mapping_json = ? AND built_version IS ?`,
  ).bind(layout, versionOf(source), ...guard));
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

/** Brings one table's entries up to its current revision and returns the layout they were read with. */
const refreshSource = async (db: DatabaseAdapter, workspaceId: string, source: FactSource): Promise<string | null> => {
  const mapping = JSON.parse(source.mapping_json) as TableFactMapping;
  const header = source.header_json ? JSON.parse(source.header_json) as TableDocument : null;
  if (header && source.built_layout === tableFactLayout(header, mapping)) {
    if (source.built_version === versionOf(source)) return source.built_layout;
    const changes = await readChanges(db, workspaceId, source);
    if (changes) {
      const entries = [...changes].flatMap(([id, cells]) => (cells && tableFactEntry(header, { id, cells }, mapping)) || []);
      await writeEntries(db, source, source.built_layout, entries, [...changes.keys()]);
      return source.built_layout;
    }
  } else if (!header && source.built_version === versionOf(source)) {
    // Without table storage the header is part of the memo body, so an unchanged revision covers it.
    return source.built_layout;
  }
  const memo = await getTableMemoSource(db, workspaceId, source.table_id);
  const document = parseTableDocument(memo?.contentMarkdown);
  if (!memo || !document) return null;
  const layout = tableFactLayout(document, mapping);
  const entries = document.records.flatMap((record) => tableFactEntry(document, record, mapping) ?? []);
  await writeEntries(
    db,
    { ...source, revision: memo.revision, shared_table_revision: memo.shared_table_revision ?? null },
    layout, entries, null,
  );
  return layout;
};

/** The table can be written while it is read here. One more try from the new revision covers that. */
const refreshUntilCurrent = async (db: DatabaseAdapter, workspaceId: string, source: FactSource): Promise<string | null> => {
  try {
    return await refreshSource(db, workspaceId, source);
  } catch (error) {
    if (!(error instanceof AppError) || error.code !== "revision_conflict") throw error;
    const [latest] = await listSources(db, workspaceId, undefined, source.table_id);
    return latest ? await refreshSource(db, workspaceId, latest) : null;
  }
};

/** Sets or removes the mapping of a table, builds its entries and says how the records were read. */
export const setTableFactIndex = async (
  db: DatabaseAdapter, workspaceId: string, memoId: string, document: TableDocument, mappingInput: unknown,
) => {
  if (mappingInput === null) {
    const removed = await db.prepare(`SELECT 1 AS found FROM table_fact_sources WHERE table_id = ? AND workspace_id = ?`)
      .bind(memoId, workspaceId).first();
    await db.prepare(`DELETE FROM table_fact_sources WHERE table_id = ? AND workspace_id = ?`).bind(memoId, workspaceId).run();
    return { memoId, removed: Boolean(removed) };
  }
  const mapping = parseTableFactMapping(mappingInput, document);
  const others = await db.prepare(`SELECT COUNT(*) AS n FROM table_fact_sources WHERE workspace_id = ? AND table_id <> ?`)
    .bind(workspaceId, memoId).first<{ n: number }>();
  if ((others?.n ?? 0) >= TABLE_LIMIT) throw new AppError("fact_index_limit", `At most ${TABLE_LIMIT} tables can have a fact index`, 409);
  await db.prepare(
    `INSERT INTO table_fact_sources (table_id, workspace_id, mapping_json) VALUES (?, ?, ?)
     ON CONFLICT(table_id) DO UPDATE SET mapping_json = excluded.mapping_json, built_layout = NULL, built_version = NULL`,
  ).bind(memoId, workspaceId, JSON.stringify(mapping)).run();
  const [source] = await listSources(db, workspaceId, undefined, memoId);
  if (source) await refreshUntilCurrent(db, workspaceId, source);
  const rows = (await db.prepare(
    `SELECT status, state, COUNT(*) AS n, SUM(valid_from IS NULL) AS undated, SUM(subject_key = '') AS unnamed
     FROM table_fact_entries WHERE table_id = ? GROUP BY status, state ORDER BY n DESC`,
  ).bind(memoId).all<{ status: string; state: FactState | null; n: number; undated: number; unnamed: number }>()).results;
  const sum = (key: "n" | "undated" | "unnamed") => rows.reduce((total, row) => total + row[key], 0);
  return {
    memoId,
    mapping,
    entries: sum("n"),
    ...(mapping.statusFieldId ? { statuses: rows.map((row) => ({ status: row.status, readAs: row.state, entries: row.n })) } : {}),
    ...(mapping.validFromFieldId ? { entriesWithoutDate: sum("undated") } : {}),
    ...(sum("unnamed") ? { entriesWithoutSubject: sum("unnamed") } : {}),
  };
};

export type TableFact = {
  subject: string;
  /** Attribute name to value. */
  facts: Record<string, string | number | boolean>;
  entry?: string;
  status?: string;
  /** Only in a history, where entries in force and older ones stand together. */
  current?: boolean;
  validFrom?: string;
  validTo?: string;
  replacedBy?: string;
  /** What the source table leaves open, so that a reader does not take a guess for a fact. */
  note?: string;
  memoId: string;
  recordId: string;
};

type FactRow = {
  table_id: string; record_id: string; entry: string; subject: string; facts_json: string; status: string;
  now_state: FactState; valid_from: string | null; valid_from_day: number; replacement: string | null; total: number;
};

const words = (value: string) => value.split(/\s+/).map(factKey).filter(Boolean).slice(0, 8);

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
  const sources = await listSources(db, workspaceId, options.notebookAccess, options.memoId ?? null);
  if (!sources.length) {
    throw new AppError("not_found", options.memoId
      ? "This table has no fact index. Set one with set_table_fact_index."
      : "No table has a fact index yet. Set one with set_table_fact_index.", 404);
  }
  const mappings = new Map(sources.map((source) => [source.table_id, JSON.parse(source.mapping_json) as TableFactMapping]));
  const scope = sources.map((source) => {
    const offset = mappingOffset(mappings.get(source.table_id)!);
    if (!options.at) return [source.table_id, null];
    const time = parseFactTime(options.at, offset);
    if (!time) throw new AppError("invalid_params", 'at must be a day or a time, such as "2026-01-31" or "2026-01-31 09:30"', 400);
    // A day means how things stood when that day ended.
    return [source.table_id, time.day ? new Date(Date.parse(time.at) + 86_399_999).toISOString() : time.at];
  });
  const broken: { memoId: string; missingFieldIds: string[] }[] = [];
  for (const source of sources) {
    const layout = await refreshUntilCurrent(db, workspaceId, source);
    const missing = layout ? missingMappedFields(layout) : [];
    if (missing.length) broken.push({ memoId: source.table_id, missingFieldIds: missing });
  }

  const subject = options.subject?.trim() ? options.subject : null;
  const subjectKey = subject ? factKey(subject) : null;
  if (subject && !subjectKey) throw new AppError("invalid_params", "subject holds no letters or digits", 400);
  const tables = JSON.stringify(sources.map((source) => source.table_id));
  // An exact subject is one index lookup. Only without one are subjects searched by their words.
  const exact = subjectKey !== null && Boolean(await db.prepare(
    `SELECT 1 AS found FROM json_each(?) t CROSS JOIN table_fact_entries e ON e.table_id = t.value AND e.subject_key = ? LIMIT 1`,
  ).bind(tables, subjectKey).first());
  const terms = subject && !exact ? words(subject) : [];
  const text = (options.text ?? "").split(/\s+/).filter(Boolean).slice(0, 8);
  const limit = clampNumber(options.limit ?? DEFAULT_LIMIT, 1, RESULT_LIMIT);
  const offset = clampNumber(options.offset ?? 0, 0, 100_000);

  // A topic can be renamed when an entry replaces an older one. The old name
  // therefore also finds the newer entries, and the new name the older ones.
  const rows = (await db.prepare(
    `WITH RECURSIVE scope AS MATERIALIZED (SELECT value ->> 0 AS table_id, value ->> 1 AS at FROM json_each(?)),
     found(table_id, record_id, direction) AS (
       SELECT e.table_id, e.record_id, 0 FROM scope s CROSS JOIN table_fact_entries e ON e.table_id = s.table_id
       WHERE ${exact ? "e.subject_key = ?" : terms.length ? terms.map(() => "instr(e.subject_key, ?) > 0").join(" AND ") : "1 = 1"}
       ${subject ? `UNION
       SELECT f.table_id, r.record_id, 1 FROM found f
       CROSS JOIN table_fact_entries e ON e.table_id = f.table_id AND e.record_id = f.record_id
       CROSS JOIN table_fact_replacements r ON r.table_id = e.table_id AND r.replaces_key = e.entry_key
       WHERE f.direction >= 0 AND e.entry_key <> ''
       UNION
       SELECT f.table_id, old.record_id, -1 FROM found f
       CROSS JOIN table_fact_replacements r ON r.table_id = f.table_id AND r.record_id = f.record_id
       CROSS JOIN table_fact_entries old ON old.table_id = r.table_id AND old.entry_key = r.replaces_key
       WHERE f.direction <= 0` : ""}
     ),
     entries AS MATERIALIZED (
       SELECT e.*, s.at, (
         SELECT json_array(COALESCE(NULLIF(newer.entry, ''), newer.record_id), newer.valid_from, newer.valid_from_day)
         FROM table_fact_replacements r
         JOIN table_fact_entries newer ON newer.table_id = r.table_id AND newer.record_id = r.record_id
         WHERE r.table_id = e.table_id AND r.replaces_key = e.entry_key AND newer.record_id <> e.record_id
           AND newer.state IS NOT 'other'
         ORDER BY newer.valid_from IS NULL, newer.valid_from LIMIT 1
       ) AS replacement
       FROM (SELECT DISTINCT table_id, record_id FROM found) f JOIN scope s ON s.table_id = f.table_id
       JOIN table_fact_entries e ON e.table_id = f.table_id AND e.record_id = f.record_id
     ),
     dated AS (
       SELECT *, COALESCE(state, CASE WHEN replacement IS NULL THEN 'current' ELSE 'replaced' END) AS now_state,
         replacement ->> 1 AS valid_to
       FROM entries
     )
     SELECT table_id, record_id, entry, subject, facts_json, status, now_state, valid_from, valid_from_day, replacement,
       COUNT(*) OVER () AS total
     FROM dated
     WHERE ${options.history ? "1 = 1" : `CASE WHEN at IS NULL THEN now_state = 'current'
         ELSE now_state <> 'other' AND (valid_from IS NULL OR valid_from <= at)
           AND (now_state = 'current' OR valid_to IS NULL OR valid_to > at) END`}
       ${text.map(() => `AND (instr(lower(subject), lower(?)) > 0
         OR EXISTS (SELECT 1 FROM json_each(facts_json) fact WHERE instr(lower(fact.value), lower(?)) > 0))`).join(" ")}
     ORDER BY valid_from IS NULL, valid_from DESC, entry DESC, record_id LIMIT ? OFFSET ?`,
  ).bind(
    JSON.stringify(scope), ...(exact ? [subjectKey] : terms), ...text.flatMap((word) => [word, word]), limit, offset,
  ).all<FactRow>()).results;

  const wanted = options.attributes && new Set(options.attributes.map(factKey));
  const facts = rows.map((row): TableFact => {
    const zone = mappingOffset(mappings.get(row.table_id)!);
    const [replacedBy, replacedAt, replacedDay] = row.replacement ? JSON.parse(row.replacement) as [string, string | null, number] : [];
    const all = Object.entries(JSON.parse(row.facts_json) as TableFact["facts"]);
    const note = [
      row.valid_from === null && mappings.get(row.table_id)!.validFromFieldId ? "start not recorded" : "",
      row.now_state === "replaced" && !replacedAt ? "end not recorded" : "",
      row.now_state === "current" && replacedBy ? `marked as in force, but ${replacedBy} replaces it` : "",
    ].filter(Boolean).join("; ");
    return {
      subject: row.subject,
      facts: Object.fromEntries(wanted ? all.filter(([name]) => wanted.has(factKey(name))) : all),
      ...(row.entry ? { entry: row.entry } : {}),
      ...(row.status ? { status: row.status } : {}),
      ...(options.history ? { current: row.now_state === "current" } : {}),
      ...(row.valid_from ? { validFrom: formatFactTime(row.valid_from, Boolean(row.valid_from_day), zone) } : {}),
      ...(row.now_state === "replaced" && replacedAt ? { validTo: formatFactTime(replacedAt, Boolean(replacedDay), zone) } : {}),
      ...(replacedBy ? { replacedBy } : {}),
      ...(note ? { note } : {}),
      memoId: row.table_id,
      recordId: row.record_id,
    };
  });
  // The count comes with the rows, so an empty page past the end has none.
  const total = rows[0]?.total ?? (offset ? undefined : 0);
  return {
    asOf: options.history ? "history" : options.at ?? "now",
    ...(subject ? { match: exact ? "exact" : "words" } : {}),
    facts,
    ...(total === undefined ? {} : { total }),
    ...(offset + rows.length < (total ?? 0) ? { nextOffset: offset + rows.length } : {}),
    ...(broken.length ? { brokenMappings: broken } : {}),
  };
};
