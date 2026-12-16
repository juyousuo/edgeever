import { expect, test } from "bun:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fixtureDatabase, meterD1 } from "./test-fixtures/metered-d1.mjs";
import { decideTeamHubDraft, getTeamHubDraft, getTeamHubTask, listTeamHubTasks, mutateTeamHubTask, submitTeamHubDraft } from "./team-hub-service";

test("local D1: atomic races and indexed cumulative reads as unrelated tasks grow", async () => {
  const wrangler = createRequire(new URL("../../../packages/wrangler/package.json", import.meta.url)).resolve("edgeever-wrangler-cli");
  const { Miniflare } = createRequire(wrangler)("miniflare");
  const { unstable_splitSqlQuery } = await import(wrangler);
  const worker = new Miniflare({ modules: true,
    scriptPath: new URL("./test-fixtures/metered-d1.mjs", import.meta.url).pathname,
    compatibilityDate: "2026-07-14", host: "127.0.0.1", d1Databases: ["SMALL", "LARGE"],
  });
  const alice = { userId: "alice", museId: "muse-alice", messengerSenderId: "sender-alice", conversationId: "thread-alice", manager: false };
  const bob = { userId: "bob", museId: "muse-bob", messengerSenderId: "sender-bob", conversationId: "thread-team", manager: true };
  const managers = ["lead-a", "lead-b"].map((userId) => ({ userId, museId: "muse-" + userId, messengerSenderId: "sender-" + userId, conversationId: "thread-team", manager: true }));
  const enrollment = { projectId: "fixture-project", intakeEnabled: true, members: [...managers, alice, bob,
    { ...alice, userId: "unrelated", museId: "muse-unrelated", messengerSenderId: "sender-unrelated" }] };
  const reader = { enrollment, member: alice };
  const [actor, otherManager] = managers.map((member) => ({ enrollment, member }));
  const readCosts = [];
  try {
    for (const [binding, total] of [["SMALL", 250], ["LARGE", 1000]]) {
      const raw = fixtureDatabase(worker, binding), meter = meterD1(raw), db = meter.db;
      await raw.batch([raw.prepare("CREATE TABLE users(id TEXT PRIMARY KEY,is_disabled INTEGER NOT NULL DEFAULT 0)"),
        ...["lead-a", "lead-b", "alice", "bob", "unrelated"].map((name) => raw.prepare("INSERT INTO users(id) VALUES(?)").bind(name))]);
      const statements = unstable_splitSqlQuery(readFileSync("migrations/0121_team_hub.sql", "utf8"));
      await raw.batch(statements.map((sql) => raw.prepare(sql)));
      // Fixture truth is generated independently from the service query. The
      // visible set stays at 150 while unrelated same-project data grows 4x.
      const expected = [];
      for (let start = 0; start < total; start += 100) {
        const inserts = [];
        for (let i = start; i < Math.min(total, start + 100); i++) {
          const id = "th_" + i.toString(16).padStart(32, "0"), sender = i < 150 ? "alice" : "unrelated";
          if (sender === "alice") expected.push(id);
          inserts.push(raw.prepare("INSERT INTO team_hub_drafts VALUES(?,?,?,'muse-fixture',?,?,'Synthetic','Fixture',NULL,'[]','confirmed',?,?)")
            .bind("thd_" + i, enrollment.projectId, sender, "source-" + i, "0".repeat(64), "2026-12-15T00:00:00.000Z", "2026-12-15T00:00:00.000Z"));
          inserts.push(raw.prepare("INSERT INTO team_hub_tasks VALUES(?,?,?,?,?,'Synthetic','Fixture',NULL,'unassigned',1,?,?,?)")
            .bind(id, enrollment.projectId, sender, "source-" + i, "thd_" + i, crypto.randomUUID(), "2026-12-15T00:00:00.000Z", "2026-12-15T00:00:00.000Z"));
          inserts.push(raw.prepare("INSERT INTO team_hub_task_members VALUES(?,?,?,'sender')").bind(enrollment.projectId, id, sender));
          if (i % 2 === 0) inserts.push(raw.prepare("INSERT INTO team_hub_task_members VALUES(?,?,?,'collaborator')").bind(enrollment.projectId, id, sender));
        }
        await raw.batch(inserts);
      }
      meter.reset();
      const seen = [];
      let cursor;
      do {
        const page = await listTeamHubTasks(db, reader, cursor);
        seen.push(...page.tasks.map((task) => task.id));
        cursor = page.nextCursor;
      } while (cursor !== null);
      expect(seen).toEqual(expected);
      expect(meter.report().readRows).toBeLessThan(150 * 10);
      readCosts.push(meter.report().readRows);

      const report = (messageId, overrides = {}) => ({ title: "Race fixture", description: "Synthetic only", assigneeId: "bob", collaboratorIds: [],
        source: { channel: "messenger", senderId: "unenrolled-employee", conversationId: "thread-team", messageId }, ...overrides });
      const tasksFor = async (messageId) => (await db.prepare("SELECT COUNT(*) AS n FROM team_hub_tasks WHERE source_message_id=?").bind(messageId).first()).n;
      const fulfilled = (results) => results.filter((r) => r.status === "fulfilled");
      const rejected = (results) => results.filter((r) => r.status === "rejected").map((r) => r.reason.status);

      const submitted = await Promise.all(Array.from({ length: 3 }, () => submitTeamHubDraft(db, actor, report("racing-source"))));
      expect(new Set(submitted.map((r) => r.draft.id)).size).toBe(1);
      expect(submitted.filter((r) => !r.replayed)).toHaveLength(1);
      const confirmed = await Promise.all(Array.from({ length: 3 }, () => decideTeamHubDraft(db, actor, submitted[0].draft.id, "confirm")));
      expect(new Set(confirmed.map((draft) => draft.taskId)).size).toBe(1);
      expect(await tasksFor("racing-source")).toBe(1);

      const crossed = [await submitTeamHubDraft(db, actor, report("cross-manager-source")),
        await submitTeamHubDraft(db, otherManager, report("cross-manager-source", { title: "Other manager's summary" }))];
      const bothManagers = await Promise.allSettled([decideTeamHubDraft(db, actor, crossed[0].draft.id, "confirm"), decideTeamHubDraft(db, otherManager, crossed[1].draft.id, "confirm")]);
      expect(fulfilled(bothManagers)).toHaveLength(1);
      expect(rejected(bothManagers)).toEqual([409]);
      expect(await tasksFor("cross-manager-source")).toBe(1);

      const { draft: contested } = await submitTeamHubDraft(db, actor, report("confirm-or-decline"));
      const opposite = await Promise.allSettled(["confirm", "decline"].map((decision) => decideTeamHubDraft(db, actor, contested.id, decision)));
      expect(fulfilled(opposite)).toHaveLength(1);
      expect(rejected(opposite)).toEqual([409]);
      expect(await tasksFor("confirm-or-decline")).toBe((await getTeamHubDraft(db, actor, contested.id)).status === "confirmed" ? 1 : 0);

      const claims = await Promise.allSettled(Array.from({ length: 3 }, () => mutateTeamHubTask(db, { enrollment, member: bob }, confirmed[0].taskId, "claimed", { requestId: crypto.randomUUID(), expectedRevision: 1 })));
      expect(fulfilled(claims)).toHaveLength(1);
      expect(rejected(claims)).toEqual([409, 409]);
      expect((await db.prepare("SELECT COUNT(*) AS n FROM team_hub_events WHERE task_id=?").bind(confirmed[0].taskId).first()).n).toBe(2);
      for (const competingRevision of [1, 2]) {
        const { draft } = await submitTeamHubDraft(db, actor, report("assign-race-" + competingRevision, { assigneeId: null }));
        const { taskId } = await decideTeamHubDraft(db, actor, draft.id, "confirm"), sharedId = crypto.randomUUID();
        const attempts = await Promise.allSettled([
          mutateTeamHubTask(db, actor, taskId, "assigned", { requestId: sharedId, expectedRevision: 1, assigneeId: "bob" }),
          mutateTeamHubTask(db, otherManager, taskId, "assigned", { requestId: sharedId, expectedRevision: competingRevision, assigneeId: "lead-b" }),
        ]);
        expect(fulfilled(attempts)).toHaveLength(1);
        expect(rejected(attempts)).toEqual([409]);
        const winner = fulfilled(attempts)[0].value.assigneeId;
        expect((await getTeamHubTask(db, actor, taskId)).assigneeId).toBe(winner);
        const members = await db.prepare("SELECT member_id FROM team_hub_task_members WHERE task_id=? AND relationship='assignee'").bind(taskId).all();
        expect(members.results).toEqual([{ member_id: winner }]);
      }
    }
    expect(Math.abs(readCosts[1] - readCosts[0])).toBeLessThanOrEqual(10);
    console.log("Team Hub local D1 cumulative reads for 150 visible tasks, with 250/1000 total tasks:", readCosts);
  } finally { await worker.dispose(); }
}, 30_000);
