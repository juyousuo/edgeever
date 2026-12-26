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
const PROSE_SQL = `CASE WHEN instr(c.content_markdown, '<!-- edgeever-') > 0 THEN ''
  ELSE substr(c.content_markdown, 1, ${CONTENT_CHAR_LIMIT}) END`;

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

export type SimilarMemoResult = {
  similarMemos: SimilarMemo[];
  /** false when the text is too short to be compared. */
  compared: boolean;
  /** false while existing notes are still being indexed, so a match can be missing. */
  indexComplete: boolean;
};

type FingerprintState = { version: number; change_cursor: number; backfill_after: string | null };

const tokensOf = (text: string) => nearDuplicateTokens(text.slice(0, CONTENT_CHAR_LIMIT));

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
    `SELECT c.memo_id, c.content_hash, ${PROSE_SQL} AS prose
     FROM memo_contents c WHERE c.memo_id IN (SELECT value FROM json_each(?))`,
  ).bind(JSON.stringify(memoIds)).all<{ memo_id: string; content_hash: string; prose: string }>();
  return rows.results.map((row) => {
    const fingerprint = nearDuplicateFingerprint(tokensOf(row.prose));
    if (!fingerprint) return db.prepare(`DELETE FROM memo_fingerprints WHERE memo_id = ?`).bind(row.memo_id);
    // A newer save has its own change entry. Skip the write if one landed since
    // the read, or this older fingerprint could stay behind.
    return db.prepare(
      `INSERT INTO memo_fingerprints (memo_id, workspace_id, simhash_high, simhash_low, pair_count)
       SELECT m.id, m.workspace_id, ?, ?, ? FROM memos m
       JOIN memo_contents c ON c.memo_id = m.id
       WHERE m.id = ? AND c.content_hash = ?
       ON CONFLICT(memo_id) DO UPDATE SET workspace_id = excluded.workspace_id,
         simhash_high = excluded.simhash_high, simhash_low = excluded.simhash_low, pair_count = excluded.pair_count`,
    ).bind(fingerprint.high, fingerprint.low, fingerprint.pairs, row.memo_id, row.content_hash);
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

export const findSimilarMemos = async (
  db: DatabaseAdapter,
  options: {
    workspaceId: string;
    contentMarkdown: string;
    notebookAccess?: NotebookAccess;
    notebookId?: string | null;
    excludeMemoId?: string | null;
    limits?: NearDuplicateLimits;
    limit?: number;
  },
): Promise<SimilarMemoResult> => {
  const limits = options.limits ?? similarityLimits({});
  const limit = clampNumber(options.limit ?? DEFAULT_RESULT_LIMIT, 1, RESULT_LIMIT);
  const tokens = tokensOf(options.contentMarkdown);
  const fingerprint = nearDuplicateFingerprint(tokens);
  if (!fingerprint) return { similarMemos: [], compared: false, indexComplete: true };

  const { complete } = await refreshMemoFingerprints(db);
  const range = nearDuplicateLengthRange(fingerprint.pairs, limits.minSimilarity);
  const rows = await db.prepare(
    `SELECT memo_id, simhash_high AS high, simhash_low AS low, pair_count AS pairs FROM memo_fingerprints
     WHERE workspace_id = ? AND pair_count BETWEEN ? AND ?`,
  ).bind(options.workspaceId, range.min, range.max).all<{ memo_id: string; high: number; low: number; pairs: number }>();
  const distances = new Map<string, number>();
  const ranked: { id: string; rank: number }[] = [];
  for (const row of rows.results) {
    if (row.memo_id === options.excludeMemoId) continue;
    const distance = nearDuplicateDistance(fingerprint, row);
    if (distance > limits.maxDistance) continue;
    distances.set(row.memo_id, distance);
    // Notes on one topic can crowd the closest distances. A copy also keeps
    // about the same length, which separates it from them.
    ranked.push({ id: row.memo_id, rank: distance + LENGTH_WEIGHT * Math.abs(Math.log(row.pairs / fingerprint.pairs)) });
  }
  if (!ranked.length) return { similarMemos: [], compared: true, indexComplete: complete };

  ranked.sort((left, right) => left.rank - right.rank);
  const access = options.notebookAccess;
  const score = createSimilarityScorer(tokens);
  let matches: SimilarMemo[] = [];
  for (let round = 0; round < VERIFY_ROUNDS && !matches.length; round++) {
    const group = ranked.slice(round * VERIFY_LIMIT, (round + 1) * VERIFY_LIMIT).map(({ id }) => id);
    if (!group.length) break;
    const candidates = await db.prepare(
      `SELECT m.id, m.title, m.notebook_id, m.updated_at, c.revision, ${PROSE_SQL} AS prose
       FROM memos m JOIN memo_contents c ON c.memo_id = m.id
       WHERE m.id IN (SELECT value FROM json_each(?)) AND m.workspace_id = ? AND m.is_deleted = 0
         AND (? IS NULL OR m.notebook_id = ?)
         ${access?.restricted ? `AND ${memoNotebookAccessSql("m.notebook_id", access, "read")}` : ""}`,
    ).bind(
      JSON.stringify(group), options.workspaceId, options.notebookId ?? null, options.notebookId ?? null,
      ...(access?.restricted ? notebookAccessBinds(access, "read") : []),
    ).all<{ id: string; title: string | null; notebook_id: string; updated_at: string; revision: number; prose: string }>();
    matches = candidates.results
      .map((row) => ({
        memoId: row.id,
        title: row.title,
        notebookId: row.notebook_id,
        revision: row.revision,
        updatedAt: row.updated_at,
        similarity: score(tokensOf(row.prose)),
        hammingDistance: distances.get(row.id)!,
      }))
      .filter((memo) => memo.similarity >= limits.minSimilarity);
  }
  const similarMemos = matches
    .sort((left, right) => right.similarity - left.similarity || left.hammingDistance - right.hammingDistance)
    .slice(0, limit)
    .map((memo) => ({ ...memo, similarity: roundDown(memo.similarity) }));
  return { similarMemos, compared: true, indexComplete: complete };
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
): { similarRecords: SimilarTableRecord[]; compared: boolean; comparedFieldIds: string[] } => {
  const limits = options.limits ?? similarityLimits({});
  const byId = new Map(document.fields.map((field) => [field.id, field]));
  const requested = options.fieldIds ?? Object.keys(cells);
  for (const id of [...requested, ...Object.keys(cells)]) {
    if (!byId.has(id)) throw new AppError("invalid_params", `Unknown table field: ${id}`, 400);
  }
  const fieldIds = requested.filter((id) => typeof cells[id] === "string" && byId.get(id)!.type === "text");
  const textOf = (record: Record<string, unknown>) =>
    fieldIds.map((id) => (typeof record[id] === "string" ? record[id] : "")).join("\n");
  const tokens = tokensOf(textOf(cells));
  const fingerprint = nearDuplicateFingerprint(tokens);
  if (!fingerprint) return { similarRecords: [], compared: false, comparedFieldIds: fieldIds };

  const range = nearDuplicateLengthRange(fingerprint.pairs, limits.minSimilarity);
  const score = createSimilarityScorer(tokens);
  const matches: SimilarTableRecord[] = [];
  for (const record of document.records as TableRecord[]) {
    if (record.id === options.excludeRecordId) continue;
    const other = tokensOf(textOf(record.cells));
    const pairs = other.length - 1;
    if (other.length < NEAR_DUPLICATE_MIN_TOKENS || pairs < range.min || pairs > range.max) continue;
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
  };
};

export type OnSimilar = "report" | "stop" | "ignore";
export type FoundSimilarMemos = { similarMemos?: SimilarMemo[]; similarityIndexComplete?: false };
export type ImportSimilarityCheck = (contentMarkdown: string) => Promise<{ stop: boolean; found: FoundSimilarMemos }>;

export const parseOnSimilar = (value: unknown, fallback: OnSimilar): OnSimilar => {
  if (value === undefined || value === null) return fallback;
  if (value !== "report" && value !== "stop" && value !== "ignore") {
    throw new AppError("invalid_params", 'onSimilar must be "report", "stop" or "ignore"', 400);
  }
  return value;
};

/**
 * Check run while creating a memo. Returns an empty object when there is nothing
 * to say, so responses without a match stay exactly as they were.
 */
export const reportSimilarMemos = async (
  db: DatabaseAdapter,
  auth: AuthContext,
  onSimilar: OnSimilar,
  contentMarkdown: string,
  notebookAccess: NotebookAccess,
): Promise<FoundSimilarMemos> => {
  if (onSimilar === "ignore") return {};
  // The result names other memos, so a write-only token must not receive it.
  if (!hasScopes(auth, ["read:memos"])) {
    if (onSimilar === "report") return {};
    throw new AppError("forbidden", "Missing required scope: read:memos", 403);
  }
  try {
    const result = await findSimilarMemos(db, { workspaceId: auth.workspaceId, contentMarkdown, notebookAccess });
    return {
      ...(result.similarMemos.length ? { similarMemos: result.similarMemos } : {}),
      ...(onSimilar === "stop" && !result.indexComplete ? { similarityIndexComplete: false as const } : {}),
    };
  } catch (error) {
    // Saving the note matters more than the hint. Only a caller that asked to
    // stop on a match needs to know that the check could not run.
    console.warn("[similarity] near-duplicate check failed", error);
    if (onSimilar === "report") return {};
    throw new AppError(
      "similarity_check_unavailable",
      "The near-duplicate check could not run and nothing was created. Try again, or pass onSimilar=ignore to skip it.",
      503,
    );
  }
};

/** Imports can hold thousands of notes, so the check only runs when asked for. */
export const importSimilarityCheck = (
  db: DatabaseAdapter,
  auth: AuthContext,
  value: unknown,
  notebookAccess: NotebookAccess,
): ImportSimilarityCheck | undefined => {
  const onSimilar = parseOnSimilar(value, "ignore");
  if (onSimilar === "ignore") return undefined;
  return async (contentMarkdown) => {
    const found = await reportSimilarMemos(db, auth, onSimilar, contentMarkdown, notebookAccess);
    return { stop: onSimilar === "stop" && Boolean(found.similarMemos), found };
  };
};
