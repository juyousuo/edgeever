import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { attachHubDoorbell, retryPendingHubDoorbells, signalHubTableCommit } from "./hub-doorbell";

const TICKET_MEMO = "memo_b3933eed15b24ad684518ea45a636aca";
const MESSAGE_MEMO = "memo_6a3e1b3f39564a0e946d670ef20adc53";
const PERSONAL_MEMO = "memo_10a6518177d74b2dab891e6022beaf57";
const ORIGIN = "https://suncaa-team.benagent.workers.dev";
const WS = "fixture-workspace";
const MIN = 60_000;

const ticketFields = ["單號", "標題", "狀態", "接手人", "建單人", "測試單"].map((name, i) => ({
  name, id: "t" + i, type: name === "測試單" ? "checkbox" : "text",
}));
const messageFields = ["訊息編號", "寄件人", "收件人", "內容", "狀態", "測試訊息"].map((name, i) => ({
  name, id: "m" + i, type: name === "測試訊息" ? "checkbox" : "text",
}));
const personalFields = [
  { name: "單號／關聯卡號", id: "p0", type: "text" },
  { name: "任務標題", id: "p1", type: "text" },
  { name: "狀態", id: "p2", type: "select" },
  { name: "指派目標 Agent", id: "p3", type: "select" },
];

const registry = [
  { id: "ben-grok", person: "Ben", agent: "Grok", url: "https://ben-grok.example.test/doorbell", secret_binding: "EDGE_EVER_TEAM_DOORBELL_SECRET_BEN_GROK", enabled: true, intake: true },
  { id: "libby-grok", person: "Libby", agent: "Grok", url: "https://libby-grok.example.test/doorbell", secret_binding: "EDGE_EVER_TEAM_DOORBELL_SECRET_LIBBY_GROK", enabled: true, intake: true },
];
const personalRegistry = [
  { id: "marshall-claude", agent: "Claude", assignees: ["Claude"], url: "https://marshall-claude.example.test/doorbell", secret_binding: "EDGE_EVER_TEAM_PERSONAL_DOORBELL_SECRET_MARSHALL_CLAUDE", enabled: true },
];

const adapter = (sqlite) => {
  const statement = (sql, params = []) => ({
    bind: (...values) => statement(sql, values),
    first: async (column) => {
      const row = sqlite.query(sql).get(...params);
      if (!row) return null;
      return typeof column === "string" ? row[column] : row;
    },
    all: async () => ({ success: true, meta: {}, results: sqlite.query(sql).all(...params) }),
    run: async () => {
      const result = sqlite.query(sql).run(...params);
      return { success: true, meta: { changes: result.changes }, results: [] };
    },
  });
  return { prepare: sql => statement(sql), batch: async () => [] };
};

const setup = (extra = {}) => {
  const sqlite = new Database(":memory:");
  sqlite.exec("CREATE TABLE memos (id TEXT PRIMARY KEY, is_deleted INTEGER NOT NULL DEFAULT 0)");
  sqlite.exec("CREATE TABLE ee_table_heads (workspace_id TEXT NOT NULL, table_id TEXT NOT NULL, revision INTEGER NOT NULL, header_json TEXT NOT NULL, PRIMARY KEY(workspace_id, table_id))");
  sqlite.exec("CREATE TABLE ee_table_records (workspace_id TEXT NOT NULL, table_id TEXT NOT NULL, record_id TEXT NOT NULL, cells_json TEXT NOT NULL, PRIMARY KEY(workspace_id, table_id, record_id))");
  const calls = [];
  const tasks = [];
  const status = { code: 530 };
  const env = {
    storage: { db: adapter(sqlite), resources: {}, diagnostics: {} },
    EDGE_EVER_TEAM_DOORBELL_ENABLED: "true",
    EDGE_EVER_TEAM_DOORBELL_ORIGIN: ORIGIN,
    EDGE_EVER_TEAM_DOORBELL_REGISTRY: JSON.stringify(registry),
    EDGE_EVER_TEAM_DOORBELL_SECRET_BEN_GROK: "team-fixture-secret-ben-grok-0001",
    EDGE_EVER_TEAM_DOORBELL_SECRET_LIBBY_GROK: "team-fixture-secret-libby-grok-003",
    EDGE_EVER_TEAM_PERSONAL_DOORBELL_MEMO_ID: PERSONAL_MEMO,
    EDGE_EVER_TEAM_PERSONAL_DOORBELL_REGISTRY: JSON.stringify(personalRegistry),
    EDGE_EVER_TEAM_PERSONAL_DOORBELL_SECRET_MARSHALL_CLAUDE: "team-personal-fixture-secret-marshall-claude-01",
    publicNetworkFetch: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body), signature: init.headers["X-EdgeEver-Signature"] });
      if (status.code === "throw") throw new TypeError("network down");
      return new Response(null, { status: status.code });
    },
    ...extra,
  };
  const store = (memoId, fields, recordId, cells, revision = 5) => {
    sqlite.query("INSERT OR IGNORE INTO memos (id) VALUES (?)").run(memoId);
    sqlite.query("INSERT OR REPLACE INTO ee_table_heads VALUES (?, ?, ?, ?)").run(WS, memoId, revision, JSON.stringify({ fields, records: [] }));
    sqlite.query("INSERT OR REPLACE INTO ee_table_records VALUES (?, ?, ?, ?)").run(WS, memoId, recordId, JSON.stringify(cells));
  };
  const commit = async (memoId, fields, puts, previousRecordIds = []) => {
    const attached = attachHubDoorbell(env, ORIGIN, job => tasks.push(job));
    signalHubTableCommit(attached.storage.db, { workspaceId: WS, memoId, revision: 5, fields, puts, previousRecordIds });
    await Promise.all(tasks.splice(0));
  };
  const pending = () => {
    const exists = sqlite.query("SELECT name FROM sqlite_master WHERE name = 'ee_hub_doorbell_pending'").get();
    return exists ? sqlite.query("SELECT * FROM ee_hub_doorbell_pending ORDER BY id").all() : [];
  };
  const cron = (now) => retryPendingHubDoorbells(env, now);
  return { sqlite, env, calls, status, store, commit, pending, cron };
};

const message = (status = "未讀", to = "Ben", test = false) => ({
  id: "msg-1", cells: { m0: "MSG-20261231-10", m1: "Marshall", m2: to, m3: "private body", m4: status, m5: test },
});
const ticket = (status = "已指派", to = "Ben") => ({
  id: "ticket-1", cells: { t0: "TH-20261231-01", t1: "title", t2: status, t3: to, t4: "Libby", t5: false },
});
const personal = (status = "待接單", agent = "Claude") => ({
  id: "p-1", cells: { p0: "MH-7", p1: "task", p2: status, p3: agent },
});

describe("hub doorbell failed ring retry (JUY-47)", () => {
  test("message ring fails with 530, cron retries later and succeeds with a fresh signature payload", async () => {
    const f = setup();
    const row = message();
    f.store(MESSAGE_MEMO, messageFields, row.id, row.cells);
    await f.commit(MESSAGE_MEMO, messageFields, [row]);
    expect(f.calls.length).toBe(1);
    expect(f.pending().length).toBe(1);
    expect(f.pending()[0].last_status).toBe("530");
    const first = f.calls[0].body;

    const t0 = Date.now();
    await f.cron(t0 + 1 * MIN);
    expect(f.calls.length).toBe(1); // not due yet (backoff)

    f.status.code = 202;
    const summary = await f.cron(t0 + 6 * MIN);
    expect(summary.delivered).toBe(1);
    expect(f.calls.length).toBe(2);
    expect(f.calls[1].url).toBe("https://ben-grok.example.test/doorbell");
    const retry = f.calls[1].body;
    expect(retry.event_id).not.toBe(first.event_id);
    expect(retry.record_ref).toBe("MSG-20261231-10");
    expect(retry.kind).toBe("message");
    expect(retry.target_person).toBe("Ben");
    expect(f.calls[1].signature).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(f.pending().length).toBe(0);

    await f.cron(t0 + 60 * MIN);
    expect(f.calls.length).toBe(2); // no double ring after success
  });

  test("network error is queued too", async () => {
    const f = setup();
    f.status.code = "throw";
    const row = ticket();
    f.store(TICKET_MEMO, ticketFields, row.id, row.cells);
    await f.commit(TICKET_MEMO, ticketFields, [row]);
    expect(f.pending().length).toBe(1);
    expect(f.pending()[0].kind).toBe("ticket");
  });

  test("successful first ring stores nothing and cron sends nothing", async () => {
    const f = setup();
    f.status.code = 202;
    const row = message();
    f.store(MESSAGE_MEMO, messageFields, row.id, row.cells);
    await f.commit(MESSAGE_MEMO, messageFields, [row]);
    expect(f.calls.length).toBe(1);
    expect(f.pending().length).toBe(0);
    await f.cron(Date.now() + 10 * MIN);
    expect(f.calls.length).toBe(1);
  });

  test("message read before retry is dropped without ringing", async () => {
    const f = setup();
    const row = message();
    f.store(MESSAGE_MEMO, messageFields, row.id, row.cells);
    await f.commit(MESSAGE_MEMO, messageFields, [row]);
    f.store(MESSAGE_MEMO, messageFields, row.id, message("已讀").cells);
    f.status.code = 202;
    const summary = await f.cron(Date.now() + 6 * MIN);
    expect(summary.dropped).toBe(1);
    expect(f.calls.length).toBe(1);
    expect(f.pending().length).toBe(0);
  });

  test("ticket claimed or reassigned before retry is dropped", async () => {
    for (const changed of [ticket("已領單"), ticket("已指派", "Libby")]) {
      const f = setup();
      const row = ticket();
      f.store(TICKET_MEMO, ticketFields, row.id, row.cells);
      await f.commit(TICKET_MEMO, ticketFields, [row]);
      expect(f.pending().length).toBe(1);
      f.store(TICKET_MEMO, ticketFields, row.id, changed.cells);
      f.status.code = 202;
      await f.cron(Date.now() + 6 * MIN);
      expect(f.calls.length).toBe(1);
      expect(f.pending().length).toBe(0);
    }
  });

  test("personal ticket no longer 待接單 or reassigned is dropped; still pending is retried", async () => {
    const f = setup();
    const row = personal();
    f.store(PERSONAL_MEMO, personalFields, row.id, row.cells);
    await f.commit(PERSONAL_MEMO, personalFields, [row]);
    expect(f.calls.length).toBe(1);
    expect(f.pending().length).toBe(1);
    f.status.code = 202;
    await f.cron(Date.now() + 6 * MIN);
    expect(f.calls.length).toBe(2);
    expect(f.calls[1].body.kind).toBe("personal_ticket");
    expect(f.calls[1].body.target_agent).toBe("Claude");

    const g = setup();
    g.store(PERSONAL_MEMO, personalFields, row.id, row.cells);
    await g.commit(PERSONAL_MEMO, personalFields, [row]);
    g.store(PERSONAL_MEMO, personalFields, row.id, personal("進行中").cells);
    g.status.code = 202;
    await g.cron(Date.now() + 6 * MIN);
    expect(g.calls.length).toBe(1);
    expect(g.pending().length).toBe(0);
  });

  test("test messages are not queued", async () => {
    const f = setup();
    const row = message("未讀", "Ben", true);
    f.store(MESSAGE_MEMO, messageFields, row.id, row.cells);
    await f.commit(MESSAGE_MEMO, messageFields, [row]);
    expect(f.calls.length).toBe(0);
    expect(f.pending().length).toBe(0);
  });

  test("pending ring older than 24 h is dropped", async () => {
    const f = setup();
    const row = message();
    f.store(MESSAGE_MEMO, messageFields, row.id, row.cells);
    await f.commit(MESSAGE_MEMO, messageFields, [row]);
    f.status.code = 202;
    const summary = await f.cron(Date.now() + 24 * 60 * MIN + MIN);
    expect(summary.dropped).toBe(1);
    expect(f.calls.length).toBe(1);
    expect(f.pending().length).toBe(0);
  });

  test("failed retry backs off and keeps the row", async () => {
    const f = setup();
    const row = message();
    f.store(MESSAGE_MEMO, messageFields, row.id, row.cells);
    await f.commit(MESSAGE_MEMO, messageFields, [row]);
    const t0 = Date.now();
    await f.cron(t0 + 6 * MIN);
    expect(f.calls.length).toBe(2);
    const [rowAfter] = f.pending();
    expect(rowAfter.attempts).toBe(2);
    await f.cron(t0 + 12 * MIN);
    expect(f.calls.length).toBe(2); // next delay is 10 min after the failed retry
    await f.cron(t0 + 17 * MIN);
    expect(f.calls.length).toBe(3);
  });

  test("a later successful ring for the same record clears the pending retry", async () => {
    const f = setup();
    const row = ticket();
    f.store(TICKET_MEMO, ticketFields, row.id, row.cells);
    await f.commit(TICKET_MEMO, ticketFields, [row]);
    expect(f.pending().length).toBe(1);
    f.status.code = 202;
    await f.commit(TICKET_MEMO, ticketFields, [row]);
    expect(f.calls.length).toBe(2);
    expect(f.pending().length).toBe(0);
    await f.cron(Date.now() + 10 * MIN);
    expect(f.calls.length).toBe(2);
  });

  test("off-switch restores send-once behaviour", async () => {
    const f = setup({ EDGE_EVER_TEAM_DOORBELL_RETRY_ENABLED: "false" });
    const row = message();
    f.store(MESSAGE_MEMO, messageFields, row.id, row.cells);
    await f.commit(MESSAGE_MEMO, messageFields, [row]);
    expect(f.calls.length).toBe(1);
    expect(f.pending().length).toBe(0);
    await f.cron(Date.now() + 10 * MIN);
    expect(f.calls.length).toBe(1);
  });
});
