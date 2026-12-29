import { describe, expect, spyOn, test } from "bun:test";
import { attachHubDoorbell, changedTableRows, signalHubTableCommit } from "./hub-doorbell";
const fields = ["指派目標 Agent", "狀態", "通知狀態"].map((name, i) => ({name, id: "f" + i, type: "select"}));
const row = {id: "record-private", cells: {f0:"Grok-Bot", f1:"待接單", f2:"無須通知", private:"synthetic private text"}};
const commit = {workspaceId:"fixture-workspace", memoId:"fixture-memo", revision:12, fields, puts:[row]};
const fixture = () => {
  const calls = [], tasks = [];
  const env = {
    storage:{db:{prepare(){}, batch(){}},resources:{},diagnostics:{}},
    EDGE_EVER_HUB_DOORBELL_ENABLED:"true",
    EDGE_EVER_HUB_DOORBELL_ORIGIN:"https://personal.example.test",
    EDGE_EVER_HUB_DOORBELL_MEMO_ID:commit.memoId,
    EDGE_EVER_HUB_DOORBELL_WORKSPACE_ID:commit.workspaceId,
    EDGE_EVER_HUB_DOORBELL_URL:"https://example.test/doorbell",
    EDGE_EVER_HUB_DOORBELL_SECRET:"test-fixture-not-real-secret-0000",
    publicNetworkFetch: async (url, init) => { calls.push({url,init}); return new Response(null,{status:202}); },
  };
  const wait = job => tasks.push(job);
  return {env,wait,calls,tasks};
};
describe("personal hub opt-in only", () => {
  test("off, missing configuration, other workspaces/tables, targets and noneligible status are silent", async () => {
    const f = fixture();
    const disabled = attachHubDoorbell({...f.env, EDGE_EVER_HUB_DOORBELL_ENABLED:undefined}, f.env.EDGE_EVER_HUB_DOORBELL_ORIGIN, f.wait);
    signalHubTableCommit(disabled.storage.db, commit);
    const active = attachHubDoorbell(f.env,f.env.EDGE_EVER_HUB_DOORBELL_ORIGIN,f.wait);
    const team = attachHubDoorbell(f.env,"https://team.example.test",f.wait);
    signalHubTableCommit(team.storage.db, commit);
    for (const input of [{...commit,memoId:"other"}, {...commit,workspaceId:"other"},
      {...commit,puts:[{...row,cells:{...row.cells,f0:"Muse"}}]},
      {...commit,puts:[{...row,cells:{...row.cells,f1:"進行中"}}]}, {...commit,puts:[]}]) signalHubTableCommit(active.storage.db,input);
    expect(f.tasks.length).toBe(0);
    expect(f.calls.length).toBe(0);
  });
  test("body is exactly four fields and HMAC verifies against its raw bytes", async () => {
    const f=fixture(), active=attachHubDoorbell(f.env,f.env.EDGE_EVER_HUB_DOORBELL_ORIGIN,f.wait);
    signalHubTableCommit(active.storage.db,commit);
    await Promise.all(f.tasks);
    expect(f.calls.length).toBe(1);
    const {url,init}=f.calls[0];
    expect(url).toBe(f.env.EDGE_EVER_HUB_DOORBELL_URL);
    expect(init.redirect).toBe("manual");
    const body = JSON.parse(init.body);
    expect(Object.keys(body).sort()).toEqual(["event_id","table_revision","target_agent","timestamp"]);
    expect(body.table_revision).toBe(12);
    expect(body.target_agent).toBe("Grok-Bot");
    const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(f.env.EDGE_EVER_HUB_DOORBELL_SECRET),
      {name:"HMAC",hash:"SHA-256"},false,["verify"]);
    const signature=Uint8Array.from(init.headers["X-EdgeEver-Signature"].slice(7).match(/../g),hex=>parseInt(hex,16));
    expect(await crypto.subtle.verify("HMAC",key,signature,new TextEncoder().encode(init.body))).toBe(true);
    expect(init.body).not.toContain("private");
  });
  test("notification status is a separate column, and unchanged records are excluded", async () => {
    const f=fixture(), active=attachHubDoorbell(f.env,f.env.EDGE_EVER_HUB_DOORBELL_ORIGIN,f.wait);
    const before={fields,records:[row]};
    const after={fields,records:[row,{id:"two",cells:{f0:"Grok-Bot",f1:"待驗收",f2:"待通知 Ben"}}]};
    const puts = changedTableRows(before,after);
    expect(puts.map(r=>r.id)).toEqual(["two"]);
    signalHubTableCommit(active.storage.db,{...commit,puts});
    await Promise.all(f.tasks);
    expect(f.calls.length).toBe(1);
  });
  test("timeout is background and bounded", async () => {
    const f=fixture();
    let signal;
    const active=attachHubDoorbell({...f.env,publicNetworkFetch:(_url,init) => {signal=init.signal;return new Promise(()=>{});}}, f.env.EDGE_EVER_HUB_DOORBELL_ORIGIN, f.wait);
    const start=performance.now();
    signalHubTableCommit(active.storage.db,commit);
    expect(performance.now()-start).toBeLessThan(1000);
    await Promise.all(f.tasks);
    expect(signal.aborted).toBe(true);
    expect(performance.now()-start).toBeLessThan(3000);
  }, 5000);
});

const captureLogs = () => {
  const lines = [];
  const warn = spyOn(console, "warn").mockImplementation((...args) => { lines.push(args); });
  const info = spyOn(console, "info").mockImplementation((...args) => { lines.push(args); });
  return {
    text: () => JSON.stringify(lines),
    restore() { warn.mockRestore(); info.mockRestore(); },
  };
};

describe("hub doorbell diagnostics", () => {
  test("logs attach skip reasons without secret values", () => {
    const f = fixture();
    const logs = captureLogs();
    try {
      attachHubDoorbell({...f.env, EDGE_EVER_HUB_DOORBELL_ENABLED:"false"}, f.env.EDGE_EVER_HUB_DOORBELL_ORIGIN, f.wait);
      attachHubDoorbell(f.env, "https://team.example.test", f.wait);
      attachHubDoorbell({...f.env, EDGE_EVER_HUB_DOORBELL_SECRET:"short-secret"}, f.env.EDGE_EVER_HUB_DOORBELL_ORIGIN, f.wait);
      attachHubDoorbell({...f.env, EDGE_EVER_HUB_DOORBELL_URL:"https://example.test/other"}, f.env.EDGE_EVER_HUB_DOORBELL_ORIGIN, f.wait);
      const text = logs.text();
      expect(text).toContain("[hub-doorbell]");
      expect(text).toContain("disabled");
      expect(text).toContain("origin_mismatch");
      expect(text).toContain("team.example.test");
      expect(text).toContain("personal.example.test");
      expect(text).toContain("secret_too_short");
      expect(text).toContain("\"secretLength\":12");
      expect(text).toContain("url_rejected");
      expect(text).not.toContain(f.env.EDGE_EVER_HUB_DOORBELL_SECRET);
      expect(text).not.toContain("short-secret");
    } finally { logs.restore(); }
  });
  test("logs hook gates, fetch status, and never the signature or record text", async () => {
    const f = fixture();
    const logs = captureLogs();
    try {
      const active = attachHubDoorbell(f.env, f.env.EDGE_EVER_HUB_DOORBELL_ORIGIN, f.wait);
      signalHubTableCommit(active.storage.db, {...commit, memoId:"other"});
      signalHubTableCommit(active.storage.db, {...commit, puts:[{...row, cells:{...row.cells, f0:"Muse"}}]});
      signalHubTableCommit(active.storage.db, commit);
      await Promise.all(f.tasks);
      const text = logs.text();
      expect(text).toContain("attached");
      expect(text).toContain("hook invoked after save");
      expect(text).toContain("hook ran");
      expect(text).toContain("memo_or_workspace_mismatch");
      expect(text).toContain("no_matching_row");
      expect(text).toContain("send scheduled");
      expect(text).toContain("fetch result");
      expect(text).toContain("\"status\":202");
      expect(text).not.toContain(f.env.EDGE_EVER_HUB_DOORBELL_SECRET);
      expect(text).not.toContain("sha256=");
      expect(text).not.toContain("synthetic private text");
      expect(text).not.toContain("record-private");
    } finally { logs.restore(); }
  });
  test("does not follow redirects and logs 3xx or opaque redirects as send failures", async () => {
    const cases = [
      { status: 302, type: "default", location: "https://evil.example.test/steal" },
      { status: 301, type: "default" },
      { status: 0, type: "opaqueredirect" },
    ];
    for (const redirect of cases) {
      const f = fixture();
      const logs = captureLogs();
      try {
        const active = attachHubDoorbell({
          ...f.env,
          publicNetworkFetch: async (url, init) => {
            f.calls.push({ url, init });
            return {
              status: redirect.status,
              type: redirect.type,
              headers: redirect.location ? new Headers({ Location: redirect.location }) : new Headers(),
              body: { cancel: async () => {} },
            };
          },
        }, f.env.EDGE_EVER_HUB_DOORBELL_ORIGIN, f.wait);
        signalHubTableCommit(active.storage.db, commit);
        await Promise.all(f.tasks);
        expect(f.calls.length).toBe(1);
        expect(f.calls[0].init.redirect).toBe("manual");
        const text = logs.text();
        expect(text).toContain("send failed");
        expect(text).toContain("redirect");
        expect(text).toContain(`"status":${redirect.status}`);
        expect(text).not.toContain("fetch result");
        expect(text).not.toContain(f.env.EDGE_EVER_HUB_DOORBELL_SECRET);
        expect(text).not.toContain("sha256=");
        if (redirect.location) expect(text).not.toContain(redirect.location);
      } finally { logs.restore(); }
    }
  });
  test("logs send failure and waitUntil rejection without changing the save path", async () => {
    const f = fixture();
    const logs = captureLogs();
    try {
      const active = attachHubDoorbell({
        ...f.env,
        publicNetworkFetch: async () => { throw new Error("network down"); },
      }, f.env.EDGE_EVER_HUB_DOORBELL_ORIGIN, () => { throw new Error("waitUntil boom"); });
      signalHubTableCommit(active.storage.db, commit);
      await Promise.all(f.tasks);
      await new Promise(resolve => setTimeout(resolve, 20));
      const text = logs.text();
      expect(text).toContain("waitUntil threw");
      expect(text).toContain("send failed");
      expect(text).not.toContain(f.env.EDGE_EVER_HUB_DOORBELL_SECRET);
    } finally { logs.restore(); }
  });
});

describe("personal hub per-agent routing (draft)", () => {
  const pfields = [
    {name: "指派目標 Agent", id: "f0", type: "select"},
    {name: "狀態", id: "f1", type: "select"},
    {name: "通知狀態", id: "f2", type: "select"},
    {name: "單號／關聯卡號", id: "f3", type: "text"},
    {name: "任務標題", id: "f4", type: "text"},
  ];
  const secret = "route-fixture-not-real-secret-000000";
  const registry = JSON.stringify([
    {id: "hermes", agent: "JYS-Hermes", assignees: ["JYS-Hermes"], url: "https://personal-hermes.example.test/doorbell", secret_binding: "EDGE_EVER_HUB_DOORBELL_SECRET_HERMES", enabled: true},
    {id: "codex", agent: "Codex", assignees: ["Codex", "Codex-Dot(Dotee)"], url: "https://personal-codex.example.test/doorbell", secret_binding: "EDGE_EVER_HUB_DOORBELL_SECRET_CODEX", enabled: true},
    {id: "claude", agent: "Claude-Duet", assignees: ["Claude-Duet"], url: "https://personal-claude.example.test/doorbell", secret_binding: "EDGE_EVER_HUB_DOORBELL_SECRET_CLAUDE", enabled: false},
  ]);
  const setup = (extra = {}) => {
    const f = fixture();
    Object.assign(f.env, {EDGE_EVER_HUB_DOORBELL_REGISTRY: registry,
      EDGE_EVER_HUB_DOORBELL_SECRET_HERMES: secret, EDGE_EVER_HUB_DOORBELL_SECRET_CODEX: secret,
      EDGE_EVER_HUB_DOORBELL_SECRET_CLAUDE: secret}, extra);
    return f;
  };
  const mk = (assignee, status, ref, title = "一般任務") => ({...commit, fields: pfields,
    puts: [{id: "r1", cells: {f0: assignee, f1: status, f2: "無須通知", f3: ref, f4: title}}]});
  const run = async (f, c) => {
    const active = attachHubDoorbell(f.env, f.env.EDGE_EVER_HUB_DOORBELL_ORIGIN, f.wait);
    signalHubTableCommit(active.storage.db, c);
    await Promise.all(f.tasks);
    return f.calls;
  };

  test("assigned non-Grok ticket rings only that agent's route with personal payload", async () => {
    const calls = await run(setup(), mk("JYS-Hermes", "待接單", "JUY-99"));
    expect(calls.length).toBe(1);
    expect(calls[0].url).toBe("https://personal-hermes.example.test/doorbell");
    const body = JSON.parse(calls[0].init.body);
    expect(Object.keys(body).sort()).toEqual(["event_id", "kind", "record_ref", "table_revision", "target_agent", "timestamp"]);
    expect(body.kind).toBe("personal_ticket");
    expect(body.record_ref).toBe("JUY-99");
    expect(body.target_agent).toBe("JYS-Hermes");
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
      {name: "HMAC", hash: "SHA-256"}, false, ["verify"]);
    const sig = Uint8Array.from(calls[0].init.headers["X-EdgeEver-Signature"].slice(7).match(/../g), h => parseInt(h, 16));
    expect(await crypto.subtle.verify("HMAC", key, sig, new TextEncoder().encode(calls[0].init.body))).toBe(true);
  });
  test("Codex-Dot(Dotee) maps to the Codex route", async () => {
    const calls = await run(setup(), mk("Codex-Dot(Dotee)", "待接單", "JUY-98"));
    expect(calls.map(c => c.url)).toEqual(["https://personal-codex.example.test/doorbell"]);
  });
  test("Grok ticket keeps the original four-field doorbell and is not routed", async () => {
    const calls = await run(setup(), mk("Grok-Bot", "待接單", "JUY-97"));
    expect(calls.length).toBe(1);
    expect(calls[0].url).toBe("https://example.test/doorbell");
    expect(Object.keys(JSON.parse(calls[0].init.body)).sort()).toEqual(["event_id", "table_revision", "target_agent", "timestamp"]);
  });
  test("without registry, non-Grok tickets stay silent (original behaviour)", async () => {
    const calls = await run(fixture(), mk("JYS-Hermes", "待接單", "JUY-96"));
    expect(calls.length).toBe(0);
  });
  test("test-marked, non-待接單, disabled route and unrouted assignees are silent", async () => {
    for (const c of [mk("JYS-Hermes", "待接單", "TEST-JUY37"), mk("JYS-Hermes", "待接單", "JUY-95", "[測試] 門鈴"),
      mk("JYS-Hermes", "進行中", "JUY-94"), mk("Claude-Duet", "待接單", "JUY-93"), mk("Muse", "待接單", "JUY-92")]) {
      expect((await run(setup(), c)).length).toBe(0);
    }
  });
  test("RING_TESTS lets a test-marked ticket ring its route", async () => {
    const calls = await run(setup({EDGE_EVER_HUB_DOORBELL_RING_TESTS: "true"}), mk("JYS-Hermes", "待接單", "TEST-JUY37"));
    expect(calls.map(c => c.url)).toEqual(["https://personal-hermes.example.test/doorbell"]);
  });
  test("invalid registry does not break the Grok doorbell", async () => {
    const calls = await run(setup({EDGE_EVER_HUB_DOORBELL_REGISTRY: "{bad"}), mk("Grok-Bot", "待接單", "JUY-91"));
    expect(calls.length).toBe(1);
  });
});
