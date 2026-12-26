import { Database } from "bun:sqlite";
import { beforeAll, describe, expect, spyOn, test } from "bun:test";
import { serializeTableDocument } from "@edgeever/shared";
import { globSync, readFileSync } from "node:fs";
import { callMcpTool } from "./index.ts";
import { createMemoRecord } from "./memo-service.ts";
import { formatFactTime, parseFactTime } from "./table-fact-rules.ts";
import { runOnlineTableMigration } from "./table-storage-migration.ts";

const migrations = globSync("migrations/*.sql").sort().map((path) => readFileSync(path, "utf8"));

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

const fixture = async ({ sharedStorage = true } = {}) => {
  const sqlite = new Database(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (const sql of migrations) sqlite.exec(sql);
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
      const results = /^\s*(SELECT|WITH)/i.test(s.sql) || /\bRETURNING\b/i.test(s.sql) ? sqlite.query(s.sql).all(...s.bindings) : [];
      const changes = results.length ? 0 : sqlite.query(s.sql).run(...s.bindings).changes;
      return { results, success: true, meta: { changes } };
    }))(),
  };
  if (sharedStorage) for (let step = 0; step < 20; step++) if ((await runOnlineTableMigration(db, 100)).phase === "active") break;
  const caller = (options = {}) => {
    const auth = {
      kind: "agent", actorType: "agent", actorId: "tok", username: "agent", displayName: null,
      scopes: ["read:memos", "write:memos"], workspaceId: "ws_a", role: "member", notebookAccess: null, ...options,
    };
    const context = { env: { storage: { db, resources: {} } }, get: (key) => (key === "auth" ? auth : undefined) };
    return (tool, args = {}) => callMcpTool(context, auth, tool, args);
  };
  return { sqlite, db, log: owner.log, caller, call: caller() };
};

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
  const rows = records.map((record) => record.cells).filter((cells) => !cells.test);
  if (at === undefined) return rows.filter((cells) => cells.state === "有效").map((cells) => cells.no).sort();
  return rows.filter((cells) => {
    if (cells.state === "待確認") return false;
    const from = local(cells.from);
    if (from !== null && from > at) return false;
    if (cells.state === "有效") return true;
    const ends = rows.filter((other) => other.state !== "待確認" && other.old.split("、").includes(cells.no)).map((other) => local(other.from));
    return ends.length === 0 || Math.min(...ends) > at;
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
    const size = (value) => JSON.stringify(value).length;
    const paged = size(await context.call("get_table_records", { memoId: context.memoId, limit: 100 }));
    for (const topic of new Set(RECORDS.map((record) => record.cells.topic))) {
      expect(size(await context.call("query_table_facts", { subject: topic, history: true }))).toBeLessThan(paged * 0.4);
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
    await expect(context.caller({ scopes: ["read:memos"] })("set_table_fact_index", { memoId: context.memoId, mapping: MAPPING })).rejects.toMatchObject({ status: 403 });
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
    await expect(call("query_table_facts", { at: "someday soon" })).rejects.toMatchObject({ code: "invalid_params" });
    await expect(call("query_table_facts", { at: "2026-01-01", history: true })).rejects.toMatchObject({ code: "invalid_params" });
    expect(entries(await call("query_table_facts", { subject: "會議室借用" }))).toEqual(["D-003"]);
    expect(await call("set_table_fact_index", { memoId, mapping: null })).toEqual({ memoId, removed: true });
    await expect(call("query_table_facts", {})).rejects.toMatchObject({ code: "not_found" });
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
});
