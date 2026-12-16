import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { TEAM_HUB_TOKEN } from "../apps/api/src/team-hub-policy";
import { createTeamHubClient, createTeamHubToken } from "./edgeever-team-hub-client.mjs";

const { token } = createTeamHubToken();
const config = { origin: "https://team-hub.test", token };
const taskId = "th_" + "a".repeat(32), draftId = "thd_" + "b".repeat(32);

describe("Team Hub Muse host client", () => {
  test("sends the token only to the exact hub, never follows redirects or sends cookies", async () => {
    const requests = [];
    const client = createTeamHubClient(config, async (url, init) => {
      requests.push(init.method + " " + url);
      expect(init.headers.Authorization).toBe("Bearer " + token);
      expect(url).not.toContain(token);
      expect(init.redirect).toBe("error");
      expect(init.credentials).toBe("omit");
      return Response.json({ fixture: true });
    });
    await client.submitDraft({ fixture: "synthetic only" });
    await client.getDraft(draftId);
    await client.recoverSource("original-message");
    await client.getTask(taskId);
    await client.listTasks();
    await client.listTasks(taskId);
    const base = config.origin + "/api/team-hub/v1";
    expect(requests).toEqual(["POST " + base + "/drafts", "GET " + base + "/drafts/" + draftId, "POST " + base + "/tasks/recover",
      "GET " + base + "/tasks/" + taskId, "GET " + base + "/tasks", "GET " + base + "/tasks/after/" + taskId]);
  });
  test("offers no way to confirm, create, assign or claim", () => {
    expect(Object.keys(createTeamHubClient(config)).sort()).toEqual(["getDraft", "getTask", "listTasks", "recoverSource", "submitDraft"]);
  });
  test("lost and rejected responses are reported once, without retry or the token", async () => {
    for (const response of [null, new Response("redirect", { status: 302 }), new Response("conflict", { status: 409 }), new Response("bad JSON", { status: 200 })]) {
      let calls = 0;
      const client = createTeamHubClient(config, async () => { calls++; if (response === null) throw new Error("lost receipt " + token); return response; });
      const error = await client.submitDraft({ fixture: true }).catch((e) => e);
      expect(error.message).toMatch(/Read the|same draft/);
      expect(error.message).not.toContain(token);
      expect(calls).toBe(1);
    }
  });
  test("rejects noncanonical origins, other tokens and route injection before any network call", async () => {
    for (const origin of ["http://team-hub.test", "https://team-hub.test/", "https://team-hub.test/path", "https://owner@team-hub.test", "https://team-hub.test?x=1"]) {
      expect(() => createTeamHubClient({ ...config, origin })).toThrow();
    }
    for (const other of [undefined, "", "ever_note-token", token + "x", token + "\n"]) expect(() => createTeamHubClient({ ...config, token: other })).toThrow(/token/);
    let calls = 0;
    const client = createTeamHubClient(config, async () => { calls++; return Response.json({}); });
    expect(() => client.getTask("../memos")).toThrow();
    expect(() => client.getDraft(taskId)).toThrow();
    await expect(client.submitDraft({ body: "x".repeat(17_000) })).rejects.toThrow(/large/);
    expect(calls).toBe(0);
  });
  test("each new token is different, accepted by the service format and paired with its own hash", () => {
    const pairs = Array.from({ length: 20 }, createTeamHubToken);
    expect(new Set(pairs.map((p) => p.token)).size).toBe(20);
    for (const p of pairs) {
      expect(p.token).toMatch(TEAM_HUB_TOKEN);
      expect(p.tokenSha256).toBe(createHash("sha256").update(p.token).digest("hex"));
    }
  });
});
