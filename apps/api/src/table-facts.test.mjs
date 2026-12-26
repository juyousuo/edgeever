import { Database } from "bun:sqlite";
import { beforeAll, describe, expect, spyOn, test } from "bun:test";
import { serializeTableDocument } from "@edgeever/shared";
import { globSync, readFileSync } from "node:fs";
import { callMcpTool } from "./index.ts";
import { AppError } from "./app-error.ts";
import { createMemoRecord } from "./memo-service.ts";
import { formatFactTime, parseFactTime, parseUtcOffset, parseWholeFactTime } from "./table-fact-rules.ts";
import { runOnlineTableMigration } from "./table-storage-migration.ts";

const migrations = globSync("migrations/*.sql").sort().map((path) => readFileSync(path, "utf8"));

class Statement {
  constructor(owner, sql, bindings = []) { Object.assign(this, { owner, sql, bindings }); }
  bind(...bindings) { return new Statement(this.owner, this.sql, bindings); }
  // Lets a test run something else, such as another caller's write, right before a statement.
  async interrupt() { await this.owner.before?.(this.sql); }
  async all() { await this.interrupt(); this.owner.log.push(this.sql); return { results: this.owner.db.query(this.sql).all(...this.bindings), success: true, meta: {} }; }
  async first(column) {
    await this.interrupt();
    this.owner.log.push(this.sql);
    const row = this.owner.db.query(this.sql).get(...this.bindings) ?? null;
    return column === undefined ? row : row?.[column] ?? null;
  }
  async run() { await this.interrupt(); this.owner.log.push(this.sql); this.owner.db.query(this.sql).run(...this.bindings); return { results: [], success: true, meta: {} }; }
}

/** `copyOf` starts from another fixture as it stands, which is much faster than a new one. */
const fixture = async ({ sharedStorage = true, copyOf } = {}) => {
  const sqlite = copyOf ? Database.deserialize(copyOf.sqlite.serialize()) : new Database(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  if (!copyOf) for (const sql of migrations) sqlite.exec(sql);
  const now = new Date().toISOString();
  sqlite.query("INSERT OR IGNORE INTO workspaces (id, name, is_personal) VALUES ('ws_a', 'A', 1), ('ws_b', 'B', 1)").run();
  for (const [id, workspace] of [["nb_a", "ws_a"], ["nb_other", "ws_a"], ["nb_b", "ws_b"]]) {
    sqlite.query("INSERT OR IGNORE INTO notebooks (id, workspace_id, name, sort_order, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)")
      .run(id, workspace, id, now, now);
  }
  const owner = { db: sqlite, log: [] };
  const db = {
    prepare: (sql) => new Statement(owner, sql),
    batch: async (statements) => (await owner.before?.("BATCH"), sqlite.transaction(() => statements.map((s) => {
      owner.log.push(s.sql);
      const results = /^\s*(SELECT|WITH)/i.test(s.sql) || /\bRETURNING\b/i.test(s.sql) ? sqlite.query(s.sql).all(...s.bindings) : [];
      const changes = results.length ? 0 : sqlite.query(s.sql).run(...s.bindings).changes;
      return { results, success: true, meta: { changes } };
    }))()),
  };
  if (sharedStorage && !copyOf) for (let step = 0; step < 20; step++) if ((await runOnlineTableMigration(db, 100)).phase === "active") break;
  const caller = (options = {}) => {
    const auth = {
      kind: "agent", actorType: "agent", actorId: "tok", username: "agent", displayName: null,
      scopes: ["read:memos", "write:memos"], workspaceId: "ws_a", role: "member", notebookAccess: null, ...options,
    };
    const context = { env: { storage: { db, resources: {} } }, get: (key) => (key === "auth" ? auth : undefined) };
    return (tool, args = {}) => callMcpTool(context, auth, tool, args);
  };
  /** Runs `action` before each statement that matches, `times` times at most. */
  const interruptBefore = (pattern, action, times = 1) => {
    owner.before = async (sql) => {
      if (!pattern.test(sql) || times < 1) return;
      times--;
      const { before } = owner;
      owner.before = undefined;
      await action();
      owner.before = before;
    };
  };
  return { sqlite, db, log: owner.log, caller, call: caller(), interruptBefore };
};
const ANSWER = /^\s*WITH RECURSIVE scope/;

// An invented decision register. Field names are deliberately not English-only.
const FIELDS = [
  { id: "no", name: "編號", type: "text" },
  { id: "state", name: "狀態", type: "select", options: ["有效", "待確認", "已取代"] },
  { id: "topic", name: "主題", type: "text" },
  { id: "rule", name: "內容", type: "text" },
  { id: "lead", name: "負責人", type: "select", options: ["Avery", "Blake", "Casey"] },
  { id: "old", name: "取代", type: "text" },
  { id: "from", name: "開始", type: "text" },
  { id: "test", name: "測試", type: "checkbox" },
];
const MAPPING = {
  subjectFieldId: "topic", attributeFieldIds: ["rule", "lead"], entryFieldId: "no", statusFieldId: "state",
  currentValues: ["有效"], replacedValues: ["已取代"], validFromFieldId: "from", replacesFieldId: "old", ignoreFieldId: "test", utcOffset: "+08:00",
};
const row = (no, state, topic, rule, lead, old, from, isTest = false) =>
  ({ id: `rec_${no}`, cells: { no, state, topic, rule, lead, old, from, test: isTest } });
const RECORDS = [
  row("D-001", "已取代", "會議室借用", "櫃台登記，最長 1 小時", "Avery", "", "2026-01-05 09:00"),
  row("D-002", "已取代", "會議室借用", "線上登記，最長 2 小時", "Blake", "D-001", "2026-02-10 14:30"),
  row("D-003", "有效", "會議室借用", "線上登記，最長 4 小時", "Casey", "D-002", "2026-03-15 10:00 (UTC+8)"),
  row("D-004", "已取代", "訪客停車", "地下二樓", "Avery", "", "2026/1/8"),
  row("D-005", "有效", "訪客與貨車停車", "訪客地下一樓，貨車走後門", "Avery", "D-004", "2026-04-01 08:00"),
  row("D-006", "已取代", "早班點名", "早上 8 點", "Blake", "", "2026-01-10 08:00"),
  row("D-007", "已取代", "晚班點名", "晚上 6 點", "Blake", "", "2026-01-10 18:00"),
  row("D-008", "有效", "點名規則", "早晚班都用線上打卡", "Casey", "D-006、D-007", "2026-05-20 00:30"),
  row("D-009", "待確認", "點名規則", "改成臉部辨識", "Casey", "D-008", "2026-06-01 09:00"),
  row("D-010", "已取代", "舊倉庫鑰匙", "放在警衛室", "Avery", "", "2026-01-20 09:00"),
  row("D-011", "有效", "報價有效期", "30 天", "Blake", "", ""),
  row("D-012", "有效", "印表機耗材", "每月 1 日盤點", "Avery", "", "2026-02-01"),
  row("D-013", "有效", "測試資料", "不該出現", "Avery", "", "2026-02-01 09:00", true),
  ...Array.from({ length: 12 }, (_, index) => row(
    `D-${String(index + 20).padStart(3, "0")}`, "有效", `第 ${index + 1} 區清潔排程`,
    `每週${"一二三四五六日"[index % 7]}上午完成，並在群組回報照片與未完成項目`, ["Avery", "Blake", "Casey"][index % 3], "",
    `2026-0${(index % 6) + 1}-1${index % 10} 10:00`,
  )),
];

/** The answer read straight from the rows, with none of the index code. Times are +08:00. */
const local = (text) => {
  const [, y, m, d, hh = "00", mm = "00"] = /(\d{4})[-/](\d+)[-/](\d+)(?: (\d+):(\d+))?/.exec(text) ?? [];
  return y ? Date.UTC(+y, +m - 1, +d, +hh - 8, +mm) : null;
};
const fromRows = (records, at) => {
  const rows = records.map((record) => record.cells).filter((cells) => !cells.test && cells.state !== "待確認");
  const now = Date.now();
  const time = at ?? now;
  const DAY = 86_400_000;
  return rows.filter((cells) => {
    const start = local(cells.from);
    if (start !== null && start > time) return false;
    if (cells.state === "有效") return true;
    const ends = rows.filter((other) => other !== cells && other.old.split("、").includes(cells.no)).map((other) => {
      const end = local(other.from);
      if (end === null || start === null || end >= start) return end;
      // Only a day is given, and it is the day on which the replaced entry started.
      return !other.from.includes(":") && start < end + DAY ? start : null;
    }).filter((end) => end !== null);
    return ends.length ? Math.min(...ends) > time : time < now;
  }).map((cells) => cells.no).sort();
};
const entries = (result) => result.facts.map((fact) => fact.entry).sort();
const addTable = async ({ sqlite, db }, records = RECORDS, { id = "memo_t", notebook = "nb_a", workspace = "ws_a", shared = true } = {}) => {
  const now = new Date().toISOString();
  const document = { schemaVersion: 1, fields: FIELDS, records, view: { filters: [], sort: null } };
  if (shared) {
    const memo = await createMemoRecord(
      db, workspace, { notebookId: notebook, title: "Register", contentMarkdown: serializeTableDocument(document) }, { actorType: "user", actorId: "u" }, "test",
    );
    return memo.id;
  }
  sqlite.query("INSERT INTO memos (id, workspace_id, notebook_id, title, excerpt, tags_json, created_at, updated_at) VALUES (?, ?, ?, 'Register', '', '[]', ?, ?)")
    .run(id, workspace, notebook, now, now);
  sqlite.query("INSERT INTO memo_contents (memo_id, content_json, content_markdown, content_text, content_hash, revision, created_at, updated_at) VALUES (?, '{}', ?, '', 'h', 0, ?, ?)")
    .run(id, serializeTableDocument(document), now, now);
  return id;
};
const ready = async (options = {}) => {
  const context = await fixture(options);
  const memoId = await addTable(context, RECORDS, { shared: options.sharedStorage !== false });
  const summary = await context.call("set_table_fact_index", { memoId, mapping: MAPPING });
  return { ...context, memoId, summary };
};
const revisionOf = async (call, memoId) => (await call("get_table_records", { memoId, limit: 1 })).revision;

for (const sharedStorage of [true, false]) {
  describe(sharedStorage ? "with shared table storage" : "with tables stored in the memo", () => {
    let context;
    beforeAll(async () => { context = await ready({ sharedStorage }); });

    test("uses the expected storage and says how the rows were read", () => {
      const built = context.sqlite.query("SELECT built_version FROM table_fact_sources").get().built_version;
      expect(built).toMatch(sharedStorage ? /^table:/ : /^memo:/);
      expect(context.summary.entries).toBe(RECORDS.length - 1);
      expect(context.summary.entriesWithoutDate).toBe(1);
      expect(context.summary.statuses).toEqual([
        { status: "有效", readAs: "current", entries: 17 },
        { status: "已取代", readAs: "replaced", entries: 6 },
        { status: "待確認", readAs: "other", entries: 1 },
      ]);
    });

    test("answers every subject and every point in time exactly like the rows", async () => {
      const { call } = context;
      expect(entries(await call("query_table_facts", { limit: 100 }))).toEqual(fromRows(RECORDS));
      const times = new Set();
      for (const { cells } of RECORDS) {
        const from = local(cells.from);
        if (from !== null) for (const shift of [-60_000, 0, 60_000]) times.add(from + shift);
      }
      expect(times.size).toBeGreaterThan(50);
      for (const time of times) {
        const at = formatFactTime(new Date(time).toISOString(), false, 480);
        expect({ at, found: entries(await call("query_table_facts", { at, limit: 100 })) }).toEqual({ at, found: fromRows(RECORDS, time) });
      }
      const all = await call("query_table_facts", { history: true, limit: 100 });
      expect(all.total).toBe(RECORDS.length - 1);
      for (const fact of all.facts) {
        const { cells } = RECORDS.find((record) => record.id === fact.recordId);
        expect(fact).toMatchObject({ subject: cells.topic, facts: { 內容: cells.rule, 負責人: cells.lead }, entry: cells.no, status: cells.state, current: cells.state === "有效" });
      }
    });

    test("follows a table edit without a full rebuild and without touching the table", async () => {
      const { call, memoId, log, sqlite } = await ready({ sharedStorage });
      const before = sqlite.query("SELECT content_hash, revision FROM memo_contents WHERE memo_id = ?").get(memoId);
      await call("query_table_facts", { subject: "報價有效期" });
      expect(sqlite.query("SELECT content_hash, revision FROM memo_contents WHERE memo_id = ?").get(memoId)).toEqual(before);

      const added = await call("add_table_record", {
        memoId, expectedRevision: await revisionOf(call, memoId),
        cells: { no: "D-040", state: "有效", topic: "報價有效期", rule: "45 天", lead: "Casey", old: "D-011", from: "2026-07-01 09:00" },
      });
      await call("update_table_record", { memoId, recordId: "rec_D-011", expectedRevision: added.revision, cells: { state: "已取代" } });
      log.length = 0;
      expect((await call("query_table_facts", { subject: "報價有效期" })).facts).toMatchObject([{ entry: "D-040", facts: { 內容: "45 天" } }]);
      if (sharedStorage) expect(log.some((sql) => /FROM ee_table_records\b/.test(sql))).toBe(false);
      expect((await call("query_table_facts", { subject: "報價有效期", at: "2026-06-30" })).facts).toMatchObject([
        { entry: "D-011", facts: { 內容: "30 天" }, validTo: "2026-07-01T09:00+08:00", replacedBy: "D-040", note: "start not recorded" },
      ]);

      await call("delete_table_record", { memoId, recordId: "rec_D-012", expectedRevision: await revisionOf(call, memoId) });
      expect((await call("query_table_facts", { subject: "印表機耗材" })).facts).toEqual([]);
      log.length = 0;
      await call("query_table_facts", {});
      expect(log.some((sql) => /^\s*(INSERT|UPDATE|DELETE)/.test(sql))).toBe(false);
    });
  });
}

describe("looking up a subject", () => {
  let call;
  beforeAll(async () => { ({ call } = await ready()); });

  test("finds the entry in force and what applied on a day", async () => {
    expect(await call("query_table_facts", { subject: "會議室借用" })).toEqual({
      asOf: "now", match: "exact", total: 1,
      facts: [{
        subject: "會議室借用", facts: { 內容: "線上登記，最長 4 小時", 負責人: "Casey" }, entry: "D-003", status: "有效",
        validFrom: "2026-03-15T10:00+08:00", memoId: expect.any(String), recordId: "rec_D-003",
      }],
    });
    const on = async (at) => entries(await call("query_table_facts", { subject: "會議室借用", at }));
    expect(await on("2026-01-04")).toEqual([]);
    expect(await on("2026-02-10 14:29")).toEqual(["D-001"]);
    expect(await on("2026-02-10 14:30")).toEqual(["D-002"]);
    // A day is how things stood when it ended.
    expect(await on("2026-02-10")).toEqual(["D-002"]);
    expect(await on("2026-02-10T06:29:59Z")).toEqual(["D-001"]);
  });

  test("leads from an old or a new name to the right version", async () => {
    expect(entries(await call("query_table_facts", { subject: "訪客停車" }))).toEqual(["D-005"]);
    expect(entries(await call("query_table_facts", { subject: "訪客與貨車停車", at: "2026-02-01" }))).toEqual(["D-004"]);
    expect(entries(await call("query_table_facts", { subject: "點名規則", at: "2026-02-01" }))).toEqual(["D-006", "D-007"]);
    // Two entries that ended in the same new one are not each other's history.
    expect(entries(await call("query_table_facts", { subject: "早班點名", history: true }))).toEqual(["D-006", "D-008", "D-009"]);
  });

  test("keeps a pending entry out of the answer but shows it in the history", async () => {
    expect(entries(await call("query_table_facts", { subject: "點名規則" }))).toEqual(["D-008"]);
    const history = await call("query_table_facts", { subject: "點名規則", history: true });
    expect(history.facts[0]).toMatchObject({ entry: "D-009", status: "待確認", current: false });
    expect(history.facts[1]).not.toHaveProperty("replacedBy");
  });

  test("matches by words when no subject is exact, and searches values", async () => {
    const byWords = await call("query_table_facts", { subject: "停車 訪客" });
    expect(byWords.match).toBe("words");
    expect(entries(byWords)).toEqual(["D-005"]);
    expect(entries(await call("query_table_facts", { subject: " 會議室  借用 " }))).toEqual(["D-003"]);
    expect(entries(await call("query_table_facts", { text: "casey 打卡" }))).toEqual(["D-008"]);
    expect(await call("query_table_facts", { subject: "沒有這件事" })).toEqual({ asOf: "now", match: "words", facts: [], total: 0 });
  });

  test("says what the table leaves open instead of guessing", async () => {
    expect((await call("query_table_facts", { subject: "舊倉庫鑰匙", at: "2026-06-01" })).facts).toMatchObject([
      { entry: "D-010", note: "end not recorded" },
    ]);
    expect((await call("query_table_facts", { subject: "報價有效期" })).facts[0].note).toBe("start not recorded");
  });

  test("pages, and returns only the wanted attributes", async () => {
    const first = await call("query_table_facts", { limit: 5, attributes: ["負責人"] });
    expect(first.facts.every((fact) => Object.keys(fact.facts).join() === "負責人")).toBe(true);
    expect(first).toMatchObject({ total: 17, nextOffset: 5 });
    const seen = [];
    for (let offset = 0; offset !== undefined;) {
      const page = await call("query_table_facts", { limit: 5, offset, attributes: [] });
      seen.push(...page.facts.map((fact) => fact.entry));
      expect(page.facts.every((fact) => Object.keys(fact.facts).length === 0)).toBe(true);
      offset = page.nextOffset;
    }
    expect(seen.sort()).toEqual(fromRows(RECORDS));
  });

  test("costs a small part of paging through the table", async () => {
    const context = await ready();
    // Under 40% of each kind of character means under 40% of the tokens, whatever a tokenizer spends on each kind.
    const kinds = [/\p{Script=Han}/gu, /[A-Za-z]/g, /[0-9]/g, /[^\p{Script=Han}A-Za-z0-9]/gu];
    const sizes = (value) => kinds.map((kind) => JSON.stringify(value).match(kind)?.length ?? 0);
    const paged = sizes(await context.call("get_table_records", { memoId: context.memoId, limit: 100 }));
    for (const topic of new Set(RECORDS.map((record) => record.cells.topic))) {
      const answer = sizes(await context.call("query_table_facts", { subject: topic }));
      for (const [index, size] of answer.entries()) expect(size).toBeLessThan(paged[index] * 0.4);
      // Several versions of one topic are a larger share of a table this small, so only the whole is compared.
      const total = (parts) => parts.reduce((sum, size) => sum + size, 0);
      expect(total(sizes(await context.call("query_table_facts", { subject: topic, history: true })))).toBeLessThan(total(paged) * 0.4);
    }
  });
});

describe("tables without a status, and mistakes in a table", () => {
  test("lets the replacement links decide when there is no status field", async () => {
    const { call, memoId } = await ready();
    const { statusFieldId, currentValues, replacedValues, ...mapping } = MAPPING;
    expect(await call("set_table_fact_index", { memoId, mapping })).not.toHaveProperty("statuses");
    // The pending D-009 names D-008, and without a status it counts like any other entry.
    expect(entries(await call("query_table_facts", { subject: "點名規則" }))).toEqual(["D-009"]);
    expect(entries(await call("query_table_facts", { subject: "會議室借用" }))).toEqual(["D-003"]);
    expect(entries(await call("query_table_facts", { subject: "舊倉庫鑰匙" }))).toEqual(["D-010"]);
  });

  test("points out an entry that is still marked as in force after it was replaced", async () => {
    const { call, memoId } = await ready();
    await call("update_table_record", { memoId, recordId: "rec_D-002", expectedRevision: await revisionOf(call, memoId), cells: { state: "有效" } });
    const { facts } = await call("query_table_facts", { subject: "會議室借用" });
    expect(facts.map(({ entry, note }) => [entry, note])).toEqual([
      ["D-003", undefined], ["D-002", "marked as in force, but D-003 replaces it"],
    ]);
  });

  test("survives entries that replace each other or themselves", async () => {
    const context = await fixture();
    const memoId = await addTable(context, [
      row("A", "已取代", "Loop", "one", "Avery", "B", "2026-01-01"), row("B", "已取代", "Loop", "two", "Avery", "A, B", "2026-01-02"),
    ]);
    await context.call("set_table_fact_index", { memoId, mapping: MAPPING });
    expect(entries(await context.call("query_table_facts", { subject: "loop", history: true }))).toEqual(["A", "B"]);
  });

  test("rebuilds after a renamed field and reports a deleted one", async () => {
    for (const sharedStorage of [true, false]) {
      const { call, memoId } = await ready({ sharedStorage });
      const change = async (operation) => call("update_table_schema", {
        memoId, expectedRevision: await revisionOf(call, memoId), operations: [operation], allowDataChanges: true,
      });
      await change({ op: "update_field", fieldId: "rule", changes: { name: "規定" } });
      const renamed = await call("query_table_facts", { subject: "會議室借用" });
      expect(renamed.facts[0].facts).toEqual({ 規定: "線上登記，最長 4 小時", 負責人: "Casey" });
      expect(renamed).not.toHaveProperty("brokenMappings");
      await change({ op: "remove_field", fieldId: "lead" });
      expect(await call("query_table_facts", { subject: "會議室借用" })).toMatchObject({
        facts: [{ facts: { 規定: "線上登記，最長 4 小時" } }], brokenMappings: [{ memoId, missingFieldIds: ["lead"] }],
      });
    }
  });
});

describe("changes while a question is being answered", () => {
  const replaceRule = async (call, memoId, no) => {
    const added = await call("add_table_record", {
      memoId, expectedRevision: await revisionOf(call, memoId),
      cells: { no, state: "有效", topic: "會議室借用", rule: `Rule of ${no}`, lead: "Blake", old: "D-003", from: "2026-08-01 09:00" },
    });
    await call("update_table_record", { memoId, recordId: "rec_D-003", expectedRevision: added.revision, cells: { state: "已取代" } });
  };

  for (const sharedStorage of [true, false]) {
    test(`a table edit after the index was checked is part of the answer (${sharedStorage ? "shared storage" : "memo"})`, async () => {
      const { call, memoId, interruptBefore } = await ready({ sharedStorage });
      interruptBefore(ANSWER, () => replaceRule(call, memoId, "D-050"));
      expect(entries(await call("query_table_facts", { subject: "會議室借用" }))).toEqual(["D-050"]);
    });
  }

  test("a new mapping set by someone else is not mixed with the old one", async () => {
    const { call, memoId, interruptBefore } = await ready();
    interruptBefore(ANSWER, () => call("set_table_fact_index", { memoId, mapping: { ...MAPPING, attributeFieldIds: ["lead"], utcOffset: "+00:00" } }));
    const { facts } = await call("query_table_facts", { subject: "會議室借用" });
    expect(facts).toMatchObject([{ entry: "D-003", facts: { 負責人: "Casey" }, validFrom: "2026-03-15T02:00+00:00" }]);
    expect(facts[0].facts).not.toHaveProperty("內容");
  });

  test("a table that never settles gives an error and no old answer", async () => {
    const { call, memoId, interruptBefore } = await ready();
    let edits = 0;
    interruptBefore(ANSWER, async () => {
      await call("update_table_record", { memoId, recordId: "rec_D-003", expectedRevision: await revisionOf(call, memoId), cells: { rule: `Edit ${++edits}` } });
    }, Infinity);
    await expect(call("query_table_facts", { subject: "會議室借用" })).rejects.toMatchObject({ code: "table_changing", status: 409 });
    expect(edits).toBe(3);
    interruptBefore(ANSWER, () => {}, 0);
    expect((await call("query_table_facts", { subject: "會議室借用" })).facts[0].facts.內容).toBe(`Edit ${edits}`);
  });

  test("an interrupted refresh leaves the old index marked as old", async () => {
    const { call, memoId, db, sqlite } = await ready();
    await replaceRule(call, memoId, "D-051");
    const { batch } = db;
    db.batch = async () => { throw new Error("connection lost"); };
    await expect(call("query_table_facts", { subject: "會議室借用" })).rejects.toThrow("connection lost");
    db.batch = batch;
    expect(entries(await call("query_table_facts", { subject: "會議室借用" }))).toEqual(["D-051"]);
    expect(sqlite.query("SELECT COUNT(*) AS n FROM table_fact_entries WHERE entry = 'D-051'").get().n).toBe(1);
  });

  test("a table that leaves the caller's notebooks meanwhile is not shown", async () => {
    for (const change of ["notebook_id = 'nb_other'", "is_deleted = 1"]) {
      const context = await ready();
      const limited = context.caller({ notebookAccess: [{ notebookId: "nb_a", read: true, write: false }] });
      const lose = () => { context.sqlite.exec(`UPDATE memos SET ${change} WHERE id = '${context.memoId}'`); };
      context.interruptBefore(ANSWER, lose);
      await expect(limited("query_table_facts", { subject: "會議室借用" })).rejects.toMatchObject({ code: "not_found" });

      // The same while a first attempt already failed because the table was being written.
      context.sqlite.exec("UPDATE memos SET notebook_id = 'nb_a', is_deleted = 0");
      await replaceRule(context.call, context.memoId, "D-052");
      context.sqlite.exec("UPDATE table_fact_sources SET built_version = NULL");
      let failed = false;
      context.interruptBefore(/FROM ee_table_records\b/, async () => {
        failed = true;
        lose();
        throw Object.assign(new AppError("revision_conflict", "Table changed while it was read", 409));
      });
      await expect(limited("query_table_facts", { subject: "會議室借用" })).rejects.toMatchObject({ code: "not_found" });
      expect(failed).toBe(true);
    }
  });

  test("a token that loses the table while setting an index gets no summary of it", async () => {
    const context = await ready();
    const limited = context.caller({ notebookAccess: [{ notebookId: "nb_a", read: true, write: true }], notebookAccessLevel: "write" });
    context.interruptBefore(/INTO table_fact_sources/, () => { context.sqlite.exec(`UPDATE memos SET notebook_id = 'nb_other' WHERE id = '${context.memoId}'`); });
    await expect(limited("set_table_fact_index", { memoId: context.memoId, mapping: { ...MAPPING, attributeFieldIds: ["lead"] } })).rejects.toMatchObject({ code: "not_found" });
    expect(JSON.parse(context.sqlite.query("SELECT mapping_json FROM table_fact_sources").get().mapping_json).attributeFieldIds).toEqual(["rule", "lead"]);
  });

  // Runs a call again and again. Each time something else happens one statement later,
  // until it happens only after the call is over.
  const atEveryStep = async (sharedStorage, prepare, event, call, check) => {
    const start = await ready({ sharedStorage });
    await prepare?.(start);
    let steps = 0;
    for (let step = 0, over = false; !over; step++) {
      const context = { ...await fixture({ copyOf: start }), memoId: start.memoId };
      let seen = 0;
      let state = null;
      context.interruptBefore(/./, async () => {
        if (seen++ !== step) return;
        await event(context);
        state = index(context);
      }, Infinity);
      const result = await call(context).catch((error) => ({ error: error.code ?? String(error) }));
      context.interruptBefore(/./, () => {}, 0);
      over = seen <= step;
      if (!over) await check(context, result, state, step);
      steps = step;
    }
    // Every reading and writing step was tried.
    expect(steps).toBeGreaterThan(2);
  };
  const index = ({ sqlite }) => JSON.stringify([
    sqlite.query("SELECT * FROM table_fact_sources ORDER BY table_id").all(), sqlite.query("SELECT * FROM table_fact_entries ORDER BY table_id, record_id").all(),
  ]);
  const limitedTo = (context) => context.caller({ notebookAccess: [{ notebookId: "nb_a", read: true, write: true }], notebookAccessLevel: "write" });
  const PROSE = "Only prose now";
  const events = {
    "moves out of reach": ({ sqlite, memoId }) => { sqlite.query("UPDATE memos SET notebook_id = 'nb_other' WHERE id = ?").run(memoId); },
    "goes to the trash": ({ sqlite, memoId }) => { sqlite.query("UPDATE memos SET is_deleted = 1 WHERE id = ?").run(memoId); },
    "is deleted": ({ sqlite, memoId }) => { sqlite.query("DELETE FROM memos WHERE id = ?").run(memoId); },
    "stops being a table": ({ sqlite, memoId }) => {
      sqlite.query("DELETE FROM ee_table_heads WHERE table_id = ?").run(memoId);
      sqlite.query("UPDATE memo_contents SET content_markdown = ?, shared_table_revision = NULL, revision = revision + 1 WHERE memo_id = ?").run(PROSE, memoId);
    },
  };
  const states = {
    "an index that is up to date": undefined,
    "an index that is behind": (context) => replaceRule(context.call, context.memoId, "D-060"),
    "no index yet": ({ sqlite }) => { sqlite.exec("DELETE FROM table_fact_entries; UPDATE table_fact_sources SET built_version = NULL, built_layout = NULL"); },
    "a memo that is no table": (context) => events["stops being a table"](context),
  };

  for (const sharedStorage of [true, false]) {
    const kind = sharedStorage ? "shared storage" : "memo";
    for (const [name, event] of Object.entries(events)) {
      test(`${kind}: whenever a table ${name}, the answer is the one that holds afterwards`, async () => {
        for (const prepare of Object.values(states)) {
          for (const args of [{ subject: "會議室借用" }, {}]) {
            const ask = async (context) => {
              const id = JSON.stringify(context.memoId);
              const found = await limitedTo(context)("query_table_facts", args).catch((error) => ({ error: error.code }));
              return JSON.parse(JSON.stringify(found).replaceAll(id, '"it"'));
            };
            await atEveryStep(sharedStorage, prepare, event, ask, async (context, result, atEvent) => {
              // A caller who cannot reach the table any more learns nothing, and changes nothing in the index either.
              if (name !== "stops being a table") {
                expect(result).toEqual({ error: "not_found" });
                expect(index(context)).toBe(atEvent);
              }
              expect(result).toEqual(await ask(context));
            });
          }
        }
      }, 60_000);

      test(`${kind}: whenever a table ${name} while its index is set, there is no summary`, async () => {
        const next = { ...MAPPING, attributeFieldIds: ["lead"] };
        for (const prepare of [states["an index that is up to date"], ({ sqlite }) => { sqlite.exec("DELETE FROM table_fact_sources"); }]) {
          await atEveryStep(sharedStorage, prepare, event, (context) => limitedTo(context)("set_table_fact_index", { memoId: context.memoId, mapping: next }), async (context, result, atEvent) => {
            // revision_conflict comes from the first read of the table, as in every other table tool.
            expect(["not_found", "notebook_access_denied", "not_table", "revision_conflict"]).toContain(result.error);
            if (name !== "stops being a table") expect(index(context)).toBe(atEvent);
          });
        }
      }, 60_000);
    }

    test(`${kind}: whenever someone else sets or removes the mapping, a summary only ever describes the mapping it came with`, async () => {
      const mine = { ...MAPPING, attributeFieldIds: ["lead"], currentValues: ["有效", "待確認"] };
      const theirs = { ...MAPPING, attributeFieldIds: ["rule"], currentValues: ["待確認"], replacedValues: ["有效"] };
      const set = (context, mapping) => context.call("set_table_fact_index", { memoId: context.memoId, mapping });
      const expected = await set(await ready({ sharedStorage }), mine);
      const outcomes = new Set();
      for (const other of [theirs, null, mine]) {
        await atEveryStep(sharedStorage, undefined, (context) => set(context, other), (context) => set(context, mine), async (context, result) => {
          const { mapping_json: stored } = context.sqlite.query("SELECT mapping_json FROM table_fact_sources").get() ?? {};
          if (result.error) {
            outcomes.add(result.error);
            expect({ [result.error]: stored && JSON.parse(stored) }).toEqual(other ? { mapping_conflict: theirs } : { not_found: undefined });
          } else {
            outcomes.add("saved");
            expect({ ...result, memoId: expected.memoId }).toEqual(expected);
            expect(JSON.parse(stored)).toEqual(mine);
          }
        });
      }
      expect([...outcomes].sort()).toEqual(["mapping_conflict", "not_found", "saved"]);
    }, 60_000);

    test(`${kind}: whenever a mapped field is deleted, the summary names it`, async () => {
      const drop = async (context) => {
        const { memoId } = context;
        const page = await context.call("get_table_records", { memoId, limit: 1 });
        await context.call("update_table_schema", { memoId, expectedRevision: page.revision, operations: [{ op: "delete_field", fieldId: "lead" }] });
      };
      await atEveryStep(sharedStorage, undefined, drop, (context) => context.call("set_table_fact_index", { memoId: context.memoId, mapping: MAPPING }), async (context, result) => {
        if (result.error) expect(result.error).toBe("invalid_params");
        else expect(result.missingFieldIds).toEqual(["lead"]);
      });
    }, 60_000);
  }

  test("a table that never settles while its index is set gives no summary and says that the mapping is saved", async () => {
    const { call, memoId, interruptBefore, sqlite } = await ready();
    interruptBefore(/^\s*WITH scope/, async () => {
      await call("update_table_record", { memoId, recordId: "rec_D-003", expectedRevision: await revisionOf(call, memoId), cells: { rule: `${Math.random()}` } });
    }, Infinity);
    const mapping = { ...MAPPING, attributeFieldIds: ["lead"] };
    await expect(call("set_table_fact_index", { memoId, mapping })).rejects.toMatchObject({ code: "table_changing", message: expect.stringContaining("mapping is saved") });
    expect(JSON.parse(sqlite.query("SELECT mapping_json FROM table_fact_sources").get().mapping_json)).toEqual(mapping);
  });

  test("a table that goes away does not take the answer from the others", async () => {
    const context = await ready();
    const other = await addTable(context, [row("X-1", "有效", "會議室借用", "Other table", "Avery", "", "2026-01-01")]);
    await context.call("set_table_fact_index", { memoId: other, mapping: MAPPING });
    await context.call("update_table_record", { memoId: other, recordId: "rec_X-1", expectedRevision: await revisionOf(context.call, other), cells: { lead: "Blake" } });
    context.interruptBefore(/FROM ee_table_heads h/, () => { context.sqlite.query("DELETE FROM memos WHERE id = ?").run(other); });
    expect(entries(await context.call("query_table_facts", { subject: "會議室借用" }))).toEqual(["D-003"]);
  });

  test("an index built with older rules is rebuilt in both kinds of storage", async () => {
    for (const sharedStorage of [true, false]) {
      const { call, sqlite } = await ready({ sharedStorage });
      sqlite.exec("UPDATE table_fact_sources SET built_layout = json_set(built_layout, '$[0]', 0)");
      sqlite.exec("UPDATE table_fact_entries SET subject = 'old reading' WHERE entry = 'D-003'");
      expect((await call("query_table_facts", { subject: "會議室借用" })).facts[0].subject).toBe("會議室借用");
    }
  });
});

describe("when an entry starts and ends", () => {
  const asked = async (records, args = {}, mapping = MAPPING) => {
    const context = await fixture();
    const memoId = await addTable(context, records);
    const summary = await context.call("set_table_fact_index", { memoId, mapping });
    const ask = async (more) => (await context.call("query_table_facts", { limit: 100, ...args, ...more })).facts;
    return { ask, summary, context };
  };
  const brief = (facts) => facts.map(({ entry, validFrom, validTo, replacedBy, note, current }) => Object.fromEntries(
    Object.entries({ entry, validFrom, validTo, replacedBy, note, current }).filter(([, value]) => value !== undefined)));

  test("an entry that starts in the future does not apply yet, and the one it replaces still does", async () => {
    const { ask, context } = await asked([
      row("F-1", "已取代", "Fees", "10", "Avery", "", "2026-01-01 09:00"),
      row("F-2", "有效", "Fees", "20", "Avery", "F-1", "2999-01-01 09:00"),
      row("F-3", "有效", "Desk", "left", "Avery", "", "2026-01-01 09:00"),
      row("F-4", "有效", "Desk", "right", "Avery", "F-3", "2999-01-01 09:00"),
    ]);
    expect(brief(await ask({ subject: "Fees" }))).toEqual([
      { entry: "F-1", validFrom: "2026-01-01T09:00+08:00", validTo: "2999-01-01T09:00+08:00", replacedBy: "F-2" },
    ]);
    expect(brief(await ask({ subject: "Desk" }))).toEqual([
      { entry: "F-3", validFrom: "2026-01-01T09:00+08:00", validTo: "2999-01-01T09:00+08:00", replacedBy: "F-4" },
    ]);
    expect(brief(await ask({ subject: "Fees", at: "2999-01-01" }))).toMatchObject([{ entry: "F-2" }]);
    const later = async (more) => (await context.call("query_table_facts", more)).startingLater;
    expect([await later({ subject: "Fees" }), await later({}), await later({ text: "right" }), await later({ subject: "Desk", history: true })]).toEqual([1, 2, 1, undefined]);
    expect(brief(await ask({ subject: "Fees", history: true }))).toMatchObject([
      { entry: "F-2", current: false, note: "not in force yet" }, { entry: "F-1", current: true },
    ]);
  });

  test("an entry with several replacements ends at the first one and names them all", async () => {
    const { ask } = await asked([
      row("S-1", "已取代", "Shift", "one team", "Avery", "", "2026-01-01 09:00"),
      row("S-2", "有效", "Late shift", "team two", "Avery", "S-1", "2026-03-01 09:00"),
      row("S-3", "有效", "Early shift", "team one", "Avery", "S-1", "2026-02-01 09:00"),
    ]);
    expect(brief(await ask({ subject: "Shift", at: "2026-01-15" }))).toEqual([{
      entry: "S-1", validFrom: "2026-01-01T09:00+08:00", validTo: "2026-02-01T09:00+08:00", replacedBy: "S-3", note: "also replaced by S-2",
    }]);
    expect((await ask({ subject: "Shift", at: "2026-02-15" })).map((fact) => fact.entry)).toEqual(["S-3"]);
  });

  test("a replacement dated before the entry it replaces gives no end date", async () => {
    const { ask } = await asked([
      row("R-1", "已取代", "Rent", "low", "Avery", "", "2026-05-01 09:00"),
      row("R-2", "有效", "Rent", "high", "Avery", "R-1", "2026-04-01 09:00"),
    ]);
    const note = "R-2 replaces it but starts earlier, so the end is not certain";
    expect(brief(await ask({ subject: "Rent", at: "2026-06-01" }))).toEqual([
      { entry: "R-1", validFrom: "2026-05-01T09:00+08:00", replacedBy: "R-2", note },
      { entry: "R-2", validFrom: "2026-04-01T09:00+08:00" },
    ]);
    expect((await ask({ subject: "Rent" })).map((fact) => fact.entry)).toEqual(["R-2"]);
  });

  test("a replacement written with only a day counts from the same day on", async () => {
    const { ask } = await asked([
      row("T-1", "已取代", "Tea", "green", "Avery", "", "2026-05-01 14:30"),
      row("T-2", "有效", "Tea", "black", "Avery", "T-1", "2026-05-01"),
      row("T-3", "已取代", "Milk", "cow", "Avery", "", "2026-05-01"),
      row("T-4", "有效", "Milk", "oat", "Avery", "T-3", "2026-05-01"),
    ]);
    for (const at of ["2026-05-01", "2026-05-01 18:00", undefined]) {
      expect((await ask({ subject: "Tea", at })).map((fact) => [fact.entry, fact.note])).toEqual([["T-2", undefined]]);
      expect((await ask({ subject: "Milk", at })).map((fact) => [fact.entry, fact.note])).toEqual([["T-4", undefined]]);
    }
  });

  test("a date that does not exist is reported and not used", async () => {
    const { ask, summary } = await asked([
      row("B-1", "有效", "Bins", "blue", "Avery", "", "2026-02-30 09:00"),
      row("B-2", "有效", "Bells", "loud", "Avery", "", ""),
    ]);
    expect(summary).toMatchObject({ entriesWithoutDate: 1, entriesWithUnreadableDate: 1 });
    expect((await ask({ subject: "Bins" }))[0].note).toBe("start date cannot be read");
    expect((await ask({ subject: "Bells" }))[0].note).toBe("start not recorded");
  });

  test("the set-up answer counts numbers that are used twice", async () => {
    const records = [row("N-1", "有效", "Keys", "a", "Avery", "", "2026-01-01"), row("n1", "有效", "Locks", "b", "Avery", "", "2026-01-01")];
    expect((await asked(records)).summary).toMatchObject({ entriesWithSameNumber: 2 });
    expect((await asked(RECORDS)).summary).not.toHaveProperty("entriesWithSameNumber");
  });

  test("agrees with a separate reading of random tables", async () => {
    let seed = 7;
    const pick = (count) => { seed = (seed * 48271) % 2147483647; return seed % count; };
    const context = await fixture();
    const clock = (minutes) => new Date(Date.UTC(2026, 0, 1) + minutes * 60_000).toISOString().slice(0, 16).replace("T", " ");
    for (let round = 0; round < 25; round++) {
      const records = Array.from({ length: 14 }, (_, index) => {
        const minutes = pick(40) === 0 ? null : pick(9) === 0 ? 525_600_000 + pick(5000) : pick(12) * 720 + pick(2) * 75;
        const start = minutes === null ? "" : pick(4) === 0 ? clock(minutes).slice(0, 10) : clock(minutes);
        const old = Array.from({ length: pick(3) }, () => `E-${round}-${pick(14)}`).join("、");
        return row(`E-${round}-${index}`, ["有效", "有效", "已取代", "已取代", "已取代", "待確認"][pick(6)], `Topic ${pick(4)}`, `v${index}`, "Avery", old, start);
      });
      const memoId = await addTable(context, records);
      await context.call("set_table_fact_index", { memoId, mapping: MAPPING });
      const asks = [undefined, ...Array.from({ length: 12 }, () => pick(13) * 720 + pick(3) * 45)];
      for (const minutes of asks) {
        const at = minutes === undefined ? undefined : clock(minutes);
        const found = entries(await context.call("query_table_facts", { memoId, at, limit: 100 }));
        expect({ round, at, found }).toEqual({ round, at, found: fromRows(records, at === undefined ? undefined : local(at)) });
      }
      const history = await context.call("query_table_facts", { memoId, history: true, limit: 100 });
      for (const fact of history.facts) {
        if (!fact.validTo || !fact.validFrom) continue;
        const shared = Math.min(fact.validTo.length, fact.validFrom.length, 16);
        expect(fact.validTo.slice(0, shared) >= fact.validFrom.slice(0, shared)).toBe(true);
      }
      expect(history.facts.filter((fact) => fact.current).map((fact) => fact.entry).sort()).toEqual(fromRows(records));
      await context.call("set_table_fact_index", { memoId, mapping: null });
    }
  });
});

describe("safety", () => {
  test("shows only tables that the token can read", async () => {
    const context = await ready();
    const other = await addTable(context, [row("X-1", "有效", "Secret", "hidden", "Avery", "", "2026-01-01")], { notebook: "nb_other" });
    await context.call("set_table_fact_index", { memoId: other, mapping: MAPPING });
    expect((await context.call("query_table_facts", { subject: "Secret" })).total).toBe(1);
    const limited = context.caller({ notebookAccess: [{ notebookId: "nb_a", read: true, write: false }] });
    expect((await limited("query_table_facts", { subject: "Secret" })).total).toBe(0);
    await expect(limited("query_table_facts", { memoId: other })).rejects.toMatchObject({ code: "not_found" });
    await expect(limited("set_table_fact_index", { memoId: context.memoId, mapping: null })).rejects.toMatchObject({ status: 403 });
    await expect(context.caller({ workspaceId: "ws_b" })("query_table_facts", {})).rejects.toMatchObject({ code: "not_found" });
    for (const scopes of [["read:memos"], ["write:memos"]]) {
      await expect(context.caller({ scopes })("set_table_fact_index", { memoId: context.memoId, mapping: MAPPING })).rejects.toMatchObject({ status: 403 });
    }
    context.sqlite.query("UPDATE memos SET is_deleted = 1 WHERE id = ?").run(other);
    expect((await context.call("query_table_facts", { subject: "Secret" })).total).toBe(0);
  });

  test("rejects a mapping that does not fit the table", async () => {
    const { call, memoId } = await ready();
    for (const mapping of [
      {}, { ...MAPPING, subjectFieldId: "nope" }, { ...MAPPING, attributeFieldIds: [] }, { ...MAPPING, attributeFieldIds: ["nope"] },
      { ...MAPPING, ignoreFieldId: "topic" }, { ...MAPPING, subjectFieldId: "test" }, { ...MAPPING, replacedValues: ["有效"] },
      { ...MAPPING, currentValues: undefined }, { ...MAPPING, entryFieldId: undefined }, { ...MAPPING, utcOffset: "Taipei" }, { ...MAPPING, extra: 1 },
    ]) await expect(call("set_table_fact_index", { memoId, mapping })).rejects.toMatchObject({ code: "invalid_params" });
    for (const at of [
      "someday soon", "2026-01-31 or so", "on 2026-01-31", "2026-01-31 9", "2026-01-31 10:00-12:30", "2026-01-31 - 2026-02-05",
      "2026-01-31T09:30+8:00", "2026-01-31T09:30+25:00", "2026-01-31 09:30 JST", "2026-01-31 09:30 pm", "2026-01-31 09:30 UTC+8 (noon)",
    ]) await expect(call("query_table_facts", { at })).rejects.toMatchObject({ code: "invalid_params" });
    await expect(call("query_table_facts", { at: "2026-01-01", history: true })).rejects.toMatchObject({ code: "invalid_params" });
    expect(entries(await call("query_table_facts", { subject: "會議室借用" }))).toEqual(["D-003"]);
    expect(await call("set_table_fact_index", { memoId, mapping: null })).toEqual({ memoId, removed: true });
    await expect(call("query_table_facts", {})).rejects.toMatchObject({ code: "not_found" });
  });

  test("a lookup and a refresh after an edit use indexes and do not read the other entries", async () => {
    const { call, memoId, log, sqlite } = await ready();
    await call("update_table_record", { memoId, recordId: "rec_D-002", expectedRevision: await revisionOf(call, memoId), cells: { rule: "changed" } });
    log.length = 0;
    await call("query_table_facts", { subject: "會議室借用", history: true });
    const plans = log.filter((sql) => /table_fact_entries/.test(sql)).map((sql) => sqlite.query(`EXPLAIN QUERY PLAN ${sql}`).all().map((step) => step.detail));
    const steps = plans.flat().filter((step) => /^(SCAN|SEARCH) (e|old|newer|r|table_fact_\w+)\b/.test(step));
    expect(log.some((sql) => ANSWER.test(sql))).toBe(true);
    expect(steps.length).toBeGreaterThan(8);
    expect(steps.filter((step) => step.startsWith("SCAN") || /\(table_id=\?\)/.test(step)).filter((step) => !/table_fact_sources/.test(step))).toEqual([]);
  });

  test("every statement finds a table's note by its id, so the other notes in the workspace cost nothing", async () => {
    const { call, caller, memoId, log, sqlite } = await ready();
    log.length = 0;
    await call("set_table_fact_index", { memoId, mapping: MAPPING });
    await call("update_table_record", { memoId, recordId: "rec_D-002", expectedRevision: await revisionOf(call, memoId), cells: { rule: "changed" } });
    const limited = caller({ notebookAccess: [{ notebookId: "nb_a", read: true, write: true }] });
    for (const ask of [call, limited]) {
      await ask("query_table_facts", { subject: "會議室借用" });
      await ask("query_table_facts", { memoId, text: "清潔" });
    }
    const steps = log.filter((sql) => /table_fact_/.test(sql) && /\bmemos m\b/.test(sql))
      .flatMap((sql) => sqlite.query(`EXPLAIN QUERY PLAN ${sql}`).all().map((step) => step.detail)).filter((step) => /^(SCAN|SEARCH) m\b/.test(step));
    expect(steps.length).toBeGreaterThan(15);
    expect(steps.filter((step) => !step.endsWith("(id=?)"))).toEqual([]);
  });

  test("makes no network request", async () => {
    const network = spyOn(globalThis, "fetch");
    const { call } = await ready();
    await call("query_table_facts", { subject: "會議室借用", history: true });
    expect(network).not.toHaveBeenCalled();
    network.mockRestore();
  });
});

describe("dates in cells", () => {
  const utc = (text, offset = 480) => parseFactTime(text, offset)?.at ?? null;
  test("reads common forms and their offsets", () => {
    expect(utc("2026-01-31 09:30")).toBe("2026-01-31T01:30:00.000Z");
    expect(utc("2026-01-31 09:30 (UTC+8)", 0)).toBe("2026-01-31T01:30:00.000Z");
    expect(utc("2026-01-31 09:30 UTC+8", 0)).toBe("2026-01-31T01:30:00.000Z");
    expect(utc("2026-01-31 09:30 UTC")).toBe("2026-01-31T09:30:00.000Z");
    expect(utc("2026-01-31T09:30:15Z")).toBe("2026-01-31T09:30:15.000Z");
    expect(utc("2026-01-31T09:30:15.250-05:30")).toBe("2026-01-31T15:00:15.000Z");
    expect(utc("2026年1月31日 09：30")).toBe("2026-01-31T01:30:00.000Z");
    expect(utc("2026-01-31 10:00-12:30")).toBe("2026-01-31T02:00:00.000Z");
    expect(utc("Avery (replaced by D-20260122-07)／2026-01-31 09:30")).toBe("2026-01-31T01:30:00.000Z");
    expect(parseFactTime("2026/1/31", 480)).toEqual({ at: "2026-01-30T16:00:00.000Z", day: true });
  });
  test("does not make a date out of something else", () => {
    for (const text of ["", "soon", "2026-02-30", "2026-13-01", "2026-01-31 25:00", "D-20260131-01", "12026-01-31"]) expect(utc(text)).toBeNull();
  });
  test("refuses times and offsets that do not exist", () => {
    for (const text of [
      "2026-01-31 09:60", "2026-01-31 24:00", "2026-01-31 09:30:60", "2026-01-31T09:30:75Z", "0026-01-31",
      "2026-01-31 09:30 (UTC+8:75)", "2026-01-31T09:30+08:75", "2026-01-31 09:30 UTC+15", "2026-01-31 09:30 UTC+88888",
    ]) expect({ text, at: utc(text) }).toEqual({ text, at: null });
    expect(["+08:75", "+14:01", "-12:30", "+15", "8", "+08:", "+8:0", "+080", "+800", "+08:10", "+08:00:00", "08:00", "+ 8"].map(parseUtcOffset)).toEqual(Array(13).fill(null));
    expect(["+08:00", "+5:30", "+0545", "-12", "+14:00", "-00:00"].map(parseUtcOffset)).toEqual([480, 330, 345, -720, 840, 0]);
  });
  test("an offset or a time that is written but cannot be read is never dropped", () => {
    for (const text of [
      "2026-01-31T09:30+8:00", "2026-01-31T09:30+8", "2026-01-31T09:30+080", "2026-01-31T09:30+08:", "2026-01-31T09:30+08:0", "2026-01-31T09:30+08:00:00",
      "2026-01-31T09:30+25:00", "2026-01-31T09:30-25:00", "2026-01-31T09:30-8:00", "2026-01-31T09:30Z+8", "2026-01-31 09:30 +8", "2026-01-31 09:30 UTC8",
      "2026-01-31 09:30 UTC+", "2026-01-31 09:30 UTC+13:37", "2026-01-31 09:30 (GMT+8:0)", "2026-01-31 UTC+99", "2026-01-31+99:00", "2026-01-31 +3 days",
      "2026-01-31 09:30-08:00", "2026-01-31 09:30 -0800", "2026-01-31 22:00-02:00",
      "2026-01-31 09:30 JST", "2026-01-31 09:30 (EST)", "2026-01-31 09:30 [Asia/Tokyo]", "2026-01-31 09:30 (日本時間)", "2026-01-31 09:30 美東時間",
      "2026-01-31 09:30 PM", "2026-01-31 9:30 p.m.", "2026-01-31T9", "2026-01-31T09", "2026-01-31 10:0", "2026-01-31 10:000", "2026-01-31 10:00:5", "2026-01-31 10:00:599",
    ]) expect({ text, cell: utc(text) }).toEqual({ text, cell: null });
  });
  test("reads every way to write an offset that exists, and leaves other text alone", () => {
    for (const [text, at] of [
      ["2026-01-31T09:30+08", "01:30"], ["2026-01-31 09:30 +0800", "01:30"], ["2026-01-31 09:30 GMT+08:00", "01:30"], ["2026-01-31 09:30（UTC＋8）", "01:30"],
      ["2026-01-31 09:30 UTC\u22125", "14:30"], ["2026-01-31T09:30-0530", "15:00"], ["2026-01-31T09:30:00z", "09:30"], ["2026-01-31 09:30 UTC, Avery", "09:30"],
      ["2026-01-31 09:30 UTC+8 Avery", "01:30"], ["2026-01-31 09:30 UTC+8, 3 votes", "01:30"], ["2026-01-31 09:30 +08|Avery", "01:30"],
    ]) for (const offset of [0, 480]) expect({ text, at: utc(text, offset) }).toEqual({ text, at: `2026-01-31T${at}:00.000Z` });
    for (const text of [
      "2026-01-31 09:30 Avery/Blake", "2026-01-31 09:30-10:15", "2026-01-31 09:30\u201312:30", "2026-01-31 09:30 - 2026-02-01 08:00", "2026-01-31 09:30: noted",
      "2026-01-31 09:30 (3 votes)", "2026-01-31 09:30 會議時間", "2026-01-31 09:30 TBD", "2026-01-31 09:30 - noted",
    ]) expect({ text, at: utc(text) }).toEqual({ text, at: "2026-01-31T01:30:00.000Z" });
    for (const text of ["2026-01-31：noted", "2026-01-31 - 2026-02-05", "2026-01-31~2026-02-05", "2026-01-31 (3 votes)", "2026-01-31 Avery"]) {
      expect({ text, ...parseFactTime(text, 480) }).toEqual({ text, at: "2026-01-30T16:00:00.000Z", day: true });
    }
  });
  test("a day or time that is asked about has to be nothing else", () => {
    const asked = (text) => parseWholeFactTime(text, 480)?.at ?? null;
    expect(["2026-01-31", " 2026/1/31 ", "2026年1月31日"].map(asked)).toEqual(Array(3).fill("2026-01-30T16:00:00.000Z"));
    expect(["2026-01-31 09:30", "2026-01-31T09:30+08:00", "2026-01-31 09:30 (UTC+8)", "2026-01-31T01:30Z"].map(asked)).toEqual(Array(4).fill("2026-01-31T01:30:00.000Z"));
    // Nobody asks about a range, so here a minus is always an offset.
    expect(asked("2026-01-31 09:30 -08:00")).toBe("2026-01-31T17:30:00.000Z");
    for (const text of ["2026-01-31x", "x2026-01-31", "2026-01-31 09:30 Avery", "2026-01-31 2026-02-01", "2026-01-31 09:30 UTC+8 UTC+9", "2026-01-31 0930", "2026-01-31 -8:00"]) {
      expect({ text, at: asked(text) }).toEqual({ text, at: null });
    }
  });
});
