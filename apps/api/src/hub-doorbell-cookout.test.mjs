import { describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { attachHubDoorbell, signalHubTableCommit } from "./hub-doorbell";
import { cookoutFallbackText } from "./hub-doorbell-cookout";

const fields = [
  { name: "指派目標 Agent", id: "f0", type: "select" },
  { name: "狀態", id: "f1", type: "select" },
  { name: "通知狀態", id: "f2", type: "select" },
  { name: "單號／關聯卡號", id: "f3", type: "text" },
  { name: "任務標題", id: "f4", type: "text" },
];
const secret = "route-fixture-not-real-secret-000000";
const registry = JSON.stringify([
  { id: "hermes", agent: "JYS-Hermes", assignees: ["JYS-Hermes"], url: "https://personal-hermes.example.test/doorbell", secret_binding: "EDGE_EVER_HUB_DOORBELL_SECRET_HERMES", enabled: true },
  { id: "codex", agent: "Codex", assignees: ["Codex", "Codex-Dot(Dotee)"], url: "https://personal-codex.example.test/doorbell", secret_binding: "EDGE_EVER_HUB_DOORBELL_SECRET_CODEX", enabled: true },
]);

const sqliteAdapter = () => {
  const sqlite = new Database(":memory:");
  const wrap = (query, values = []) => ({
    bind: (...next) => wrap(query, next),
    first: async () => sqlite.query(query).get(...values) ?? null,
    all: async () => ({ success: true, meta: {}, results: sqlite.query(query).all(...values) }),
    run: async () => {
      const result = sqlite.query(query).run(...values);
      return { success: true, meta: { changes: result.changes }, results: [] };
    },
  });
  return {
    sqlite,
    db: {
      prepare: (query) => wrap(query),
      batch: async (statements) => Promise.all(statements.map((statement) => statement.run())),
    },
  };
};

const setup = (fetchImpl, extra = {}) => {
  const { db, sqlite } = sqliteAdapter();
  const calls = [];
  const tasks = [];
  const env = {
    storage: { db, resources: {}, diagnostics: {} },
    EDGE_EVER_HUB_DOORBELL_ENABLED: "true",
    EDGE_EVER_HUB_DOORBELL_ORIGIN: "https://personal.example.test",
    EDGE_EVER_HUB_DOORBELL_MEMO_ID: "fixture-memo",
    EDGE_EVER_HUB_DOORBELL_WORKSPACE_ID: "fixture-workspace",
    EDGE_EVER_HUB_DOORBELL_URL: "https://example.test/doorbell",
    EDGE_EVER_HUB_DOORBELL_SECRET: "test-fixture-not-real-secret-0000",
    EDGE_EVER_HUB_DOORBELL_REGISTRY: registry,
    EDGE_EVER_HUB_DOORBELL_SECRET_HERMES: secret,
    EDGE_EVER_HUB_DOORBELL_SECRET_CODEX: secret,
    COOKOUT_URL: "https://cookout.example.test",
    COOKOUT_TOKEN: "cookout-fixture-token",
    publicNetworkFetch: async (url, init) => {
      calls.push({ url, init });
      return fetchImpl(url, init);
    },
    ...extra,
  };
  const wait = (job) => tasks.push(job);
  const commit = (assignee, ref, title = "一般任務") => ({
    workspaceId: "fixture-workspace",
    memoId: "fixture-memo",
    revision: 12,
    fields,
    puts: [{ id: "r1", cells: { f0: assignee, f1: "待接單", f2: "無須通知", f3: ref, f4: title } }],
  });
  const run = async (input) => {
    const active = attachHubDoorbell(env, env.EDGE_EVER_HUB_DOORBELL_ORIGIN, wait);
    signalHubTableCommit(active.storage.db, input);
    await Promise.all(tasks);
    return calls;
  };
  return { env, calls, sqlite, commit, run };
};

const cookoutCalls = (calls) => calls.filter((call) => String(call.url).includes("/v1/messages"));
const doorbellCalls = (calls) => calls.filter((call) => String(call.url).includes("/doorbell"));

describe("personal hub cookout fallback", () => {
  test("successful doorbell does not post to cookout", async () => {
    const f = setup(async () => new Response(null, { status: 202 }));
    await f.run(f.commit("JYS-Hermes", "JUY-201"));
    expect(doorbellCalls(f.calls).length).toBe(1);
    expect(cookoutCalls(f.calls).length).toBe(0);
  });

  test("first doorbell failure posts once and mentions the mapped agent", async () => {
    const f = setup(async (url) => {
      if (String(url).includes("/doorbell")) return new Response(null, { status: 503 });
      return new Response(null, { status: 201 });
    });
    await f.run(f.commit("JYS-Hermes", "JUY-202", "修門鈴"));
    const posts = cookoutCalls(f.calls);
    expect(posts.length).toBe(1);
    expect(posts[0].url).toBe("https://cookout.example.test/v1/messages");
    expect(posts[0].init.headers.Authorization).toBe("Bearer cookout-fixture-token");
    expect(posts[0].init.headers["Content-Type"]).toBe("application/json");
    const body = JSON.parse(posts[0].init.body);
    expect(body.channel).toBe("hub");
    expect(body.text).toContain("@hermes");
    expect(body.text).toContain("JUY-202");
    expect(body.text).toContain("修門鈴");
    expect(body.text).toContain("門鈴沒響，請去個人中樞");
    expect(body.text).not.toContain("cookout-fixture-token");
    expect(body.text).not.toContain(secret);
  });

  test("Codex-Dot maps to the Codex cookout identity", async () => {
    const f = setup(async (url) => {
      if (String(url).includes("/doorbell")) throw new Error("network down");
      return new Response(null, { status: 201 });
    });
    await f.run(f.commit("Codex-Dot(Dotee)", "JUY-203"));
    expect(JSON.parse(cookoutCalls(f.calls)[0].init.body).text).toContain("@codex");
  });

  test("the same ticket does not post to cookout again after another failure", async () => {
    const f = setup(async (url) => {
      if (String(url).includes("/doorbell")) return new Response(null, { status: 500 });
      return new Response(null, { status: 201 });
    });
    await f.run(f.commit("JYS-Hermes", "JUY-204"));
    await f.run(f.commit("JYS-Hermes", "JUY-204"));
    expect(doorbellCalls(f.calls).length).toBe(2);
    expect(cookoutCalls(f.calls).length).toBe(1);
  });

  test("kill switch off skips cookout", async () => {
    const f = setup(async (url) => {
      if (String(url).includes("/doorbell")) return new Response(null, { status: 500 });
      return new Response(null, { status: 201 });
    }, { COOKOUT_DOORBELL_FALLBACK_ENABLED: "false" });
    await f.run(f.commit("JYS-Hermes", "JUY-205"));
    expect(doorbellCalls(f.calls).length).toBe(1);
    expect(cookoutCalls(f.calls).length).toBe(0);
  });

  test("missing token skips cookout and does not throw", async () => {
    const f = setup(async (url) => {
      if (String(url).includes("/doorbell")) return new Response(null, { status: 500 });
      return new Response(null, { status: 201 });
    }, { COOKOUT_TOKEN: undefined });
    await f.run(f.commit("JYS-Hermes", "JUY-206"));
    expect(doorbellCalls(f.calls).length).toBe(1);
    expect(cookoutCalls(f.calls).length).toBe(0);
  });

  test("cookout 5xx does not change the doorbell result path", async () => {
    const f = setup(async (url) => {
      if (String(url).includes("/doorbell")) return new Response(null, { status: 500 });
      return new Response(null, { status: 503 });
    });
    await f.run(f.commit("JYS-Hermes", "JUY-207"));
    expect(doorbellCalls(f.calls).length).toBe(1);
    expect(cookoutCalls(f.calls).length).toBe(1);
  });

  test("cookout timeout does not hang the doorbell job", async () => {
    const f = setup(async (url, init) => {
      if (String(url).includes("/doorbell")) return new Response(null, { status: 500 });
      return new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      });
    });
    const start = performance.now();
    await f.run(f.commit("JYS-Hermes", "JUY-208"));
    expect(performance.now() - start).toBeLessThan(4500);
    expect(doorbellCalls(f.calls).length).toBe(1);
    expect(cookoutCalls(f.calls).length).toBe(1);
  }, 6000);

  test("offline cookout is skipped quietly with one log line and no retry", async () => {
    const warns = [];
    const warn = spyOn(console, "warn").mockImplementation((...args) => { warns.push(args); });
    try {
      const f = setup(async (url) => {
        if (String(url).includes("/doorbell")) return new Response(null, { status: 500 });
        throw new Error("cookout offline");
      });
      await f.run(f.commit("JYS-Hermes", "JUY-210"));
      expect(doorbellCalls(f.calls).length).toBe(1);
      expect(cookoutCalls(f.calls).length).toBe(1);
      const cookoutLogs = warns.filter((args) => String(args[1] ?? "").includes("cookout fallback"));
      expect(cookoutLogs.length).toBe(1);
      expect(JSON.stringify(cookoutLogs[0])).toContain("unreachable");
      expect(JSON.stringify(cookoutLogs[0])).not.toContain("cookout-fixture-token");
    } finally {
      warn.mockRestore();
    }
  });

  test("unmapped assignee posts without a mention and names the original assignee", () => {
    const text = cookoutFallbackText({ COOKOUT_IDENTITY_MAP: "{}" }, "JUY-209", "一般任務", "Unknown-Agent");
    expect(text).not.toContain("@");
    expect(text).toContain("接手 Unknown-Agent");
    expect(text).toContain("JUY-209");
  });
});
