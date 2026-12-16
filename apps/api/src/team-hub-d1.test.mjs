import { expect, test } from "bun:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fixtureDatabase, meterD1 } from "./test-fixtures/metered-d1.mjs";
import { createTeamHubTask, getTeamHubTask, listTeamHubTasks, mutateTeamHubTask } from "./team-hub-service";
import { teamHubDraftDigest } from "./team-hub-policy";

test("local D1: atomic races and indexed cumulative reads as unrelated tasks grow", async () => {
  const wrangler = createRequire(new URL("../../../packages/wrangler/package.json", import.meta.url)).resolve("edgeever-wrangler-cli");
  const { Miniflare } = createRequire(wrangler)("miniflare");
  const { unstable_splitSqlQuery } = await import(wrangler);
  const worker = new Miniflare({ modules: true,
    scriptPath: new URL("./test-fixtures/metered-d1.mjs", import.meta.url).pathname,
    compatibilityDate: "2026-07-14", host: "127.0.0.1", d1Databases: ["SMALL", "LARGE"],
  });
  const alice = { userId: "alice", museId: "muse-alice", messengerSenderId: "sender-alice", conversationId: "thread-alice", manager: false };
  const bob = { userId: "bob", museId: "muse-bob", messengerSenderId: "sender-bob", conversationId: "thread-bob", manager: false };
  const managers = ["lead-a", "lead-b"].map((userId) => ({ userId, museId: "muse-" + userId, messengerSenderId: "sender-" + userId, conversationId: "thread-team", manager: true }));
  const enrollment = { projectId: "fixture-project", intakeEnabled: true, members: [...managers, alice, bob,
    { ...bob, userId: "unrelated", museId: "muse-unrelated", messengerSenderId: "sender-unrelated" }] };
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
          inserts.push(raw.prepare("INSERT INTO team_hub_tasks VALUES(?,?,?,?,?,?,?,?,?,'unassigned',1,?,?,?)")
            .bind(id, enrollment.projectId, sender, "source-" + i, "confirmation-" + i, "0".repeat(64), "Synthetic", "Fixture", null, crypto.randomUUID(), "2026-12-15T00:00:00.000Z", "2026-12-15T00:00:00.000Z"));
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

      const input = { title: "Race fixture", description: "Synthetic only", assigneeId: "bob", collaboratorIds: [],
        source: { channel: "messenger", senderId: "unenrolled-employee", conversationId: "thread-team", messageId: "racing-source" },
        confirmation: { messageId: "racing-confirmation", draftSha256: "" } };
      input.confirmation.draftSha256 = await teamHubDraftDigest(input);
      const created = await Promise.all(Array.from({ length: 3 }, () => createTeamHubTask(db, actor, input)));
      expect(new Set(created.map((r) => r.task.id)).size).toBe(1);
      expect(created.filter((r) => !r.replayed)).toHaveLength(1);
      const summary = { ...input, title: "Other manager's summary", confirmation: { messageId: "other-confirmation", draftSha256: "" } };
      summary.confirmation.draftSha256 = await teamHubDraftDigest(summary);
      const crossed = { ...summary, source: { ...summary.source, messageId: "cross-manager-source" } };
      const crossedInput = { ...input, source: crossed.source };
      const bothManagers = await Promise.allSettled([createTeamHubTask(db, actor, crossedInput), createTeamHubTask(db, otherManager, crossed)]);
      expect(bothManagers.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(bothManagers.find((r) => r.status === "rejected").reason.status).toBe(409);
      expect((await db.prepare("SELECT COUNT(*) AS n FROM team_hub_tasks WHERE source_message_id='cross-manager-source'").first()).n).toBe(1);
      const claims = await Promise.allSettled(Array.from({ length: 3 }, () => mutateTeamHubTask(db, { enrollment, member: bob }, created[0].task.id, "claimed", { requestId: crypto.randomUUID(), expectedRevision: 1 })));
      expect(claims.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(claims.filter((r) => r.status === "rejected").map((r) => r.reason.status)).toEqual([409, 409]);
      expect((await db.prepare("SELECT COUNT(*) AS n FROM team_hub_events").first()).n).toBe(3);
      for (const competingRevision of [1, 2]) {
        const assignmentInput = { ...input, assigneeId: null, source: { ...input.source, messageId: "assign-race-" + competingRevision } };
        assignmentInput.confirmation = { ...input.confirmation, draftSha256: await teamHubDraftDigest(assignmentInput) };
        const { task } = await createTeamHubTask(db, actor, assignmentInput), sharedId = crypto.randomUUID();
        const attempts = await Promise.allSettled([
          mutateTeamHubTask(db, actor, task.id, "assigned", { requestId: sharedId, expectedRevision: 1, assigneeId: "bob" }),
          mutateTeamHubTask(db, otherManager, task.id, "assigned", { requestId: sharedId, expectedRevision: competingRevision, assigneeId: "unrelated" }),
        ]);
        expect(attempts.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(attempts.filter((r) => r.status === "rejected")[0].reason.status).toBe(409);
        const winner = attempts.find((r) => r.status === "fulfilled").value.task.assigneeId;
        expect((await getTeamHubTask(db, actor, task.id)).assigneeId).toBe(winner);
        const members = await db.prepare("SELECT member_id FROM team_hub_task_members WHERE task_id=? AND relationship='assignee'").bind(task.id).all();
        expect(members.results).toEqual([{ member_id: winner }]);
      }
    }
    expect(Math.abs(readCosts[1] - readCosts[0])).toBeLessThanOrEqual(10);
    console.log("Team Hub local D1 cumulative reads for 150 visible tasks, with 250/1000 total tasks:", readCosts);
  } finally { await worker.dispose(); }
}, 30_000);
