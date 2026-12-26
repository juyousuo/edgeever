import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { globSync, readFileSync } from "node:fs";
import { createRandom, editWords, reformatNote, renderNote, syntheticWords } from "../../../tests/fixtures/synthetic-notes.mjs";
import { callMcpTool } from "./index.ts";
import { nearDuplicateFingerprint, nearDuplicateTokens } from "@edgeever/shared/near-duplicate";
import { findSimilarTableRecords, refreshMemoFingerprints } from "./memo-similarity-service.ts";

const migrations = globSync("migrations/*.sql").sort();

class Statement {
  constructor(owner, sql, bindings = []) { Object.assign(this, { owner, sql, bindings }); }
  bind(...bindings) { return new Statement(this.owner, this.sql, bindings); }
  async all() { this.owner.log.push(this.sql); return { results: this.owner.db.query(this.sql).all(...this.bindings), success: true, meta: {} }; }
  async first(column) {
    this.owner.log.push(this.sql);
    const row = this.owner.db.query(this.sql).get(...this.bindings) ?? null;
    return column === undefined ? row : row?.[column] ?? null;
  }
  async run() { this.owner.log.push(this.sql); this.owner.db.query(this.sql).run(...this.bindings); return { results: [], success: true, meta: {} }; }
}

const fixture = ({ before, ...authOptions } = {}) => {
  const sqlite = new Database(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (const migration of migrations) {
    if (migration.endsWith("0121_memo_fingerprints.sql")) before?.(sqlite);
    sqlite.exec(readFileSync(migration, "utf8"));
  }
  const now = new Date().toISOString();
  sqlite.query("INSERT OR IGNORE INTO workspaces (id, name, is_personal) VALUES ('ws_a', 'A', 1), ('ws_b', 'B', 1)").run();
  for (const [id, workspace] of [["nb_a", "ws_a"], ["nb_other", "ws_a"], ["nb_b", "ws_b"]]) {
    sqlite.query("INSERT OR IGNORE INTO notebooks (id, workspace_id, name, sort_order, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)")
      .run(id, workspace, id, now, now);
  }
  const owner = { db: sqlite, log: [] };
  const db = {
    prepare: (sql) => new Statement(owner, sql),
    batch: async (statements) => sqlite.transaction(() => statements.map((s) => {
      owner.log.push(s.sql);
      sqlite.query(s.sql).run(...s.bindings);
      return { results: [], success: true, meta: {} };
    }))(),
  };
  const caller = (options = {}) => {
    const auth = {
      kind: "agent", actorType: "agent", actorId: "tok", username: "agent", displayName: null,
      scopes: ["read:memos", "write:memos"], workspaceId: "ws_a", role: "member", notebookAccess: null, ...options,
    };
    const context = { env: { storage: { db, resources: {} } }, get: (key) => (key === "auth" ? auth : undefined) };
    return (tool, args = {}) => callMcpTool(context, auth, tool, args);
  };
  return { sqlite, db, log: owner.log, caller, call: caller(authOptions) };
};

const random = createRandom(97);
const words = syntheticWords(260, random);
const original = renderNote(words, random);
const edited = reformatNote(renderNote(editWords(words, 0.05, random, "replace"), random));
const unrelated = () => renderNote(syntheticWords(260, random), random);
const create = (call, contentMarkdown, extra = {}) => call("create_memo", { notebookId: "nb_a", title: "Note", contentMarkdown, ...extra });
const indexed = (sqlite) => sqlite.query("SELECT memo_id FROM memo_fingerprints WHERE workspace_id = 'ws_a'").all().map((row) => row.memo_id);
const count = (sqlite) => sqlite.query("SELECT COUNT(*) AS n FROM memos WHERE workspace_id = 'ws_a'").get().n;

describe("near-duplicate check on memo writes", () => {
  test("reports an edited and reformatted copy, and still creates the memo", async () => {
    const { call, sqlite } = fixture();
    const first = await create(call, original, { title: "Original" });
    expect(Object.keys(first)).toEqual(["memo"]);
    expect(Object.keys(await create(call, unrelated()))).toEqual(["memo"]);

    const copy = await create(call, edited);
    expect(copy.memo.revision).toBe(0);
    expect(copy.similarMemos).toEqual([{
      memoId: first.memo.id, title: "Original", notebookId: "nb_a", revision: 0, updatedAt: first.memo.updatedAt,
      similarity: expect.any(Number), hammingDistance: expect.any(Number),
    }]);
    expect(copy.similarMemos[0].similarity).toBeGreaterThanOrEqual(0.8);
    expect(copy.similarMemos[0].similarity).toBeLessThan(1);
    expect(count(sqlite)).toBe(3);
  });

  test("stop creates nothing when a copy exists and creates normally otherwise", async () => {
    const { call, sqlite } = fixture();
    const first = await create(call, original);
    const stopped = await create(call, edited, { onSimilar: "stop" });
    expect(stopped).toMatchObject({ created: false, similarMemos: [{ memoId: first.memo.id }] });
    expect(stopped.memo).toBeUndefined();
    expect(count(sqlite)).toBe(1);

    expect((await create(call, unrelated(), { onSimilar: "stop" })).memo.id).toStartWith("memo_");
    expect(Object.keys(await create(call, edited, { onSimilar: "ignore" }))).toEqual(["memo"]);
    await expect(create(call, edited, { onSimilar: "merge" })).rejects.toMatchObject({ code: "invalid_params" });
  });

  test("keeps content hashes, revisions and the revision check as they were", async () => {
    const { call } = fixture();
    const plain = fixture();
    const [checked, unchecked] = [
      await create(call, original),
      await create(plain.call, original, { onSimilar: "ignore" }),
    ];
    expect(checked.memo.contentHash).toBe(unchecked.memo.contentHash);
    await call("find_similar_memos", { contentMarkdown: edited });
    const read = (await call("get_memo", { memoId: checked.memo.id })).memo;
    expect(read).toMatchObject({ revision: 0, contentHash: checked.memo.contentHash, updatedAt: checked.memo.updatedAt });

    const updated = await call("update_memo", { memoId: read.id, expectedRevision: 0, contentMarkdown: `${original}\n補充一行` });
    expect(updated.memo.revision).toBe(1);
    await expect(call("update_memo", { memoId: read.id, expectedRevision: 0, contentMarkdown: "x" })).rejects.toThrow(/updated elsewhere/);
  });

  test("adds no statement to the memo write itself", async () => {
    const { call, log } = fixture();
    await create(call, original, { onSimilar: "ignore" });
    expect(log.filter((sql) => sql.includes("fingerprint"))).toEqual([]);
  });

  test("a failing check never blocks a normal save; stop reports it and writes nothing", async () => {
    const { call, sqlite } = fixture();
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    sqlite.exec("DROP TABLE memo_fingerprints");
    expect(await create(call, original)).toMatchObject({ memo: { revision: 0 }, checkIncomplete: "unavailable" });
    expect(await create(call, edited, { onSimilar: "stop" })).toEqual({ created: false, checkIncomplete: "unavailable" });
    expect(count(sqlite)).toBe(1);
    const items = [{ externalId: "one", title: "One", contentMarkdown: edited }];
    expect(await call("import_memos", { source: "inbox", notebookId: "nb_a", items, onSimilar: "stop" }))
      .toMatchObject({ created: 0, needsReview: 1, results: [{ status: "needs_review", checkIncomplete: "unavailable" }] });
    expect(count(sqlite)).toBe(1);
    warn.mockRestore();
  });
});

describe("near-duplicate lookup", () => {
  test("follows edits, trash, restore and permanent deletion", async () => {
    const { call, sqlite } = fixture();
    const { memo } = await create(call, unrelated());
    const find = async (contentMarkdown) => (await call("find_similar_memos", { contentMarkdown })).similarMemos.map((item) => item.memoId);
    expect(await find(edited)).toEqual([]);
    await call("update_memo", { memoId: memo.id, contentMarkdown: original });
    expect(await find(edited)).toEqual([memo.id]);
    await call("trash_memos", { memoIds: [memo.id] });
    expect(await find(edited)).toEqual([]);
    await call("restore_memos", { memoIds: [memo.id] });
    expect(await find(edited)).toEqual([memo.id]);
    expect(indexed(sqlite)).toEqual([memo.id]);
    sqlite.query("DELETE FROM memos WHERE id = ?").run(memo.id);
    expect(indexed(sqlite)).toEqual([]);
  });

  test("compares an existing memo with the others and honours the limits", async () => {
    const { call } = fixture();
    const first = await create(call, original);
    const second = await create(call, edited, { notebookId: "nb_other" });
    const lookup = (args) => call("find_similar_memos", { memoId: first.memo.id, ...args });
    expect(await lookup({})).toMatchObject({ similarMemos: [{ memoId: second.memo.id }] });
    expect((await lookup({ notebookId: "nb_a" })).similarMemos).toEqual([]);
    expect((await lookup({ minSimilarity: 1 })).similarMemos).toEqual([]);
    expect((await lookup({ maxDistance: 0 })).similarMemos).toEqual([]);
    await expect(lookup({ minSimilarity: 0 })).rejects.toMatchObject({ code: "invalid_params" });
    await expect(lookup({ contentMarkdown: "both" })).rejects.toMatchObject({ code: "invalid_params" });
    expect(await lookup({})).not.toHaveProperty("checkIncomplete");
    // Too little text to compare is not the same as no duplicate, so stop holds it back too.
    expect(await call("find_similar_memos", { contentMarkdown: "好，收到" })).toEqual({ similarMemos: [], checkIncomplete: "too_short" });
    expect(await create(call, "好，收到", { onSimilar: "stop" })).toEqual({ created: false, checkIncomplete: "too_short" });
    expect(await create(call, "好，收到")).toMatchObject({ memo: { revision: 0 }, checkIncomplete: "too_short" });
  });

  test("never names memos the caller cannot read", async () => {
    const { caller } = fixture();
    const owner = caller();
    const hidden = await create(owner, original, { notebookId: "nb_other" });
    const restricted = caller({ notebookAccess: [{ notebookId: "nb_a" }], notebookAccessLevel: "write" });
    expect(Object.keys(await create(restricted, edited))).toEqual(["memo"]);
    expect((await restricted("find_similar_memos", { contentMarkdown: original })).similarMemos.map((item) => item.memoId)).not.toContain(hidden.memo.id);

    const writeOnly = caller({ scopes: ["write:memos"] });
    expect(Object.keys(await create(writeOnly, edited)).sort()).toEqual(["checkIncomplete", "memo"]);
    await expect(create(writeOnly, edited, { onSimilar: "stop" })).rejects.toMatchObject({ code: "forbidden" });
    await expect(writeOnly("find_similar_memos", { contentMarkdown: original })).rejects.toMatchObject({ code: "forbidden" });

    const otherWorkspace = caller({ workspaceId: "ws_b" });
    expect((await otherWorkspace("find_similar_memos", { contentMarkdown: original })).similarMemos).toEqual([]);
  });

  test("leaves tables and other structured notes out", async () => {
    const { call, sqlite } = fixture();
    await call("create_table_memo", { notebookId: "nb_a", title: "Table", fields: [{ name: "Name", type: "text" }] });
    const { memo } = await create(call, original);
    await call("find_similar_memos", { contentMarkdown: original });
    expect(indexed(sqlite)).toEqual([memo.id]);
  });

  test("indexes notes that existed before the upgrade, in bounded steps", async () => {
    const notes = Array.from({ length: 60 }, unrelated);
    notes[59] = original;
    const { call, db, sqlite } = fixture({
      before: (sqlite) => {
        sqlite.query("INSERT OR IGNORE INTO workspaces (id, name, is_personal) VALUES ('ws_a', 'A', 1)").run();
        sqlite.query("INSERT INTO notebooks (id, workspace_id, name, sort_order, created_at, updated_at) VALUES ('nb_a', 'ws_a', 'A', 0, '', '')").run();
        notes.forEach((markdown, index) => {
          const id = `memo_old_${String(index).padStart(2, "0")}`;
          sqlite.query("INSERT INTO memos (id, workspace_id, notebook_id, title, excerpt, tags_json, created_at, updated_at) VALUES (?, 'ws_a', 'nb_a', 'Old', '', '[]', '', '')").run(id);
          sqlite.query("INSERT INTO memo_contents (memo_id, content_json, content_markdown, content_text, content_hash, revision, created_at, updated_at) VALUES (?, '{}', ?, '', ?, 0, '', '')").run(id, markdown, id);
        });
      },
    });
    const early = await call("find_similar_memos", { contentMarkdown: edited });
    expect(early).toEqual({ similarMemos: [], checkIncomplete: "indexing" });
    // An unfinished index cannot rule a copy out, so a caller that asked to stop is stopped.
    const before = count(sqlite);
    expect(await create(call, edited, { onSimilar: "stop" })).toEqual({ created: false, checkIncomplete: "indexing" });
    expect(count(sqlite)).toBe(before);
    let steps = 0;
    while (!(await refreshMemoFingerprints(db)).complete) steps++;
    expect(steps).toBeLessThan(10);
    expect(await call("find_similar_memos", { contentMarkdown: edited })).toMatchObject({ similarMemos: [{ memoId: "memo_old_59" }] });

    // A new algorithm version walks everything again without emptying the index first.
    sqlite.query("UPDATE memo_fingerprint_state SET version = 0").run();
    sqlite.query("UPDATE memo_fingerprints SET simhash_high = 0, simhash_low = 0").run();
    while (!(await refreshMemoFingerprints(db)).complete);
    expect((await call("find_similar_memos", { contentMarkdown: edited })).similarMemos).toHaveLength(1);
  });

  test("a settled index reads the change feed from its cursor, not from the start", async () => {
    const { call, db, sqlite } = fixture();
    await create(call, original);
    await refreshMemoFingerprints(db);
    const { change_cursor: cursor } = sqlite.query("SELECT change_cursor FROM memo_fingerprint_state").get();
    expect(cursor).toBe(sqlite.query("SELECT MAX(id) AS id FROM mobile_sync_changes").get().id);
    const plan = (sql) => sqlite.query(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => row.detail).join("; ");
    expect(plan("SELECT id, entity_type, entity_id FROM mobile_sync_changes WHERE id > 1 ORDER BY id LIMIT 200")).toContain("SEARCH");
    expect(plan("SELECT memo_id, simhash_high, simhash_low FROM memo_fingerprints WHERE workspace_id = 'x' AND pair_count BETWEEN 1 AND 2"))
      .toContain("USING COVERING INDEX idx_memo_fingerprints_length");
  });
});

describe("near-duplicate index and candidates under pressure", () => {
  /** Runs `between` once, after the refresh has read the notes and before it writes. */
  const interruptWrite = (db, between) => {
    let pending = true;
    return { ...db, batch: async (statements) => {
      if (pending) { pending = false; await between(); }
      return db.batch(statements);
    } };
  };

  test("a refresh that read an older text never removes or replaces a newer fingerprint", async () => {
    for (const [older, newer] of [["短", original], [unrelated(), original], [original, "短"]]) {
      const { call, db, sqlite } = fixture();
      const { memo } = await create(call, older, { onSimilar: "ignore" });
      await refreshMemoFingerprints(interruptWrite(db, async () => {
        await call("update_memo", { memoId: memo.id, contentMarkdown: newer });
        expect((await refreshMemoFingerprints(db)).complete).toBe(true);
      }));
      expect((await refreshMemoFingerprints(db)).complete).toBe(true);
      expect(indexed(sqlite)).toEqual(newer === original ? [memo.id] : []);
      if (newer === original) expect((await call("find_similar_memos", { contentMarkdown: edited })).similarMemos).toHaveLength(1);
    }
  });

  /** Many notes whose fingerprints all look closer than the one real copy. */
  const crowd = async (context, notebookId, size, { trashed = false } = {}) => {
    const { call, db, sqlite } = context;
    for (let index = 0; index < size; index++) {
      const { memo } = await create(call, unrelated(), { notebookId, onSimilar: "ignore" });
      if (trashed) sqlite.query("UPDATE memos SET is_deleted = 1 WHERE id = ?").run(memo.id);
    }
    const copy = await create(call, edited, { onSimilar: "ignore" });
    while (!(await refreshMemoFingerprints(db, { memoLimit: 100 })).complete);
    const target = nearDuplicateFingerprint(nearDuplicateTokens(original));
    sqlite.query("UPDATE memo_fingerprints SET simhash_high = ?, simhash_low = ?, pair_count = ? WHERE memo_id <> ?")
      .run(target.high, target.low, target.pairs, copy.memo.id);
    return copy.memo.id;
  };

  test("notes the caller cannot read, filtered out or trashed never crowd out a readable copy", async () => {
    const hidden = fixture();
    const copy = await crowd(hidden, "nb_other", 95);
    const restricted = hidden.caller({ notebookAccess: [{ notebookId: "nb_a" }], notebookAccessLevel: "write" });
    expect(await restricted("find_similar_memos", { contentMarkdown: original })).toMatchObject({ similarMemos: [{ memoId: copy }] });
    expect(await create(restricted, original, { onSimilar: "stop" })).toMatchObject({ created: false, similarMemos: [{ memoId: copy }] });
    expect(await hidden.call("find_similar_memos", { contentMarkdown: original, notebookId: "nb_a" })).toMatchObject({ similarMemos: [{ memoId: copy }] });

    const trash = fixture();
    const kept = await crowd(trash, "nb_a", 95, { trashed: true });
    expect(await trash.call("find_similar_memos", { contentMarkdown: original })).toMatchObject({ similarMemos: [{ memoId: kept }] });
  });

  test("says so when there were more readable candidates than it compares", async () => {
    const context = fixture();
    await crowd(context, "nb_a", 95);
    expect(await context.call("find_similar_memos", { contentMarkdown: original })).toEqual({ similarMemos: [], checkIncomplete: "more_candidates" });
    const before = count(context.sqlite);
    expect(await create(context.call, original, { onSimilar: "stop" })).toEqual({ created: false, checkIncomplete: "more_candidates" });
    expect(count(context.sqlite)).toBe(before);
    expect((await create(context.call, original)).checkIncomplete).toBe("more_candidates");
  });
});

describe("a check that did not cover everything", () => {
  const short = "今天花園要澆水";
  // Long enough to compare, but a copy without three of its words would not be.
  const almostShort = "今天花園要澆水並修剪玫瑰吧";
  const long = Array.from({ length: 50_200 }, (_, index) => `w${index}`).join(" ");
  const fill = async ({ call, db }, size, text = unrelated) => {
    for (let index = 0; index < size; index++) await create(call, text(), { onSimilar: "ignore" });
    while (!(await refreshMemoFingerprints(db, { memoLimit: 100 })).complete);
  };
  const lookAlike = ({ sqlite }) => {
    const target = nearDuplicateFingerprint(nearDuplicateTokens(original));
    sqlite.query("UPDATE memo_fingerprints SET simhash_high = ?, simhash_low = ?, pair_count = ?").run(target.high, target.low, target.pairs);
  };
  const cases = [
    ["unavailable", original, 0, async ({ sqlite }) => { sqlite.exec("DROP TABLE memo_fingerprints"); }],
    ["indexing", original, 0, async (context) => {
      await fill(context, 160);
      context.sqlite.exec("DELETE FROM memo_fingerprints; DELETE FROM memo_fingerprint_state");
    }],
    ["more_candidates", original, 0, async (context) => { await fill(context, 95); lookAlike(context); }],
    ["more_candidates", original, 31, async (context) => { await fill(context, 31, () => edited); lookAlike(context); }],
    ["too_long", long, 0, async () => {}],
    ["too_long", long.slice(0, 40_000 * 6), 0, async (context) => { await fill(context, 1, () => long.replaceAll("w", "v")); }],
    ["too_short", short, 0, async () => {}],
    ["too_short", almostShort, 0, async () => {}],
    [undefined, original, 0, async (context) => { await fill(context, 3); }],
    [undefined, original, 30, async (context) => { await fill(context, 30, () => edited); lookAlike(context); }],
  ];

  for (const [reason, text, copies, prepare] of cases) {
    test(`${reason ?? "complete"}, ${copies} copies: every path says the same, and stop writes nothing`, async () => {
      const warn = spyOn(console, "warn").mockImplementation(() => undefined);
      const said = { ...(copies ? { similarMemos: expect.any(Array) } : {}), ...(reason ? { checkIncomplete: reason } : {}) };
      const clear = !reason && !copies;
      const ready = async () => { const context = fixture(); await prepare(context); return { ...context, before: count(context.sqlite) }; };
      const importing = (call, extra) => call("import_memos", {
        source: "inbox", notebookId: "nb_a", items: [{ externalId: "one", title: "One", contentMarkdown: text }], ...extra,
      });

      const find = await ready();
      expect(await find.call("find_similar_memos", { contentMarkdown: text })).toEqual({ similarMemos: [], ...said });
      expect(count(find.sqlite)).toBe(find.before);

      const stop = await ready();
      const stopped = await create(stop.call, text, { onSimilar: "stop" });
      expect(count(stop.sqlite)).toBe(stop.before + Number(clear));
      if (!clear) expect(stopped).toEqual({ created: false, ...said });

      const report = await ready();
      const { memo, ...found } = await create(report.call, text);
      expect(memo.id).toStartWith("memo_");
      expect(found).toEqual(said);

      for (const dryRun of [true, false]) {
        const held = await ready();
        const result = await importing(held.call, { onSimilar: "stop", dryRun });
        expect(count(held.sqlite)).toBe(held.before + Number(clear && !dryRun));
        expect(result).toMatchObject({ needsReview: Number(!clear), created: Number(clear && !dryRun) });
        if (!clear) expect(result.results).toEqual([{ index: 0, externalId: "one", status: "needs_review", ...said }]);

        const kept = await ready();
        const { memo: imported, ...entry } = (await importing(kept.call, { onSimilar: "report", dryRun })).results[0];
        expect(entry).toEqual({ index: 0, externalId: "one", status: dryRun ? "would_create" : "created", ...said });
        expect(count(kept.sqlite)).toBe(kept.before + Number(!dryRun));
      }

      const ignore = await ready();
      expect(Object.keys(await create(ignore.call, text, { onSimilar: "ignore" }))).toEqual(["memo"]);
      expect((await importing(ignore.call, {})).results[0]).toMatchObject({ status: expect.stringMatching(/created|skipped/) });
      warn.mockRestore();
    });
  }

  test("notes the caller cannot read are never counted as left out", async () => {
    const context = fixture();
    await create(context.call, long, { notebookId: "nb_other", onSimilar: "ignore" });
    for (let index = 0; index < 95; index++) await create(context.call, unrelated(), { notebookId: "nb_other", onSimilar: "ignore" });
    while (!(await refreshMemoFingerprints(context.db, { memoLimit: 100 })).complete);
    const restricted = context.caller({ notebookAccess: [{ notebookId: "nb_a" }], notebookAccessLevel: "write" });
    const nearLimit = long.slice(0, 40_000 * 6);
    expect((await context.call("find_similar_memos", { contentMarkdown: nearLimit })).checkIncomplete).toBe("too_long");
    expect(await restricted("find_similar_memos", { contentMarkdown: nearLimit })).toEqual({ similarMemos: [] });
    const target = nearDuplicateFingerprint(nearDuplicateTokens(original));
    context.sqlite.query("UPDATE memo_fingerprints SET simhash_high = ?, simhash_low = ?, pair_count = ?").run(target.high, target.low, target.pairs);
    expect((await context.call("find_similar_memos", { contentMarkdown: original })).checkIncomplete).toBe("more_candidates");
    expect(await restricted("find_similar_memos", { contentMarkdown: original })).toEqual({ similarMemos: [] });
  });

  // 400,000 characters of a stored note are read. Each of these holds a copy that this part does not show.
  const wide = (from, to) => Array.from({ length: to - from }, (_, index) => String(from + index).padStart(60, "x")).join(" ");
  const cutNotes = [
    ["long words, well under the word limit", wide(0, 8_000), wide(1_500, 8_000)],
    ["one long run of characters before the text", `${"f".repeat(400_000)} ${original}`, edited],
    ["a long comment before the text", `<!-- ${wide(0, 7_000)} -->\n\n${original}`, edited],
    ["characters outside the basic plane", `${"\u{1f600}".repeat(200_001)} ${original}`, edited],
  ];
  for (const [name, stored, text] of cutNotes) {
    test(`a stored note that is cut because of ${name} is never passed over in silence`, async () => {
      const ready = async (notebook = "nb_a") => {
        const context = fixture();
        await create(context.call, stored, { notebookId: notebook, onSimilar: "ignore" });
        return context;
      };
      const { call, sqlite } = await ready();
      expect(await call("find_similar_memos", { contentMarkdown: text })).toMatchObject({ checkIncomplete: "too_long" });
      expect(await create(call, text, { onSimilar: "stop" })).toMatchObject({ created: false, checkIncomplete: "too_long" });
      const args = { source: "inbox", notebookId: "nb_a", items: [{ externalId: "one", contentMarkdown: text }] };
      expect(await call("import_memos", { ...args, onSimilar: "stop" })).toMatchObject({ created: 0, needsReview: 1, results: [{ checkIncomplete: "too_long" }] });
      expect(count(sqlite)).toBe(1);
      expect(await create(call, text)).toMatchObject({ checkIncomplete: "too_long" });

      // Notes that cannot be returned are not mentioned either.
      const elsewhere = await ready("nb_other");
      const restricted = elsewhere.caller({ notebookAccess: [{ notebookId: "nb_a" }], notebookAccessLevel: "write" });
      expect(await restricted("find_similar_memos", { contentMarkdown: text })).toEqual({ similarMemos: [] });
      expect(await elsewhere.call("find_similar_memos", { contentMarkdown: text, notebookId: "nb_a" })).toEqual({ similarMemos: [] });
      elsewhere.sqlite.exec("UPDATE memos SET is_deleted = 1");
      expect(await elsewhere.call("find_similar_memos", { contentMarkdown: text })).toEqual({ similarMemos: [] });
    });
  }

  test("a cut note whose first part is already too long for a copy does not hold anything back", async () => {
    const { call } = fixture();
    await create(call, wide(0, 8_000), { onSimilar: "ignore" });
    expect(await call("find_similar_memos", { contentMarkdown: original })).toEqual({ similarMemos: [] });
    expect(await create(call, original, { onSimilar: "stop" })).toMatchObject({ memo: { id: expect.any(String) } });
  });

  test("a note that is shortened again counts as covered again", async () => {
    const { call, sqlite } = fixture();
    const { memo } = await create(call, `${"f".repeat(400_000)} ${original}`, { onSimilar: "ignore" });
    expect(await call("find_similar_memos", { contentMarkdown: unrelated() })).toEqual({ similarMemos: [], checkIncomplete: "too_long" });
    await call("update_memo", { memoId: memo.id, expectedRevision: memo.revision, contentMarkdown: "short" });
    expect(await call("find_similar_memos", { contentMarkdown: unrelated() })).toEqual({ similarMemos: [] });
    expect(indexed(sqlite)).toEqual([]);
  });

  test("a zero character does not end the text that is compared", async () => {
    const { call } = fixture();
    await create(call, `Note\u0000 ${original}`, { onSimilar: "ignore" });
    expect((await call("find_similar_memos", { contentMarkdown: edited })).similarMemos).toHaveLength(1);
    await create(call, `Note\u0000 ${wide(0, 7_000)}`, { onSimilar: "ignore" });
    expect(await call("find_similar_memos", { contentMarkdown: unrelated() })).toEqual({ similarMemos: [], checkIncomplete: "too_long" });
  });

  test("a table row that is cut is never passed over in silence", () => {
    // Several long text fields can add up to more than is compared.
    const look = (stored, text) => findSimilarTableRecords(
      { fields: [{ id: "a", name: "A", type: "text" }], records: [{ id: "one", cells: { a: stored } }] }, { a: text },
    ).checkIncomplete;
    for (const [name, stored, text] of cutNotes) expect([name, look(stored, text)]).toEqual([name, "too_long"]);
    expect(look(cutNotes[0][1], original)).toBeUndefined();
  });

  test("a write-only token learns nothing, and stop refuses instead of writing", async () => {
    const { call, caller, sqlite } = fixture();
    await create(call, original, { onSimilar: "ignore" });
    const writeOnly = caller({ scopes: ["write:memos"] });
    await expect(create(writeOnly, edited, { onSimilar: "stop" })).rejects.toMatchObject({ code: "forbidden" });
    const held = await writeOnly("import_memos", { source: "inbox", notebookId: "nb_a", onSimilar: "stop", items: [{ externalId: "one", contentMarkdown: edited }] });
    expect(held).toMatchObject({ created: 0, failed: 1 });
    expect(count(sqlite)).toBe(1);
    const { memo, ...found } = await create(writeOnly, edited);
    expect(found).toEqual({ checkIncomplete: "unavailable" });
  });

  test("the table lookup says when a short or very long row was not compared in full", async () => {
    const { call } = fixture();
    const created = await call("create_table_memo", { notebookId: "nb_a", title: "Log", fields: [{ name: "Text", type: "text" }] });
    const [{ id }] = created.fields;
    const args = { memoId: created.memo.id };
    const look = (value) => call("find_similar_table_records", { ...args, cells: { [id]: value } });
    expect(await look(short)).toMatchObject({ compared: false, checkIncomplete: "too_short" });
    expect(await look(almostShort)).not.toHaveProperty("checkIncomplete");
    await call("add_table_record", { ...args, expectedRevision: created.revision, cells: { [id]: almostShort.slice(0, 11) } });
    expect(await look(almostShort)).toMatchObject({ compared: true, similarRecords: [], checkIncomplete: "too_short" });
    expect(await look(original)).not.toHaveProperty("checkIncomplete");
    expect(await look(long)).toMatchObject({ compared: true, checkIncomplete: "too_long" });
  });
});

describe("near-duplicate check on imports", () => {
  const items = (...notes) => notes.map((contentMarkdown, index) => ({ externalId: `item-${index}`, title: `Item ${index}`, contentMarkdown }));
  const run = (call, notes, extra = {}) => call("import_memos", { source: "inbox", notebookId: "nb_a", items: items(...notes), ...extra });

  test("does not run unless it is asked for", async () => {
    const { call, log } = fixture();
    const result = await run(call, [original, edited]);
    expect(result).toMatchObject({ created: 2 });
    expect(result).not.toHaveProperty("needsReview");
    expect(log.filter((sql) => sql.includes("fingerprint"))).toEqual([]);
  });

  test("stop holds an item back while older notes are still being indexed; report imports it and says so", async () => {
    const { call, sqlite } = fixture();
    for (let index = 0; index < 80; index++) await create(call, unrelated(), { onSimilar: "ignore" });
    // As right after an upgrade: the older notes are not indexed yet.
    const upgrade = () => sqlite.exec("DELETE FROM memo_fingerprints; DELETE FROM memo_fingerprint_state");
    upgrade();
    expect(await run(call, [original], { onSimilar: "stop" }))
      .toMatchObject({ created: 0, needsReview: 1, results: [{ status: "needs_review", checkIncomplete: "indexing" }] });
    expect(count(sqlite)).toBe(80);
    upgrade();
    expect(await run(call, [original], { onSimilar: "report" }))
      .toMatchObject({ created: 1, needsReview: 0, results: [{ status: "created", checkIncomplete: "indexing" }] });
  });

  test("stop holds back copies, also within one batch, and they can be imported later", async () => {
    const { call, sqlite } = fixture();
    const preview = await run(call, [original], { dryRun: true, onSimilar: "stop" });
    expect(preview).toMatchObject({ wouldCreate: 1, needsReview: 0 });
    const result = await run(call, [original, edited, unrelated()], { onSimilar: "stop" });
    expect(result).toMatchObject({ created: 2, needsReview: 1, failed: 0 });
    expect(result.results.map((item) => item.status)).toEqual(["created", "needs_review", "created"]);
    expect(result.results[1].similarMemos[0].memoId).toBe(result.results[0].memo.id);
    expect(count(sqlite)).toBe(2);

    const accepted = await run(call, [original, edited], { onSimilar: "report" });
    expect(accepted.results.map((item) => item.status)).toEqual(["skipped", "created"]);
    expect(accepted.results[1].similarMemos).toHaveLength(1);
  });
});

describe("near-duplicate check on table records", () => {
  const receipt = (index) => ({
    title: `[done] Board: approve merge of sample/repo#${index} at ${String(index).repeat(8)}`,
    evidence: `receipt:v1 {"id":"sample-${index}","choice":"approve the merge, ask again before any release","payload":"action=merge target=sample/repo#${index} confirm=button"}`,
  });

  const table = async (call) => {
    const created = await call("create_table_memo", {
      notebookId: "nb_a", title: "Decisions",
      fields: [{ name: "Title", type: "text" }, { name: "Evidence", type: "text" }, { name: "State", type: "select", options: ["open", "done"] }],
    });
    const [title, evidence, state] = created.fields.map((field) => field.id);
    return { memoId: created.memo.id, revision: created.revision, title, evidence, state };
  };

  test("near-identical receipt rows are all written, with the response callers already parse", async () => {
    const { call, log } = fixture();
    const { memoId, revision, title, evidence, state } = await table(call);
    let expectedRevision = revision;
    log.length = 0;
    for (let index = 1; index <= 6; index++) {
      const row = receipt(index);
      const added = await call("add_table_record", { memoId, expectedRevision, cells: { [title]: row.title, [evidence]: row.evidence, [state]: "done" } });
      expect(Object.keys(added).sort()).toEqual(["memoId", "record", "recordId", "revision"]);
      expect(added.revision).toBe(expectedRevision + 1);
      expectedRevision = added.revision;
    }
    const page = await call("get_table_records", { memoId });
    expect(page.totalRecords).toBe(6);
    const changed = await call("update_table_record", { memoId, expectedRevision, recordId: page.records[0].id, cells: { [title]: receipt(2).title } });
    expect(Object.keys(changed).sort()).toEqual(["memoId", "record", "recordId", "revision"]);
    await expect(call("add_table_record", { memoId, expectedRevision, cells: { [title]: "stale" } })).rejects.toMatchObject({ code: "revision_conflict" });
    expect(log.filter((sql) => sql.includes("fingerprint"))).toEqual([]);
  });

  test("the separate lookup lists close records and changes nothing", async () => {
    const { call } = fixture();
    const { memoId, revision, title, evidence, state } = await table(call);
    const first = await call("add_table_record", { memoId, expectedRevision: revision, cells: { [title]: "Garden rules", [evidence]: original, [state]: "open" } });
    const second = await call("add_table_record", { memoId, expectedRevision: first.revision, cells: { [title]: "Choir plan", [evidence]: unrelated() } });
    const result = await call("find_similar_table_records", { memoId, cells: { [title]: "Garden rules, again", [evidence]: edited, [state]: "open" } });
    expect(result).toMatchObject({ memoId, revision: second.revision, compared: true, comparedFieldIds: [title, evidence] });
    expect(result.similarRecords).toEqual([{ recordId: first.recordId, label: "Garden rules", similarity: expect.any(Number), hammingDistance: expect.any(Number) }]);

    const only = { memoId, cells: { [title]: "x", [evidence]: edited }, fieldIds: [evidence] };
    expect((await call("find_similar_table_records", only)).comparedFieldIds).toEqual([evidence]);
    expect((await call("find_similar_table_records", { ...only, excludeRecordId: first.recordId })).similarRecords).toEqual([]);
    expect(await call("find_similar_table_records", { memoId, cells: { [title]: "short" } })).toMatchObject({ compared: false, similarRecords: [] });
    await expect(call("find_similar_table_records", { memoId, cells: { fld_missing: "x" } })).rejects.toMatchObject({ code: "invalid_params" });
    expect((await call("get_table_records", { memoId })).revision).toBe(second.revision);
  });
});
