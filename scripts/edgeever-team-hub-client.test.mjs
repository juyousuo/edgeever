import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { createTeamHubClient, teamHubDraftSha256 } from "./edgeever-team-hub-client.mjs";

const keys = generateKeyPairSync("ed25519");
const config = { origin: "https://team-hub.test", projectId: "synthetic-project", museId: "muse-alice", privateKey: keys.privateKey.export({ type: "pkcs8", format: "pem" }) };
const taskId = "th_" + "a".repeat(32), requestId = "11111111-1111-4111-8111-111111111111";

describe("Team Hub Muse host client", () => {
  test("signs exact requests independently verified by Node; never follows redirects or sends cookies", async () => {
    const requests = [];
    const client = createTeamHubClient(config, async (url, init) => {
      requests.push({ url, init });
      const h = init.headers;
      const digest = createHash("sha256").update(init.body ?? "").digest("hex");
      const proof = JSON.stringify(["edgeever-team-hub-v1", init.method, url, "application/json", config.projectId, config.museId,
        h["x-team-hub-created"], h["x-team-hub-nonce"], digest]);
      expect(verify(null, Buffer.from(proof), keys.publicKey, Buffer.from(h["x-team-hub-signature"], "base64url"))).toBe(true);
      expect(init.redirect).toBe("error");
      expect(init.credentials).toBe("omit");
      expect(Object.keys(h).some((name) => /cookie|authorization/i.test(name))).toBe(false);
      return Response.json({ fixture: true });
    });
    expect(client.publicKey).toBe(keys.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64url"));
    await client.createConfirmedTask({ fixture: "synthetic only" });
    await client.recoverSource("original-message");
    await client.getTask(taskId);
    await client.getOperation(taskId, requestId);
    await client.listTasks();
    await client.listTasks(taskId);
    await client.assignTask(taskId, { requestId, expectedRevision: 1, assigneeId: "bob" });
    await client.claimTask(taskId, { requestId, expectedRevision: 2 });
    expect(requests).toHaveLength(8);
    expect(new Set(requests.map(({ init }) => init.headers["x-team-hub-nonce"])).size).toBe(8);
    expect(requests.at(-1).url).toBe(config.origin + "/api/team-hub/v1/tasks/" + taskId + "/claim");
  });
  test("unknown mutation outcome and rejected requests never retry or generate a new operation", async () => {
    for (const response of [null, new Response("redirect", { status: 302 }), new Response("conflict", { status: 409 }), new Response("bad JSON", { status: 200 })]) {
      let calls = 0;
      const client = createTeamHubClient(config, async () => { calls++; if (response === null) throw new Error("lost receipt"); return response; });
      await expect(client.claimTask(taskId, { requestId, expectedRevision: 1 })).rejects.toThrow(/status|start work/);
      expect(calls).toBe(1);
    }
  });
  test("rejects noncanonical authority, non-Ed25519 keys and route injection before any network call", async () => {
    for (const origin of ["http://team-hub.test", "https://team-hub.test/", "https://team-hub.test/path", "https://owner@team-hub.test", "https://team-hub.test?x=1"]) {
      expect(() => createTeamHubClient({ ...config, origin })).toThrow();
    }
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
    expect(() => createTeamHubClient({ ...config, privateKey: rsa.privateKey.export({ type: "pkcs8", format: "pem" }) })).toThrow(/Ed25519/);
    let calls = 0;
    const client = createTeamHubClient(config, async () => { calls++; return Response.json({}); });
    expect(() => client.getTask("../memos")).toThrow();
    expect(() => client.getOperation(taskId, "../../memos")).toThrow();
    await expect(client.createConfirmedTask({ body: "x".repeat(17_000) })).rejects.toThrow(/large/);
    expect(calls).toBe(0);
  });
  test("draft hash is a fixed independent vector and does not constitute a confirmation", () => {
    const input = { title: " Synthetic ", description: " Request ", assigneeId: "bob", collaboratorIds: ["z", "a"] };
    const expected = createHash("sha256").update('{"title":"Synthetic","description":"Request","assigneeId":"bob","collaboratorIds":["a","z"]}').digest("hex");
    expect(teamHubDraftSha256(input)).toBe(expected);
    expect(input.collaboratorIds).toEqual(["z", "a"]);
  });
});
