import { describe, expect, spyOn, test } from "bun:test";
import { attachHubDoorbell, changedTableRows, signalHubTableCommit } from "./hub-doorbell";

const TICKET_MEMO = "memo_b3933eed15b24ad684518ea45a636aca";
const MESSAGE_MEMO = "memo_6a3e1b3f39564a0e946d670ef20adc53";
const ORIGIN = "https://suncaa-team.benagent.workers.dev";
const SECRET_A = "team-fixture-secret-ben-grok-0001";
const SECRET_B = "team-fixture-secret-ben-codex-0002";
const SECRET_C = "team-fixture-secret-libby-grok-003";

const ticketFields = ["單號", "標題", "狀態", "接手人", "建單人", "測試單"].map((name, i) => ({
  name, id: "t" + i, type: name === "測試單" ? "checkbox" : "text",
}));
const messageFields = ["訊息編號", "寄件人", "收件人", "內容", "狀態", "測試訊息"].map((name, i) => ({
  name, id: "m" + i, type: name === "測試訊息" ? "checkbox" : "text",
}));

const ticketRow = {
  id: "record-private",
  cells: { t0: "TH-20261229-01", t1: "secret title", t2: "已指派", t3: "Ben", t4: "Libby", t5: false, private: "synthetic private text" },
};
const messageRow = {
  id: "msg-private",
  cells: { m0: "MSG-20261229-01", m1: "Libby", m2: "Ben", m3: "secret message body", m4: "未讀", m5: false },
};

const registry = [
  { id: "ben-grok", person: "Ben", agent: "Grok", url: "https://ben-grok.example.test/doorbell", secret_binding: "EDGE_EVER_TEAM_DOORBELL_SECRET_BEN_GROK", enabled: true, intake: true },
  { id: "ben-codex", person: "Ben", agent: "Codex", url: "https://ben-codex.example.test/doorbell", secret_binding: "EDGE_EVER_TEAM_DOORBELL_SECRET_BEN_CODEX", enabled: true, intake: true },
  { id: "ben-idle", person: "Ben", agent: "Idle", url: "https://ben-idle.example.test/doorbell", secret_binding: "EDGE_EVER_TEAM_DOORBELL_SECRET_BEN_IDLE", enabled: true, intake: false },
  { id: "libby-grok", person: "Libby", agent: "Grok", url: "https://libby-grok.example.test/doorbell", secret_binding: "EDGE_EVER_TEAM_DOORBELL_SECRET_LIBBY_GROK", enabled: true, intake: true },
];

const ticketCommit = {
  workspaceId: "fixture-workspace", memoId: TICKET_MEMO, revision: 12,
  fields: ticketFields, puts: [ticketRow], previousRecordIds: [],
};
const messageCommit = {
  workspaceId: "fixture-workspace", memoId: MESSAGE_MEMO, revision: 8,
  fields: messageFields, puts: [messageRow], previousRecordIds: [],
};

const fixture = () => {
  const calls = [], tasks = [];
  const env = {
    storage: { db: { prepare() {}, batch() {} }, resources: {}, diagnostics: {} },
    EDGE_EVER_TEAM_DOORBELL_ENABLED: "true",
    EDGE_EVER_TEAM_DOORBELL_ORIGIN: ORIGIN,
    EDGE_EVER_TEAM_DOORBELL_REGISTRY: JSON.stringify(registry),
    EDGE_EVER_TEAM_DOORBELL_SECRET_BEN_GROK: SECRET_A,
    EDGE_EVER_TEAM_DOORBELL_SECRET_BEN_CODEX: SECRET_B,
    EDGE_EVER_TEAM_DOORBELL_SECRET_BEN_IDLE: "team-fixture-secret-ben-idle-0004",
    EDGE_EVER_TEAM_DOORBELL_SECRET_LIBBY_GROK: SECRET_C,
    publicNetworkFetch: async (url, init) => { calls.push({ url, init }); return new Response(null, { status: 202 }); },
  };
  const wait = job => tasks.push(job);
  return { env, wait, calls, tasks };
};

const captureLogs = () => {
  const lines = [];
  const warn = spyOn(console, "warn").mockImplementation((...args) => { lines.push(args); });
  const info = spyOn(console, "info").mockImplementation((...args) => { lines.push(args); });
  return {
    text: () => JSON.stringify(lines),
    restore() { warn.mockRestore(); info.mockRestore(); },
  };
};

const verifySignature = async (secret, init) => {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const signature = Uint8Array.from(init.headers["X-EdgeEver-Signature"].slice(7).match(/../g), hex => parseInt(hex, 16));
  return crypto.subtle.verify("HMAC", key, signature, new TextEncoder().encode(init.body));
};

describe("team hub doorbell opt-in", () => {
  test("off by default, origin mismatch, and non-matching rows stay silent", async () => {
    const f = fixture();
    const disabled = attachHubDoorbell({ ...f.env, EDGE_EVER_TEAM_DOORBELL_ENABLED: undefined }, ORIGIN, f.wait);
    signalHubTableCommit(disabled.storage.db, ticketCommit);
    const notTrue = attachHubDoorbell({ ...f.env, EDGE_EVER_TEAM_DOORBELL_ENABLED: "TRUE" }, ORIGIN, f.wait);
    signalHubTableCommit(notTrue.storage.db, ticketCommit);
    const mismatch = attachHubDoorbell(f.env, "https://other.example.test", f.wait);
    signalHubTableCommit(mismatch.storage.db, ticketCommit);
    const active = attachHubDoorbell(f.env, ORIGIN, f.wait);
    for (const input of [
      { ...ticketCommit, memoId: "other" },
      { ...ticketCommit, puts: [{ ...ticketRow, cells: { ...ticketRow.cells, t2: "已領單" } }] },
      { ...ticketCommit, puts: [{ ...ticketRow, cells: { ...ticketRow.cells, t3: "" } }] },
      { ...ticketCommit, puts: [] },
    ]) signalHubTableCommit(active.storage.db, input);
    expect(f.tasks.length).toBe(0);
    expect(f.calls.length).toBe(0);
  });

  test("skips test rows unless RING_TESTS is exactly true", async () => {
    const f = fixture();
    const active = attachHubDoorbell(f.env, ORIGIN, f.wait);
    signalHubTableCommit(active.storage.db, {
      ...ticketCommit, puts: [{ ...ticketRow, cells: { ...ticketRow.cells, t5: true } }],
    });
    expect(f.tasks.length).toBe(0);
    const ringing = attachHubDoorbell({ ...f.env, EDGE_EVER_TEAM_DOORBELL_RING_TESTS: "true" }, ORIGIN, f.wait);
    signalHubTableCommit(ringing.storage.db, {
      ...ticketCommit, puts: [{ ...ticketRow, cells: { ...ticketRow.cells, t5: true } }],
    });
    await Promise.all(f.tasks);
    expect(f.calls.length).toBe(2);
  });

  test("fans out only to enabled intake entries and signs each with its own secret", async () => {
    const f = fixture();
    const active = attachHubDoorbell(f.env, ORIGIN, f.wait);
    signalHubTableCommit(active.storage.db, ticketCommit);
    await Promise.all(f.tasks);
    expect(f.calls.map(call => call.url).sort()).toEqual([
      "https://ben-codex.example.test/doorbell",
      "https://ben-grok.example.test/doorbell",
    ]);
    const byUrl = Object.fromEntries(f.calls.map(call => [call.url, call.init]));
    expect(await verifySignature(SECRET_A, byUrl["https://ben-grok.example.test/doorbell"])).toBe(true);
    expect(await verifySignature(SECRET_B, byUrl["https://ben-codex.example.test/doorbell"])).toBe(true);
    expect(await verifySignature(SECRET_A, byUrl["https://ben-codex.example.test/doorbell"])).toBe(false);
    for (const { init } of f.calls) {
      expect(init.redirect).toBe("manual");
      const body = JSON.parse(init.body);
      expect(Object.keys(body).sort()).toEqual([
        "event_id", "kind", "record_ref", "requesting_person", "table_revision", "target_agent", "target_person", "timestamp",
      ]);
      expect(body.kind).toBe("ticket");
      expect(body.record_ref).toBe("TH-20261229-01");
      expect(body.target_person).toBe("Ben");
      expect(body.requesting_person).toBe("Libby");
      expect(body.table_revision).toBe(12);
      expect(init.body).not.toContain("secret title");
      expect(init.body).not.toContain("synthetic private text");
    }
    expect(JSON.parse(byUrl["https://ben-grok.example.test/doorbell"].body).target_agent).toBe("Grok");
    expect(JSON.parse(byUrl["https://ben-codex.example.test/doorbell"].body).target_agent).toBe("Codex");
  });

  test("message rings only new unread rows for the recipient", async () => {
    const f = fixture();
    const active = attachHubDoorbell(f.env, ORIGIN, f.wait);
    signalHubTableCommit(active.storage.db, { ...messageCommit, previousRecordIds: ["msg-private"] });
    signalHubTableCommit(active.storage.db, {
      ...messageCommit, puts: [{ ...messageRow, cells: { ...messageRow.cells, m4: "已讀" } }],
    });
    expect(f.tasks.length).toBe(0);
    signalHubTableCommit(active.storage.db, messageCommit);
    await Promise.all(f.tasks);
    expect(f.calls.length).toBe(2);
    expect(JSON.parse(f.calls[0].init.body).kind).toBe("message");
    expect(JSON.parse(f.calls[0].init.body).record_ref).toBe("MSG-20261229-01");
    expect(f.calls[0].init.body).not.toContain("secret message body");
  });

  test("missing secret skips that entry and still rings the others", async () => {
    const f = fixture();
    const logs = captureLogs();
    try {
      const active = attachHubDoorbell({ ...f.env, EDGE_EVER_TEAM_DOORBELL_SECRET_BEN_GROK: undefined }, ORIGIN, f.wait);
      signalHubTableCommit(active.storage.db, ticketCommit);
      await Promise.all(f.tasks);
      expect(f.calls.map(call => call.url)).toEqual(["https://ben-codex.example.test/doorbell"]);
      const text = logs.text();
      expect(text).toContain("secret_unset");
      expect(text).toContain("ben-grok");
      expect(text).not.toContain(SECRET_B);
    } finally { logs.restore(); }
  });

  test("missing columns fail closed", async () => {
    const f = fixture();
    const active = attachHubDoorbell(f.env, ORIGIN, f.wait);
    signalHubTableCommit(active.storage.db, {
      ...ticketCommit, fields: ticketFields.filter(field => field.name !== "接手人"),
    });
    expect(f.tasks.length).toBe(0);
  });

  test("timeout is background and bounded", async () => {
    const f = fixture();
    let signal;
    const active = attachHubDoorbell({
      ...f.env,
      publicNetworkFetch: (_url, init) => { signal = init.signal; return new Promise(() => {}); },
    }, ORIGIN, f.wait);
    const start = performance.now();
    signalHubTableCommit(active.storage.db, ticketCommit);
    expect(performance.now() - start).toBeLessThan(1000);
    await Promise.all(f.tasks);
    expect(signal.aborted).toBe(true);
    expect(performance.now() - start).toBeLessThan(3000);
  }, 5000);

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
        }, ORIGIN, f.wait);
        signalHubTableCommit(active.storage.db, ticketCommit);
        await Promise.all(f.tasks);
        expect(f.calls.length).toBe(2);
        expect(f.calls[0].init.redirect).toBe("manual");
        const text = logs.text();
        expect(text).toContain("send failed");
        expect(text).toContain("redirect");
        expect(text).toContain(`"status":${redirect.status}`);
        expect(text).not.toContain("fetch result");
        expect(text).not.toContain(SECRET_A);
        expect(text).not.toContain("sha256=");
        if (redirect.location) expect(text).not.toContain(redirect.location);
      } finally { logs.restore(); }
    }
  });

  test("send throws stay off the save path and logs never include secrets", async () => {
    const f = fixture();
    const logs = captureLogs();
    try {
      const active = attachHubDoorbell({
        ...f.env,
        publicNetworkFetch: async () => { throw new Error("network down"); },
      }, ORIGIN, () => { throw new Error("waitUntil boom"); });
      expect(() => signalHubTableCommit(active.storage.db, ticketCommit)).not.toThrow();
      await Promise.all(f.tasks);
      await new Promise(resolve => setTimeout(resolve, 20));
      const text = logs.text();
      expect(text).toContain("waitUntil threw");
      expect(text).toContain("send failed");
      expect(text).not.toContain(SECRET_A);
      expect(text).not.toContain(SECRET_B);
      expect(text).not.toContain("secret title");
    } finally { logs.restore(); }
  });

  test("unchanged records are excluded from changedTableRows", () => {
    const before = { fields: ticketFields, records: [ticketRow] };
    const after = { fields: ticketFields, records: [ticketRow, { ...ticketRow, id: "two", cells: { ...ticketRow.cells, t0: "TH-20261229-02" } }] };
    expect(changedTableRows(before, after).map(row => row.id)).toEqual(["two"]);
  });
});
