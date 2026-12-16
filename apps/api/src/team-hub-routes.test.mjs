import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { globSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchEdgeEverApp } from "./index";
import { createSelfHostedStorageAdapter } from "./self-hosted-storage-adapter";
import { parseTeamHubEnrollment } from "./team-hub-policy";

const origin = "https://team-hub.test", path = "/api/team-hub/v1";
const ctx = { waitUntil() {}, passThroughOnException() {} };
const hash = (text) => createHash("sha256").update(text).digest("hex");
const names = ["alice", "bob", "carol", "collaborator", "manager", "unrelated"];
const keys = Object.fromEntries(names.map((name) => [name, generateKeyPairSync("ed25519")]));
// Managers read the same designated team conversation.
const managers = ["alice", "bob", "carol", "manager"];
const conversation = (name) => managers.includes(name) ? "conversation-team" : "conversation-" + name;
const enrollment = {
  projectId: "synthetic-project", intakeEnabled: true, identityEvidence: "synthetic fixture only; no real Messenger identity verified",
  members: names.map((name) => ({ userId: name, museId: "muse-" + name,
    publicKey: keys[name].publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64url"),
    messengerSenderId: "messenger-" + name, conversationId: conversation(name), manager: managers.includes(name) })),
};
let db, env, directory, personalMemosBefore;

// Independent signer using Node crypto, not the production client/verifier.
function signedRequest(name, method, route, input, overrides = {}) {
  const body = input === undefined ? "" : JSON.stringify(input);
  const url = (overrides.origin ?? origin) + path + route;
  const at = String(overrides.at ?? Math.floor(Date.now() / 1000));
  const nonce = overrides.nonce ?? randomBytes(16).toString("base64url");
  const museId = overrides.museId ?? "muse-" + name;
  const proof = JSON.stringify(["edgeever-team-hub-v1", method, url, "application/json", overrides.projectId ?? enrollment.projectId, museId, at, nonce, hash(body)]);
  const signature = sign(null, Buffer.from(proof), overrides.privateKey ?? keys[name].privateKey).toString("base64url");
  return new Request(url, { method, headers: {
    "Content-Type": "application/json", "x-team-hub-muse": museId,
    "x-team-hub-created": at, "x-team-hub-nonce": nonce, "x-team-hub-signature": signature,
    ...overrides.headers,
  }, ...(body ? { body: overrides.body ?? body } : {}) });
}
const send = (name, method, route, input, config = env, overrides) => fetchEdgeEverApp(signedRequest(name, method, route, input, overrides), config, ctx);
function draft(overrides = {}, name = "alice") {
  const content = { title: "Synthetic request", description: "Add one harmless fixture marker.", assigneeId: "bob", collaboratorIds: ["collaborator"], ...overrides };
  const digest = hash(JSON.stringify({ title: content.title, description: content.description,
    assigneeId: content.assigneeId, collaboratorIds: [...content.collaboratorIds].sort() }));
  return { ...content, source: { channel: "messenger", senderId: "messenger-" + name,
    conversationId: conversation(name), messageId: "message-" + crypto.randomUUID() },
    confirmation: { messageId: "confirmation-" + crypto.randomUUID(), draftSha256: digest } };
}
const create = async (input = draft(), name = "alice") => {
  const response = await send(name, "POST", "/tasks", input);
  expect(response.status).toBe(201);
  return response.json();
};
// The same service after some managers lose that role.
const withoutManagers = (...demoted) => ({ ...env, EDGE_EVER_TEAM_HUB_ENROLLMENT: JSON.stringify({ ...enrollment,
  members: enrollment.members.map((m) => demoted.includes(m.userId) ? { ...m, manager: false } : m) }) });
const operation = (revision = 1) => ({ requestId: crypto.randomUUID(), expectedRevision: revision });
const count = (table) => db.query("SELECT COUNT(*) AS n FROM " + table).get().n;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "edgeever-team-hub-"));
  db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  for (const migration of globSync("migrations/*.sql").sort()) db.exec(readFileSync(migration, "utf8"));
  personalMemosBefore = db.query("SELECT * FROM memos ORDER BY id").all();
  const insert = db.query("INSERT INTO users(id,username,password_hash,display_name) VALUES (?,?,?,?)");
  for (const name of [...names, "uninvited"]) insert.run(name, name, "unused-fixture-password-hash", "Same display name");
  env = { EDGE_EVER_TEAM_HUB_ORIGIN: origin, EDGE_EVER_TEAM_HUB_ENROLLMENT: JSON.stringify(enrollment),
    storage: createSelfHostedStorageAdapter(db, directory) };
});
afterEach(() => { db?.close(); rmSync(directory, { recursive: true, force: true }); });

describe("Team Hub: signed HTTP requests, real auth boundary and SQLite transactions", () => {
  test("default off and invalid or ambiguous enrollment cannot enable intake", async () => {
    for (const config of [undefined, "{}", "not-json", JSON.stringify({ ...enrollment, members: [enrollment.members[0], enrollment.members[0]] })]) {
      const response = await send("alice", "POST", "/tasks", draft(), { ...env, EDGE_EVER_TEAM_HUB_ENROLLMENT: config });
      expect(response.status).toBe(404);
    }
    expect(parseTeamHubEnrollment(JSON.stringify({ ...enrollment, identityEvidence: "" }))).toBeNull();
    expect(count("team_hub_tasks")).toBe(0);
  });
  test("A confirms, A creates and assigns, only B claims; task and operation recover by ID", async () => {
    const input = draft(), { task } = await create(input);
    expect(task).toMatchObject({ projectId: enrollment.projectId, senderId: "alice", assigneeId: "bob", status: "assigned", revision: 1, collaboratorIds: ["collaborator"] });
    const res = await send("bob", "GET", "/tasks/" + task.id);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const op = operation();
    expect(await (await send("bob", "POST", "/tasks/" + task.id + "/claim", op)).json()).toMatchObject({ task: { id: task.id, status: "claimed", revision: 2 }, replayed: false });
    expect(await (await send("alice", "POST", "/tasks/recover", { sourceMessageId: input.source.messageId })).json()).toMatchObject({ task: { id: task.id, status: "claimed" } });
    expect(await (await send("bob", "GET", "/tasks/" + task.id + "/operations/" + op.requestId)).json()).toMatchObject({ operation: { requestId: op.requestId, action: "claimed", actorId: "bob", revision: 2 } });
    expect(count("team_hub_events")).toBe(2);
    expect(count("work_item_approvals")).toBe(0);
    expect(db.query("SELECT * FROM memos ORDER BY id").all()).toEqual(personalMemosBefore);
  });
  test("unconfirmed drafts and arbitrary extra data never enter storage", async () => {
    const input = draft();
    const { confirmation, ...unconfirmed } = input;
    for (const payload of [unconfirmed, { ...input, confirmed: true }, { ...input, attachments: ["private-chat"] },
      { ...input, confirmation: { ...confirmation, draftSha256: "0".repeat(64) } },
      { ...input, title: "Changed after confirmation" },
      { ...input, confirmation: { ...confirmation, messageId: input.source.messageId } }]) {
      expect((await send("alice", "POST", "/tasks", payload)).status).toBe(400);
    }
    expect(count("team_hub_tasks")).toBe(0);
    expect(count("team_hub_events")).toBe(0);
  });
  test("a manager creates from the report of an employee who has no account, key or enrollment", async () => {
    const input = draft();
    input.source.senderId = "messenger-unenrolled-employee";
    const { task } = await create(input);
    expect(task).toMatchObject({ senderId: "alice", sourceMessageId: input.source.messageId, revision: 1 });
    expect(JSON.stringify(task)).not.toContain("messenger-unenrolled-employee");
  });
  test("another conversation or an unidentified sender cannot create, even with a valid manager key", async () => {
    const input = draft(), { senderId, ...anonymous } = input.source;
    expect((await send("alice", "POST", "/tasks", { ...input, source: { ...input.source, conversationId: "other-thread" } })).status).toBe(403);
    for (const source of [anonymous, { ...input.source, senderId: "" }, { ...input.source, senderId: null }]) {
      expect((await send("alice", "POST", "/tasks", { ...input, source })).status).toBe(400);
    }
    expect(count("team_hub_tasks")).toBe(0);
  });
  test("an enrolled non-manager cannot create, even from their own message and conversation", async () => {
    expect((await send("collaborator", "POST", "/tasks", draft({ collaboratorIds: [] }, "collaborator"))).status).toBe(403);
    expect((await send("collaborator", "POST", "/tasks", draft({ assigneeId: null, collaboratorIds: [] }, "collaborator"))).status).toBe(403);
    expect(count("team_hub_tasks")).toBe(0);
  });
  test("two managers handling one report at the same time leave one task, and the other recovers it", async () => {
    const first = draft(), second = { ...draft({ title: "Same report, summarized by the other manager" }), source: first.source };
    const responses = await Promise.all([send("alice", "POST", "/tasks", first), send("manager", "POST", "/tasks", second)]);
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(count("team_hub_tasks")).toBe(1);
    expect(count("team_hub_events")).toBe(1);
    const [winner, loser] = responses[0].status === 201 ? ["alice", "manager"] : ["manager", "alice"];
    const { task } = await responses.find((r) => r.status === 201).json();
    const recovered = await send(loser, "POST", "/tasks/recover", { sourceMessageId: first.source.messageId });
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toMatchObject({ task: { id: task.id, senderId: winner, title: task.title, revision: 1 } });
  });
  test("the same confirmed draft sent through two managers is one creation and one replay", async () => {
    const input = draft();
    const responses = await Promise.all(["alice", "manager"].map((name) => send(name, "POST", "/tasks", input)));
    expect(responses.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(new Set((await Promise.all(responses.map((r) => r.json()))).map((r) => r.task.id)).size).toBe(1);
    expect(count("team_hub_tasks")).toBe(1);
    expect(count("team_hub_events")).toBe(1);
  });
  test("recovery by source message never reveals a task to members who cannot see it", async () => {
    const input = draft();
    await create(input);
    expect((await send("collaborator", "POST", "/tasks/recover", { sourceMessageId: input.source.messageId })).status).toBe(200);
    expect((await send("unrelated", "POST", "/tasks/recover", { sourceMessageId: input.source.messageId })).status).toBe(404);
    const otherProject = { ...env, EDGE_EVER_TEAM_HUB_ENROLLMENT: JSON.stringify({ ...enrollment, projectId: "different-project" }) };
    expect((await send("manager", "POST", "/tasks/recover", { sourceMessageId: input.source.messageId }, otherProject, { projectId: "different-project" })).status).toBe(404);
  });
  test("the same source message in another project is a separate task", async () => {
    const input = draft(), { task } = await create(input);
    const otherProject = { ...env, EDGE_EVER_TEAM_HUB_ENROLLMENT: JSON.stringify({ ...enrollment, projectId: "different-project" }) };
    const response = await send("manager", "POST", "/tasks", input, otherProject, { projectId: "different-project" });
    expect(response.status).toBe(201);
    expect((await response.json()).task.id).not.toBe(task.id);
    expect(count("team_hub_tasks")).toBe(2);
  });
  test("message redelivery and lost receipts recover exactly one task and one create event", async () => {
    const input = draft();
    const replies = await Promise.all(Array.from({ length: 4 }, () => send("alice", "POST", "/tasks", input)));
    expect(replies.map((r) => r.status).sort()).toEqual([200, 200, 200, 201]);
    const bodies = await Promise.all(replies.map((r) => r.json()));
    expect(new Set(bodies.map((r) => r.task.id)).size).toBe(1);
    expect(bodies.filter((r) => !r.replayed)).toHaveLength(1);
    expect(count("team_hub_tasks")).toBe(1);
    expect(count("team_hub_events")).toBe(1);
    expect((await send("alice", "POST", "/tasks", { ...input, confirmation: { ...input.confirmation, messageId: "different-confirmation" } })).status).toBe(409);
    expect(count("team_hub_tasks")).toBe(1);
  });
  test("parallel claims have one winner; an identical operation retry is recorded as replay", async () => {
    const { task } = await create(), first = operation(), second = operation();
    const responses = await Promise.all([first, second].map((op) => send("bob", "POST", "/tasks/" + task.id + "/claim", op)));
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = responses[0].status === 200 ? first : second;
    expect(await (await send("bob", "POST", "/tasks/" + task.id + "/claim", winner)).json()).toMatchObject({ replayed: true, task: { revision: 2 } });
    expect((await send("bob", "POST", "/tasks/" + task.id + "/claim", { ...winner, expectedRevision: 2 })).status).toBe(409);
    expect(count("team_hub_events")).toBe(2);
  });
  test("no assignee means waiting, no broadcast; sender can assign and recover the operation", async () => {
    const { task } = await create(draft({ assigneeId: null, collaboratorIds: [] }));
    expect(task.status).toBe("unassigned");
    expect((await send("collaborator", "GET", "/tasks/" + task.id)).status).toBe(404);
    expect(await (await send("collaborator", "GET", "/tasks")).json()).toEqual({ tasks: [], nextCursor: null });
    expect((await send("bob", "POST", "/tasks/" + task.id + "/claim", operation())).status).toBe(403);
    const op = { ...operation(), assigneeId: "bob" };
    expect((await send("alice", "POST", "/tasks/" + task.id + "/assign", op)).status).toBe(200);
    expect(await (await send("alice", "POST", "/tasks/" + task.id + "/assign", op)).json()).toMatchObject({ replayed: true, task: { revision: 2, assigneeId: "bob" } });
    expect((await send("bob", "POST", "/tasks/" + task.id + "/claim", operation(2))).status).toBe(200);
    expect((await send("alice", "POST", "/tasks/" + task.id + "/assign", { ...operation(3), assigneeId: null })).status).toBe(409);
  });
  test("unrelated same-project members cannot read or claim; collaborators can read but never claim or assign", async () => {
    const { task } = await create();
    for (const name of ["alice", "collaborator", "manager"]) {
      expect((await send(name, "GET", "/tasks/" + task.id)).status).toBe(200);
      expect((await send(name, "POST", "/tasks/" + task.id + "/claim", operation())).status).toBe(403);
    }
    for (const route of ["/tasks/" + task.id, "/tasks/" + task.id + "/operations/" + crypto.randomUUID()]) {
      expect((await send("unrelated", "GET", route)).status).toBe(404);
    }
    expect((await send("unrelated", "POST", "/tasks/" + task.id + "/claim", operation())).status).toBe(404);
    expect((await send("collaborator", "POST", "/tasks/" + task.id + "/assign", { ...operation(), assigneeId: "collaborator" })).status).toBe(403);
  });
  test("a manager assigns a task another manager created, but cannot claim it", async () => {
    const { task } = await create(draft({ assigneeId: null, collaboratorIds: [] }));
    const op = { ...operation(), assigneeId: "bob" };
    const response = await send("manager", "POST", "/tasks/" + task.id + "/assign", op);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ task: { senderId: "alice", assigneeId: "bob", status: "assigned", revision: 2 }, operation: { actorId: "manager", museId: "muse-manager", action: "assigned" } });
    for (const name of ["alice", "manager"]) expect((await send(name, "POST", "/tasks/" + task.id + "/claim", operation(2))).status).toBe(403);
    expect((await send("bob", "POST", "/tasks/" + task.id + "/claim", operation(2))).status).toBe(200);
  });
  test("only managers can be named as assignee; a rejected target leaves nothing behind", async () => {
    for (const assigneeId of ["collaborator", "unrelated"]) {
      expect((await send("alice", "POST", "/tasks", draft({ assigneeId, collaboratorIds: ["collaborator"] }))).status).toBe(403);
    }
    expect(count("team_hub_tasks")).toBe(0);
    const { task } = await create(draft({ assigneeId: null }));
    for (const assigneeId of ["collaborator", "unrelated"]) {
      expect((await send("alice", "POST", "/tasks/" + task.id + "/assign", { ...operation(), assigneeId })).status).toBe(403);
    }
    expect(await (await send("alice", "GET", "/tasks/" + task.id)).json()).toMatchObject({ task: { assigneeId: null, status: "unassigned", revision: 1, collaboratorIds: ["collaborator"] } });
    expect((await send("unrelated", "GET", "/tasks/" + task.id)).status).toBe(404);
    expect(count("team_hub_events")).toBe(1);
  });
  test("an assignee who is no longer a manager cannot claim, and another manager can reassign", async () => {
    const { task } = await create(), demoted = withoutManagers("bob");
    expect((await send("bob", "GET", "/tasks/" + task.id, undefined, demoted)).status).toBe(200);
    expect((await send("bob", "POST", "/tasks/" + task.id + "/claim", operation(), demoted)).status).toBe(403);
    expect((await send("manager", "POST", "/tasks/" + task.id + "/assign", { ...operation(), assigneeId: "carol" }, demoted)).status).toBe(200);
    expect((await send("carol", "POST", "/tasks/" + task.id + "/claim", operation(2), demoted)).status).toBe(200);
  });
  test("a creator who is no longer a manager can read the task but not assign it", async () => {
    const { task } = await create();
    const demoted = withoutManagers("alice");
    expect((await send("alice", "GET", "/tasks/" + task.id, undefined, demoted)).status).toBe(200);
    expect((await send("alice", "POST", "/tasks/" + task.id + "/assign", { ...operation(), assigneeId: "carol" }, demoted)).status).toBe(403);
  });
  test("two managers assigning at the same time have one winner", async () => {
    const { task } = await create(draft({ assigneeId: null, collaboratorIds: [] }));
    const targets = ["bob", "carol"];
    const responses = await Promise.all(["alice", "manager"].map((name, i) => send(name, "POST", "/tasks/" + task.id + "/assign", { ...operation(), assigneeId: targets[i] })));
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = targets[responses.findIndex((r) => r.status === 200)];
    expect(await (await send("alice", "GET", "/tasks/" + task.id)).json()).toMatchObject({ task: { assigneeId: winner, revision: 2 } });
    expect(db.query("SELECT member_id FROM team_hub_task_members WHERE task_id=? AND relationship='assignee'").all(task.id)).toEqual([{ member_id: winner }]);
  });
  test("reassignment removes the old assignee's claim permission and assignee visibility", async () => {
    const { task } = await create(draft({ collaboratorIds: [] }));
    expect((await send("bob", "GET", "/tasks/" + task.id, undefined, withoutManagers("bob"))).status).toBe(200);
    expect((await send("alice", "POST", "/tasks/" + task.id + "/assign", { ...operation(), assigneeId: "carol" })).status).toBe(200);
    expect((await send("bob", "POST", "/tasks/" + task.id + "/claim", operation(2))).status).toBe(403);
    // A manager still sees every project task; without that role nothing remains.
    expect((await send("bob", "GET", "/tasks/" + task.id)).status).toBe(200);
    expect((await send("bob", "GET", "/tasks/" + task.id, undefined, withoutManagers("bob"))).status).toBe(404);
    expect((await send("carol", "POST", "/tasks/" + task.id + "/claim", operation(2))).status).toBe(200);
  });
  test("racing reused assignment IDs cannot alter membership after rejection, including a future revision", async () => {
    for (const competingRevision of [1, 2]) {
      const { task } = await create(draft({ assigneeId: null, collaboratorIds: [] }));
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
      const sharedId = crypto.randomUUID();
      const results = await Promise.all([
        send("alice", "POST", "/tasks/" + task.id + "/assign", { requestId: sharedId, expectedRevision: 1, assigneeId: "bob" }),
        send("alice", "POST", "/tasks/" + task.id + "/assign", { requestId: sharedId, expectedRevision: competingRevision, assigneeId: "carol" }),
      ]);
      env = { ...env, storage: { ...env.storage, db: normal } };
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      const winner = results[0].status === 200 ? "bob" : "carol", loser = winner === "bob" ? "carol" : "bob";
      const demoted = withoutManagers("bob", "carol");
      expect(await (await send("alice", "GET", "/tasks/" + task.id)).json()).toMatchObject({ task: { assigneeId: winner, revision: 2 } });
      expect((await send(winner, "GET", "/tasks/" + task.id, undefined, demoted)).status).toBe(200);
      expect((await send(loser, "GET", "/tasks/" + task.id, undefined, demoted)).status).toBe(404);
      expect(db.query("SELECT member_id FROM team_hub_task_members WHERE task_id=? AND relationship='assignee'").all(task.id)).toEqual([{ member_id: winner }]);
      expect(db.query("SELECT COUNT(*) AS n FROM team_hub_events WHERE task_id=?").get(task.id).n).toBe(2);
    }
  });
  test("uninvited, disabled and other-project accounts are denied", async () => {
    const { task } = await create();
    expect((await send("alice", "POST", "/tasks", draft({ assigneeId: "uninvited" }))).status).toBe(403);
    const otherProject = { ...env, EDGE_EVER_TEAM_HUB_ENROLLMENT: JSON.stringify({ ...enrollment, projectId: "different-project" }) };
    expect((await send("bob", "GET", "/tasks/" + task.id, undefined, otherProject)).status).toBe(401);
    expect((await send("bob", "GET", "/tasks/" + task.id, undefined, otherProject, { projectId: "different-project" })).status).toBe(404);
    expect((await send("bob", "POST", "/tasks/" + task.id + "/claim", operation(), otherProject, { projectId: "different-project" })).status).toBe(404);
    db.query("UPDATE users SET is_disabled=1 WHERE id='bob'").run();
    expect((await send("bob", "GET", "/tasks/" + task.id)).status).toBe(401);
    expect((await send("bob", "POST", "/tasks/" + task.id + "/claim", operation())).status).toBe(401);
    expect((await send("alice", "POST", "/tasks", draft())).status).toBe(409);
  });
  test("a different key cannot impersonate B, and an unregistered Muse never enters", async () => {
    const { task } = await create();
    expect((await send("bob", "POST", "/tasks/" + task.id + "/claim", operation(), env, { privateKey: keys.alice.privateKey })).status).toBe(401);
    expect((await send("alice", "GET", "/tasks", undefined, env, { museId: "uninvited-muse" })).status).toBe(401);
    const removed = { ...env, EDGE_EVER_TEAM_HUB_ENROLLMENT: JSON.stringify({ ...enrollment, members: enrollment.members.filter((m) => m.userId !== "bob") }) };
    expect((await send("bob", "GET", "/tasks/" + task.id, undefined, removed)).status).toBe(401);
  });
  test("signature covers exact body, path, origin and time; consumed proofs cannot be replayed", async () => {
    const input = draft();
    expect((await send("alice", "POST", "/tasks", input, env, { body: JSON.stringify({ ...input, title: "tampered" }) })).status).toBe(401);
    expect((await send("alice", "POST", "/tasks", input, env, { origin: "https://wrong.test" })).status).toBe(401);
    for (const at of [Math.floor(Date.now() / 1000) - 31, Math.floor(Date.now() / 1000) + 20]) {
      expect((await send("alice", "POST", "/tasks", input, env, { at })).status).toBe(401);
    }
    const req = signedRequest("alice", "POST", "/tasks", input);
    expect((await fetchEdgeEverApp(new Request(origin + path + "/tasks/not-the-signed-path", req.clone()), env, ctx)).status).toBe(401);
    expect((await fetchEdgeEverApp(req.clone(), env, ctx)).status).toBe(201);
    expect((await fetchEdgeEverApp(req.clone(), env, ctx)).status).toBe(401);
    expect(count("team_hub_tasks")).toBe(1);
  });
  test("status polling remains read-only and always rechecks suspension", async () => {
    const { task } = await create();
    const proofs = count("team_hub_request_proofs"), events = count("team_hub_events");
    const req = signedRequest("bob", "GET", "/tasks/" + task.id);
    for (let i = 0; i < 10; i++) expect((await fetchEdgeEverApp(req.clone(), env, ctx)).status).toBe(200);
    expect(count("team_hub_request_proofs")).toBe(proofs);
    expect(count("team_hub_events")).toBe(events);
    db.query("UPDATE users SET is_disabled=1 WHERE id='bob'").run();
    expect((await fetchEdgeEverApp(req.clone(), env, ctx)).status).toBe(401);
  });
  test("generic credentials and disabled-auth/Demo modes cannot enter; Muse signatures cannot read notes or approvals", async () => {
    for (const headers of [{ Cookie: "edgeever_session=not-a-team-identity" }, { Authorization: "Bearer any-note-token" }]) {
      expect((await send("alice", "GET", "/tasks", undefined, env, { headers })).status).toBe(401);
    }
    for (const extra of [{ EDGE_EVER_DEMO_MODE: "true" }, { EDGE_EVER_ALLOW_UNAUTHENTICATED: "true" }, { EDGE_EVER_ALLOW_UNAUTHENTICATED: " TRUE " }]) {
      expect((await send("alice", "POST", "/tasks", draft(), { ...env, ...extra })).status).toBe(401);
    }
    const signed = signedRequest("alice", "GET", "/tasks");
    for (const other of ["/api/v1/memos", "/api/v1/work-item-approvals/lane", "/mcp"]) {
      const response = await fetchEdgeEverApp(new Request(origin + other, { headers: signed.headers }), env, ctx);
      expect(response.status).not.toBe(200);
    }
    expect(count("team_hub_tasks")).toBe(0);
  });
  test("offline B keeps the same assignment; pause stops intake but preserves status and recovery", async () => {
    const input = draft(), { task } = await create(input);
    const paused = { ...env, EDGE_EVER_TEAM_HUB_ENROLLMENT: JSON.stringify({ ...enrollment, intakeEnabled: false }) };
    expect((await send("alice", "POST", "/tasks", draft(), paused)).status).toBe(409);
    expect((await send("bob", "POST", "/tasks/" + task.id + "/claim", operation(), paused)).status).toBe(409);
    expect(await (await send("bob", "GET", "/tasks/" + task.id, undefined, paused)).json()).toMatchObject({ task: { id: task.id, assigneeId: "bob", status: "assigned", revision: 1 } });
    expect((await send("alice", "POST", "/tasks/recover", { sourceMessageId: input.source.messageId }, paused)).status).toBe(200);
    expect((await send("bob", "POST", "/tasks/" + task.id + "/claim", operation())).status).toBe(200);
    expect(count("team_hub_tasks")).toBe(1);
  });
  test("oversized or encoded bodies are rejected without storing drafts", async () => {
    expect((await send("alice", "POST", "/tasks", draft({ description: "x".repeat(17_000) }))).status).toBe(401);
    expect((await send("alice", "POST", "/tasks", draft(), env, { headers: { "Content-Encoding": "gzip" } })).status).toBe(401);
    expect(count("team_hub_tasks")).toBe(0);
  });
  test("a failed transaction leaves no task, membership or business audit fragment", async () => {
    const normal = env.storage.db;
    env = { ...env, storage: { ...env.storage, db: { ...normal, prepare: (sql) => normal.prepare(sql), batch: (statements) => {
      if (statements.length > 2) return normal.batch([...statements, normal.prepare("INSERT INTO missing_fixture_table VALUES (1)")]);
      return normal.batch(statements);
    } } } };
    expect((await send("alice", "POST", "/tasks", draft())).status).toBe(503);
    for (const table of ["team_hub_tasks", "team_hub_task_members", "team_hub_events"]) expect(count(table)).toBe(0);
  });
});
