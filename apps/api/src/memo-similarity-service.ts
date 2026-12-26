import {
  createSimilarityScorer,
  NEAR_DUPLICATE_MAX_DISTANCE,
  NEAR_DUPLICATE_MIN_SIMILARITY,
  NEAR_DUPLICATE_MIN_TOKENS,
  NEAR_DUPLICATE_MAX_TOKENS,
  NEAR_DUPLICATE_VERSION,
  nearDuplicateDistance,
  nearDuplicateFingerprint,
  nearDuplicateLengthRange,
  nearDuplicateTokens,
  type NearDuplicateLimits,
} from "@edgeever/shared/near-duplicate";
import type { TableDocument, TableRecord } from "@edgeever/shared";
import type { AuthContext } from "./api-context";
import { AppError } from "./app-error";
import { clampNumber } from "./entity-utils";
import { hasScopes } from "./request-auth";
import type { DatabaseAdapter, PreparedStatementAdapter } from "./storage-contract";
import { memoNotebookAccessSql, notebookAccessBinds, type NotebookAccess } from "./token-notebook-access";

const REFRESH_MEMO_LIMIT = 25;
const CHANGE_SCAN_LIMIT = 200;
/**
 * Best candidates whose text is compared at a time. The next group is only read
 * while nothing matched, which happens when many notes on one topic crowd the
 * closest distances. Together they bound the note bodies read per check.
 */
const VERIFY_LIMIT = 30;
const VERIFY_ROUNDS = 3;
const RESULT_LIMIT = 20;
const DEFAULT_RESULT_LIMIT = 5;
/** Ranks a 10% longer or shorter note like one with about 4 more differing SimHash bits. */
const LENGTH_WEIGHT = 40;
/** Covers NEAR_DUPLICATE_MAX_TOKENS of Latin words without reading a whole oversized note. */
const CONTENT_CHAR_LIMIT = NEAR_DUPLICATE_MAX_TOKENS * 8;

// Tables, diagrams, posters, whiteboards and infographics keep their source in
// a marker comment. Only prose is compared, so their payload is never loaded.
const IS_PROSE_SQL = `instr(c.content_markdown, '<!-- edgeever-') = 0`;
const BYTES_SQL = `length(CAST(c.content_markdown AS BLOB))`;
const FIRST_PART_SQL = `substr(c.content_markdown, 1, ${CONTENT_CHAR_LIMIT})`;
// substr also ends at a zero character, so a note that fits is returned as it is.
const PROSE_SQL = `CASE WHEN NOT ${IS_PROSE_SQL} THEN ''
  WHEN ${BYTES_SQL} <= ${CONTENT_CHAR_LIMIT} THEN c.content_markdown ELSE ${FIRST_PART_SQL} END`;
/** 1 when the note holds more than PROSE_SQL returns. */
const PROSE_CUT_SQL = `(${IS_PROSE_SQL} AND ${BYTES_SQL} > ${CONTENT_CHAR_LIMIT} AND ${BYTES_SQL} > length(CAST(${FIRST_PART_SQL} AS BLOB)))`;

export type SimilarMemo = {
  memoId: string;
  title: string | null;
  notebookId: string;
  revision: number;
  updatedAt: string;
  /** Share of the text in common, 0 to 1. */
  similarity: number;
  /** Differing SimHash bits, 0 to 64. */
  hammingDistance: number;
};

/**
 * Why a near-duplicate can still exist although none, or not every one, is listed.
 * Every caller gets the same answer, and "stop" writes nothing for any of them:
 * - unavailable: the check could not run
 * - indexing: older notes are not in the index yet
 * - more_candidates: some notes that look close were not compared, matches or not
 * - too_long: only the first part was compared, of this text or of a note that can be a copy of it
 * - too_short: this text, or a copy of it that is a little shorter, holds too little to compare
 */
export type CheckIncomplete = "unavailable" | "indexing" | "more_candidates" | "too_long" | "too_short";

export type SimilarMemoResult = {
  similarMemos: SimilarMemo[];
  /** Left out when the check covered every note the caller can read. */
  checkIncomplete?: CheckIncomplete;
};

type FingerprintState = { version: number; change_cursor: number; backfill_after: string | null };

type Compared = { tokens: Int32Array; cut: boolean };

/** `cut` says that the text was already shortened before it came here. */
const readText = (text: string, cut = false): Compared => {
  const partial = cut || text.length > CONTENT_CHAR_LIMIT;
  const tokens = nearDuplicateTokens(partial ? withoutOpenComment(text.slice(0, CONTENT_CHAR_LIMIT)) : text);
  return { tokens, cut: partial || tokens.length >= NEAR_DUPLICATE_MAX_TOKENS };
};

/**
 * Comments are not compared. One that is still open where the text was cut can close later, so
 * it is left out as well. The whole text then never holds fewer tokens than its first part.
 */
const withoutOpenComment = (part: string) => {
  for (let from = 0; ;) {
    const open = part.indexOf("<!--", from);
    const close = open < 0 ? -1 : part.indexOf("-->", open + 4);
    if (close < 0) return open < 0 ? part : part.slice(0, open);
    from = close + 3;
  }
};

export const similarityLimits = (args: { maxDistance?: unknown; minSimilarity?: unknown }): NearDuplicateLimits => {
  const number = (value: unknown, name: string, min: number, max: number, fallback: number) => {
    if (value === undefined || value === null) return fallback;
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
      throw new AppError("invalid_params", `${name} must be a number from ${min} to ${max}`, 400);
    }
    return value;
  };
  return {
    maxDistance: number(args.maxDistance, "maxDistance", 0, 32, NEAR_DUPLICATE_MAX_DISTANCE),
    minSimilarity: number(args.minSimilarity, "minSimilarity", 0.5, 1, NEAR_DUPLICATE_MIN_SIMILARITY),
  };
};

const readState = async (db: DatabaseAdapter): Promise<FingerprintState> => {
  const read = () => db.prepare(
    `SELECT version, change_cursor, backfill_after FROM memo_fingerprint_state WHERE id = 1`,
  ).first<FingerprintState>();
  const state = await read();
  if (state?.version === NEAR_DUPLICATE_VERSION) return state;
  // First run, or fingerprints from an older algorithm: walk every memo again.
  // Rows are overwritten one by one, and the text comparison keeps an outdated
  // fingerprint from ever producing a wrong match in the meantime.
  await db.prepare(
    `INSERT INTO memo_fingerprint_state (id, version, change_cursor, backfill_after)
     VALUES (1, ?, (SELECT COALESCE(MAX(id), 0) FROM mobile_sync_changes), '')
     ON CONFLICT(id) DO UPDATE SET version = excluded.version, change_cursor = excluded.change_cursor,
       backfill_after = excluded.backfill_after
     WHERE memo_fingerprint_state.version <> excluded.version`,
  ).bind(NEAR_DUPLICATE_VERSION).run();
  return (await read())!;
};

const fingerprintStatements = async (db: DatabaseAdapter, memoIds: string[]): Promise<PreparedStatementAdapter[]> => {
  if (!memoIds.length) return [];
  const rows = await db.prepare(
    `SELECT c.memo_id, c.content_hash, ${PROSE_SQL} AS prose, ${PROSE_CUT_SQL} AS cut
     FROM memo_contents c WHERE c.memo_id IN (SELECT value FROM json_each(?))`,
  ).bind(JSON.stringify(memoIds)).all<{ memo_id: string; content_hash: string; prose: string; cut: number }>();
  return rows.results.map((row) => {
    const { tokens, cut } = readText(row.prose, Boolean(row.cut));
    // A cut note is kept even when its first part is too short, so that every check knows of it.
    const fingerprint = nearDuplicateFingerprint(tokens) ?? (cut ? { high: 0, low: 0, pairs: Math.max(tokens.length - 1, 0) } : null);
    // A newer save has its own change entry, and another refresh may already have
    // handled it. Both writes therefore only apply to the text that was read.
    if (!fingerprint) {
      return db.prepare(
        `DELETE FROM memo_fingerprints WHERE memo_id = ?
           AND EXISTS (SELECT 1 FROM memo_contents c WHERE c.memo_id = memo_fingerprints.memo_id AND c.content_hash = ?)`,
      ).bind(row.memo_id, row.content_hash);
    }
    return db.prepare(
      `INSERT INTO memo_fingerprints (memo_id, workspace_id, simhash_high, simhash_low, pair_count, is_cut)
       SELECT m.id, m.workspace_id, ?, ?, ?, ? FROM memos m
       JOIN memo_contents c ON c.memo_id = m.id
       WHERE m.id = ? AND c.content_hash = ?
       ON CONFLICT(memo_id) DO UPDATE SET workspace_id = excluded.workspace_id,
         simhash_high = excluded.simhash_high, simhash_low = excluded.simhash_low, pair_count = excluded.pair_count,
         is_cut = excluded.is_cut`,
    ).bind(fingerprint.high, fingerprint.low, fingerprint.pairs, Number(cut), row.memo_id, row.content_hash);
  });
};

/**
 * Brings the fingerprints up to date in one bounded step. It follows the change
 * feed that every memo write already leaves, so saving a note needs no extra
 * work and its content hash and revision checks are untouched.
 */
export const refreshMemoFingerprints = async (
  db: DatabaseAdapter,
  options: { memoLimit?: number; backfill?: boolean } = {},
): Promise<{ complete: boolean }> => {
  const memoLimit = clampNumber(options.memoLimit ?? REFRESH_MEMO_LIMIT, 1, 100);
  const state = await readState(db);

  const changes = await db.prepare(
    `SELECT id, entity_type, entity_id FROM mobile_sync_changes WHERE id > ? ORDER BY id LIMIT ?`,
  ).bind(state.change_cursor, CHANGE_SCAN_LIMIT).all<{ id: number; entity_type: string; entity_id: string }>();
  const changed = new Set<string>();
  let cursor = state.change_cursor;
  let changesComplete = changes.results.length < CHANGE_SCAN_LIMIT;
  for (const change of changes.results) {
    if (change.entity_type === "memo") {
      if (!changed.has(change.entity_id) && changed.size === memoLimit) {
        changesComplete = false;
        break;
      }
      changed.add(change.entity_id);
    }
    cursor = change.id;
  }
  const statements = await fingerprintStatements(db, [...changed]);
  if (cursor !== state.change_cursor) {
    statements.push(db.prepare(
      `UPDATE memo_fingerprint_state SET change_cursor = MAX(change_cursor, ?) WHERE id = 1 AND version = ?`,
    ).bind(cursor, NEAR_DUPLICATE_VERSION));
  }

  let backfillComplete = state.backfill_after === null;
  if (!backfillComplete && options.backfill !== false && changesComplete) {
    const rows = await db.prepare(`SELECT id FROM memos WHERE id > ? ORDER BY id LIMIT ?`)
      .bind(state.backfill_after, memoLimit).all<{ id: string }>();
    const ids = rows.results.map((row) => row.id);
    backfillComplete = ids.length < memoLimit;
    statements.push(
      ...await fingerprintStatements(db, ids.filter((id) => !changed.has(id))),
      db.prepare(
        `UPDATE memo_fingerprint_state SET backfill_after = ? WHERE id = 1 AND version = ? AND backfill_after = ?`,
      ).bind(backfillComplete ? null : ids.at(-1)!, NEAR_DUPLICATE_VERSION, state.backfill_after),
    );
  }

  if (statements.length) await db.batch(statements);
  return { complete: changesComplete && backfillComplete };
};

type SimilarMemoOptions = {
  workspaceId: string;
  contentMarkdown: string;
  notebookAccess?: NotebookAccess;
  notebookId?: string | null;
  excludeMemoId?: string | null;
  limits?: NearDuplicateLimits;
  limit?: number;
};

/** Never throws: a check that failed says so in the result, like any other that is incomplete. */
export const findSimilarMemos = async (db: DatabaseAdapter, options: SimilarMemoOptions): Promise<SimilarMemoResult> => {
  try {
    return await compareWithMemos(db, options);
  } catch (error) {
    console.warn("[similarity] near-duplicate check failed", error);
    return { similarMemos: [], checkIncomplete: "unavailable" };
  }
};

const compareWithMemos = async (db: DatabaseAdapter, options: SimilarMemoOptions): Promise<SimilarMemoResult> => {
  const limits = options.limits ?? similarityLimits({});
  const limit = clampNumber(options.limit ?? DEFAULT_RESULT_LIMIT, 1, RESULT_LIMIT);
  const { tokens, cut } = readText(options.contentMarkdown);
  const fingerprint = nearDuplicateFingerprint(tokens);
  if (!fingerprint) return { similarMemos: [], checkIncomplete: cut ? "too_long" : "too_short" };

  const { complete } = await refreshMemoFingerprints(db);
  const range = nearDuplicateLengthRange(fingerprint.pairs, limits.minSimilarity);
  // Also the cut notes whose first part is shorter: the whole note can still have the right length.
  const columns = "memo_id, simhash_high AS high, simhash_low AS low, pair_count AS pairs, is_cut AS cut";
  const rows = await db.prepare(
    `SELECT ${columns} FROM memo_fingerprints WHERE workspace_id = ? AND pair_count BETWEEN ? AND ?
     UNION ALL SELECT ${columns} FROM memo_fingerprints WHERE workspace_id = ? AND is_cut = 1 AND pair_count < ?`,
  ).bind(options.workspaceId, range.min, range.max, options.workspaceId, range.min)
    .all<{ memo_id: string; high: number; low: number; pairs: number; cut: number }>();
  const distances = new Map<string, number>();
  let ranked: { id: string; rank: number }[] = [];
  for (const row of rows.results) {
    if (row.memo_id === options.excludeMemoId || row.pairs < range.min) continue;
    const distance = nearDuplicateDistance(fingerprint, row);
    if (distance > limits.maxDistance) continue;
    distances.set(row.memo_id, distance);
    // Notes on one topic can crowd the closest distances. A copy also keeps
    // about the same length, which separates it from them.
    ranked.push({ id: row.memo_id, rank: distance + LENGTH_WEIGHT * Math.abs(Math.log(row.pairs / fingerprint.pairs)) });
  }
  // Both the choice of candidates and the read of their text apply the same rule.
  const access = options.notebookAccess;
  const inScope = `m.workspace_id = ? AND m.is_deleted = 0 AND (? IS NULL OR m.notebook_id = ?)
    ${access?.restricted ? `AND ${memoNotebookAccessSql("m.notebook_id", access, "read")}` : ""}`;
  const scopeBinds = [
    options.workspaceId, options.notebookId ?? null, options.notebookId ?? null,
    ...(access?.restricted ? notebookAccessBinds(access, "read") : []),
  ];
  const idsInScope = async (ids: string[]) => {
    const allowed = await db.prepare(`SELECT m.id FROM memos m WHERE m.id IN (SELECT value FROM json_each(?)) AND ${inScope}`)
      .bind(JSON.stringify(ids), ...scopeBinds).all<{ id: string }>();
    return new Set(allowed.results.map((row) => row.id));
  };
  if (ranked.length > VERIFY_LIMIT) {
    // Maybe more than will be compared. Notes that could not be returned anyway must
    // not take up those places, nor count as left out.
    const allowed = await idsInScope(ranked.map(({ id }) => id));
    ranked = ranked.filter(({ id }) => allowed.has(id));
  }

  ranked.sort((left, right) => left.rank - right.rank);
  const score = createSimilarityScorer(tokens);
  let matches: SimilarMemo[] = [];
  let compared = 0;
  for (let round = 0; round < VERIFY_ROUNDS && !matches.length; round++) {
    const group = ranked.slice(round * VERIFY_LIMIT, (round + 1) * VERIFY_LIMIT).map(({ id }) => id);
    if (!group.length) break;
    compared += group.length;
    const candidates = await db.prepare(
      `SELECT m.id, m.title, m.notebook_id, m.updated_at, c.revision, ${PROSE_SQL} AS prose, ${PROSE_CUT_SQL} AS cut
       FROM memos m JOIN memo_contents c ON c.memo_id = m.id
       WHERE m.id IN (SELECT value FROM json_each(?)) AND ${inScope}`,
    ).bind(JSON.stringify(group), ...scopeBinds).all<{ id: string; title: string | null; notebook_id: string; updated_at: string; revision: number; prose: string; cut: number }>();
    matches = candidates.results
      .map((row) => ({
        memoId: row.id,
        title: row.title,
        notebookId: row.notebook_id,
        revision: row.revision,
        updatedAt: row.updated_at,
        similarity: score(readText(row.prose, Boolean(row.cut)).tokens),
        hammingDistance: distances.get(row.id)!,
      }))
      .filter((memo) => memo.similarity >= limits.minSimilarity);
  }
  const similarMemos = matches
    .sort((left, right) => right.similarity - left.similarity || left.hammingDistance - right.hammingDistance)
    .slice(0, limit)
    .map((memo) => ({ ...memo, similarity: roundDown(memo.similarity) }));
  const cutIds = rows.results.filter((row) => row.cut && row.memo_id !== options.excludeMemoId).map((row) => row.memo_id);
  const partly = cut || (cutIds.length > 0 && (await idsInScope(cutIds)).size > 0);
  const checkIncomplete: CheckIncomplete | undefined =
    !complete ? "indexing"
    : compared < ranked.length ? "more_candidates"
    : partly ? "too_long"
    : range.min < NEAR_DUPLICATE_MIN_TOKENS - 1 ? "too_short"
    : undefined;
  return { similarMemos, ...(checkIncomplete ? { checkIncomplete } : {}) };
};

/** Never shows 1 for a text that is not identical after normalization. */
const roundDown = (similarity: number) => Math.floor(similarity * 1000) / 1000;

export type SimilarTableRecord = {
  recordId: string;
  similarity: number;
  hammingDistance: number;
  /** First compared cell, shortened, so a caller can name the record. */
  label: string;
};

/**
 * Compares planned cells with the existing records of one table. Advisory and
 * read-only: record writes neither call it nor wait for it.
 */
export const findSimilarTableRecords = (
  document: TableDocument,
  cells: Record<string, unknown>,
  options: { fieldIds?: string[]; excludeRecordId?: string | null; limits?: NearDuplicateLimits; limit?: number } = {},
): { similarRecords: SimilarTableRecord[]; compared: boolean; comparedFieldIds: string[]; checkIncomplete?: CheckIncomplete } => {
  const limits = options.limits ?? similarityLimits({});
  const byId = new Map(document.fields.map((field) => [field.id, field]));
  const requested = options.fieldIds ?? Object.keys(cells);
  for (const id of [...requested, ...Object.keys(cells)]) {
    if (!byId.has(id)) throw new AppError("invalid_params", `Unknown table field: ${id}`, 400);
  }
  const fieldIds = requested.filter((id) => typeof cells[id] === "string" && byId.get(id)!.type === "text");
  const textOf = (record: Record<string, unknown>) =>
    fieldIds.map((id) => (typeof record[id] === "string" ? record[id] : "")).join("\n");
  const { tokens, cut } = readText(textOf(cells));
  const fingerprint = nearDuplicateFingerprint(tokens);
  if (!fingerprint) return { similarRecords: [], compared: false, comparedFieldIds: fieldIds, checkIncomplete: cut ? "too_long" : "too_short" };

  const range = nearDuplicateLengthRange(fingerprint.pairs, limits.minSimilarity);
  let checkIncomplete: CheckIncomplete | undefined = cut ? "too_long" : undefined;
  const score = createSimilarityScorer(tokens);
  const matches: SimilarTableRecord[] = [];
  for (const record of document.records as TableRecord[]) {
    if (record.id === options.excludeRecordId) continue;
    const { tokens: other, cut: otherCut } = readText(textOf(record.cells));
    const pairs = other.length - 1;
    if (pairs > range.max) continue;
    if (otherCut) checkIncomplete = "too_long";
    if (pairs < range.min) continue;
    if (other.length < NEAR_DUPLICATE_MIN_TOKENS) {
      checkIncomplete ??= "too_short";
      continue;
    }
    const similarity = score(other);
    if (similarity < limits.minSimilarity) continue;
    const hammingDistance = nearDuplicateDistance(fingerprint, nearDuplicateFingerprint(other)!);
    if (hammingDistance > limits.maxDistance) continue;
    const label = fieldIds.map((id) => record.cells[id]).find((value) => typeof value === "string" && value.trim());
    matches.push({
      recordId: record.id, similarity, hammingDistance, label: Array.from(String(label ?? "").trim()).slice(0, 80).join(""),
    });
  }
  return {
    similarRecords: matches
      .sort((left, right) => right.similarity - left.similarity || left.hammingDistance - right.hammingDistance)
      .slice(0, clampNumber(options.limit ?? DEFAULT_RESULT_LIMIT, 1, RESULT_LIMIT))
      .map((match) => ({ ...match, similarity: roundDown(match.similarity) })),
    compared: true,
    comparedFieldIds: fieldIds,
    ...(checkIncomplete ? { checkIncomplete } : {}),
  };
};

export type OnSimilar = "report" | "stop" | "ignore";
export type FoundSimilarMemos = { similarMemos?: SimilarMemo[]; checkIncomplete?: CheckIncomplete };
export type SimilarityCheck = { stop: boolean; found: FoundSimilarMemos };
export type ImportSimilarityCheck = (contentMarkdown: string) => Promise<SimilarityCheck>;

export const parseOnSimilar = (value: unknown, fallback: OnSimilar): OnSimilar => {
  if (value === undefined || value === null) return fallback;
  if (value !== "report" && value !== "stop" && value !== "ignore") {
    throw new AppError("invalid_params", 'onSimilar must be "report", "stop" or "ignore"', 400);
  }
  return value;
};

/**
 * Check run while creating a memo. `found` is empty when every readable note was
 * compared and none is close, so those responses stay exactly as they were.
 *
 * With "stop", anything else stops the write. That includes every checkIncomplete:
 * a check that did not cover everything did not show that there is no duplicate.
 */
export const checkBeforeCreate = async (
  db: DatabaseAdapter,
  auth: AuthContext,
  onSimilar: OnSimilar,
  contentMarkdown: string,
  notebookAccess: NotebookAccess,
): Promise<SimilarityCheck> => {
  if (onSimilar === "ignore") return { stop: false, found: {} };
  // The result names other memos, so a write-only token must not receive it.
  const readable = hasScopes(auth, ["read:memos"]);
  if (!readable && onSimilar === "stop") throw new AppError("forbidden", "Missing required scope: read:memos", 403);
  const { similarMemos, checkIncomplete }: SimilarMemoResult = readable
    ? await findSimilarMemos(db, { workspaceId: auth.workspaceId, contentMarkdown, notebookAccess })
    : { similarMemos: [], checkIncomplete: "unavailable" };
  return {
    stop: onSimilar === "stop" && (similarMemos.length > 0 || checkIncomplete !== undefined),
    found: { ...(similarMemos.length ? { similarMemos } : {}), ...(checkIncomplete ? { checkIncomplete } : {}) },
  };
};

/** Imports can hold thousands of notes, so the check only runs when asked for. */
export const importSimilarityCheck = (
  db: DatabaseAdapter,
  auth: AuthContext,
  value: unknown,
  notebookAccess: NotebookAccess,
): ImportSimilarityCheck | undefined => {
  const onSimilar = parseOnSimilar(value, "ignore");
  return onSimilar === "ignore" ? undefined : (contentMarkdown) => checkBeforeCreate(db, auth, onSimilar, contentMarkdown, notebookAccess);
};
