import { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { globSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEdgeEverClient } from "../../../packages/client/src/index.ts";
import { parsePosterDocument, parseTableDocument, serializeTableDocument } from "@edgeever/shared";
import { restoreJsonMemos, restoreJsonNotebooks } from "./backup-service.ts";
import { sha256 } from "./hash-utils.ts";
import { callMcpTool, fetchEdgeEverApp, listWritingRoutes } from "./index.ts";
import { MCP_TOOLS } from "./mcp-tools.ts";
import { createMemoRecord, deleteMemosRecord, emptyTrashMemosRecord, mergeMemosRecord, moveMemosToNotebook, restoreMemosRecord, updateMemoRecord } from "./memo-service.ts";
import { refreshMemoFingerprints } from "./memo-similarity-service.ts";
import { createNotebookRecord, restoreNotebookRecord, trashNotebookTree, updateNotebookRecord } from "./notebook-service.ts";
import { isOriginalSql, notWhileDeleting, setMemoOriginal } from "./original-texts.ts";
import { createAttachmentResource } from "./resource-service.ts";
import { createSelfHostedStorageAdapter } from "./self-hosted-storage-adapter.ts";
import { refreshFactOverviews } from "./table-fact-overview.ts";
import { runOnlineTableMigration } from "./table-storage-migration.ts";

const WORKSPACE = "ws_default";
const PERSON = { actorType: "user", actorId: "usr_1" };
const SCOPES = ["read:notebooks", "write:notebooks", "read:memos", "write:memos", "read:tags", "write:tags", "read:resources", "write:resources"];

// Invented texts in the form of a regulation, an official letter and the minutes of a recording.
const LAW = [
  "# 示範建築管理辦法", "", "## 第一章 總則", "", "第 1 條", "本辦法依示範法第 9 條訂定。", "",
  "第 2 條　本辦法用詞，定義如下：", "一、高層建築物：指高度在五十公尺以上之建築物。", "二、**防火區劃**：以防火牆\n區隔之範圍。", "",
  "第 2 條之 1", "樓地板面積超過\\*一千\\*平方公尺者，應設防火區劃。", "",
].join("\n");
const LETTER = [
  "## Page 1", "", "示範市政府　函", "", "主旨：貴公司申請變更設計一案，復如說明，請查照。", "", "第 1 頁，共 3 頁", "",
  "## Page 2", "", "說明：", "一、依據貴公司 1 月 5 日申請書辦理。", "", "二、請於文到 30 日內補正防火區劃圖說，逾期不予受理。", "",
  "## Page 3", "", "正本：示範股份有限公司", "",
].join("\n");
const MINUTES = "[00:00:05] 主席：開始開會。\n\n[00:12:30] 決議：外牆改用防火材料。\n\n會後補充，沒有時間。\n\n[01:02:03] 散會。";

const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const directories = [];
afterAll(() => directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true })));

const create = async () => {
  const directory = mkdtempSync(join(tmpdir(), "edgeever-originals-"));
  directories.push(directory);
  const sqlite = new Database(":memory:");
  for (const file of globSync("migrations/*.sql").sort()) sqlite.exec(readFileSync(file, "utf8"));
  sqlite.exec("PRAGMA foreign_keys = ON");
  const files = join(directory, "resources");
  mkdirSync(files);
  const storage = createSelfHostedStorageAdapter(sqlite, files);
  for (let step = 0; step < 20; step++) if ((await runOnlineTableMigration(storage.db, 100)).phase === "active") break;
  sqlite.exec(`
    INSERT INTO workspaces (id, name, is_personal) VALUES ('ws_other', 'Other', 1);
    INSERT INTO notebooks (id, workspace_id, parent_id, name, slug) VALUES
      ('nb_laws', '${WORKSPACE}', NULL, 'Laws', 'laws'), ('nb_fire', '${WORKSPACE}', 'nb_laws', 'Fire safety', 'fire'),
      ('nb_work', '${WORKSPACE}', NULL, 'Work', 'work'), ('nb_empty', '${WORKSPACE}', 'nb_laws', 'Nothing yet', 'empty'),
      ('nb_shelf', '${WORKSPACE}', NULL, 'Shelf', 'shelf'), ('nb_binder', '${WORKSPACE}', 'nb_shelf', 'Binder', 'binder'),
      ('nb_box', '${WORKSPACE}', NULL, 'Box', 'box'), ('nb_theirs', 'ws_other', NULL, 'Theirs', 'theirs');
  `);
  const addToken = async (name, scopes = SCOPES, notebooks = null) => sqlite.query(
    `INSERT INTO api_tokens (id, workspace_id, name, token_hash, scopes_json, notebook_access_json, notebook_access_level) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(`tok_${name}`, WORKSPACE, name, await sha256(`edgeever_token_${name}`), JSON.stringify(scopes), notebooks && JSON.stringify(notebooks), notebooks && "write");
  await addToken("agent");
  // The person's own sign-in, which the desktop app also lends to the agents that it starts.
  sqlite.exec(`INSERT INTO users (id, username, password_hash) VALUES ('usr_1', 'person', '-'); INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ('${WORKSPACE}', 'usr_1', 'owner')`);
  sqlite.query("INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES ('session_1', 'usr_1', ?, ?)").run(await sha256("signed-in"), new Date(Date.now() + 86_400_000).toISOString());
  await addToken("fire", SCOPES, [{ notebookId: "nb_fire", read: true, write: true }]);

  const { db } = storage;
  const { batch } = db;
  const state = { before: null };
  // Lets a test do something right before the transaction of a write.
  db.batch = async (statements) => {
    const { before } = state;
    if (before && statements.length > 1) {
      state.before = null;
      await before();
    }
    return batch.call(db, statements);
  };
  const send = async (method, path, body, token = "agent") => {
    const form = body instanceof FormData;
    const response = await fetchEdgeEverApp(new Request(`https://notes.example.com${path}`, {
      method, headers: { ...(token === "person" ? { Cookie: "edgeever_session=signed-in" } : { Authorization: `Bearer edgeever_token_${token}` }), Accept: "application/json, text/event-stream", ...(form || body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: form ? body : JSON.stringify(body) }),
    }), { storage, EDGE_EVER_AUTH_PASSWORD: "configured", EDGE_EVER_RUNTIME: "self-hosted-bun" }, { waitUntil: () => undefined, passThroughOnException: () => undefined });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  /** The answer of a tool, or its error as { error, message }. */
  const call = async (name, args = {}, token = "agent") => {
    const { body } = await send("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, token);
    if (body.error) return { error: body.error.data?.code ?? body.error.code, message: body.error.message };
    if (body.result.isError) return { error: body.result.structuredContent?.error?.code ?? "error", message: body.result.content[0].text };
    return body.result.structuredContent;
  };
  const add = async (notebookId, title, contentMarkdown, more = {}) =>
    (await createMemoRecord(db, WORKSPACE, { notebookId, title, contentMarkdown, ...more }, PERSON, "person")).id;
  const attach = (memoId, text, filename = "source.txt") => createAttachmentResource(
    { env: { storage }, get: (key) => (key === "auth" ? { workspaceId: WORKSPACE } : undefined) },
    { memoId, filename, mimeType: "text/plain", bytes: new TextEncoder().encode(text), actor: PERSON },
  );
  const markNotebook = (id, markedOriginal = true) => updateNotebookRecord(db, WORKSPACE, id, { markedOriginal }, PERSON);
  /** Everything that must not change on an original: its text in all forms, its place, its files with their names and bytes, and the notebooks. */
  const bytes = (memoIds) => ({
    contents: sqlite.query(`SELECT memo_id, content_markdown, content_json, content_text, content_hash, revision FROM memo_contents WHERE memo_id IN (SELECT value FROM json_each(?)) ORDER BY memo_id`).all(JSON.stringify(memoIds)),
    places: sqlite.query(`SELECT id, notebook_id, is_deleted FROM memos WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id`).all(JSON.stringify(memoIds)),
    rows: sqlite.query(`SELECT table_id, record_id, position, cells_json FROM ee_table_records WHERE table_id IN (SELECT value FROM json_each(?)) ORDER BY table_id, position`).all(JSON.stringify(memoIds)),
    resources: sqlite.query(`SELECT id, memo_id, filename, object_key, sha256, byte_size, is_deleted FROM resources WHERE memo_id IN (SELECT value FROM json_each(?)) ORDER BY id`).all(JSON.stringify(memoIds)),
    notebooks: sqlite.query("SELECT id, parent_id, is_deleted FROM notebooks ORDER BY id").all(),
    files: readdirSync(files, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && !entry.name.endsWith(".json"))
      .map((entry) => [entry.name, readFileSync(join(entry.parentPath, entry.name), "utf8")]).sort(),
  });
  const revisionOf = (memoId) => sqlite.query("SELECT revision FROM memo_contents WHERE memo_id = ?").get(memoId).revision;
  return { sqlite, storage, db, env: { storage }, send, call, add, attach, addToken, markNotebook, bytes, revisionOf, interrupt: (action) => { state.before = action; } };
};

const DECISIONS = {
  fields: [{ id: "from", name: "時間", type: "text" }, { id: "topic", name: "主題", type: "text" }, { id: "said", name: "結論", type: "text" }],
  mapping: { subjectFieldId: "topic", attributeFieldIds: ["said"], validFromFieldId: "from", utcOffset: "+08:00", overview: {} },
};
const table = (records, { fields } = DECISIONS) => serializeTableDocument({
  schemaVersion: 1, fields, records: records.map((cells, index) => ({ id: `rec_${index + 1}`, cells })), view: { filters: [], sort: null },
});

describe("samples of a law, a letter and minutes, marked as originals", () => {
  let api;
  let law;
  let letter;
  let minutes;
  let decisions;
  let before;
  beforeAll(async () => {
    api = await create();
    law = await api.add("nb_fire", "示範建築管理辦法", LAW);
    letter = await api.add("nb_laws", "示範市政府函", LETTER);
    minutes = await api.add("nb_work", "開會錄音", MINUTES);
    await api.attach(law, LAW, "law.txt");
    decisions = await api.add("nb_work", "決定", table([{ from: "2026-01-05", topic: "防火區劃", said: "依示範辦法第 2 條之 1 辦理" }, { from: "2026-01-06", topic: "外牆", said: "改用防火材料" }]));
    before = api.bytes([law, letter, minutes]);
    // As an agent does it, on the request of a person.
    expect(await api.call("mark_original_texts", { notebookId: "nb_laws" })).toMatchObject({ notebook: { id: "nb_laws", markedOriginal: true } });
    expect(await api.call("mark_original_texts", { memoId: minutes })).toEqual({ memoId: minutes, marked: true, original: true });
  });

  test("keep every byte while indexes, search and overviews are built and refreshed", async () => {
    expect(await api.call("set_table_fact_index", { memoId: decisions, mapping: DECISIONS.mapping })).toMatchObject({ entries: 2 });
    await refreshFactOverviews(api.db);
    for (let round = 0; round < 3; round++) await refreshMemoFingerprints(api.db);
    await api.call("search_memos", { query: "防火區劃" });
    await api.call("find_similar_memos", { memoId: law });
    await api.call("find_original_passages", { query: "防火區劃" });
    await api.call("get_memo", { memoId: law, format: "all" });
    expect(api.bytes([law, letter, minutes])).toEqual(before);
  });

  test("give their page, paragraph, article and second with each quote", async () => {
    const { passages } = await api.call("find_original_passages", { query: "補正 防火區劃圖說" });
    expect(passages).toEqual([{
      memoId: letter, title: "示範市政府函", revision: 0, page: 2, paragraph: 5, text: "二、請於文到 30 日內補正防火區劃圖說，逾期不予受理。",
    }]);
    expect((await api.call("find_original_passages", { query: "一千平方公尺", notebookId: "nb_laws" })).passages).toMatchObject([
      { memoId: law, paragraph: 3, section: "第 2 條之 1", text: "樓地板面積超過\\*一千\\*平方公尺者，應設防火區劃。" },
    ]);
    expect((await api.call("find_original_passages", { memoId: minutes, second: 800 })).passages).toMatchObject([
      { paragraph: 2, second: 750, text: "[00:12:30] 決議：外牆改用防火材料。" }, { paragraph: 3, second: 750, text: "會後補充，沒有時間。" },
    ]);
    // Every quote is a slice of the note itself.
    for (const query of ["防火", "第 2 條", "說明", "主席"]) {
      for (const { memoId, text } of (await api.call("find_original_passages", { query })).passages) {
        expect({ law: LAW, letter: LETTER, minutes: MINUTES }[{ [law]: "law", [letter]: "letter", [minutes]: "minutes" }[memoId]]).toContain(text);
      }
    }
  });

  test("never enter the overview or an answer about what applies, and decisions still do", async () => {
    const { overviews } = await api.call("query_table_facts", { overview: true });
    expect(overviews.map((page) => [page.memoId, page.items.map((item) => item.subject)])).toEqual([[decisions, ["外牆", "防火區劃"]]]);
    expect(JSON.stringify(overviews)).not.toContain("示範建築管理辦法");
    // A table of a law's articles is a source as well.
    const articles = await api.add("nb_laws", "條文表", table([{ from: "2026-01-01", topic: "第 1 條", said: "原文" }]));
    expect(await api.call("set_table_fact_index", { memoId: articles, mapping: DECISIONS.mapping })).toMatchObject({ error: "original_text" });
    expect((await api.call("query_table_facts", { overview: true })).overviews.map((page) => page.memoId)).toEqual([decisions]);
  });

  test("say that they are originals when an agent reads them", async () => {
    expect((await api.call("get_memo", { memoId: law })).memo).toMatchObject({ isOriginal: true, contentMarkdown: LAW });
    expect((await api.call("get_memo", { memoId: decisions })).memo).not.toHaveProperty("isOriginal");
    expect((await api.send("GET", `/api/v1/memos/${law}/original`)).body).toEqual({ marked: false, original: true });
    expect((await api.send("GET", `/api/v1/memos/${minutes}/original`)).body).toEqual({ marked: true, original: true });
    const books = (await api.call("list_notebooks")).notebooks;
    expect(Object.fromEntries(books.filter((book) => /laws|fire|work/.test(book.id)).map((book) => [book.id, book.markedOriginal]))).toEqual({ nb_laws: true, nb_fire: false, nb_work: false });
  });
});

describe("agents and originals", () => {
  let api;
  let law;
  let note;
  let file;
  let own;
  let sheet;
  let trashed;
  let binned;
  let poster;
  let diagram;
  let everything;
  beforeEach(async () => {
    api = await create();
    law = await api.add("nb_fire", "Law", LAW, { tags: ["法規"] });
    note = await api.add("nb_work", "Marked note", LETTER);
    own = await api.add("nb_work", "Own note", "my own words");
    sheet = await api.add("nb_laws", "Rates", table([{ from: "2026-01-01", topic: "a", said: "b" }]));
    trashed = await api.add("nb_laws", "In the trash", "old wording");
    binned = await api.add("nb_box", "Marked, and in the trash", "older wording");
    poster = (await api.call("create_poster_memo", { notebookId: "nb_laws", title: "Notice", heading: "Fire doors stay shut" })).memo.id;
    diagram = (await api.call("create_diagram_memo", { notebookId: "nb_laws", title: "Escape routes", kind: "flowchart", nodes: [{ id: "a", label: "Room", type: "start" }] })).memo.id;
    file = await api.attach(law, "the file");
    await api.attach(trashed, "the old file");
    // One earlier version, to have something to go back to.
    await updateMemoRecord(api.db, WORKSPACE, law, { contentMarkdown: "a draft of the law" , allowDestructiveOverwrite: true }, PERSON, "person");
    await updateMemoRecord(api.db, WORKSPACE, law, { contentMarkdown: LAW, allowDestructiveOverwrite: true }, PERSON, "person");
    api.sqlite.query("INSERT INTO memo_revisions (id, memo_id, revision, title, content_json, content_markdown, content_hash, created_by, tags_json, content_text) VALUES ('rev_old', ?, 1, 'Law', '{}', 'another wording', 'hash', 'person', '[]', 'another wording')").run(law);
    // A marked notebook inside another one, with nothing in it yet.
    await api.markNotebook("nb_laws");
    await api.markNotebook("nb_binder");
    for (const id of [note, binned]) await setMemoOriginal(api.db, WORKSPACE, id, true, PERSON);
    await deleteMemosRecord(api.env, WORKSPACE, [trashed, binned], false, PERSON);
    everything = [law, note, sheet, trashed, binned, poster, diagram];
  });

  // Each tool that can write is in one of the two lists, so a new one has to be thought about here.
  const REFUSED = {
    update_memo: () => [{ memoId: law, contentMarkdown: "a summary" }, { memoId: note, contentMarkdown: "a summary", title: "Summary" }, { memoId: law, notebookId: "nb_work" }],
    merge_memos: () => [{ memoIds: [law, note] }, { memoIds: [own, note] }],
    move_memos: () => [{ memoIds: [law], notebookId: "nb_work" }, { memoIds: [law, note], notebookId: "nb_work" }],
    trash_memos: () => [{ memoIds: [law] }, { memoIds: [own, note] }],
    restore_memo_revision: () => [{ memoId: law, revisionId: "rev_old" }],
    add_table_record: () => [{ memoId: sheet, expectedRevision: api.revisionOf(sheet), cells: { topic: "new" } }],
    update_table_record: () => [{ memoId: sheet, recordId: "rec_1", expectedRevision: api.revisionOf(sheet), cells: { said: "changed" } }],
    delete_table_record: () => [{ memoId: sheet, recordId: "rec_1", expectedRevision: api.revisionOf(sheet) }],
    update_table_schema: () => [{ memoId: sheet, expectedRevision: api.revisionOf(sheet), operations: [{ op: "add_field", field: { name: "More", type: "text" } }] }],
    move_notebook: () => [{ notebookId: "nb_fire", parentId: null }, { notebookId: "nb_fire", parentId: "nb_work" }],
    // Below a marked one, marked itself, above a marked one, and with nothing but an original in the trash.
    delete_notebook: () => ["nb_empty", "nb_binder", "nb_shelf", "nb_box"].flatMap((notebookId) => [{ notebookId }, { notebookId, dryRun: true }]),
    update_poster: () => [{ memoId: poster, expectedRevision: api.revisionOf(poster), background: "#16A06E" }],
    request_poster_render: () => [{ memoId: poster, expectedRevision: api.revisionOf(poster) }, { memoId: poster, expectedRevision: api.revisionOf(poster), templateId: "folio" }],
    update_diagram: () => [{ memoId: diagram, expectedRevision: api.revisionOf(diagram), operations: [{ op: "update_node", nodeId: "a", changes: { label: "Hall" } }] }],
  };
  // They add something, or change only names, tags or settings.
  const HARMLESS = new Set([
    "create_memo", "create_table_memo", "create_infographic_memo", "create_diagram_memo", "create_poster_memo", "import_memos", "use_note_template",
    "upload_memo_image", "upload_memo_attachment", "create_resource_upload_url", "restore_memos", "mark_original_texts", "set_table_fact_index",
    "add_tags_to_memos", "remove_tags_from_memos", "rename_tag", "delete_tag", "create_notebook", "rename_notebook",
    "create_note_template", "update_note_template", "delete_note_template",
    "create_ai_instruction", "update_ai_instruction", "delete_ai_instruction", "restore_default_ai_instructions",
    "create_connector", "update_connector", "delete_connector", "test_connector", "create_connector_binding", "update_connector_binding", "delete_connector_binding", "push_memo_to_connector",
    // Has a test of its own below.
    "run_connector_binding",
  ]);

  test("every tool that writes has been considered", () => {
    const writing = MCP_TOOLS.filter((tool) => !tool.annotations.readOnlyHint).map((tool) => tool.name);
    expect(writing.filter((name) => !(name in REFUSED) && !HARMLESS.has(name))).toEqual([]);
    expect([...Object.keys(REFUSED), ...HARMLESS].filter((name) => !writing.includes(name))).toEqual([]);
  });

  // The same for the routes that a token can reach. Those that want a person answer with that before anything else, unless they check their input first.
  const ROUTES = {
    refused: [
      "PATCH /api/v1/memos/:id", "POST /api/v1/memos/:id/save", "DELETE /api/v1/memos/:id", "DELETE /api/v1/memos/trash/empty", "POST /api/v1/memos/batch/delete", "POST /api/v1/memos/batch/move",
      "POST /api/v1/memos/merge", "POST /api/v1/memos/:id/revisions/:revisionId/restore", "PATCH /api/v1/memos/:id/table/records", "PUT /api/v1/memos/:id/original",
      "PATCH /api/v1/notebooks/:id", "DELETE /api/v1/notebooks/:id", "POST /api/v1/notebooks/:id/trash", "POST /api/v1/notebooks/:id/restore", "POST /api/v1/memos/:id/restore",
      "PATCH /api/v1/resources/:id", "DELETE /api/v1/resources/:id", "PUT /api/v1/resources/:id/blob", "PUT /api/v1/resources/:id/blob/writeback", "POST /mcp",
    ],
    adds: [
      "POST /api/v1/memos", "POST /api/v1/memos/with-image", "POST /api/v1/memos/:id/duplicate", "POST /api/v1/memos/:id/edit-sessions", "POST /api/v1/memos/:id/table/page", "POST /api/v1/imports/memos",
      "POST /api/v1/notebooks", "POST /api/v1/memos/:id/resources", "POST /api/v1/memos/:id/resource-uploads", "PUT /api/v1/resource-uploads/:id/parts/:partNumber",
      "POST /api/v1/resource-uploads/:id/complete", "DELETE /api/v1/resource-uploads/:id", "POST /api/v1/templates", "PATCH /api/v1/templates/:id", "DELETE /api/v1/templates/:id", "POST /api/v1/templates/:id/use",
      "PUT /api/public/resource-uploads", "PATCH /api/v1/tags/:tag", "DELETE /api/v1/tags/:tag", "POST /api/v1/memos/:id/table/query", "POST /api/v1/memos/:id/table/changes",
    ],
    // These want a person's sign-in or are open to visitors. What they do without a person who decides about the note has tests of its own below.
    others: [
      "POST /api/public/forms/:token/resources", "POST /api/public/forms/:token/submissions",
      "POST /api/v1/connectors", "POST /api/v1/connectors/:id/status", "POST /api/v1/connectors/:id/bindings", "POST /api/v1/connectors/:id/bindings/:bindingId/claim",
      "POST /api/v1/connectors/:id/bindings/:bindingId/ingest", "POST /api/v1/connectors/:id/bindings/:bindingId/push-results", "POST /api/v1/connectors/:id/bindings/:bindingId/runs/:runId/finish",
      "POST /api/v1/memos/:memoId/connectors/:connectorId/link", "POST /api/v1/memos/:memoId/connectors/:connectorId/pull-apply", "PUT /api/v1/memos/:id/form",
      "PATCH /api/v1/memos/:id/share", "POST /api/v1/memos/:id/internal-shares", "POST /api/v1/notebooks/:id/internal-shares", "PATCH /api/v1/notebooks/:id/share", "PATCH /api/v1/notebooks/:id/share/memos/:memoId",
      "POST /api/v1/restores/json/notebooks", "POST /api/v1/restores/json/memos", "POST /api/v1/restores/json/tables/:restoreId", "POST /api/v1/restores/json/ai-prompts",
    ],
  };
  // Accounts, sign-in, settings and answers of a model. None of them holds a note.
  const ELSEWHERE = /^\w+ (?:\/oauth\/|\/api\/public\/[\w-]+\/:token\/unlock$|\/api\/v1\/(?:ai|auth|users|instance|api-tokens|admin|me|work-item-approvals|demo)\/|\/api\/v1\/(?:users|api-tokens|work-item-approvals)$)/;

  test("every route that writes has been considered", async () => {
    const considered = new Set(Object.values(ROUTES).flat());
    const missing = [];
    for (const route of listWritingRoutes()) {
      if (considered.delete(route) || ELSEWHERE.test(route)) continue;
      const [method, path] = route.split(" ");
      const { body } = await api.send(method, path.replace(/:\w+/g, "none"), {});
      if (!/Only an interactive user session|Only the instance owner/.test(body?.error?.message)) missing.push(route);
    }
    expect({ missing, gone: [...considered] }).toEqual({ missing: [], gone: [] });
  });

  for (const [name, attempts] of Object.entries(REFUSED)) {
    test(`${name} changes nothing on an original`, async () => {
      const before = api.bytes(everything);
      for (const args of attempts()) {
        const answer = await api.call(name, args);
        expect({ args, error: answer.error }).toEqual({ args, error: "original_text" });
        expect(answer.message).toContain("original text");
        expect(api.bytes(everything)).toEqual(before);
      }
      expect((await api.call("get_memo", { memoId: own })).memo).toMatchObject({ contentMarkdown: "my own words", isDeleted: false });
    });
  }

  test("the tools refuse the same with a person's sign-in, and the site does not", async () => {
    const before = api.bytes(everything);
    for (const [name, calls] of Object.entries(REFUSED)) {
      for (const args of calls()) expect({ name, error: (await api.call(name, args, "person")).error }).toEqual({ name, error: "original_text" });
    }
    expect(api.bytes(everything)).toEqual(before);
    expect((await api.send("PATCH", "/api/v1/notebooks/nb_fire", { parentId: null }, "person")).status).toBe(200);
    expect((await api.send("PUT", `/api/v1/memos/${note}/original`, { marked: false }, "person")).body).toEqual({ marked: false, original: false });
    expect((await api.send("DELETE", `/api/v1/memos/${law}`, undefined, "person")).status).toBe(200);
  });

  test("the web API refuses the same with a token", async () => {
    const before = api.bytes(everything);
    const session = (await api.send("POST", `/api/v1/memos/${law}/edit-sessions`)).body.editSession;
    const saved = { contentMarkdown: "a summary", expectedRevision: api.revisionOf(law), expectedContentHash: session.baseContentHash, editSessionId: session.id };
    const blob = new FormData();
    blob.set("file", new File(["changed"], "source.txt", { type: "text/plain" }));
    blob.set("expectedContentHash", file.sha256);
    const attempts = [
      ["PATCH", `/api/v1/memos/${law}`, saved], ["POST", `/api/v1/memos/${law}/save`, saved], ["PATCH", `/api/v1/memos/${law}`, { notebookId: "nb_work" }],
      ["DELETE", `/api/v1/memos/${law}`], ["DELETE", `/api/v1/memos/${trashed}?permanent=1`], ["DELETE", "/api/v1/memos/trash/empty"],
      ["POST", "/api/v1/memos/batch/delete", { memoIds: [law] }], ["POST", "/api/v1/memos/batch/delete", { memoIds: [trashed], permanent: true }],
      ["POST", "/api/v1/memos/batch/move", { memoIds: [law], notebookId: "nb_work" }], ["POST", "/api/v1/memos/merge", { memoIds: [law, own] }],
      ["POST", `/api/v1/memos/${law}/revisions/rev_old/restore`], ["POST", "/api/v1/notebooks/nb_laws/trash"], ["POST", "/api/v1/notebooks/nb_fire/trash"],
      ["PATCH", "/api/v1/notebooks/nb_fire", { parentId: "nb_work" }],
      ["DELETE", "/api/v1/notebooks/nb_empty"], ["DELETE", "/api/v1/notebooks/nb_binder"], ["DELETE", "/api/v1/notebooks/nb_shelf"], ["DELETE", "/api/v1/notebooks/nb_box"],
      ["POST", "/api/v1/notebooks/nb_empty/trash"], ["POST", "/api/v1/notebooks/nb_binder/trash"], ["POST", "/api/v1/notebooks/nb_shelf/trash"], ["POST", "/api/v1/notebooks/nb_box/trash"],
      ["PATCH", `/api/v1/resources/${file.id}`, { filename: "another.txt" }], ["DELETE", `/api/v1/resources/${file.id}`], ["PUT", `/api/v1/resources/${file.id}/blob`, blob], ["PUT", `/api/v1/resources/${file.id}/blob/writeback`, blob],
    ];
    for (const [method, path, body] of attempts) {
      const answer = await api.send(method, path, body);
      expect({ method, path, status: answer.status, code: answer.body?.error?.code ?? answer.body?.error }).toEqual({ method, path, status: 403, code: "original_text" });
      expect(api.bytes(everything)).toEqual(before);
    }
  });

  test("rows of an original table stay as they are, also through the web API and through the note of a row", async () => {
    const { editSession } = (await api.send("POST", `/api/v1/memos/${sheet}/edit-sessions`)).body;
    const change = (edits) => api.send("PATCH", `/api/v1/memos/${sheet}/table/records`, {
      expectedRevision: editSession.baseRevision, expectedContentHash: editSession.baseContentHash, editSessionId: editSession.id, mutationId: crypto.randomUUID(), puts: [], deletes: [], ...edits,
    });
    // A row with a note of its own: the note's title is a cell of the table.
    const fields = DECISIONS.fields.map((field) => field.id === "topic" ? { ...field, page: true } : field);
    const rows = await api.add("nb_laws", "Rows", table([{ from: "2026-01-01", topic: "a", said: "b" }], { fields }));
    const { memo: page } = (await api.send("POST", `/api/v1/memos/${rows}/table/page`, { recordId: "rec_1" }, "person")).body;
    expect((await api.send("PATCH", "/api/v1/notebooks/nb_laws", { markedOriginal: false }, "person")).status).toBe(200);
    await moveMemosToNotebook(api.db, WORKSPACE, [page.id], "nb_work", PERSON, "person");
    expect((await api.send("PATCH", "/api/v1/notebooks/nb_laws", { markedOriginal: true }, "person")).status).toBe(200);
    const before = api.bytes([...everything, rows]);
    for (const edits of [{ puts: [{ id: "rec_1", cells: { said: "changed" } }] }, { puts: [{ id: "rec_new", cells: { topic: "new" } }] }, { deletes: ["rec_1"] }]) {
      const answer = await change(edits);
      expect({ edits, status: answer.status, code: answer.body.error?.code ?? answer.body.error }).toEqual({ edits, status: 403, code: "original_text" });
    }
    expect(await api.call("update_memo", { memoId: page.id, title: "changed" })).toMatchObject({ error: "original_text" });
    expect(api.bytes([...everything, rows])).toEqual(before);
    expect(await api.call("update_memo", { memoId: page.id, contentMarkdown: "a remark on this row" })).toMatchObject({ memo: { title: "a" } });
  });

  test("they can still add, quote, name and tag", async () => {
    const before = api.bytes(everything);
    const added = await api.call("create_memo", { notebookId: "nb_fire", title: "Another law", contentMarkdown: "第 1 條\n新的條文。" });
    expect((await api.call("get_memo", { memoId: added.memo.id })).memo.isOriginal).toBe(true);
    // A long text is written elsewhere and moved in when it is complete.
    expect(await api.call("update_memo", { memoId: own, contentMarkdown: "complete" })).toMatchObject({ memo: { contentMarkdown: "complete" } });
    expect(await api.call("move_memos", { memoIds: [own], notebookId: "nb_laws" })).toMatchObject({ moved: 1 });
    expect(await api.call("update_memo", { memoId: own, contentMarkdown: "changed" })).toMatchObject({ error: "original_text" });
    expect(await api.call("update_memo", { memoId: law, title: "示範建築管理辦法", tags: ["法規", "消防"], isPinned: true })).toMatchObject({ memo: { title: "示範建築管理辦法", tags: ["法規", "消防"] } });
    expect(await api.call("add_tags_to_memos", { memoIds: [note], tags: ["函"] })).not.toHaveProperty("error");
    expect(await api.call("move_memos", { memoIds: [law], notebookId: "nb_laws" })).toMatchObject({ moved: 1 });
    expect(await api.call("move_memos", { memoIds: [note], notebookId: "nb_laws" })).toMatchObject({ moved: 1 });
    expect(await api.call("restore_memos", { memoIds: [trashed] })).toMatchObject({ restored: 1 });
    for (const [name, args] of [
      ["upload_memo_attachment", { memoId: law, filename: "annex.txt", mimeType: "text/plain", dataBase64: btoa("an annex") }], ["upload_memo_image", { memoId: law, filename: "plan.png", mimeType: "image/png", dataBase64: PIXEL }],
      ["remove_tags_from_memos", { memoIds: [note], tags: ["函"] }], ["rename_tag", { from: "消防", to: "防火" }], ["delete_tag", { tag: "防火" }],
    ]) expect({ name, answer: await api.call(name, args) }).not.toHaveProperty("answer.error");
    const { notebook } = await api.call("create_notebook", { name: "Mine" });
    expect(await api.call("delete_notebook", { notebookId: notebook.id })).toMatchObject({ deleted: true, notebookCount: 1 });
    const after = api.bytes(everything);
    const texts = (state) => state.contents.map(({ revision: _revision, ...content }) => content);
    expect(texts(after)).toEqual(texts(before));
    // Two files more, and the ones from before as they were.
    expect(after.files).toHaveLength(before.files.length + 2);
    expect(after.files).toEqual(expect.arrayContaining(before.files));
    expect(after.resources).toContainEqual(before.resources.find(({ id }) => id === file.id));
  });

  test("a person can change them, and take the mark off", async () => {
    await updateMemoRecord(api.db, WORKSPACE, note, { contentMarkdown: "corrected" , allowDestructiveOverwrite: true }, PERSON, "person");
    expect((await api.call("get_memo", { memoId: note })).memo.contentMarkdown).toBe("corrected");
    expect(await setMemoOriginal(api.db, WORKSPACE, note, false, PERSON)).toEqual({ marked: false, original: false });
    expect(await api.call("update_memo", { memoId: note, contentMarkdown: "by an agent" })).toMatchObject({ memo: { contentMarkdown: "by an agent" } });
    await api.markNotebook("nb_laws", false);
    expect(await api.call("move_memos", { memoIds: [law], notebookId: "nb_work" })).toMatchObject({ moved: 1 });
    expect(await mergeMemosRecord(api.db, WORKSPACE, { memoIds: [law, note] }, PERSON, "person")).toHaveProperty("id");
    expect((await api.send("DELETE", "/api/v1/notebooks/nb_box", undefined, "person")).status).toBe(200);
    expect((await api.send("PATCH", `/api/v1/resources/${file.id}`, { filename: "renamed.txt" }, "person")).body.resource.filename).toBe("renamed.txt");
    expect(await emptyTrashMemosRecord(api.env, WORKSPACE, PERSON)).toBe(4);
  });

  test("the switches of the site reach the instance", async () => {
    const client = createEdgeEverClient({ baseUrl: "https://notes.example.com", fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("Cookie", "edgeever_session=signed-in");
      return fetchEdgeEverApp(new Request(input, { ...init, headers }), { ...api.env, EDGE_EVER_AUTH_PASSWORD: "configured", EDGE_EVER_RUNTIME: "self-hosted-bun" }, { waitUntil: () => undefined, passThroughOnException: () => undefined });
    } });
    const marked = async () => (await client.listNotebooks()).notebooks.filter((notebook) => notebook.markedOriginal).map((notebook) => notebook.id);
    expect(await marked()).toEqual(["nb_laws", "nb_binder"]);
    expect(await client.getMemoOriginal(law)).toEqual({ marked: false, original: true });
    await client.updateNotebook("nb_laws", { markedOriginal: false });
    await client.updateNotebook("nb_work", { markedOriginal: true });
    expect(await marked()).toEqual(["nb_work", "nb_binder"]);
    expect(await client.getMemoOriginal(law)).toEqual({ marked: false, original: false });
    expect(await client.setMemoOriginal(law, true)).toEqual({ marked: true, original: true });
    expect(await client.setMemoOriginal(law, false)).toEqual({ marked: false, original: false });
  });

  test("an agent cannot take a mark off", async () => {
    for (const [method, path, body] of [["PATCH", "/api/v1/notebooks/nb_laws", { markedOriginal: false }], ["PATCH", "/api/v1/notebooks/nb_laws", { name: "Drafts", markedOriginal: false }], ["PUT", `/api/v1/memos/${note}/original`, { marked: false }]]) {
      expect(await api.send(method, path, body)).toMatchObject({ status: 403, body: { error: { code: "original_text" } } });
    }
    expect(api.sqlite.query("SELECT (SELECT COUNT(*) FROM original_notebooks) AS books, (SELECT COUNT(*) FROM original_memos) AS notes, (SELECT name FROM notebooks WHERE id = 'nb_laws') AS name").get())
      .toEqual({ books: 2, notes: 2, name: "Laws" });
  });

  test("an agent cannot lock a table that has a fact index, and a person can", async () => {
    const decisions = await api.add("nb_work", "Decisions", table([{ from: "2026-01-05", topic: "外牆", said: "防火材料" }]));
    await api.call("set_table_fact_index", { memoId: decisions, mapping: DECISIONS.mapping });
    await api.call("query_table_facts", { overview: true });
    for (const target of [{ memoId: decisions }, { notebookId: "nb_work" }]) expect(await api.call("mark_original_texts", target)).toMatchObject({ error: "fact_index_in_use" });
    expect((await api.call("query_table_facts", { subject: "外牆" })).total).toBe(1);

    await setMemoOriginal(api.db, WORKSPACE, decisions, true, PERSON);
    expect(await api.call("query_table_facts", { subject: "外牆" })).toMatchObject({ error: "not_found" });
    expect(await api.call("query_table_facts", { overview: true })).toMatchObject({ error: "not_found" });
    expect(await refreshFactOverviews(api.db)).toEqual({ refreshed: 0 });
    // The index stands aside. It answers again after the mark, and can be removed meanwhile.
    await setMemoOriginal(api.db, WORKSPACE, decisions, false, PERSON);
    expect((await api.call("query_table_facts", { overview: true })).overviews[0].items[0].subject).toBe("外牆");
    await setMemoOriginal(api.db, WORKSPACE, decisions, true, PERSON);
    expect(await api.call("set_table_fact_index", { memoId: decisions, mapping: null })).toEqual({ memoId: decisions, removed: true });
  });

  test("a mark that is set a moment before a write still holds", async () => {
    await api.markNotebook("nb_laws", false);
    await setMemoOriginal(api.db, WORKSPACE, note, false, PERSON);
    const before = api.bytes(everything);
    for (const [name, args] of [
      ["update_memo", () => ({ memoId: law, contentMarkdown: "a summary" })], ["update_memo", () => ({ memoId: law, notebookId: "nb_work" })],
      ["move_memos", () => ({ memoIds: [law], notebookId: "nb_work" })], ["trash_memos", () => ({ memoIds: [law] })], ["merge_memos", () => ({ memoIds: [law, own] })],
      ["restore_memo_revision", () => ({ memoId: law, revisionId: "rev_old" })], ["delete_notebook", () => ({ notebookId: "nb_empty" })], ["move_notebook", () => ({ notebookId: "nb_fire", parentId: "nb_work" })],
      ["update_table_record", () => ({ memoId: sheet, recordId: "rec_1", expectedRevision: api.revisionOf(sheet), cells: { said: "changed" } })],
      ["update_table_schema", () => ({ memoId: sheet, expectedRevision: api.revisionOf(sheet), operations: [{ op: "add_field", field: { name: "More", type: "text" } }] })],
    ]) {
      api.interrupt(() => { api.sqlite.exec("INSERT INTO original_notebooks (notebook_id) VALUES ('nb_laws')"); });
      expect({ name, error: (await api.call(name, args())).error }).toEqual({ name, error: "original_text" });
      expect(api.bytes(everything)).toEqual(before);
      api.sqlite.exec("DELETE FROM original_notebooks");
    }
    for (const [method, path, body] of [["DELETE", "/api/v1/notebooks/nb_empty"], ["POST", "/api/v1/notebooks/nb_empty/trash"], ["PATCH", `/api/v1/resources/${file.id}`, { filename: "another.txt" }]]) {
      api.interrupt(() => { api.sqlite.exec("INSERT INTO original_notebooks (notebook_id) VALUES ('nb_laws')"); });
      expect({ method, path, status: (await api.send(method, path, body)).status }).toEqual({ method, path, status: 403 });
      expect(api.bytes(everything)).toEqual(before);
      api.sqlite.exec("DELETE FROM original_notebooks");
    }
  });

  test("a context that cannot be written to says as well that an agent calls", async () => {
    const auth = { kind: "user", actorType: "user", actorId: "usr_1", username: "person", displayName: null, scopes: [], workspaceId: WORKSPACE, role: "owner" };
    const before = api.bytes(everything);
    const call = callMcpTool({ env: api.env, get: (key) => (key === "auth" ? auth : undefined) }, auth, "update_memo", { memoId: law, contentMarkdown: "a summary" });
    await expect(call).rejects.toMatchObject({ code: "original_text" });
    expect(api.bytes(everything)).toEqual(before);
  });

  test("the trash is no way out of a marked notebook", async () => {
    await trashNotebookTree(api.db, WORKSPACE, "nb_laws", PERSON, { restricted: false, readableNotebookIds: [], writableNotebookIds: [], defaultWrite: true });
    const before = api.bytes(everything);
    // Alone, the notebook would come back at the top level, and the note in the inbox.
    expect(await api.send("POST", "/api/v1/notebooks/nb_fire/restore")).toMatchObject({ status: 403, body: { error: { code: "original_text" } } });
    expect(await api.call("restore_memos", { memoIds: [law] })).toMatchObject({ error: "original_text" });
    expect(api.bytes(everything)).toEqual(before);
    await restoreNotebookRecord(api.db, WORKSPACE, "nb_laws", PERSON);
    expect((await api.send("POST", "/api/v1/notebooks/nb_fire/restore")).status).toBe(200);
    expect(await api.call("restore_memos", { memoIds: [law] })).toMatchObject({ restored: 1 });
    expect((await api.call("get_memo", { memoId: law })).memo.isOriginal).toBe(true);
    // A person can take it to the inbox.
    await deleteMemosRecord(api.env, WORKSPACE, [law], false, PERSON);
    await trashNotebookTree(api.db, WORKSPACE, "nb_laws", PERSON, { restricted: false, readableNotebookIds: [], writableNotebookIds: [], defaultWrite: true });
    expect(await restoreMemosRecord(api.db, WORKSPACE, [law], PERSON)).toBe(1);
  });

  test("a token for some notebooks marks and finds only there", async () => {
    await api.markNotebook("nb_laws", false);
    expect(await api.call("mark_original_texts", { notebookId: "nb_work" }, "fire")).toMatchObject({ error: "notebook_access_denied" });
    expect(await api.call("mark_original_texts", { memoId: own }, "fire")).toMatchObject({ error: "notebook_access_denied" });
    expect(await api.send("PUT", `/api/v1/memos/${own}/original`, { marked: true }, "fire")).toMatchObject({ status: 403 });
    expect(await api.send("GET", `/api/v1/memos/${own}/original`, undefined, "fire")).toMatchObject({ status: 403 });
    expect(await api.call("mark_original_texts", { notebookId: "nb_fire" }, "fire")).toMatchObject({ notebook: { markedOriginal: true } });
    expect((await api.call("find_original_passages", { query: "防火區劃" }, "fire")).passages.map((found) => found.memoId)).toEqual([law, law]);
    expect(await api.call("find_original_passages", { memoId: note }, "fire")).toMatchObject({ error: "not_found" });
    expect(await api.call("mark_original_texts", {})).toMatchObject({ error: "invalid_params" });
    // Nothing reaches into another workspace.
    const theirs = (await createMemoRecord(api.db, "ws_other", { notebookId: "nb_theirs", title: "Theirs", contentMarkdown: "防火區劃" }, PERSON, "them")).id;
    expect(await api.call("mark_original_texts", { memoId: theirs })).toMatchObject({ error: "not_found" });
    expect(await api.call("mark_original_texts", { notebookId: "nb_theirs" })).toMatchObject({ error: "not_found" });
    expect(await api.send("PUT", `/api/v1/memos/${theirs}/original`, { marked: true })).toMatchObject({ status: 404 });
    await setMemoOriginal(api.db, "ws_other", theirs, true, PERSON);
    expect(await api.call("find_original_passages", { memoId: theirs })).toMatchObject({ error: "not_found" });
    expect((await api.call("find_original_passages", { query: "防火區劃" })).passages.some((found) => found.memoId === theirs)).toBe(false);
  });

  test("moving in bulk stays all or nothing", async () => {
    expect(await moveMemosToNotebook(api.db, WORKSPACE, [law, own], "nb_fire", { actorType: "agent", actorId: "tok" }, "agent")).toBe(2);
    await expect(moveMemosToNotebook(api.db, WORKSPACE, [own, note, law], "nb_work", { actorType: "agent", actorId: "tok" }, "agent")).rejects.toMatchObject({ code: "original_text" });
    expect(api.sqlite.query("SELECT notebook_id FROM memos WHERE id = ?").get(own).notebook_id).toBe("nb_fire");
  });

  test("a mark reaches other devices and backups", async () => {
    const counts = () => api.sqlite.query("SELECT (SELECT MAX(id) FROM mobile_sync_changes) AS change, (SELECT backup_revision FROM workspaces WHERE id = 'ws_default') AS backup").get();
    let last = counts();
    for (const step of [() => setMemoOriginal(api.db, WORKSPACE, own, true, PERSON), () => setMemoOriginal(api.db, WORKSPACE, own, false, PERSON), () => api.markNotebook("nb_work"), () => api.markNotebook("nb_work", false)]) {
      await step();
      const next = counts();
      expect(next.change).toBeGreaterThan(last.change);
      expect(next.backup).toBeGreaterThan(last.backup);
      last = next;
    }
  });
});

describe("work that runs by itself", () => {
  let api;
  beforeEach(async () => { api = await create(); });
  const person = (method, path, body) => api.send(method, path, body, "person");
  test("a render that an agent queued before the mark is not saved into the original", async () => {
    const render = async (marked) => {
      const { memo } = await api.call("create_poster_memo", { notebookId: "nb_work", title: "Notice", heading: "Fire doors stay shut" });
      const before = parsePosterDocument((await person("GET", `/api/v1/memos/${memo.id}`)).body.memo.contentMarkdown);
      const queued = await api.call("request_poster_render", { memoId: memo.id, expectedRevision: api.revisionOf(memo.id), templateId: "folio" });
      const { job } = (await person("POST", "/api/v1/poster-render/claim")).body;
      expect(job).toMatchObject({ id: queued.id, memoId: memo.id });
      const form = new FormData();
      form.set("file", new File([Buffer.from(PIXEL, "base64")], "poster-preview.png", { type: "image/png" }));
      const { resource } = (await person("POST", `/api/v1/memos/${memo.id}/resources`, form)).body;
      if (marked) await setMemoOriginal(api.db, WORKSPACE, memo.id, true, PERSON);
      const text = api.bytes([memo.id]);
      const answer = await person("POST", `/api/v1/poster-render/${job.id}/complete`, { claimToken: job.claimToken, document: { ...before, templateId: "folio", previewResourceId: resource.id } });
      return { answer, unchanged: Bun.deepEquals(api.bytes([memo.id]), text), job };
    };
    const saved = await render(false);
    expect({ status: saved.answer.status, unchanged: saved.unchanged }).toEqual({ status: 200, unchanged: false });
    const { answer, unchanged, job } = await render(true);
    expect({ status: answer.status, code: answer.body.error.code, unchanged }).toEqual({ status: 403, code: "original_text", unchanged: true });
    // The page then says that it failed, and the agent learns of it.
    expect((await person("POST", `/api/v1/poster-render/${job.id}/complete`, { claimToken: job.claimToken, errorCode: "render_failed" })).status).toBe(200);
    expect(await api.call("get_poster_render_job", { jobId: job.id })).toMatchObject({ status: "failed" });
  });

  test("a sync with another service holds back, and a person takes the change over", async () => {
    const { connector } = (await person("POST", "/api/v1/connectors", { providerId: "email-imap", name: "Mail", config: { host: "imap.example.com", port: 993, tls: true, username: "a@example.com" }, secrets: { password: "secret" } })).body;
    const { binding } = (await person("POST", `/api/v1/connectors/${connector.id}/bindings`, { name: "Folder", notebookId: "nb_work", config: { mailbox: "Letters" } })).body;
    const letter = (id, version) => ({ externalId: id, title: `Letter ${id}`, markdown: `wording ${version} of ${id}`, revision: String(version) });
    const sync = async (version, triggerType) => (await person("POST", `/api/v1/connectors/${connector.id}/bindings/${binding.id}/ingest`, { triggerType, documents: ["a", "b"].map((id) => letter(id, version)) })).body;
    const [original, other] = (await sync(1, "scheduled")).createdMemoIds;
    await setMemoOriginal(api.db, WORKSPACE, original, true, PERSON);
    const before = api.bytes([original]);
    for (const [version, triggerType] of [[2, "scheduled"], [3, "manual"]]) {
      // The other note of the same run is still brought up to date.
      expect(await sync(version, triggerType)).toMatchObject({ updatedMemoIds: [other], conflictedMemoIds: [original], run: { status: "succeeded" } });
      expect(api.bytes([original])).toEqual(before);
    }
    expect((await person("GET", `/api/v1/memos/${original}/connector-links`)).body.links)
      .toMatchObject([{ syncState: "conflict", lastError: expect.stringContaining("original text") }]);
    const taken = await person("POST", `/api/v1/memos/${original}/connectors/${connector.id}/pull-apply`, { document: letter("a", 3) });
    expect(taken).toMatchObject({ status: 200, body: { updated: true } });
    expect(api.bytes([original]).contents[0].content_markdown).toBe("wording 3 of a");
  });

  test("uploads through a form that no answer uses are not taken back from an original", async () => {
    const fields = [...DECISIONS.fields, { id: "papers", name: "附件", type: "attachment" }];
    const answers = await api.add("nb_work", "Answers with papers", table([], { fields }));
    const { form } = (await person("PUT", `/api/v1/memos/${answers}/form`, { enabled: true, passwordProtected: false, title: "", description: "", submitLabel: "Send", fields: [{ fieldId: "papers", required: false }] })).body;
    const upload = (name) => {
      const body = new FormData();
      body.set("file", new File([`bytes of ${name}`], `${name}.txt`, { type: "text/plain" }));
      return api.send("POST", `/api/public/forms/${form.token}/resources`, body);
    };
    const stay = (count) => ({ files: api.bytes([]).files.filter(([, text]) => text.startsWith("bytes of paper")).length, rows: api.bytes([answers]).resources.filter((row) => !row.is_deleted).length, count });
    const mark = () => { api.sqlite.query("INSERT INTO original_memos (memo_id) VALUES (?)").run(answers); };
    expect((await upload("paper 1")).status).toBe(201);
    // Marked right before the old upload is taken back.
    const age = () => api.sqlite.query("UPDATE resources SET created_at = '2020-01-01T00:00:00.000Z' WHERE memo_id = ?").run(answers);
    age();
    api.interrupt(mark);
    expect(await upload("paper 2")).toMatchObject({ status: 403, body: { error: { code: "original_text" } } });
    expect(stay(1)).toEqual({ files: 1, rows: 1, count: 1 });
    expect((await upload("paper 2")).status).toBe(404);
    await setMemoOriginal(api.db, WORKSPACE, answers, false, PERSON);
    expect((await upload("paper 2")).status).toBe(201);
    expect(stay(1)).toEqual({ files: 1, rows: 1, count: 1 });

    // The same for an upload over the limit: marked after it was stored.
    for (let index = 3; index < 52; index++) expect((await upload(`paper ${index}`)).status).toBe(201);
    expect((await upload("paper over")).status).toBe(429);
    expect(stay(50)).toEqual({ files: 50, rows: 50, count: 50 });
    api.sqlite.query("UPDATE resources SET metadata_json = json_set(metadata_json, '$.pending', 0) WHERE filename = 'paper 51.txt'").run();
    api.interrupt(() => {
      api.sqlite.query("UPDATE resources SET metadata_json = json_set(metadata_json, '$.pending', 1) WHERE filename = 'paper 51.txt'").run();
      api.interrupt(mark);
    });
    expect(await upload("paper over")).toMatchObject({ status: 403, body: { error: { code: "original_text" } } });
    expect(stay(51)).toEqual({ files: 51, rows: 51, count: 51 });
  });

  test("a restore that a person began is not finished by an agent on an original", async () => {
    const note = await api.add("nb_work", "Source", "wording");
    const file = await api.attach(note, "the first bytes");
    const begin = async () => (await person("POST", `/api/v1/restores/json/resources/${file.id}/uploads`, {
      id: file.id, memoId: note, originalMemoId: null, kind: "attachment", mimeType: "text/plain", filename: "source.txt", byteSize: 11, sha256: null, width: null, height: null, archivePath: "source.txt", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    })).body.upload;
    const finish = async (upload, token) => {
      const { storage } = api;
      const response = await fetchEdgeEverApp(new Request(`https://notes.example.com/api/v1/resource-uploads/${upload.id}/parts/1`, {
        method: "PUT", body: "other bytes", headers: { ...(token === "person" ? { Cookie: "edgeever_session=signed-in" } : { Authorization: `Bearer edgeever_token_${token}` }), "Content-Length": "11" },
      }), { storage, EDGE_EVER_AUTH_PASSWORD: "configured", EDGE_EVER_RUNTIME: "self-hosted-bun" }, { waitUntil: () => undefined, passThroughOnException: () => undefined });
      expect(response.status).toBe(200);
      return api.send("POST", `/api/v1/resource-uploads/${upload.id}/complete`, {}, token);
    };
    await setMemoOriginal(api.db, WORKSPACE, note, true, PERSON);
    const before = api.bytes([note]);
    const begun = await begin();
    expect(await finish(begun, "agent")).toMatchObject({ status: 403, body: { error: { code: "original_text" } } });
    expect(api.bytes([note])).toEqual(before);
    await person("DELETE", `/api/v1/resource-uploads/${begun.id}`);
    expect((await finish(await begin(), "person")).status).toBe(201);
    expect(api.bytes([note]).files.filter(([, text]) => /^(the first|other) bytes$/.test(text)).map(([, text]) => text)).toEqual(["other bytes"]);
  });

  test("a public form is closed while its table is an original", async () => {
    const answers = await api.add("nb_work", "Answers", table([{ from: "2026-01-05", topic: "a", said: "b" }]));
    const { form } = (await person("PUT", `/api/v1/memos/${answers}/form`, { enabled: true, passwordProtected: false, title: "Answers", description: "", submitLabel: "Send", fields: [{ fieldId: "topic", required: true }] })).body;
    const submit = () => api.send("POST", `/api/public/forms/${form.token}/submissions`, { cells: { topic: "from a visitor" } });
    expect((await submit()).status).toBe(201);
    const before = api.bytes([answers]);
    expect(before.rows).toHaveLength(2);
    // Marked right before the row is written.
    api.interrupt(() => { api.sqlite.query("INSERT INTO original_memos (memo_id) VALUES (?)").run(answers); });
    expect(await submit()).toMatchObject({ status: 403, body: { error: { code: "original_text" } } });
    expect((await submit()).status).toBe(404);
    expect((await api.send("GET", `/api/public/forms/${form.token}`)).status).toBe(404);
    expect(api.bytes([answers])).toEqual(before);
    await setMemoOriginal(api.db, WORKSPACE, answers, false, PERSON);
    expect((await submit()).status).toBe(201);
  });
});

describe("a mark and a deletion at the same time", () => {
  const AGENT = { actorType: "agent", actorId: "tok_agent" };
  let api;
  let books = 0;
  beforeAll(async () => {
    api = await create();
    await api.markNotebook("nb_laws");
  });

  /** The same storage, with something to do before each single step that goes to the database or deletes a file. */
  const watched = (step) => {
    const { db, resources } = api.storage;
    const wrap = (statement) => ({
      statement, bind: (...values) => wrap(statement.bind(...values)),
      run: async () => { await step(); return statement.run(); },
      all: async () => { await step(); return statement.all(); },
      first: async (...column) => { await step(); return statement.first(...column); },
    });
    return {
      ...api.storage,
      db: { prepare: (sql) => wrap(db.prepare(sql)), batch: async (statements) => { await step(); return db.batch(statements.map(({ statement }) => statement)); } },
      resources: new Proxy(resources, { get: (store, key) => key === "delete" ? async (keys) => { await step(); return store.delete(keys); } : typeof store[key] === "function" ? store[key].bind(store) : store[key] }),
    };
  };
  const outcome = async (promise) => {
    try {
      const value = await promise;
      return value instanceof Response ? (value.ok ? "done" : (await value.json()).error.code) : "done";
    } catch (error) {
      if (!error.code) throw error;
      return error.code;
    }
  };
  const holds = () => api.sqlite.query("SELECT name FROM maintenance_leases WHERE name GLOB 'delete_files_*'").all();
  const backupOf = (id, change) => ({ revisions: [], memo: {
    id, title: "Source", tags: [], isPinned: false, isArchived: false, sourceMemoIds: [], mergeSourceCount: 0, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    contentMarkdown: "wording", contentJson: null, contentText: "wording", contentHash: "", revision: 1, ...change,
  } });
  const bookOf = (id, change) => ({ id, parentId: null, name: id, slug: id, icon: null, color: null, sortOrder: 0, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...change });

  const DELETIONS = {
    "one file of a note": { notes: "live", run: (storage, { file }) => fetchEdgeEverApp(new Request(`https://notes.example.com/api/v1/resources/${file}`, { method: "DELETE", headers: { Authorization: "Bearer edgeever_token_agent" } }),
      { storage, EDGE_EVER_AUTH_PASSWORD: "configured", EDGE_EVER_RUNTIME: "self-hosted-bun" }, { waitUntil: () => undefined, passThroughOnException: () => undefined }) },
    "one file of a note in the trash": { notes: "trash", run: (storage, subject) => DELETIONS["one file of a note"].run(storage, subject) },
    "notes for good": { notes: "trash", run: (storage, { note, bare }) => deleteMemosRecord({ storage }, WORKSPACE, [note, bare], true, AGENT) },
    "the whole trash": { notes: "trash", run: (storage) => emptyTrashMemosRecord({ storage }, WORKSPACE, AGENT) },
  };
  // Everything that can make a note an original.
  const MARKS = {
    live: {
      "a mark on the note": ({ note }) => setMemoOriginal(api.db, WORKSPACE, note, true, PERSON),
      "a mark by an agent": ({ note }) => setMemoOriginal(api.db, WORKSPACE, note, true, AGENT),
      "a move into originals": ({ note }) => moveMemosToNotebook(api.db, WORKSPACE, [note], "nb_fire", PERSON, "person"),
      "an edit that moves it": async ({ note }) => {
        const answer = await updateMemoRecord(api.db, WORKSPACE, note, { expectedRevision: api.revisionOf(note), notebookId: "nb_laws", contentMarkdown: "wording, moved" }, PERSON, "person");
        if (answer.error) throw Object.assign(new Error(answer.message), { code: answer.error });
      },
      "a merge into originals": ({ note, bare }) => mergeMemosRecord(api.db, WORKSPACE, { memoIds: [note, bare], notebookId: "nb_laws" }, PERSON, "person"),
      "a backup of the note": ({ note, book }) => restoreJsonMemos(api.db, WORKSPACE, [backupOf(note, { notebookId: book, markedOriginal: true })]),
      "a backup that moves it": ({ note }) => restoreJsonMemos(api.db, WORKSPACE, [backupOf(note, { notebookId: "nb_laws" })]),
    },
    trash: {
      "another note of the same deletion restored and marked": async ({ bare }) => { await restoreMemosRecord(api.db, WORKSPACE, [bare], PERSON); await setMemoOriginal(api.db, WORKSPACE, bare, true, PERSON); },
      "the note restored and marked": async ({ note }) => { await restoreMemosRecord(api.db, WORKSPACE, [note], PERSON); await setMemoOriginal(api.db, WORKSPACE, note, true, PERSON); },
    },
    both: {
      "a mark on the notebook": ({ book }) => updateNotebookRecord(api.db, WORKSPACE, book, { markedOriginal: true }, PERSON),
      "a mark on the notebook with a new name": ({ book }) => updateNotebookRecord(api.db, WORKSPACE, book, { markedOriginal: true, name: "Sources" }, PERSON),
      "a move of the notebook": ({ book }) => updateNotebookRecord(api.db, WORKSPACE, book, { parentId: "nb_laws" }, PERSON),
      "a backup of the notebook": ({ book }) => restoreJsonNotebooks(api.db, WORKSPACE, [bookOf(book, { markedOriginal: true })]),
      "a backup that moves the notebook": ({ book }) => restoreJsonNotebooks(api.db, WORKSPACE, [bookOf(book, { parentId: "nb_laws" })]),
    },
  };

  for (const [name, { notes, run }] of Object.entries(DELETIONS)) {
    for (const [means, mark] of Object.entries({ ...MARKS[notes], ...MARKS.both })) {
      test(`${name} and ${means}: one is first, whatever the moment`, async () => {
        const seen = new Set();
        // Then the whole trash no longer has that note, and one file has nothing to do with another note.
        const taken = name === "the whole trash" && means.endsWith("restored and marked");
        const apart = name.startsWith("one file") && means.startsWith("another note");
        for (let moment = 1; ; moment++) {
          const { id: book } = await createNotebookRecord(api.db, WORKSPACE, { name: `Book ${++books}` }, PERSON);
          const note = await api.add(book, "Source", "wording");
          const bare = await api.add(book, "Without a file", "wording as well");
          const { id: file } = await api.attach(note, `bytes ${books}`, `file ${books}.txt`);
          await api.attach(note, `more bytes ${books}`, `more ${books}.txt`);
          if (notes === "trash") await deleteMemosRecord({ storage: api.storage }, WORKSPACE, [note, bare], false, PERSON);
          const files = () => api.bytes([]).files.filter(([, text]) => text.endsWith(`bytes ${books}`));
          // The originals among these notes, or the note that they were merged into, with all of the files.
          const state = () => {
            const originals = api.sqlite.query(`SELECT m.id FROM memos m WHERE (m.id IN (?1, ?2) OR m.source_memo_ids LIKE '%' || ?1 || '%') AND ${isOriginalSql("m")} ORDER BY m.id`).values(note, bare).flat();
            return { ...api.bytes(originals), files: files(), rows: api.sqlite.query("SELECT id, memo_id, object_key, is_deleted FROM resources WHERE filename LIKE ? ORDER BY id").all(`% ${books}.txt`) };
          };
          let step = 0;
          let marked;
          let after;
          let meddling;
          const deleted = await outcome(run(watched(() => {
            if (++step === moment) meddling = (async () => { marked = await outcome(mark({ note, bare, book })); after = state(); })();
            return meddling;
          }), { note, bare, file }));
          await meddling;
          if (step < moment) {
            // The deletion alone, without a mark.
            expect({ deleted, files: files().length }).toEqual({ deleted: "done", files: name.startsWith("one file") ? 1 : 0 });
            break;
          }
          const at = `at step ${moment}: mark ${marked}, deletion ${deleted}`;
          // A mark that was set keeps all that was there at that moment. Otherwise the deletion was first and is complete.
          if (marked === "done") {
            if (!apart && !taken || means.startsWith("the note")) expect({ at, ...state() }).toEqual({ at, ...after });
            // And a refused deletion has deleted nothing at all.
            if (deleted === "original_text") expect({ at, files: files().length }).toEqual({ at, files: 2 });
          } else if (!taken) expect({ at, files: files().length }).toEqual({ at, files: name.startsWith("one file") ? 1 : 0 });
          expect({ at, known: ["done original_text", "original_text_busy done", "done done", "missing_memos done", "not_found done", "done missing_memos"].includes(`${marked} ${deleted}`) }).toEqual({ at, known: true });
          seen.add(`${marked} ${deleted}`);
          expect(holds()).toEqual([]);
          // For the next moment nothing of this one is left in the trash.
          api.sqlite.query("DELETE FROM original_memos").run();
          await updateNotebookRecord(api.db, WORKSPACE, book, { markedOriginal: false, parentId: null }, PERSON);
          await emptyTrashMemosRecord({ storage: api.storage }, WORKSPACE, PERSON);
        }
        // Both orders have happened.
        expect([...seen]).toContain(taken || apart ? "done done" : "done original_text");
        if (!apart) expect([...seen]).toContain("original_text_busy done");
      });
    }
  }

  test("an original that a person puts in the trash meanwhile keeps its file, whatever the moment", async () => {
    const seen = new Set();
    for (let moment = 1; ; moment++) {
      const { id: book } = await createNotebookRecord(api.db, WORKSPACE, { name: `Book ${++books}` }, PERSON);
      const note = await api.add(book, "Draft", "wording");
      await api.attach(note, `draft ${books}`, `draft ${books}.txt`);
      await deleteMemosRecord({ storage: api.storage }, WORKSPACE, [note], false, PERSON);
      const source = await api.add("nb_laws", "Source", "wording");
      await api.attach(source, `source ${books}`, `source ${books}.txt`);
      const before = api.bytes([source]);
      let step = 0;
      const deleted = await outcome(emptyTrashMemosRecord({ storage: watched(async () => {
        if (++step === moment) await deleteMemosRecord({ storage: api.storage }, WORKSPACE, [source], false, PERSON);
      }) }, WORKSPACE, AGENT));
      if (step < moment) {
        expect(deleted).toBe("done");
        break;
      }
      expect({ moment, ...api.bytes([source]).files.filter(([, text]) => text === `source ${books}`) }).toEqual({ moment, ...before.files.filter(([, text]) => text === `source ${books}`) });
      expect(api.sqlite.query("SELECT COUNT(*) AS count FROM resources WHERE memo_id = ?").get(source)).toEqual({ count: 1 });
      seen.add(deleted);
      await restoreMemosRecord(api.db, WORKSPACE, [source], PERSON);
      await emptyTrashMemosRecord({ storage: api.storage }, WORKSPACE, PERSON);
    }
    // It is done only where the original comes after the last write.
    expect([...seen]).toEqual(["original_text", "done"]);
  });

  test("a file that comes in after the deletion has begun is not deleted unasked", async () => {
    const notes = [await api.add("nb_work", "Without a file", "wording"), await api.add("nb_work", "Without one as well", "wording")];
    await deleteMemosRecord({ storage: api.storage }, WORKSPACE, notes, false, PERSON);
    let begun = false;
    const deleted = await outcome(deleteMemosRecord({ storage: watched(async () => {
      if (begun || !holds().length) return;
      begun = true;
      await restoreMemosRecord(api.db, WORKSPACE, notes, PERSON);
      await api.attach(notes[0], "came in later", "later.txt");
      await setMemoOriginal(api.db, WORKSPACE, notes[0], true, PERSON);
      await deleteMemosRecord({ storage: api.storage }, WORKSPACE, notes, false, PERSON);
    }) }, WORKSPACE, notes, true, AGENT));
    expect({ begun, deleted, kept: api.bytes([]).files.filter(([, text]) => text === "came in later").length }).toEqual({ begun: true, deleted: "original_text", kept: 1 });
  });

  const filled = async (count) => {
    const { id: book } = await createNotebookRecord(api.db, WORKSPACE, { name: `Book ${++books}` }, PERSON);
    const note = await api.add(book, "Source", "wording");
    const own = `held in ${books}: `;
    for (let index = 0; index < count; index++) await api.attach(note, `${own}${index}`, `held ${index}.txt`);
    await deleteMemosRecord({ storage: api.storage }, WORKSPACE, [note], false, PERSON);
    const left = () => api.bytes([note]).files.filter(([, text]) => text.startsWith(own)).length;
    return { book, note, left };
  };
  /** Deletes for good, and says before which portion of the files something is to happen. */
  const slowly = (note, before) => {
    let portion = 0;
    const storage = watched(() => undefined);
    const { resources } = storage;
    storage.resources = new Proxy(resources, { get: (store, key) => key === "delete" ? async (keys) => { await before(++portion); return store.delete(keys); } : store[key] });
    return outcome(deleteMemosRecord({ storage }, WORKSPACE, [note], true, AGENT));
  };
  const minutes = (count) => setSystemTime(new Date(Date.now() + count * 60_000));

  test("a long deletion keeps its hold, and stops when it has lost it", async () => {
    try {
      const long = await filled(250);
      const answers = [];
      expect(await slowly(long.note, async (portion) => {
        minutes(7);
        answers.push([portion, await outcome(api.markNotebook(long.book))]);
      })).toBe("done");
      expect(answers).toEqual([[1, "original_text_busy"], [2, "original_text_busy"], [3, "original_text_busy"]]);
      expect(long.left()).toBe(0);
      expect(await outcome(api.markNotebook(long.book))).toBe("done");

      // A single request that hangs for longer than that: the mark can come in, and no other file goes.
      const lost = await filled(150);
      expect(await slowly(lost.note, async (portion) => {
        expect(portion).toBe(1);
        minutes(16);
      })).toBe("delete_interrupted");
      expect(lost.left()).toBe(50);
      expect(holds()).toEqual([]);
    } finally {
      setSystemTime();
    }
  });

  test("what a stopped server left behind ends by itself, and holds only its own notes", async () => {
    try {
      const { book, note } = await filled(1);
      const other = await filled(1);
      const hang = new Promise(() => undefined);
      void slowly(note, () => hang);
      while (!holds().length) await Bun.sleep(1);
      expect(await outcome(api.markNotebook(book))).toBe("original_text_busy");
      expect(await outcome(api.markNotebook(other.book))).toBe("done");
      minutes(14);
      expect(await outcome(api.markNotebook(book))).toBe("original_text_busy");
      minutes(2);
      expect(await outcome(api.markNotebook(book))).toBe("done");
      expect(holds().length).toBeGreaterThan(0);
      // The next deletion clears it away.
      const last = await filled(1);
      expect(await slowly(last.note, () => undefined)).toBe("done");
      expect(holds()).toEqual([]);
    } finally {
      setSystemTime();
    }
  });

  test("a note from the trash that would come back among originals, and a table from a backup, wait as well", async () => {
    const hold = (id) => api.sqlite.query("INSERT INTO maintenance_leases (name, owner_id, acquired_at, expires_at) VALUES (?, 'delete_files_1', '', '2999')").run(`delete_files_1:${id}`);
    const release = () => api.sqlite.query("DELETE FROM maintenance_leases WHERE owner_id = 'delete_files_1'").run();
    const { book, note } = await filled(1);
    await trashNotebookTree(api.db, WORKSPACE, book, PERSON, { restricted: false, readableNotebookIds: [], writableNotebookIds: [], defaultWrite: true });
    const inbox = api.sqlite.query("SELECT id FROM notebooks WHERE slug = 'inbox' AND workspace_id = ?").get(WORKSPACE).id;
    hold(note);
    expect(await outcome(api.markNotebook(inbox))).toBe("done");
    expect(await outcome(restoreMemosRecord(api.db, WORKSPACE, [note], PERSON))).toBe("original_text_busy");
    release();
    expect(await outcome(restoreMemosRecord(api.db, WORKSPACE, [note], PERSON))).toBe("done");
    await api.markNotebook(inbox, false);

    const sheet = await api.add("nb_work", "Sheet", table([{ topic: "a" }]));
    const { memo } = (await api.send("GET", `/api/v1/memos/${sheet}`, undefined, "person")).body;
    const send = (id, body) => api.send("POST", `/api/v1/restores/json/tables/${id}`, body, "person");
    const publish = async () => {
      const id = crypto.randomUUID();
      const { records, ...header } = parseTableDocument(table([{ topic: "a" }]));
      expect((await send(id, { action: "start", memo: { ...memo, contentMarkdown: "", contentText: "", contentJson: null, markedOriginal: true }, snapshots: 1 })).status).toBe(200);
      expect((await send(id, { action: "snapshot", ordinal: 0, revision: null, table: { header: { ...header, records: [] }, rowCount: 1 } })).status).toBe(200);
      expect((await send(id, { action: "rows", ordinal: 0, rows: records.map((record, position) => ({ ...record, position: position + 1 })) })).status).toBe(200);
      return send(id, { action: "publish" });
    };
    hold(sheet);
    expect(await publish()).toMatchObject({ status: 409, body: { error: { code: "original_text_busy" } } });
    release();
    expect((await publish()).status).toBe(200);
    expect((await api.send("GET", `/api/v1/memos/${sheet}/original`)).body).toEqual({ marked: true, original: true });
  });

  test("a failed deletion leaves the notes to try again, and no hold", async () => {
    const { book, note, left } = await filled(2);
    await expect(slowly(note, () => { throw new Error("storage unavailable"); })).rejects.toThrow("storage unavailable");
    expect({ holds: holds(), left: left(), places: api.bytes([note]).places }).toEqual({ holds: [], left: 2, places: [{ id: note, notebook_id: book, is_deleted: 1 }] });
    expect(await slowly(note, () => undefined)).toBe("done");
    expect(left()).toBe(0);
  });

  test("a person deletes without a hold, and nothing asks for one", async () => {
    const { note, book, left } = await filled(1);
    await api.markNotebook(book);
    const during = [];
    const storage = watched(() => { during.push(...holds()); });
    expect(await deleteMemosRecord({ storage }, WORKSPACE, [note], true, PERSON)).toBe(1);
    expect({ during, left: left() }).toEqual({ during: [], left: 0 });
    await api.db.batch([notWhileDeleting(api.db)]);
  });
});
