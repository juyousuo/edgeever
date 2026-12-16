import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { globSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashPassword } from "./auth-crypto";
import { fetchEdgeEverApp } from "./index";
import { createSelfHostedStorageAdapter } from "./self-hosted-storage-adapter";
import { parseTeamHubEnrollment } from "./team-hub-policy";

const origin = "https://team-hub.test", path = "/api/team-hub/v1";
const ctx = { waitUntil() {}, passThroughOnException() {} };
const hash = (text) => createHash("sha256").update(text).digest("hex");
const names = ["alice", "bob", "carol", "collaborator", "manager", "unrelated"];
const token = (name) => "thm_" + createHash("sha256").update("fixture-token-" + name).digest("base64url");
// Managers read the same designated team conversation.
const managers = ["alice", "bob", "carol", "manager"];
const conversation = (name) => managers.includes(name) ? "conversation-team" : "conversation-" + name;
const enrollment = {
  projectId: "synthetic-project", intakeEnabled: true, identityEvidence: "synthetic fixture only; no real Messenger identity verified",
  members: names.map((name) => ({ userId: name, museId: "muse-" + name, tokenSha256: hash(token(name)),
    messengerSenderId: "messenger-" + name, conversationId: conversation(name), manager: managers.includes(name) })),
};
let db, env, directory;

const withEnrollment = (changes) => ({ ...env, EDGE_EVER_TEAM_HUB_ENROLLMENT: JSON.stringify({ ...enrollment, ...changes }) });
const otherProject = () => withEnrollment({ projectId: "different-project" });
// The same service after some managers lose that role.
const withoutManagers = (...demoted) => withEnrollment({ members: enrollment.members.map((m) => demoted.includes(m.userId) ? { ...m, manager: false } : m) });

/** A member's Muse: one bearer token, never a browser session. */
const muse = (name, method, route, input, config = env, { headers, body, base = origin } = {}) =>
  fetchEdgeEverApp(new Request(base + path + route, { method,
    headers: { Authorization: "Bearer " + token(name), ...(input === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
    ...(input === undefined ? {} : { body: body ?? JSON.stringify(input) }) }), config, ctx);
/** The member in a browser: their own EdgeEver login, never a Muse token. */
const web = (name, route = "", form, config = env, { headers, base = origin } = {}) =>
  fetchEdgeEverApp(new Request(base + path + "/web" + route, { method: form ? "POST" : "GET",
    headers: { Cookie: "edgeever_session=session-" + name,
      ...(form ? { Origin: base, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/x-www-form-urlencoded" } : {}), ...headers },
    ...(form ? { body: new URLSearchParams(form).toString() } : {}) }), config, ctx);

const report = (overrides = {}, name = "alice") => ({
  title: "Synthetic request", description: "Add one harmless fixture marker.", assigneeId: "bob", collaboratorIds: ["collaborator"],
  source: { channel: "messenger", senderId: "messenger-" + name, conversationId: conversation(name), messageId: "message-" + crypto.randomUUID() },
  ...overrides,
});
async function submit(input = report(), name = "alice", config = env) {
  const response = await muse(name, "POST", "/drafts", input, config);
  expect(response.status).toBe(201);
  return (await response.json()).draft;
}
const decide = (name, draft, decision = "confirm", config = env) => web(name, "/drafts/" + draft.id + "/decision", { decision }, config);
const taskIdFrom = (response) => response.headers.get("location").split("/").at(-1);
const read = async (name, id, config = env) => (await (await muse(name, "GET", "/tasks/" + id, undefined, config)).json()).task;
async function create(input = report(), name = "alice", config = env) {
  const draft = await submit(input, name, config), response = await decide(name, draft, "confirm", config);
  expect(response.status).toBe(303);
  return { draft, task: await read(name, taskIdFrom(response), config) };
}
const operation = (revision = 1) => ({ requestId: crypto.randomUUID(), expectedRevision: String(revision) });
const claim = (name, task, op = operation(), config = env) => web(name, "/tasks/" + task.id + "/claim", op, config);
const assign = (name, task, assigneeId, op = operation(), config = env) => web(name, "/tasks/" + task.id + "/assign", { ...op, assigneeId }, config);
const count = (table) => db.query("SELECT COUNT(*) AS n FROM " + table).get().n;
const statuses = (responses) => responses.map((r) => r.status).sort();

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "edgeever-team-hub-"));
  db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  for (const migration of globSync("migrations/*.sql").sort()) db.exec(readFileSync(migration, "utf8"));
  const user = db.query("INSERT INTO users(id,username,password_hash,display_name) VALUES (?,?,?,?)");
  const session = db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at,created_at) VALUES (?,?,?,?,?)");
  for (const name of [...names, "uninvited"]) {
    user.run(name, name, "unused-fixture-password-hash", "Same display name");
    session.run("sid-" + name, name, hash("session-" + name), "2099-01-01T00:00:00.000Z", "2026-12-16T00:00:00.000Z");
  }
  env = { EDGE_EVER_TEAM_HUB_ORIGIN: origin, EDGE_EVER_TEAM_HUB_ENROLLMENT: JSON.stringify(enrollment),
    storage: createSelfHostedStorageAdapter(db, directory) };
});
afterEach(() => { db?.close(); rmSync(directory, { recursive: true, force: true }); });

describe("Team Hub: a Muse token drafts and reads, the signed-in member decides", () => {
  test("default off and invalid or ambiguous enrollment open neither the Muse API nor the pages", async () => {
    const [first, second] = enrollment.members;
    for (const config of [undefined, "{}", "not-json", JSON.stringify({ ...enrollment, members: [first, first] }),
      JSON.stringify({ ...enrollment, members: [first, { ...second, tokenSha256: first.tokenSha256 }] }),
      JSON.stringify({ ...enrollment, members: [first, { ...second, tokenSha256: token("bob") }] })]) {
      const closed = { ...env, EDGE_EVER_TEAM_HUB_ENROLLMENT: config };
      expect((await muse("alice", "POST", "/drafts", report(), closed)).status).toBe(404);
      expect((await web("alice", "", undefined, closed)).status).toBe(404);
    }
    expect(parseTeamHubEnrollment(JSON.stringify({ ...enrollment, identityEvidence: "" }))).toBeNull();
    expect(count("team_hub_drafts")).toBe(0);
  });
  test("A's Muse drafts, A confirms on the web, B claims on the web, and both Muses read one task", async () => {
    await web("alice"); await web("bob");
    const memos = db.query("SELECT * FROM memos ORDER BY id").all();
    const input = report(), draft = await submit(input);
    expect(draft).toMatchObject({ status: "pending", taskId: null, sourceMessageId: input.source.messageId, webUrl: origin + path + "/web/drafts/" + draft.id });
    expect(count("team_hub_tasks")).toBe(0);
    const confirmed = await decide("alice", draft);
    expect(confirmed.status).toBe(303);
    const id = taskIdFrom(confirmed);
    expect(await (await muse("alice", "GET", "/drafts/" + draft.id)).json()).toMatchObject({ draft: { status: "confirmed", taskId: id } });
    const res = await muse("bob", "GET", "/tasks/" + id);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.json()).toMatchObject({ task: { id, projectId: enrollment.projectId, senderId: "alice", assigneeId: "bob", status: "assigned",
      revision: 1, draftId: draft.id, collaboratorIds: ["collaborator"], webUrl: origin + path + "/web/tasks/" + id } });
    expect((await claim("bob", { id })).status).toBe(303);
    for (const name of ["alice", "bob"]) expect(await read(name, id)).toMatchObject({ status: "claimed", assigneeId: "bob", revision: 2 });
    expect(db.query("SELECT actor_id, action, revision FROM team_hub_events ORDER BY revision").all()).toEqual([
      { actor_id: "alice", action: "created", revision: 1 }, { actor_id: "bob", action: "claimed", revision: 2 }]);
    expect(count("work_item_approvals")).toBe(0);
    expect(db.query("SELECT * FROM memos ORDER BY id").all()).toEqual(memos);
  });
  test("a Muse token alone cannot create, decide, assign or claim", async () => {
    const pending = await submit(), { task } = await create();
    const attempts = [["/tasks", report()], ["/drafts/" + pending.id + "/decision", { decision: "confirm" }],
      ["/tasks/" + task.id + "/assign", { ...operation(), expectedRevision: 1, assigneeId: "carol" }],
      ["/tasks/" + task.id + "/claim", { ...operation(), expectedRevision: 1 }]];
    for (const [route, input] of attempts) {
      expect((await muse("bob", "POST", route, input)).status).toBe(404);
      expect((await muse("alice", "POST", route, input)).status).toBe(404);
    }
    for (const [route, form] of [["/drafts/" + pending.id + "/decision", { decision: "confirm" }], ["/tasks/" + task.id + "/claim", operation()]]) {
      const headers = { Cookie: "", Authorization: "Bearer " + token("bob") };
      expect((await web("bob", route, form, env, { headers })).status).toBe(401);
    }
    expect(count("team_hub_tasks")).toBe(1);
    expect(await read("alice", task.id)).toMatchObject({ status: "assigned", assigneeId: "bob", revision: 1 });
  });
  test("other credentials are not a Muse token, and a Muse token opens nothing else in EdgeEver", async () => {
    db.query("INSERT INTO api_tokens(id,name,token_hash,scopes_json,workspace_id) VALUES ('tok_note','Note token',?,?,'ws_default')")
      .run(hash("ever_note-token"), JSON.stringify(["read:memos", "write:memos"]));
    for (const headers of [{ Authorization: "Bearer ever_note-token" }, { Authorization: "Bearer " + hash(token("alice")) }, { Authorization: "Basic " + token("alice") },
      { Authorization: "" }, { Authorization: "", Cookie: "edgeever_session=session-alice" }]) {
      expect((await muse("alice", "GET", "/tasks", undefined, env, { headers })).status).toBe(401);
    }
    // A host may send cookies by itself: they are ignored, never an identity.
    const draft = await submit(), headers = { Cookie: "edgeever_session=session-alice" };
    expect((await muse("alice", "GET", "/drafts/" + draft.id, undefined, env, { headers })).status).toBe(200);
    expect((await muse("bob", "GET", "/drafts/" + draft.id, undefined, env, { headers })).status).toBe(404);
    for (const other of ["/api/v1/memos", "/api/v1/work-item-approvals/lane", "/mcp"]) {
      const response = await fetchEdgeEverApp(new Request(origin + other, { headers: { Authorization: "Bearer " + token("alice") } }), env, ctx);
      expect(response.status).not.toBe(200);
    }
  });
  test("replacing or removing a member's token hash stops the old token at once", async () => {
    const rotated = withEnrollment({ members: enrollment.members.map((m) => m.userId === "alice" ? { ...m, tokenSha256: hash("thm_replacement") } : m) });
    expect((await muse("alice", "GET", "/tasks")).status).toBe(200);
    expect((await muse("alice", "GET", "/tasks", undefined, rotated)).status).toBe(401);
    const removed = withEnrollment({ members: enrollment.members.filter((m) => m.userId !== "alice") });
    expect((await muse("alice", "GET", "/tasks", undefined, removed)).status).toBe(401);
    expect((await web("alice", "", undefined, removed)).status).toBe(403);
  });
  test("only the manager whose Muse sent a draft can read or decide it", async () => {
    const draft = await submit();
    for (const name of ["manager", "collaborator", "unrelated"]) {
      expect((await muse(name, "GET", "/drafts/" + draft.id)).status).toBe(404);
      expect((await web(name, "/drafts/" + draft.id)).status).toBe(404);
      for (const decision of ["confirm", "decline"]) expect((await decide(name, draft, decision)).status).toBe(404);
    }
    expect((await decide("alice", draft, "confirm", otherProject())).status).toBe(404);
    expect((await decide("uninvited", draft)).status).toBe(403);
    expect(count("team_hub_tasks")).toBe(0);
    expect((await decide("alice", draft)).status).toBe(303);
  });
  test("arbitrary extra data and unidentified reporters never enter storage", async () => {
    const input = report(), { senderId, ...anonymous } = input.source;
    for (const payload of [{ ...input, confirmed: true }, { ...input, attachments: ["private-chat"] }, { ...input, title: " " },
      { ...input, collaboratorIds: ["collaborator", "collaborator"] }, { ...input, source: anonymous },
      { ...input, source: { ...input.source, senderId: "" } }, { ...input, source: { ...input.source, senderId: null } }]) {
      expect((await muse("alice", "POST", "/drafts", payload)).status).toBe(400);
    }
    expect((await muse("alice", "POST", "/drafts", input, env, { body: "{" })).status).toBe(400);
    expect(count("team_hub_drafts")).toBe(0);
  });
  test("another conversation or a non-manager cannot draft", async () => {
    const input = report();
    expect((await muse("alice", "POST", "/drafts", { ...input, source: { ...input.source, conversationId: "other-thread" } })).status).toBe(403);
    for (const assigneeId of ["bob", null]) {
      expect((await muse("collaborator", "POST", "/drafts", report({ assigneeId, collaboratorIds: [] }, "collaborator"))).status).toBe(403);
    }
    expect(count("team_hub_drafts")).toBe(0);
  });
  test("a manager creates from the report of an employee who has no account, token or enrollment", async () => {
    const input = report();
    input.source.senderId = "messenger-unenrolled-employee";
    const { task } = await create(input);
    expect(task).toMatchObject({ senderId: "alice", sourceMessageId: input.source.messageId, revision: 1 });
    for (const table of ["team_hub_drafts", "team_hub_tasks"]) expect(JSON.stringify(db.query("SELECT * FROM " + table).all())).not.toContain("messenger-unenrolled-employee");
  });
  test("redelivered drafts and repeated confirmations leave one draft, one task and one event", async () => {
    const input = report();
    const replies = await Promise.all(Array.from({ length: 4 }, () => muse("alice", "POST", "/drafts", input)));
    expect(statuses(replies)).toEqual([200, 200, 200, 201]);
    const bodies = await Promise.all(replies.map((r) => r.json()));
    expect(new Set(bodies.map((r) => r.draft.id)).size).toBe(1);
    expect(bodies.filter((r) => !r.replayed)).toHaveLength(1);
    const confirmations = await Promise.all(Array.from({ length: 4 }, () => decide("alice", bodies[0].draft)));
    expect(statuses(confirmations)).toEqual([303, 303, 303, 303]);
    expect(new Set(confirmations.map(taskIdFrom)).size).toBe(1);
    const again = await muse("alice", "POST", "/drafts", input);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ replayed: true, draft: { status: "confirmed", taskId: taskIdFrom(confirmations[0]) } });
    for (const table of ["team_hub_drafts", "team_hub_tasks", "team_hub_events"]) expect(count(table)).toBe(1);
  });
  test("two managers confirming one report at the same time leave one task, and the other recovers it", async () => {
    const first = report(), second = { ...report({ title: "Same report, summarized by the other manager" }), source: first.source };
    const drafts = [await submit(first), await submit(second, "manager")];
    const responses = await Promise.all([decide("alice", drafts[0]), decide("manager", drafts[1])]);
    expect(statuses(responses)).toEqual([303, 409]);
    expect(count("team_hub_tasks")).toBe(1);
    expect(count("team_hub_events")).toBe(1);
    const [winner, loser] = responses[0].status === 303 ? ["alice", "manager"] : ["manager", "alice"];
    const id = taskIdFrom(responses.find((r) => r.status === 303));
    const recovered = await muse(loser, "POST", "/tasks/recover", { sourceMessageId: first.source.messageId });
    expect(await recovered.json()).toMatchObject({ task: { id, senderId: winner, revision: 1 } });
    const page = await (await web(loser, "/drafts/" + drafts[loser === "alice" ? 0 : 1].id)).text();
    expect(page).toContain("/web/tasks/" + id);
    expect(page).not.toContain('value="confirm"');
  });
  test("once a report has a task, a new draft of it is refused and points to recovery", async () => {
    const { task } = await create(), other = report({ title: "A later summary" });
    other.source.messageId = task.sourceMessageId;
    for (const name of ["alice", "manager"]) expect((await muse(name, "POST", "/drafts", other)).status).toBe(409);
    expect(count("team_hub_drafts")).toBe(1);
  });
  test("a declined draft never becomes a task; a corrected draft of the same report can", async () => {
    const input = report(), draft = await submit(input);
    expect((await decide("alice", draft, "decline")).status).toBe(303);
    expect((await decide("alice", draft, "decline")).status).toBe(303);
    expect((await decide("alice", draft)).status).toBe(409);
    expect(await (await muse("alice", "GET", "/drafts/" + draft.id)).json()).toMatchObject({ draft: { status: "declined", taskId: null } });
    expect(count("team_hub_tasks")).toBe(0);
    const { draft: corrected } = await create({ ...input, title: "Corrected title" });
    expect((await decide("alice", corrected, "decline")).status).toBe(409);
    expect(count("team_hub_tasks")).toBe(1);
  });
  test("confirming and declining at the same time have one outcome", async () => {
    const draft = await submit();
    const [confirmed, declined] = await Promise.all([decide("alice", draft), decide("alice", draft, "decline")]);
    expect(statuses([confirmed, declined])).toEqual([303, 409]);
    const { draft: after } = await (await muse("alice", "GET", "/drafts/" + draft.id)).json();
    expect(after.status).toBe(confirmed.status === 303 ? "confirmed" : "declined");
    expect(count("team_hub_tasks")).toBe(confirmed.status === 303 ? 1 : 0);
  });
  test("a decline that lands just before the confirmation is written still wins", async () => {
    const draft = await submit(), normal = env.storage.db;
    const interleaved = { ...env, storage: { ...env.storage, db: { prepare: (sql) => normal.prepare(sql), batch: async (statements) => {
      if (statements[0].sql.startsWith("INSERT INTO team_hub_tasks")) expect((await decide("alice", draft, "decline")).status).toBe(303);
      return normal.batch(statements);
    } } } };
    expect((await decide("alice", draft, "confirm", interleaved)).status).toBe(409);
    expect(await (await muse("alice", "GET", "/drafts/" + draft.id)).json()).toMatchObject({ draft: { status: "declined", taskId: null } });
    expect(count("team_hub_tasks")).toBe(0);
  });
  test("a leaked token can queue at most 50 drafts, and declining one makes room", async () => {
    const drafts = [];
    for (let i = 0; i < 50; i++) drafts.push(await submit());
    expect((await muse("alice", "POST", "/drafts", report())).status).toBe(429);
    expect((await muse("manager", "POST", "/drafts", report())).status).toBe(201);
    expect((await decide("alice", drafts[0], "decline")).status).toBe(303);
    expect((await muse("alice", "POST", "/drafts", report())).status).toBe(201);
    expect(count("team_hub_drafts")).toBe(52);
  });
  test("recovery by source message never reveals a task to members who cannot see it", async () => {
    const { task } = await create(), input = { sourceMessageId: task.sourceMessageId };
    expect((await muse("collaborator", "POST", "/tasks/recover", input)).status).toBe(200);
    expect((await muse("unrelated", "POST", "/tasks/recover", input)).status).toBe(404);
    expect((await muse("manager", "POST", "/tasks/recover", input, otherProject())).status).toBe(404);
  });
  test("the same source message in another project is a separate task", async () => {
    const input = report(), { task } = await create(input);
    const { task: other } = await create(input, "manager", otherProject());
    expect(other.id).not.toBe(task.id);
    expect(count("team_hub_tasks")).toBe(2);
  });
  test("parallel claims have one winner; submitting the winning form again changes nothing", async () => {
    const { task } = await create(), operations = [operation(), operation()];
    const responses = await Promise.all(operations.map((op) => claim("bob", task, op)));
    expect(statuses(responses)).toEqual([303, 409]);
    const winner = operations[responses.findIndex((r) => r.status === 303)];
    expect((await claim("bob", task, winner)).status).toBe(303);
    expect((await claim("bob", task, { ...winner, expectedRevision: "2" })).status).toBe(409);
    expect(await read("bob", task.id)).toMatchObject({ status: "claimed", revision: 2 });
    expect(count("team_hub_events")).toBe(2);
  });
  test("no assignee means waiting, no broadcast; a manager can assign and repeat the same form", async () => {
    const { task } = await create(report({ assigneeId: null, collaboratorIds: [] }));
    expect(task.status).toBe("unassigned");
    expect((await muse("collaborator", "GET", "/tasks/" + task.id)).status).toBe(404);
    expect(await (await muse("collaborator", "GET", "/tasks")).json()).toEqual({ tasks: [], nextCursor: null });
    expect((await claim("bob", task)).status).toBe(403);
    const op = operation();
    expect((await assign("alice", task, "bob", op)).status).toBe(303);
    expect((await assign("alice", task, "bob", op)).status).toBe(303);
    expect(await read("alice", task.id)).toMatchObject({ revision: 2, assigneeId: "bob", status: "assigned" });
    expect((await assign("alice", task, "", operation(2))).status).toBe(303);
    expect(await read("alice", task.id)).toMatchObject({ revision: 3, assigneeId: null, status: "unassigned" });
    expect((await assign("alice", task, "bob", operation(3))).status).toBe(303);
    expect((await claim("bob", task, operation(4))).status).toBe(303);
    expect((await assign("alice", task, "", operation(5))).status).toBe(409);
  });
  test("unrelated same-project members cannot read or claim; collaborators can read but never claim or assign", async () => {
    const { task } = await create();
    for (const name of ["alice", "collaborator", "manager"]) {
      expect((await muse(name, "GET", "/tasks/" + task.id)).status).toBe(200);
      expect((await web(name, "/tasks/" + task.id)).status).toBe(200);
      expect((await claim(name, task)).status).toBe(403);
    }
    expect((await muse("unrelated", "GET", "/tasks/" + task.id)).status).toBe(404);
    expect((await web("unrelated", "/tasks/" + task.id)).status).toBe(404);
    expect((await claim("unrelated", task)).status).toBe(404);
    expect((await assign("collaborator", task, "collaborator")).status).toBe(403);
    expect(await read("alice", task.id)).toMatchObject({ revision: 1 });
  });
  test("a manager assigns a task another manager created, but cannot claim it", async () => {
    const { task } = await create(report({ assigneeId: null, collaboratorIds: [] }));
    expect((await assign("manager", task, "bob")).status).toBe(303);
    expect(await read("alice", task.id)).toMatchObject({ senderId: "alice", assigneeId: "bob", status: "assigned", revision: 2 });
    expect(db.query("SELECT actor_id FROM team_hub_events WHERE action='assigned'").all()).toEqual([{ actor_id: "manager" }]);
    for (const name of ["alice", "manager"]) expect((await claim(name, task, operation(2))).status).toBe(403);
    expect((await claim("bob", task, operation(2))).status).toBe(303);
  });
  test("only managers can be named as assignee; a rejected target leaves nothing behind", async () => {
    for (const assigneeId of ["collaborator", "unrelated", "uninvited"]) {
      expect((await muse("alice", "POST", "/drafts", report({ assigneeId }))).status).toBe(403);
    }
    expect((await muse("alice", "POST", "/drafts", report({ collaboratorIds: ["uninvited"] }))).status).toBe(403);
    expect(count("team_hub_drafts")).toBe(0);
    const { task } = await create(report({ assigneeId: null }));
    for (const assigneeId of ["collaborator", "unrelated", "uninvited"]) expect((await assign("alice", task, assigneeId)).status).toBe(403);
    expect(await read("alice", task.id)).toMatchObject({ assigneeId: null, status: "unassigned", revision: 1, collaboratorIds: ["collaborator"] });
    expect((await muse("unrelated", "GET", "/tasks/" + task.id)).status).toBe(404);
    expect(count("team_hub_events")).toBe(1);
  });
  test("confirmation rechecks roles and suspension that changed after the draft was sent", async () => {
    const draft = await submit();
    expect((await decide("alice", draft, "confirm", withoutManagers("bob"))).status).toBe(403);
    expect((await decide("alice", draft, "confirm", withoutManagers("alice"))).status).toBe(403);
    db.query("UPDATE users SET is_disabled=1 WHERE id='bob'").run();
    expect((await decide("alice", draft)).status).toBe(409);
    for (const table of ["team_hub_tasks", "team_hub_task_members", "team_hub_events"]) expect(count(table)).toBe(0);
    db.query("UPDATE users SET is_disabled=0 WHERE id='bob'").run();
    expect((await decide("alice", draft)).status).toBe(303);
  });
  test("an assignee who is no longer a manager cannot claim, and another manager can reassign", async () => {
    const { task } = await create(), demoted = withoutManagers("bob");
    expect((await muse("bob", "GET", "/tasks/" + task.id, undefined, demoted)).status).toBe(200);
    expect((await claim("bob", task, operation(), demoted)).status).toBe(403);
    expect((await assign("manager", task, "carol", operation(), demoted)).status).toBe(303);
    expect((await claim("carol", task, operation(2), demoted)).status).toBe(303);
  });
  test("a creator who is no longer a manager can read the task but not assign it", async () => {
    const { task } = await create(), demoted = withoutManagers("alice");
    expect((await muse("alice", "GET", "/tasks/" + task.id, undefined, demoted)).status).toBe(200);
    expect((await assign("alice", task, "carol", operation(), demoted)).status).toBe(403);
  });
  test("two managers assigning at the same time have one winner", async () => {
    const { task } = await create(report({ assigneeId: null, collaboratorIds: [] })), targets = ["bob", "carol"];
    const responses = await Promise.all(["alice", "manager"].map((name, i) => assign(name, task, targets[i])));
    expect(statuses(responses)).toEqual([303, 409]);
    const winner = targets[responses.findIndex((r) => r.status === 303)];
    expect(await read("alice", task.id)).toMatchObject({ assigneeId: winner, revision: 2 });
    expect(db.query("SELECT member_id FROM team_hub_task_members WHERE task_id=? AND relationship='assignee'").all(task.id)).toEqual([{ member_id: winner }]);
  });
  test("reassignment removes the old assignee's claim permission and assignee visibility", async () => {
    const { task } = await create(report({ collaboratorIds: [] })), demoted = withoutManagers("bob");
    expect((await muse("bob", "GET", "/tasks/" + task.id, undefined, demoted)).status).toBe(200);
    expect((await assign("alice", task, "carol")).status).toBe(303);
    expect((await claim("bob", task, operation(2))).status).toBe(403);
    // A manager still sees every project task; without that role nothing remains.
    expect((await muse("bob", "GET", "/tasks/" + task.id)).status).toBe(200);
    expect((await muse("bob", "GET", "/tasks/" + task.id, undefined, demoted)).status).toBe(404);
    expect((await claim("carol", task, operation(2))).status).toBe(303);
  });
  test("racing reused assignment IDs cannot alter membership after rejection, including a future revision", async () => {
    for (const competingRevision of [1, 2]) {
      const { task } = await create(report({ assigneeId: null, collaboratorIds: [] }));
      const normal = env.storage.db;
      let arrived = 0, release;
      const bothReady = new Promise((resolve) => { release = resolve; });
      env = { ...env, storage: { ...env.storage, db: {
        prepare: (sql) => normal.prepare(sql),
        batch: async (statements) => {
          if (statements[0].sql.startsWith("UPDATE team_hub_tasks")) {
            if (++arrived === 2) release();
            await bothReady;
          }
          return normal.batch(statements);
        },
      } } };
      const requestId = crypto.randomUUID();
      const results = await Promise.all([assign("alice", task, "bob", { requestId, expectedRevision: "1" }),
        assign("alice", task, "carol", { requestId, expectedRevision: String(competingRevision) })]);
      env = { ...env, storage: { ...env.storage, db: normal } };
      expect(statuses(results)).toEqual([303, 409]);
      const winner = results[0].status === 303 ? "bob" : "carol", loser = winner === "bob" ? "carol" : "bob";
      const demoted = withoutManagers("bob", "carol");
      expect(await read("alice", task.id)).toMatchObject({ assigneeId: winner, revision: 2 });
      expect((await muse(winner, "GET", "/tasks/" + task.id, undefined, demoted)).status).toBe(200);
      expect((await muse(loser, "GET", "/tasks/" + task.id, undefined, demoted)).status).toBe(404);
      expect(db.query("SELECT COUNT(*) AS n FROM team_hub_events WHERE task_id=?").get(task.id).n).toBe(2);
    }
  });
  test("suspended and other-project members are denied on both sides", async () => {
    const { task } = await create();
    expect((await muse("bob", "GET", "/tasks/" + task.id, undefined, otherProject())).status).toBe(404);
    expect((await web("bob", "/tasks/" + task.id, undefined, otherProject())).status).toBe(404);
    expect((await claim("bob", task, operation(), otherProject())).status).toBe(404);
    db.query("UPDATE users SET is_disabled=1 WHERE id='bob'").run();
    expect((await muse("bob", "GET", "/tasks/" + task.id)).status).toBe(401);
    expect((await muse("bob", "POST", "/drafts", report())).status).toBe(401);
    expect((await web("bob", "/tasks/" + task.id)).status).toBe(401);
    expect((await claim("bob", task)).status).toBe(401);
    expect(await read("alice", task.id)).toMatchObject({ status: "assigned", revision: 1 });
  });
  test("offline B keeps the same assignment; pause stops intake but preserves status and recovery", async () => {
    const waiting = await submit(), { task } = await create(), paused = withEnrollment({ intakeEnabled: false });
    expect((await muse("alice", "POST", "/drafts", report(), paused)).status).toBe(409);
    expect((await decide("alice", waiting, "confirm", paused)).status).toBe(409);
    expect((await assign("alice", task, "carol", operation(), paused)).status).toBe(409);
    expect((await claim("bob", task, operation(), paused)).status).toBe(409);
    expect(await read("bob", task.id, paused)).toMatchObject({ assigneeId: "bob", status: "assigned", revision: 1 });
    expect((await muse("alice", "POST", "/tasks/recover", { sourceMessageId: task.sourceMessageId }, paused)).status).toBe(200);
    expect((await claim("bob", task)).status).toBe(303);
    expect(count("team_hub_tasks")).toBe(1);
  });
  test("status polling writes nothing and always rechecks suspension", async () => {
    const { task } = await create(), before = db.query("SELECT total_changes() AS n").get().n;
    for (let i = 0; i < 10; i++) expect((await muse("bob", "GET", "/tasks/" + task.id)).status).toBe(200);
    expect(db.query("SELECT total_changes() AS n").get().n).toBe(before);
    db.query("UPDATE users SET is_disabled=1 WHERE id='bob'").run();
    expect((await muse("bob", "GET", "/tasks/" + task.id)).status).toBe(401);
  });
  test("a wrong origin, Demo mode or disabled authentication opens neither side", async () => {
    expect((await muse("alice", "GET", "/tasks", undefined, env, { base: "https://wrong.test" })).status).toBe(404);
    expect((await web("alice", "", undefined, env, { base: "https://wrong.test" })).status).toBe(404);
    for (const extra of [{ EDGE_EVER_DEMO_MODE: "true" }, { EDGE_EVER_ALLOW_UNAUTHENTICATED: "true" }, { EDGE_EVER_ALLOW_UNAUTHENTICATED: " TRUE " }]) {
      expect((await muse("alice", "POST", "/drafts", report(), { ...env, ...extra })).status).toBe(404);
      expect((await web("alice", "", undefined, { ...env, ...extra })).status).toBe(404);
    }
    expect(count("team_hub_drafts")).toBe(0);
  });
  test("oversized, encoded or non-JSON drafts are rejected without storage", async () => {
    expect((await muse("alice", "POST", "/drafts", report({ description: "x".repeat(17_000) }))).status).toBe(400);
    expect((await muse("alice", "POST", "/drafts", report(), env, { headers: { "Content-Encoding": "gzip" } })).status).toBe(400);
    expect((await muse("alice", "POST", "/drafts", report(), env, { headers: { "Content-Type": "text/plain" } })).status).toBe(400);
    expect((await muse("alice", "POST", "/drafts", report(), env, { headers: { "Content-Type": "application/json; charset=utf-8" } })).status).toBe(201);
    expect(count("team_hub_drafts")).toBe(1);
  });
  test("a failed transaction leaves no task, membership or business audit fragment, and the draft stays pending", async () => {
    const draft = await submit(), normal = env.storage.db;
    const broken = { ...env, storage: { ...env.storage, db: { prepare: (sql) => normal.prepare(sql),
      batch: (statements) => normal.batch(statements[0].sql.startsWith("INSERT INTO team_hub_tasks")
        ? [...statements, normal.prepare("INSERT INTO missing_fixture_table VALUES (1)")] : statements) } } };
    expect((await decide("alice", draft, "confirm", broken)).status).toBe(503);
    for (const table of ["team_hub_tasks", "team_hub_task_members", "team_hub_events"]) expect(count(table)).toBe(0);
    expect(await (await muse("alice", "GET", "/drafts/" + draft.id)).json()).toMatchObject({ draft: { status: "pending" } });
  });
});

describe("Team Hub pages", () => {
  test("a real EdgeEver login opens the pages; anonymous, expired, revoked and recovery-only sessions do not", async () => {
    db.query("UPDATE users SET password_hash=? WHERE id='alice'").run(await hashPassword("fixture-alice-password"));
    const login = await fetchEdgeEverApp(new Request(origin + "/api/v1/auth/login", { method: "POST", headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ username: "alice", password: "fixture-alice-password", deviceId: "fixture-browser-alice" }) }), env, ctx);
    const Cookie = login.headers.getSetCookie().find((c) => c.startsWith("edgeever_session=")).split(";")[0];
    const draft = await submit();
    expect((await web("alice", "/drafts/" + draft.id, undefined, env, { headers: { Cookie } })).status).toBe(200);
    expect((await web("alice", "/drafts/" + draft.id + "/decision", { decision: "confirm" }, env, { headers: { Cookie } })).status).toBe(303);

    const anonymous = await web("alice", "/drafts/" + draft.id, undefined, env, { headers: { Cookie: "" } });
    expect(anonymous.status).toBe(401);
    const page = await anonymous.text();
    expect(page).toContain("請先登入");
    expect(page).not.toContain("Synthetic request");
    for (const change of ["revoked_at='2026-12-16T00:00:00.000Z'", "expires_at='2026-12-01T00:00:00.000Z'", "mfa_restricted=1"]) {
      db.exec("UPDATE sessions SET revoked_at=NULL, expires_at='2099-01-01T00:00:00.000Z', mfa_restricted=0 WHERE id='sid-bob'");
      expect((await web("bob")).status).toBe(200);
      db.exec("UPDATE sessions SET " + change + " WHERE id='sid-bob'");
      expect((await web("bob")).status).toBe(401);
    }
  });
  test("a form from another site, or without proof of this site, changes nothing", async () => {
    const draft = await submit(), { task } = await create();
    for (const headers of [{ Origin: "https://evil.test" }, { Origin: "null" }, { Origin: "" }, { "Sec-Fetch-Site": "cross-site" }, { "Sec-Fetch-Site": "same-site" },
      { "Content-Type": "application/json" }, { "Content-Type": "text/plain" }]) {
      expect((await web("alice", "/drafts/" + draft.id + "/decision", { decision: "confirm" }, env, { headers })).status).toBe(403);
      expect((await web("bob", "/tasks/" + task.id + "/claim", operation(), env, { headers })).status).toBe(403);
      expect((await web("alice", "/tasks/" + task.id + "/assign", { ...operation(), assigneeId: "carol" }, env, { headers })).status).toBe(403);
    }
    expect(count("team_hub_tasks")).toBe(1);
    expect(await read("alice", task.id)).toMatchObject({ status: "assigned", assigneeId: "bob", revision: 1 });
  });
  test("malformed, repeated or extra form fields are rejected", async () => {
    const draft = await submit(), { task } = await create(), op = operation();
    for (const form of [{}, { decision: "approve" }, { decision: "confirm", extra: "1" }, [["decision", "confirm"], ["decision", "decline"]]]) {
      expect((await web("alice", "/drafts/" + draft.id + "/decision", form)).status).toBe(400);
    }
    for (const form of [{}, { ...op, extra: "1" }, { ...op, requestId: "not-a-uuid" }, { ...op, expectedRevision: "1e0" }, { ...op, expectedRevision: "" }, { ...op, expectedRevision: "0" }]) {
      expect((await web("bob", "/tasks/" + task.id + "/claim", form)).status).toBe(400);
    }
    expect((await web("alice", "/tasks/" + task.id + "/assign", op)).status).toBe(400);
    expect(await read("alice", task.id)).toMatchObject({ revision: 1 });
  });
  test("the draft page shows exactly what will be created, as inert text", async () => {
    db.query("UPDATE users SET display_name='Bob <b>' WHERE id='bob'").run();
    const draft = await submit(report({ title: "<script>alert(1)</script>", description: 'Line "one"\n<img src=x onerror=alert(2)>' }));
    const response = await web("alice", "/drafts/" + draft.id), page = await response.text();
    expect(page).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(page).toContain("Line &quot;one&quot;\n&lt;img src=x onerror=alert(2)&gt;");
    expect(page).toContain("Bob &lt;b&gt;（bob）");
    expect(page).toContain("Same display name（collaborator）");
    expect(page).not.toMatch(/<script|<img|<b>/);
    expect(page).toContain('value="confirm"');
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("content-type")).toContain("text/html");
    await decide("alice", draft);
    expect(await (await web("alice", "/drafts/" + draft.id)).text()).not.toContain('value="confirm"');
  });
  test("the task page offers each person only what they may do, and its own form works", async () => {
    const { task } = await create(), view = async (name) => (await web(name, "/tasks/" + task.id)).text();
    const claimForm = path + "/web/tasks/" + task.id + "/claim", assignForm = path + "/web/tasks/" + task.id + "/assign";
    for (const [name, mayClaim, mayAssign] of [["bob", true, true], ["alice", false, true], ["collaborator", false, false]]) {
      const page = await view(name);
      expect(page.includes(claimForm)).toBe(mayClaim);
      expect(page.includes(assignForm)).toBe(mayAssign);
      if (mayAssign) for (const id of names) expect(page.includes('<option value="' + id + '"')).toBe(managers.includes(id));
    }
    const form = (await view("bob")).split(claimForm)[1].split("</form>")[0];
    const fields = Object.fromEntries([...form.matchAll(/name="(\w+)" value="([^"]+)"/g)].map(([, key, value]) => [key, value]));
    expect((await claim("bob", task, fields)).status).toBe(303);
    const claimed = await view("bob");
    expect(claimed.includes(claimForm) || claimed.includes(assignForm)).toBe(false);
    expect(claimed).toContain("已領單");
  });
  test("the home page lists only the member's own waiting drafts and visible tasks", async () => {
    const mine = await submit(report({ title: "Waiting for Alice" })), { task } = await create(report({ title: "Visible task", collaboratorIds: [] }));
    const alice = await (await web("alice")).text(), bob = await (await web("bob")).text(), collaborator = await (await web("collaborator")).text();
    expect(alice).toContain("/web/drafts/" + mine.id);
    expect(bob).not.toContain("/web/drafts/");
    for (const page of [alice, bob]) expect(page).toContain("/web/tasks/" + task.id);
    expect(collaborator).not.toContain("/web/tasks/" + task.id);
    expect((await web("uninvited")).status).toBe(403);
    expect((await web("alice", "/anything-else")).status).toBe(404);
  });
});
