import { afterAll, beforeAll, expect, test } from "bun:test";
import { callMcpTool } from "../apps/api/src/index.ts";
import { deleteFilesLeftOver } from "../apps/api/src/file-deletions.ts";
import { deleteMemosRecord, emptyTrashMemosRecord, moveMemosToNotebook, restoreMemosRecord } from "../apps/api/src/memo-service.ts";
import { setMemoOriginal } from "../apps/api/src/original-texts.ts";
import { openLocalD1 } from "./fixtures/local-d1.mjs";

const auth = {
  kind: "agent", actorType: "agent", actorId: "tok", username: "agent", displayName: null,
  scopes: ["read:memos", "write:memos", "read:notebooks", "write:notebooks"], workspaceId: "ws", role: "member", notebookAccess: null,
};
let local;
let call;
beforeAll(async () => {
  local = await openLocalD1();
  const { db } = local;
  call = (tool, args) => local.measure(() => callMcpTool({ env: { storage: { db, resources: {} } }, get: (key) => (key === "auth" ? auth : undefined) }, auth, tool, args));
  const notes = Array.from({ length: 660 }, (_, index) => index < 60
    ? { id: `law_${String(index).padStart(2, "0")}`, notebook: "laws", text: `${index === 59 ? "第一百十條" : "第 11 條"}\n設計規定。\n\n第 200 條\n${"文字。".repeat(200)}` }
    : { id: `memo_${index}`, notebook: "nb", text: "第 110 條 設計規定" });
  await db.batch([
    db.prepare("INSERT INTO workspaces (id, name, is_personal) VALUES ('ws', 'Test', 1)"),
    db.prepare("INSERT INTO notebooks (id, workspace_id, name, sort_order, created_at, updated_at) VALUES ('nb', 'ws', 'Notes', 0, '', ''), ('laws', 'ws', 'Laws', 0, '', ''), ('empty', 'ws', 'Empty', 0, '', '')"),
    db.prepare("INSERT INTO original_notebooks VALUES ('laws')"),
    db.prepare("INSERT INTO memos (id, workspace_id, notebook_id, title) SELECT json_extract(value, '$.id'), 'ws', json_extract(value, '$.notebook'), 'Note' FROM json_each(?)").bind(JSON.stringify(notes)),
    db.prepare("INSERT INTO memo_contents (memo_id, content_json, content_markdown, content_hash) SELECT json_extract(value, '$.id'), '{}', json_extract(value, '$.text'), 'hash' FROM json_each(?)").bind(JSON.stringify(notes)),
  ]);
}, 60_000);
afterAll(() => local?.dispose());

test("the database picks the notes that hold an article, whatever its spelling", async () => {
  const { result, queries, rowsRead } = await call("find_original_passages", { query: "第 110 條" });
  expect(result).toMatchObject({ passages: [{ memoId: "law_59", section: "第一百十條" }] });
  // Without that, the first twenty notes would come back empty, with a cursor.
  expect(result).not.toHaveProperty("nextCursor");
  expect(queries).toBe(1);
  // The originals, and none of the other notes.
  expect(rowsRead).toBeLessThan(400);
});

test("an article whose number is partly formatted is found as well", async () => {
  const { db } = local;
  const texts = { law_57: "第1**1**1條\n甲", law_58: "第[11](https://example.com/law)<u>2</u>條\n甲", law_56: "第十一\u200b三條\n甲" };
  await db.batch(Object.entries(texts).map(([id, text]) => db.prepare("UPDATE memo_contents SET content_markdown = ? WHERE memo_id = ?").bind(text, id)));
  for (const [query, memoId, section] of [["第 111 條", "law_57", "第111條"], ["第一百一十二條", "law_58", "第112條"]]) {
    expect((await call("find_original_passages", { query })).result.passages).toMatchObject([{ memoId, section }]);
  }
  expect((await call("find_original_passages", { query: "第 1 條" })).result).toEqual({ passages: [] });
});

test("a question with many references is not more than D1 takes", async () => {
  const query = Array.from({ length: 8 }, (_, index) => `第 ${1010 + index} 條第 ${110 + index} 項`).join(" ");
  expect((await call("find_original_passages", { query })).result).toEqual({ passages: [] });
});

test("one page of one note does not read the others", async () => {
  const { result, rowsRead } = await call("find_original_passages", { memoId: "law_59", paragraph: 2 });
  expect(result.passages).toHaveLength(1);
  expect(rowsRead).toBeLessThan(12);
});

test("deleting an empty notebook looks only around it", async () => {
  const { result, rowsRead } = await call("delete_notebook", { notebookId: "empty" });
  expect(result).toMatchObject({ deleted: true });
  expect(rowsRead).toBeLessThan(100);
  await expect(call("delete_notebook", { notebookId: "laws" })).rejects.toMatchObject({ code: "notebook_not_empty" });
});

test("a deletion takes the files from the notes first, and a mark does not wait for it", async () => {
  const { db } = local;
  const agent = { actorType: "agent", actorId: "tok", viaTool: true };
  const files = (ids) => ids.map((id) => db.prepare("INSERT INTO resources (id, memo_id, object_key, kind) VALUES (?, ?, ?, 'attachment')").bind(`res_${id}`, id, `key_${id}`));
  const code = (promise) => promise.then(() => "done", (error) => error.code ?? String(error));
  const count = async (table) => (await db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).first()).count;
  const deleted = [];
  let during = () => undefined;
  const env = { storage: { db, resources: { delete: async (keys) => { await during(); deleted.push(...keys); } } } };

  await db.batch([
    ...files(["memo_100", "memo_101", "memo_102", "memo_103", "memo_104", "memo_105", "law_01"]),
    db.prepare("UPDATE memos SET is_deleted = 1 WHERE id IN ('memo_100', 'memo_101', 'memo_103')"),
    db.prepare("INSERT INTO deleted_files VALUES ('builtin', 'key_memo_105', '2026-01-01', '2026-01-01')"),
  ]);
  const answers = [];
  during = async () => {
    expect((await db.prepare("SELECT object_key FROM deleted_files ORDER BY object_key").all()).results.map((row) => row.object_key)).toEqual(["key_memo_100", "key_memo_105"]);
    await restoreMemosRecord(db, "ws", ["memo_103"], agent);
    answers.push(await code(setMemoOriginal(db, "ws", "memo_103", true, agent)), await code(moveMemosToNotebook(db, "ws", ["memo_102"], "laws", agent, "agent")));
  };
  expect(await deleteMemosRecord(env, "ws", ["memo_100"], true, agent)).toBe(1);
  expect({ answers, deleted }).toEqual({ answers: ["done", "done"], deleted: ["key_memo_100"] });
  // A listed file does not come back with its note.
  await db.batch(["memo_104", "memo_105"].flatMap((id) => [db.prepare("UPDATE memos SET is_deleted = 1 WHERE id = ?").bind(id), db.prepare("UPDATE resources SET is_deleted = 1 WHERE memo_id = ?").bind(id)]));
  await restoreMemosRecord(db, "ws", ["memo_104", "memo_105"], agent);
  expect((await db.prepare("SELECT memo_id FROM resources WHERE is_deleted = 0 ORDER BY memo_id").all()).results.map((row) => row.memo_id)).toEqual(["law_01", "memo_101", "memo_102", "memo_103", "memo_104"]);

  during = () => { throw new Error("storage unavailable"); };
  const { queries, rowsRead, rowsWritten } = await local.measure(() => emptyTrashMemosRecord(env, "ws", agent));
  // It looks at the trash and what belongs to it, and at none of the other notes.
  expect({ queries: queries < 25, rowsRead: rowsRead < 150, rowsWritten: rowsWritten < 60 }).toEqual({ queries: true, rowsRead: true, rowsWritten: true });
  expect({ deleted, listed: await count("deleted_files") }).toEqual({ deleted: ["key_memo_100"], listed: 2 });
  during = () => undefined;
  await deleteFilesLeftOver(env);
  await db.prepare("UPDATE deleted_files SET due_at = '2026-01-01'").run();
  await deleteFilesLeftOver(env);
  expect({ deleted, listed: await count("deleted_files") }).toEqual({ deleted: ["key_memo_100", "key_memo_105", "key_memo_101"], listed: 0 });

  await db.prepare("UPDATE memos SET is_deleted = 1 WHERE id = 'law_01'").run();
  expect(await code(emptyTrashMemosRecord(env, "ws", agent))).toBe("original_text");
  expect(await code(deleteMemosRecord(env, "ws", ["law_01"], true, agent))).toBe("original_text");
  expect({ deleted: deleted.length, listed: await count("deleted_files") }).toEqual({ deleted: 3, listed: 0 });
  // With nothing to do, a look at the list costs next to nothing.
  const idle = await local.measure(() => deleteFilesLeftOver(env));
  expect({ queries: idle.queries, rowsRead: idle.rowsRead < 5 }).toEqual({ queries: 1, rowsRead: true });
});
