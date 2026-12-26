import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { serializeTableDocument } from "@edgeever/shared";
import { callMcpTool } from "../apps/api/src/index.ts";
import { createMemoRecord } from "../apps/api/src/memo-service.ts";
import { refreshFactOverviews } from "../apps/api/src/table-fact-overview.ts";
import { runOnlineTableMigration } from "../apps/api/src/table-storage-migration.ts";
import { openLocalD1 } from "./fixtures/local-d1.mjs";

// D1 bills the rows a statement reads. A query plan that starts from the notes gives the same
// answers, so only this count shows it. The table here is small and the workspace is not.
const NOTES = 1_000;
const auth = {
  kind: "agent", actorType: "agent", actorId: "tok", username: "agent", displayName: null,
  scopes: ["read:memos", "write:memos"], workspaceId: "ws", role: "member", notebookAccess: null,
};
let local;
let memoId;
const call = (tool, args, caller = auth) =>
  callMcpTool({ env: { storage: { db: local.db, resources: {} } }, get: (key) => (key === "auth" ? caller : undefined) }, caller, tool, args);

beforeAll(async () => {
  local = await openLocalD1();
  const { db } = local;
  await db.batch([
    db.prepare("INSERT INTO workspaces (id, name, is_personal) VALUES ('ws', 'Test', 1)"),
    db.prepare("INSERT INTO notebooks (id, workspace_id, name, sort_order, created_at, updated_at) VALUES ('nb', 'ws', 'Notes', 0, '', '')"),
  ]);
  const numbers = JSON.stringify(Array.from({ length: NOTES }, (_, index) => index));
  await db.batch([
    db.prepare("INSERT INTO memos (id, workspace_id, notebook_id, title) SELECT 'memo_' || value, 'ws', 'nb', 'Note' FROM json_each(?)").bind(numbers),
    db.prepare("INSERT INTO memo_contents (memo_id, content_json, content_markdown, content_hash) SELECT 'memo_' || value, '{}', 'Note', value FROM json_each(?)").bind(numbers),
  ]);
  for (let step = 0; step < 50; step++) if ((await runOnlineTableMigration(db, 100)).phase === "active") break;
  const fields = ["no", "topic", "rule", "old"].map((id) => ({ id, name: id, type: "text" }));
  // The last one replaces the one on Topic 3.
  const records = Array.from({ length: 6 }, (_, index) => ({
    id: `rec_${index}`, cells: { no: `N-${index}`, topic: `Topic ${index === 5 ? 3 : index}`, rule: `Rule ${index}`, old: index === 5 ? "N-3" : "" },
  }));
  memoId = (await createMemoRecord(
    db, "ws", { notebookId: "nb", title: "Register", contentMarkdown: serializeTableDocument({ schemaVersion: 1, fields, records, view: { filters: [], sort: null } }) },
    { actorType: "user", actorId: "u" }, "test",
  )).id;
}, 60_000);
afterAll(() => local?.dispose());

describe("rows read by table facts in the local D1 emulator", () => {
  const limited = { ...auth, notebookAccess: [{ notebookId: "nb", read: true, write: true }] };
  const steps = [
    ["setting the index", () => ["set_table_fact_index", { memoId, mapping: { subjectFieldId: "topic", attributeFieldIds: ["rule"], entryFieldId: "no", replacesFieldId: "old", overview: {} } }]],
    ["the overview, built by the first reader", () => ["query_table_facts", { overview: true }]],
    ["one subject", () => ["query_table_facts", { memoId, subject: "Topic 3" }]],
    ["one subject in any table", () => ["query_table_facts", { subject: "Topic 3" }]],
    ["one subject, for a token limited to a notebook", () => ["query_table_facts", { subject: "Topic 3" }, limited]],
    ["its history", () => ["query_table_facts", { memoId, subject: "Topic 3", history: true }]],
    ["a word anywhere", () => ["query_table_facts", { text: "Rule" }]],
    ["a word that stands only in a replaced entry", () => ["query_table_facts", { text: "Rule 3" }]],
  ];
  for (const [name, step] of steps) {
    test(`${name} does not read the other notes`, async () => {
      const { rowsRead, result } = await local.measure(() => call(...step()));
      expect(result.facts?.length ?? 1).toBeGreaterThan(0);
      expect(rowsRead).toBeGreaterThan(0);
      expect(rowsRead).toBeLessThan(NOTES / 2);
    });
  }

  test("a prepared overview reads a few rows, and so does the check for changes that runs after every write", async () => {
    await call("query_table_facts", { overview: true });
    for (const caller of [auth, limited]) {
      const { rowsRead, queries, result } = await local.measure(() => call("query_table_facts", { overview: true }, caller));
      expect(result.overviews[0].items.length).toBe(5);
      // A limited token resolves its notebooks first.
      expect(queries).toBeLessThanOrEqual(caller === auth ? 1 : 3);
      expect(rowsRead).toBeLessThanOrEqual(caller === auth ? 10 : 20);
    }
    const { rowsRead, rowsWritten, result } = await local.measure(() => refreshFactOverviews(local.db));
    expect(result).toEqual({ refreshed: 0 });
    expect(rowsRead).toBeLessThanOrEqual(8);
    expect(rowsWritten).toBe(0);
  });

  test("the entry before comes with the answer in the same statement", async () => {
    for (const ask of [{ subject: "Topic 3" }, { text: "Rule 3" }]) {
      const { queries, result } = await local.measure(() => call("query_table_facts", { memoId, ...ask }));
      expect(result.facts).toMatchObject([{ facts: { rule: "Rule 5" }, previous: [{ facts: { rule: "Rule 3" }, entry: "N-3", recordId: "rec_3" }] }]);
      expect(queries).toBeLessThanOrEqual(2);
    }
  });

  test("the first question after an edit does not read the other notes", async () => {
    const { revision } = await call("get_table_records", { memoId, limit: 1 });
    await call("update_table_record", { memoId, recordId: "rec_5", expectedRevision: revision, cells: { rule: "Changed" } });
    const { rowsRead, result } = await local.measure(() => call("query_table_facts", { subject: "Topic 3" }));
    expect(result.facts[0].facts).toEqual({ rule: "Changed" });
    expect(rowsRead).toBeLessThan(NOTES / 2);
  });

  test("original texts are found, kept and left out without reading the other notes", async () => {
    const { db } = local;
    await db.batch([
      db.prepare("INSERT INTO notebooks (id, workspace_id, name, sort_order, created_at, updated_at) VALUES ('nb_laws', 'ws', 'Laws', 0, '', '')"),
      db.prepare("INSERT INTO original_notebooks (notebook_id) VALUES ('nb_laws')"),
    ]);
    const law = (await createMemoRecord(db, "ws", { notebookId: "nb_laws", title: "Law", contentMarkdown: "## Page 2\n\nArticle 1\nThe wording." }, { actorType: "user", actorId: "u" }, "test")).id;
    for (const [tool, args] of [
      ["find_original_passages", { query: "wording" }], ["find_original_passages", { memoId: law, page: 2 }], ["get_memo", { memoId: law }], ["query_table_facts", { subject: "Topic 3" }],
    ]) {
      const { rowsRead } = await local.measure(() => call(tool, args));
      expect({ tool, few: rowsRead < NOTES / 10 || rowsRead }).toEqual({ tool, few: true });
    }
    for (const memoId of [law, "memo_1"]) {
      const { rowsRead } = await local.measure(() => call("update_memo", { memoId, contentMarkdown: "Changed" }).catch((error) => expect(error.code).toBe("original_text")));
      expect(rowsRead).toBeLessThan(NOTES / 2);
    }
  });
});
