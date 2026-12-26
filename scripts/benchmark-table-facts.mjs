// Measures the table fact index on an invented register: how much smaller an answer is
// than paging through the table, and what queries cost next to 10,000 other notes. With --d1 it counts the rows and
// queries in Cloudflare's local D1 emulator instead of timing an in-process SQLite database.
// Usage: bun scripts/benchmark-table-facts.mjs [records=1000] [--d1]
import { Database } from "bun:sqlite";
import { serializeTableDocument } from "@edgeever/shared";
import { globSync, readFileSync } from "node:fs";
import { callMcpTool } from "../apps/api/src/index.ts";
import { createMemoRecord } from "../apps/api/src/memo-service.ts";
import { refreshFactOverviews } from "../apps/api/src/table-fact-overview.ts";
import { runOnlineTableMigration } from "../apps/api/src/table-storage-migration.ts";

const recordCount = Number(process.argv.slice(2).find((value) => !value.startsWith("--")) ?? 1_000);
const useD1 = process.argv.includes("--d1");

const openSqlite = () => {
  const sqlite = new Database(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (const file of globSync("migrations/*.sql").sort()) sqlite.exec(readFileSync(file, "utf8"));
  const wrap = (sql, values = []) => ({
    sql, values,
    bind: (...next) => wrap(sql, next),
    all: async () => ({ results: sqlite.query(sql).all(...values), success: true, meta: {} }),
    first: async (column) => { const row = sqlite.query(sql).get(...values) ?? null; return column === undefined ? row : row?.[column] ?? null; },
    run: async () => { sqlite.query(sql).run(...values); return { results: [], success: true, meta: {} }; },
  });
  return {
    db: {
      prepare: (sql) => wrap(sql),
      batch: async (statements) => sqlite.transaction(() => statements.map(({ sql, values }) => {
        const reads = /^\s*(SELECT|WITH)/i.test(sql) || /\bRETURNING\b/i.test(sql);
        const results = reads ? sqlite.query(sql).all(...values) : [];
        return { results, success: true, meta: { changes: reads ? results.length : sqlite.query(sql).run(...values).changes } };
      }))(),
    },
    measure: async (task) => { const started = performance.now(); const result = await task(); return { result, ms: performance.now() - started }; },
    dispose: () => {},
  };
};

const { db, measure, dispose } = useD1 ? await (await import("../tests/fixtures/local-d1.mjs")).openLocalD1() : openSqlite();
try {
  await db.batch([
    db.prepare("INSERT INTO workspaces (id, name, is_personal) VALUES ('ws', 'Benchmark', 1)"),
    db.prepare("INSERT INTO notebooks (id, workspace_id, name, sort_order, created_at, updated_at) VALUES ('nb', 'ws', 'Notes', 0, '', '')"),
  ]);
  const others = "SELECT value FROM json_each(?)";
  await db.batch([
    db.prepare(`INSERT INTO memos (id, workspace_id, notebook_id, title) SELECT 'memo_' || value, 'ws', 'nb', 'Note ' || value FROM (${others})`),
    db.prepare(`INSERT INTO memo_contents (memo_id, content_json, content_markdown, content_hash) SELECT 'memo_' || value, '{}', 'Note ' || value, value FROM (${others})`),
  ].map((statement) => statement.bind(JSON.stringify(Array.from({ length: 10_000 }, (_, index) => index)))));
  for (let step = 0; step < 50; step++) if ((await runOnlineTableMigration(db, 100)).phase === "active") break;

  const fields = [
    { id: "no", name: "編號", type: "text" }, { id: "state", name: "狀態", type: "select", options: ["有效", "已取代"] },
    { id: "topic", name: "主題", type: "text" }, { id: "rule", name: "內容", type: "text" },
    { id: "lead", name: "負責人", type: "select", options: ["Avery", "Blake", "Casey"] },
    { id: "old", name: "取代", type: "text" }, { id: "from", name: "開始", type: "text" }, { id: "seen", name: "Last checked", type: "text" },
  ];
  // Every topic has four versions, each of which replaces the one before.
  const topics = Math.ceil(recordCount / 4);
  const number = (index) => `D-${String(index + 1).padStart(5, "0")}`;
  const records = Array.from({ length: recordCount }, (_, index) => {
    const version = Math.floor(index / topics);
    const day = new Date(Date.UTC(2020 + version, 0, 1 + ((index % topics) % 360))).toISOString().slice(0, 10);
    return { id: `rec_${index}`, cells: {
      no: number(index), state: index + topics < recordCount ? "已取代" : "有效", topic: `第 ${index % topics + 1} 區清潔排程`,
      rule: `每週${"一二三四五六日"[(index + version) % 7]}上午完成，並在群組回報照片與未完成項目。Version ${version + 1} of this plan.`,
      lead: ["Avery", "Blake", "Casey"][index % 3], old: version ? number(index - topics) : "", from: `${day} 09:00`, seen: `${day}T01:00:00.000Z`,
    } };
  });
  const auth = {
    kind: "agent", actorType: "agent", actorId: "tok", username: "agent", displayName: null,
    scopes: ["read:memos", "write:memos"], workspaceId: "ws", role: "member", notebookAccess: null,
  };
  const context = { env: { storage: { db, resources: {} } }, get: (key) => (key === "auth" ? auth : undefined) };
  const call = (tool, args) => callMcpTool(context, auth, tool, args);
  const memoId = (await createMemoRecord(
    db, "ws",
    { notebookId: "nb", title: "Register", contentMarkdown: serializeTableDocument({ schemaVersion: 1, fields, records, view: { filters: [], sort: null } }) },
    { actorType: "user", actorId: "u" }, "test",
  )).id;
  const mapping = {
    subjectFieldId: "topic", attributeFieldIds: ["rule", "lead"], entryFieldId: "no", statusFieldId: "state",
    currentValues: ["有效"], replacedValues: ["已取代"], validFromFieldId: "from", replacesFieldId: "old", utcOffset: "+08:00", overview: {},
  };
  const cost = ({ ms, queries, rowsRead, rowsWritten }) =>
    `${useD1 ? `${rowsRead} rows read, ${rowsWritten} written, ${queries} queries, ` : ""}${ms.toFixed(1)} ms`;
  const median = (values) => [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)];
  const spread = (values, digits = 0) => `median ${median(values).toFixed(digits)}, max ${Math.max(...values).toFixed(digits)}`;

  console.log(`${useD1 ? "Local D1 emulator" : "In-process SQLite"}, ${recordCount} records, ${topics} topics`);
  console.log(`- first build: ${cost(await measure(() => call("set_table_fact_index", { memoId, mapping })))}`);

  const pages = [];
  const paging = await measure(async () => {
    for (let offset = 0; offset < recordCount; offset += 100) pages.push(JSON.stringify(await call("get_table_records", { memoId, limit: 100, offset })));
  });
  console.log(`- paging through the whole table: ${cost(paging)}`);

  // Characters by kind. A tokenizer spends some average number of tokens on each kind. Whatever
  // those averages are, the saving in tokens lies between the smallest and the largest saving of a
  // kind, as long as they are the same for both texts, which hold the same sort of rows.
  const kinds = { CJK: /[\p{Script=Han}\u3000-\u303f\uff00-\uffef]/gu, letters: /[A-Za-z]/g, digits: /[0-9]/g, "marks and spaces": /[^\p{Script=Han}\u3000-\u303f\uff00-\uffefA-Za-z0-9]/gu };
  const count = (text) => Object.fromEntries(Object.entries(kinds).map(([kind, pattern]) => [kind, text.match(pattern)?.length ?? 0]));
  const whole = count(pages.join(""));
  for (const [name, ask] of [
    ["what applies now for one subject", (index) => ({ subject: `第 ${index + 1} 區清潔排程` })],
    ["what applied on a day", (index) => ({ subject: `第 ${index + 1} 區清潔排程`, at: "2022-06-01" })],
    ["the history of one subject", (index) => ({ subject: `第 ${index + 1} 區清潔排程`, history: true })],
    ["a subject by two of its words", (index) => ({ subject: `排程 第${index + 1}區` })],
    ["a word anywhere", (index) => ({ text: `第 ${index + 1}` })],
    ["all that applies now, 100 of it", () => ({ limit: 100 })],
  ]) {
    const runs = [];
    for (let lookup = 0; lookup < 30; lookup++) runs.push(await measure(() => call("query_table_facts", { memoId, ...ask(Math.floor((lookup * topics) / 30)) })));
    if (runs.some((run) => !run.result.facts.length)) throw new Error(`No answer: ${name}`);
    const largest = runs.map((run) => JSON.stringify(run.result)).sort((left, right) => right.length - left.length)[0];
    const savings = Object.entries(count(largest)).map(([kind, size]) => [kind, 100 * (1 - size / whole[kind])]);
    const [kind, least] = savings.reduce((low, item) => (item[1] < low[1] ? item : low));
    console.log(`- ${name}: ${useD1 ? `rows read ${spread(runs.map((run) => run.rowsRead))}; queries ${spread(runs.map((run) => run.queries))}; ` : ""}ms ${spread(runs.map((run) => run.ms), 1)}; at least ${(Math.floor(least * 10) / 10).toFixed(1)}% smaller than paging (${kind})`);
  }

  console.log(`- overview, built for the first reader: ${cost(await measure(() => call("query_table_facts", { overview: true })))}`);
  const ready = [];
  for (let lookup = 0; lookup < 100; lookup++) ready.push(await measure(() => call("query_table_facts", { overview: true })));
  console.log(`- overview, prepared: ${useD1 ? `rows read ${spread(ready.map((run) => run.rowsRead))}; queries ${spread(ready.map((run) => run.queries))}; ` : ""}ms ${spread(ready.map((run) => run.ms), 1)}; ${JSON.stringify(ready[0].result).length} characters`);
  console.log(`- check for changes when there are none: ${cost(await measure(() => refreshFactOverviews(db)))}`);

  const { revision } = await call("get_table_records", { memoId, limit: 1 });
  await call("update_table_record", { memoId, recordId: "rec_0", expectedRevision: revision, cells: { rule: "Changed once" } });
  console.log(`- first question after one edit: ${cost(await measure(() => call("query_table_facts", { memoId, subject: "第 1 區清潔排程" })))}`);
  console.log(`- background rebuild of the overview after that edit: ${cost(await measure(() => refreshFactOverviews(db)))}`);
} finally {
  await dispose();
}
