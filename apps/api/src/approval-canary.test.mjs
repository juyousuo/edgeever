import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { globSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashPassword } from "./auth-crypto";
import { sha256 } from "./hash-utils";
import { fetchEdgeEverApp } from "./index";
import { CANARY_PATH } from "./approval-canary";
import { createSelfHostedStorageAdapter } from "./self-hosted-storage-adapter";

const origin = "https://edgeever.example.org";
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} };
let db, env, ownerCookie, ownerSessionBearer;
const count = () => db.query("SELECT count(*) AS total FROM approval_canaries").get().total;
const request = (path, { method = "GET", headers = {}, body, base = origin, config = env } = {}) => {
  const init = method === "GET" ? { headers } : { method, headers, body };
  return fetchEdgeEverApp(new Request(base + path, init), config, ctx);
};
const form = ({ cookie = ownerCookie, requestOrigin = origin, site = "same-origin", extra = {} } = {}) => ({
  ...(cookie ? { Cookie: cookie } : {}),
  ...(requestOrigin ? { Origin: requestOrigin } : {}),
  "Sec-Fetch-Site": site,
  "Content-Type": "application/x-www-form-urlencoded",
  ...extra,
});
const login = async (username, password) => {
  const response = await request("/api/v1/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ username, password, deviceId: `test-browser-${username}-00000000` }),
  });
  expect(response.status).toBe(200);
  const cookie = response.headers.getSetCookie().find((value) => value.startsWith("edgeever_session="))?.split(";")[0];
  expect(cookie).toBeTruthy();
  return { cookie, bearer: (await response.json()).sessionToken };
};
const create = async () => {
  const response = await request(CANARY_PATH, { method: "POST", headers: form(), body: "" });
  expect(response.status).toBe(303);
  const location = response.headers.get("location");
  expect(location).toMatch(/^\/api\/v1\/approval-canary\/test-[0-9a-f-]{36}$/);
  return location;
};
const choose = (path, choice, headers = form(), version = 1) =>
  request(path, { method: "POST", headers, body: `version=${version}&decision=${choice}` });

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const path of globSync("migrations/*.sql").sort()) db.exec(readFileSync(path, "utf8"));
  const insertUser = db.query("INSERT INTO users(id,username,password_hash,display_name) VALUES(?,?,?,?)");
  insertUser.run("fixture-owner", "fixture_owner", await hashPassword("fixture-owner-password"), "Fixture owner");
  insertUser.run("fixture-other", "fixture_other", await hashPassword("fixture-other-password"), "Fixture other");
  db.query("INSERT INTO api_tokens(id,name,token_hash,scopes_json,workspace_id) VALUES(?,?,?,?,?)")
    .run("fixture-machine", "Fixture agent", await sha256("fixture-machine-key"), JSON.stringify(["read:memos", "write:memos"]), "ws_default");
  env = {
    EDGE_EVER_APPROVAL_CANARY_ORIGIN: origin,
    storage: createSelfHostedStorageAdapter(db, mkdtempSync(join(tmpdir(), "edgeever-approval-resources-"))),
  };
  ({ cookie: ownerCookie, bearer: ownerSessionBearer } = await login("fixture_owner", "fixture-owner-password"));
});

afterEach(() => db?.close());

describe("approval canary, full auth middleware + isolated SQLite", () => {
  test("requires an explicit matching HTTPS origin, disabled on demo and all other origins", async () => {
    const headers = { Cookie: ownerCookie };
    const disabled = await request(CANARY_PATH, { headers, config: { ...env, EDGE_EVER_APPROVAL_CANARY_ORIGIN: "" } });
    const remote = await request(CANARY_PATH, { headers, base: "https://different.example.org" });
    const demo = await request(CANARY_PATH, { headers, config: { ...env, EDGE_EVER_DEMO_MODE: "true" } });
    const http = await request(CANARY_PATH, { headers, base: "http://edgeever.example.org" });
    expect(disabled.status).toBe(404);
    expect(remote.status).toBe(404);
    expect(demo.status).toBe(404);
    expect(http.status).toBe(404);
    expect(count()).toBe(0);
  });

  test("unauthenticated and auth-disabled synthetic owner cannot open or create", async () => {
    const unsigned = await request(CANARY_PATH);
    expect(unsigned.status).toBe(401);
    const disabledEnv = { ...env, EDGE_EVER_ALLOW_UNAUTHENTICATED: "true" };
    const response = await request(CANARY_PATH, { config: disabledEnv, headers: { Cookie: ownerCookie } });
    expect(response.status).toBe(403);
    expect(count()).toBe(0);
  });

  test("API agent and owner bearer are refused even if a cookie is present", async () => {
    for (const bearer of ["fixture-machine-key", ownerSessionBearer]) {
      const response = await request(CANARY_PATH, { method: "POST",
        headers: form({ extra: { Authorization: `Bearer ${bearer}` } }), body: "" });
      expect(response.status).toBe(403);
    }
    expect(count()).toBe(0);
  });

  test("one signed-in owner creates and reads one test request; browser history does not create more", async () => {
    const path = await create();
    const result = await request(path, { headers: { Cookie: ownerCookie } });
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(result.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const html = await result.text();
    expect(html).toContain("核准測試");
    expect(html).toContain("不執行任何正式操作");
    expect(count()).toBe(1);
  });

  test("concurrent creation and retries return the same unexpired test, even after decision", async () => {
    const paths = await Promise.all([create(), create(), create()]);
    expect(new Set(paths).size).toBe(1);
    expect((await choose(paths[0], "approve")).status).toBe(303);
    expect(await create()).toBe(paths[0]);
    expect(count()).toBe(1);
  });

  test("another signed-in account cannot read or change the owner's request", async () => {
    const path = await create();
    const other = await login("fixture_other", "fixture-other-password");
    const view = await request(path, { headers: { Cookie: other.cookie } });
    const acted = await choose(path, "approve", form({ cookie: other.cookie }));
    expect([403, 404]).toContain(view.status);
    expect([403, 404]).toContain(acted.status);
    expect(db.query("SELECT decision FROM approval_canaries").get().decision).toBeNull();
  });

  test("cross-origin or missing-origin posts cannot use the authenticated cookie", async () => {
    const path = await create();
    const rejected = await Promise.all([
      choose(path, "approve", form({ requestOrigin: "https://different.example", site: "cross-site" })),
      choose(path, "approve", form({ requestOrigin: null })),
      choose(path, "approve", form({ site: "same-site" })),
      choose(path, "approve", form({ extra: { "Content-Type": "application/json" } })),
    ]);
    expect(rejected.map((r) => r.status)).toEqual([403, 403, 403, 403]);
    expect(db.query("SELECT decision FROM approval_canaries").get().decision).toBeNull();
  });

  test("duplicate or fabricated form fields and a stale version do not write", async () => {
    const path = await create();
    const malformed = await request(path, { method: "POST", headers: form(), body: "version=1&decision=approve&decided_by=other" });
    const stale = await choose(path, "approve", form(), 2);
    expect(malformed.status).toBe(400);
    expect(stale.status).toBe(409);
    expect(db.query("SELECT decision FROM approval_canaries").get().decision).toBeNull();
  });

  test("decision receipt comes from the trusted actor and exact version, not a claimed name", async () => {
    const path = await create();
    expect((await choose(path, "approve")).status).toBe(303);
    const receipt = db.query("SELECT decision, decided_by, decided_version FROM approval_canaries").get();
    expect(receipt).toEqual({ decision: "approve", decided_by: "fixture-owner", decided_version: 1 });
    const html = await (await request(path, { headers: { Cookie: ownerCookie } })).text();
    expect(html).toContain("已核准（僅測試）");
    expect(html).not.toContain("fixture-owner");
    expect(html).not.toContain('name="decision"');
  });

  test("deny and approve racing through the same request only record one terminal response", async () => {
    const path = await create();
    const r = await Promise.all([choose(path, "deny"), choose(path, "approve")]);
    expect(r.map((x) => x.status).sort()).toEqual([303, 409]);
    expect(count()).toBe(1);
    const decision = db.query("SELECT decision FROM approval_canaries").get().decision;
    expect(["deny", "approve"]).toContain(decision);
    expect((await choose(path, decision)).status).toBe(409);
  });

  test("one sanitized, read-only receipt remains identical across all readers; never an execution grant", async () => {
    const path = await create();
    const headers = { Cookie: ownerCookie };
    const read = (opts = { headers }) => request(path + "/receipt", opts);
    expect((await read()).status).toBe(409);
    expect((await choose(path, "deny")).status).toBe(303);
    expect((await choose(path, "approve")).status).toBe(409);
    const views = await Promise.all(Array.from({ length: 3 }, () => read()));
    expect(views.map((r) => r.status)).toEqual([200, 200, 200]);
    const payloads = await Promise.all(views.map((r) => r.json()));
    const receipt = payloads[0];
    for (const other of payloads.slice(1)) expect(other).toEqual(receipt);
    expect(receipt.kind).toBe("edgeever.approval.canary.v1");
    expect(receipt.version).toBe(1);
    expect(receipt.decision).toBe("deny");
    expect(receipt.permitsExecution).toBe(false);
    expect(receipt.recordId).toBe(path.split("/").at(-1));
    expect(receipt.dedupeKey).toBe(`edgeever:approval-canary:${receipt.recordId}:v1`);
    expect(JSON.stringify(receipt)).not.toContain("fixture-owner");
    expect((await read({ headers: { Authorization: "Bearer fixture-machine-key" } })).status).toBe(403);
    expect((await read({ headers: {} })).status).toBe(401);
    expect(count()).toBe(1);
  });

  test("expired request and real-looking task IDs do not act", async () => {
    const path = await create();
    const before = Date.now() - 1000;
    db.query("UPDATE approval_canaries SET created_at = ?, expires_at = ?").run(before - 1000, before);
    expect((await choose(path, "approve")).status).toBe(409);
    expect((await choose(CANARY_PATH + "/REAL-TASK-01", "approve")).status).toBe(404);
    expect(db.query("SELECT decision FROM approval_canaries").get().decision).toBeNull();
    const next = await create();
    expect(next).not.toBe(path);
    expect(count()).toBe(2);
  });
});
