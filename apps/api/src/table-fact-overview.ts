import { AppError } from "./app-error";
import type { DatabaseAdapter } from "./storage-contract";
import { builtAttributeNames, formatFactTime, layoutFollowsRules, mappingOffset, missingMappedFields } from "./table-fact-rules";
import {
  accessBinds, accessSql, JUDGED_SQL, openPoints, readCurrentFacts, VERSION_SQL, type Caller, type JudgedRow,
} from "./table-fact-service";
import type { NotebookAccess } from "./token-notebook-access";

/** Characters of a value that an overview shows. The record itself holds the rest. */
const VALUE_LENGTH = 120;
/** Entries left out for a doubtful reason that are named, so that none disappears unseen. */
const DOUBTS_SHOWN = 5;
const TABLE_LIMIT = 50;
/** Tables brought up to date after one request. The next request or timer takes the rest. */
const REFRESH_LIMIT = 5;

type OverviewItem = {
  subject: string;
  /** The first attribute, cut to VALUE_LENGTH. */
  value?: string | number | boolean;
  entry?: string;
  validFrom?: string;
  /** Other entries on this subject that apply too. The table does not say that this one replaces them. */
  others?: number;
  note?: string;
  recordId: string;
};

export type FactOverview = {
  memoId: string;
  title: string | null;
  /** Entries that apply now, and the subjects they are about. */
  inForce: number;
  subjects: number;
  /** One line per subject: its newest entry in force, newest subjects first. */
  items: OverviewItem[];
  /** Subjects that apply too but did not fit. */
  subjectsNotListed: number;
  leftOut: { replaced: number; pending: number; startingLater: number };
  /** Left out because another entry replaces them, although that entry is dated earlier. */
  doubtful?: string[];
};

const cut = (value: string) => {
  const text = [...value.replace(/\s+/g, " ")];
  return text.length > VALUE_LENGTH ? `${text.slice(0, VALUE_LENGTH - 1).join("").trimEnd()}…` : text.join("");
};

type PageRow = JudgedRow & {
  tables: number; version: string; in_force_total: number; subject_total: number; replaced_total: number; pending_total: number; later_total: number;
  doubts: string; next_start: string | null; next_end: string | null; same_subject: number;
};

/** The body is null when the memo is no table any more. */
type Built = { body: Omit<FactOverview, "title"> | null; layout: string; version: string; nextChange: string | null };

const noOverview = (tableId: string | null | undefined) =>
  new AppError("not_found", `${tableId ? "This table has no overview" : "No table has an overview yet"}. Set one with mapping.overview in set_table_fact_index.`, 404);

/** Reads what applies now from the entries, after bringing them up to the table's present revision. */
const buildOverview = async (db: DatabaseAdapter, caller: Caller, tableId: string): Promise<Built> => {
  const now = new Date().toISOString();
  const { answer } = await readCurrentFacts(db, caller, { memoId: tableId, at: () => now }, async (scope): Promise<{ tables: number; answer: Built }> => {
    const mapping = scope.mappings.get(tableId)!;
    // Switched off since it was listed. The answer below checks that this mapping still holds.
    if (!mapping.overview) throw noOverview(tableId);
    const layout = scope.layouts.get(tableId) ?? "";
    const names = layout ? builtAttributeNames(layout) : new Map<string, string>();
    const { only } = mapping.overview;
    const rows = (await db.prepare(
      `WITH ${scope.sql},
       found(table_id, record_id) AS (
         SELECT e.table_id, e.record_id FROM scope s CROSS JOIN table_fact_entries e ON e.table_id = s.table_id
         ${only ? "WHERE EXISTS (SELECT 1 FROM json_each(e.facts_json) fact WHERE fact.key = ? AND fact.value IN (SELECT value FROM json_each(?)))" : ""}
       ),
       ${JUDGED_SQL},
       -- Entries without a subject have nothing in common.
       topics AS MATERIALIZED (
         SELECT *, CASE subject_key WHEN '' THEN record_id ELSE 'of ' || subject_key END AS topic FROM judged
       )
       SELECT ${scope.count} AS tables, (SELECT built_version FROM table_fact_sources WHERE table_id = ?) AS version, totals.*, page.*
       FROM (
         SELECT COALESCE(SUM(in_force), 0) AS in_force_total, COUNT(DISTINCT CASE WHEN in_force THEN topic END) AS subject_total,
           COALESCE(SUM(started AND NOT in_force AND state IS NOT 'other'), 0) AS replaced_total,
           COALESCE(SUM(state IS 'other'), 0) AS pending_total, COALESCE(SUM(NOT started AND state IS NOT 'other'), 0) AS later_total,
           json_group_array(record_id) FILTER (WHERE started AND NOT in_force AND state IS NOT 'other' AND replacements ->> '$[0][3]' = 2) AS doubts,
           MIN(CASE WHEN NOT started THEN valid_from END) AS next_start, MIN(CASE WHEN valid_to > at THEN valid_to END) AS next_end
         FROM topics
       ) totals LEFT JOIN (
         SELECT * FROM (
           SELECT *, ROW_NUMBER() OVER (PARTITION BY topic ORDER BY valid_from IS NULL, valid_from DESC, entry DESC, record_id) AS nth,
             COUNT(*) OVER (PARTITION BY topic) AS same_subject
           FROM topics WHERE in_force
         ) WHERE nth = 1 ORDER BY valid_from IS NULL, valid_from DESC, entry DESC, record_id LIMIT ?
       ) page ORDER BY page.valid_from IS NULL, page.valid_from DESC, page.entry DESC, page.record_id`,
    ).bind(...scope.binds, ...(only ? [names.get(only.fieldId) ?? null, JSON.stringify(only.values)] : []), now, tableId, mapping.overview.maxSubjects)
      .all<PageRow>()).results;
    const [head] = rows;
    if (!head) return { tables: 0, answer: { body: null, layout, version: "", nextChange: null } };
    const zone = mappingOffset(mapping);
    const valueName = names.get(mapping.attributeFieldIds[0]);
    const items = rows.filter((row) => row.table_id !== null).map((row): OverviewItem => {
      const value = valueName === undefined ? undefined : (JSON.parse(row.facts_json) as Record<string, string | number | boolean>)[valueName];
      const note = openPoints(row, mapping);
      return {
        subject: row.subject,
        ...(value === undefined ? {} : { value: typeof value === "string" ? cut(value) : value }),
        ...(row.entry ? { entry: row.entry } : {}),
        ...(row.valid_from ? { validFrom: formatFactTime(row.valid_from, Boolean(row.valid_from_day), zone) } : {}),
        ...(row.same_subject > 1 ? { others: row.same_subject - 1 } : {}),
        ...(note ? { note } : {}),
        recordId: row.record_id,
      };
    });
    const doubtful = (JSON.parse(head.doubts) as string[]).sort().slice(0, DOUBTS_SHOWN);
    return {
      tables: head.tables,
      answer: {
        layout,
        version: head.version,
        nextChange: [head.next_start, head.next_end].filter((time) => time !== null).sort()[0] ?? null,
        body: layout ? {
          memoId: tableId,
          inForce: head.in_force_total,
          subjects: head.subject_total,
          items,
          subjectsNotListed: head.subject_total - items.length,
          leftOut: { replaced: head.replaced_total, pending: head.pending_total, startingLater: head.later_total },
          ...(doubtful.length ? { doubtful } : {}),
        } : null,
      },
    };
  });
  return answer;
};

/** Keeps a page for the next reader, unless the table, its mapping or the caller's access changed since it was made. Says whether it did. */
const storeOverview = async (db: DatabaseAdapter, { workspaceId, access }: Caller, tableId: string, { body, layout, version, nextChange }: Built) => (await db.prepare(
  `INSERT INTO table_fact_overviews (table_id, layout, version, next_change_at, body_json)
   SELECT s.table_id, ?, ${VERSION_SQL}, ?, ? FROM table_fact_sources s
   CROSS JOIN memos m ON m.id = s.table_id AND m.workspace_id = s.workspace_id
   JOIN memo_contents_for_read c ON c.memo_id = m.id
   WHERE s.table_id = ? AND s.workspace_id = ? AND m.is_deleted = 0 ${accessSql(access, "read")}
     AND ${body ? `s.built_layout = ? AND s.built_version = ? AND s.built_version = ${VERSION_SQL}` : "s.mapping_json ->> '$.overview' IS NOT NULL"}
   ON CONFLICT(table_id) DO UPDATE SET layout = excluded.layout, version = excluded.version,
     next_change_at = excluded.next_change_at, body_json = excluded.body_json
   RETURNING table_id`,
).bind(layout, nextChange, body && JSON.stringify(body), tableId, workspaceId, ...accessBinds(access, "read"), ...(body ? [layout, version] : [])).all()).results.length > 0;

type StoredRow = { table_id: string; title: string | null; mapping_json: string; layout: string | null; body_json: string | null };

/** Tables that have an overview switched on and that the caller can read, with the page if it is up to date. */
const listOverviews = async (db: DatabaseAdapter, { workspaceId, access }: Caller, tableId: string | null) =>
  (await db.prepare(
    `SELECT s.table_id, m.title, s.mapping_json, o.layout, o.body_json FROM table_fact_sources s
     CROSS JOIN memos m ON m.id = s.table_id AND m.workspace_id = s.workspace_id
     JOIN memo_contents_for_read c ON c.memo_id = m.id
     LEFT JOIN table_fact_overviews o ON o.table_id = s.table_id AND o.layout = s.built_layout AND o.version = s.built_version
       AND o.version = ${VERSION_SQL} AND (o.next_change_at IS NULL OR o.next_change_at > ?)
     WHERE s.workspace_id = ? AND s.mapping_json ->> '$.overview' IS NOT NULL AND m.is_deleted = 0 AND (? IS NULL OR s.table_id = ?)
       ${accessSql(access, "read")}
     ORDER BY s.table_id LIMIT ${TABLE_LIMIT}`,
  ).bind(new Date().toISOString(), workspaceId, tableId, tableId, ...accessBinds(access, "read")).all<StoredRow>()).results;

/**
 * What applies now, prepared in advance: one indexed statement for tables that have not
 * changed since. A page that is out of date is never given out. It is rebuilt first.
 */
export const getFactOverviews = async (db: DatabaseAdapter, workspaceId: string, options: { memoId?: string | null; notebookAccess?: NotebookAccess }) => {
  const caller: Caller = { workspaceId, access: options.notebookAccess };
  const overviews: FactOverview[] = [];
  const broken: { memoId: string; missingFieldIds?: string[]; reason?: string }[] = [];
  for (const row of await listOverviews(db, caller, options.memoId ?? null)) {
    let { layout } = row;
    let body: Built["body"];
    if (layout && row.body_json && layoutFollowsRules(layout, row.mapping_json)) body = JSON.parse(row.body_json) as Built["body"];
    else {
      // Without memoId, a table that was switched off or went away meanwhile does not take the answer from the others.
      const built = await buildOverview(db, caller, row.table_id).catch((error) => {
        if (error instanceof AppError && error.code === "not_found") return null;
        throw error;
      });
      // A page that cannot be kept is given out only if the table still has an overview that the caller may see.
      if (!built || !(await storeOverview(db, caller, row.table_id, built) || (await listOverviews(db, caller, row.table_id)).length)) continue;
      ({ body, layout } = built);
    }
    if (!body) {
      broken.push({ memoId: row.table_id, reason: "This memo is not a table any more." });
      continue;
    }
    const missingFieldIds = missingMappedFields(layout!);
    if (missingFieldIds.length) broken.push({ memoId: row.table_id, missingFieldIds });
    overviews.push({ ...body, title: row.title });
  }
  if (!overviews.length && !broken.length) throw noOverview(options.memoId);
  return { asOf: "now", overviews, ...(broken.length ? { brokenMappings: broken } : {}) };
};

/** Rebuilds the pages whose table changed since, or for which an entry has started or ended. Costs a few reads when there are none. */
export const refreshFactOverviews = async (db: DatabaseAdapter) => {
  const due = (await db.prepare(
    `SELECT s.table_id, s.workspace_id FROM table_fact_sources s
     CROSS JOIN memos m ON m.id = s.table_id AND m.workspace_id = s.workspace_id
     JOIN memo_contents_for_read c ON c.memo_id = m.id
     LEFT JOIN table_fact_overviews o ON o.table_id = s.table_id
     WHERE s.mapping_json ->> '$.overview' IS NOT NULL AND m.is_deleted = 0
       AND (o.version IS NOT ${VERSION_SQL} OR o.next_change_at <= ?) LIMIT ${REFRESH_LIMIT}`,
  ).bind(new Date().toISOString()).all<{ table_id: string; workspace_id: string }>()).results;
  for (const { table_id: tableId, workspace_id: workspaceId } of due) {
    const caller: Caller = { workspaceId, access: undefined };
    try {
      await storeOverview(db, caller, tableId, await buildOverview(db, caller, tableId));
    } catch (error) {
      // The table was changed, moved or deleted meanwhile. The next reader or refresh takes it up again.
      if (!(error instanceof AppError)) throw error;
    }
  }
  return { refreshed: due.length };
};

/** Runs after the answer has been sent, so nobody waits for it. */
export const refreshFactOverviewsLater = (db: DatabaseAdapter, context: Pick<ExecutionContext, "waitUntil">) =>
  context.waitUntil(refreshFactOverviews(db).catch((error) => {
    console.warn("[facts] overview refresh failed", error);
  }));
