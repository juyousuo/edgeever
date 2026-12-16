import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import {
  isAllowedRedirectUri,
  pkceS256,
  READ_ONLY_SCOPES,
  registerOAuthRoutes,
} from "./oauth-routes.ts";
import { sha256 } from "./hash-utils.ts";

const ORIGIN = "https://notes.example.com";
const GEMINI_CALLBACKS = ["", "-sandbox", "-test"].flatMap((host) => ["r", "a"].map(
  (path) => `https://oauth-redirect${host}.googleusercontent.com/${path}/user_bound_custom-mcp-1145977644041769710-notes_example_com`,
));
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk-extra-chars";

const createDatabaseAdapter = () => {
  const sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE api_tokens (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
      scopes_json TEXT NOT NULL DEFAULT '[]', last_used_at TEXT, expires_at TEXT,
      is_revoked INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
      token_value TEXT, workspace_id TEXT NOT NULL DEFAULT 'ws_default'
    );
    CREATE TABLE audit_events (
      id TEXT PRIMARY KEY, actor_type TEXT, actor_id TEXT, action TEXT,
      entity_type TEXT, entity_id TEXT, metadata_json TEXT, created_at TEXT
    );
  `);
  sqlite.exec(readFileSync(new URL("../../../migrations/0116_mcp_oauth.sql", import.meta.url), "utf8"));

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
    adapter: {
      prepare: (query) => wrap(query),
      batch: async (statements) => Promise.all(statements.map((statement) => statement.run())),
    },
  };
};

const createApp = ({ session = null, extraRedirects, login = { status: "invalid" } } = {}) => {
  const { sqlite, adapter } = createDatabaseAdapter();
  const app = new Hono();
  registerOAuthRoutes(app, {
    sha256,
    authenticateSession: async () => session,
    checkLogin: async () => login,
    resolveWorkspace: async () => "ws_owner",
  });
  const env = { storage: { db: adapter }, EDGE_EVER_OAUTH_REDIRECT_URIS: extraRedirects };
  const request = (path, init) => app.request(`${ORIGIN}${path}`, init, env);
  return { sqlite, request };
};

const register = async (request, redirectUris = [CLAUDE_CALLBACK]) => {
  const response = await request("/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: redirectUris, token_endpoint_auth_method: "none" }),
  });
  return { response, body: await response.json() };
};

const authorizeForm = async (clientId, extra = {}) => new URLSearchParams({
  response_type: "code",
  client_id: clientId,
  redirect_uri: CLAUDE_CALLBACK,
  code_challenge: await pkceS256(VERIFIER),
  code_challenge_method: "S256",
  state: "xyz",
  resource: `${ORIGIN}/mcp`,
  ...extra,
});

const approve = (request, form) => request("/oauth/authorize", {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN },
  body: form,
});

const exchange = (request, fields) => request("/oauth/token", {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields),
});

const ownerSession = { kind: "user", actorId: "usr_owner", username: "ben", workspaceId: "ws_owner" };

describe("MCP OAuth discovery", () => {
  test("publishes protected resource metadata for the exact MCP URL", async () => {
    const { request } = createApp();
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const body = await (await request(path)).json();
      expect(body.resource).toBe(`${ORIGIN}/mcp`);
      expect(body.authorization_servers).toEqual([ORIGIN]);
    }
  });

  test("publishes authorization server metadata with DCR and S256", async () => {
    const { request } = createApp();
    const body = await (await request("/.well-known/oauth-authorization-server")).json();
    expect(body).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
      registration_endpoint: `${ORIGIN}/oauth/register`,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
  });
});

describe("MCP OAuth client registration", () => {
  test("accepts Claude and loopback callbacks", () => {
    expect(isAllowedRedirectUri(CLAUDE_CALLBACK)).toBe(true);
    expect(isAllowedRedirectUri("https://claude.com/api/mcp/auth_callback")).toBe(true);
    expect(isAllowedRedirectUri("http://localhost:33418/callback")).toBe(true);
    expect(isAllowedRedirectUri("http://127.0.0.1:5000/cb")).toBe(true);
  });

  test("rejects other callbacks unless configured", () => {
    expect(isAllowedRedirectUri("https://evil.example/callback")).toBe(false);
    expect(isAllowedRedirectUri("http://localhost.evil.example/cb")).toBe(false);
    expect(isAllowedRedirectUri("https://agent.example/cb", "https://agent.example/cb")).toBe(true);
  });

  test("registers a public client and refuses unknown redirect URIs", async () => {
    const { request } = createApp();
    const ok = await register(request);
    expect(ok.response.status).toBe(201);
    expect(ok.body.client_id).toStartWith("oac");
    expect(ok.body.token_endpoint_auth_method).toBe("none");

    const bad = await register(request, ["https://evil.example/cb"]);
    expect(bad.response.status).toBe(400);
    expect(bad.body.error).toBe("invalid_redirect_uri");
  });

  const seedClients = (sqlite, count, uriFor) => {
    const seed = sqlite.prepare(
      "INSERT INTO oauth_clients (id, client_name, redirect_uris_json, created_at) VALUES (?, ?, ?, ?)",
    );
    sqlite.transaction(() => {
      for (let i = 0; i < count; i += 1) {
        seed.run(`fixture-client-${i}`, "Existing fixture", JSON.stringify([uriFor(i)]), "2026-12-01T00:00:00.000Z");
      }
    })();
  };
  const totalClients = (sqlite) => sqlite.query("SELECT COUNT(*) AS total FROM oauth_clients").get().total;

  test("caps distinct clients at 1000 and still answers known ones", async () => {
    const { sqlite, request } = createApp();
    seedClients(sqlite, 999, (i) => `http://127.0.0.1:${10000 + i}/cb`);

    const accepted = await register(request);
    expect(accepted.response.status).toBe(201);
    expect(totalClients(sqlite)).toBe(1000);

    const refused = await register(request, ["http://127.0.0.1:9999/cb"]);
    expect(refused.response.status).toBe(429);
    expect(refused.body.error_description).toBe("Too many registered clients.");

    const known = await register(request);
    expect(known.response.status).toBe(201);
    expect(known.body.client_id).toBe(accepted.body.client_id);
    expect(totalClients(sqlite)).toBe(1000);
  });

  test("duplicates left by one looping client do not lock out others", async () => {
    const { sqlite, request } = createApp();
    seedClients(sqlite, 1000, () => "https://antigravity.google/oauth-callback");
    expect((await register(request)).response.status).toBe(201);
    expect(totalClients(sqlite)).toBe(1001);
  });

  test("registers Gemini's six callbacks as a public client without a secret", async () => {
    for (const method of ["client_secret_post", "client_secret_basic"]) {
      const { request } = createApp();
      const response = await request("/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          redirect_uris: GEMINI_CALLBACKS,
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: method,
        }),
      });
      const body = await response.json();
      expect(response.status).toBe(201);
      expect(body.redirect_uris).toEqual(GEMINI_CALLBACKS);
      expect(body.client_name).toBe("Gemini");
      expect(body.token_endpoint_auth_method).toBe("none");
      expect(body.client_secret).toBeUndefined();
    }
  });

  test("accepts only Gemini's own form of the Google relay", () => {
    const id = "user_bound_custom-mcp-123-notes_example_com";
    for (const uri of GEMINI_CALLBACKS) expect(isAllowedRedirectUri(uri)).toBe(true);
    for (const uri of [
      "https://oauth-redirect.googleusercontent.com/r/some-cloud-project",
      "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-",
      `https://oauth-redirect.googleusercontent.com.evil.example/r/${id}`,
      `https://evil-oauth-redirect.googleusercontent.com/r/${id}`,
      `https://user@oauth-redirect.googleusercontent.com/r/${id}`,
      `https://oauth-redirect.googleusercontent.com:8443/r/${id}`,
      `https://oauth-redirect.googleusercontent.com/r/${id}/../other`,
      `https://oauth-redirect.googleusercontent.com/r/${id}?next=x`,
      `https://oauth-redirect.googleusercontent.com/r/${id}\n`,
      `http://oauth-redirect.googleusercontent.com/r/${id}`,
    ]) expect(isAllowedRedirectUri(uri)).toBe(false);
  });
});

describe("MCP OAuth authorization code flow", () => {
  test("a signed-in owner approves and receives an API token usable as Bearer", async () => {
    const { sqlite, request } = createApp({ session: ownerSession });
    const { body: client } = await register(request);
    const form = await authorizeForm(client.client_id);

    const page = await request(`/oauth/authorize?${form}`);
    expect(page.status).toBe(200);
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(await page.text()).toContain("ben");

    form.set("decision", "approve");
    form.set("access", "full");
    const redirect = await approve(request, form);
    expect(redirect.status).toBe(302);
    const location = new URL(redirect.headers.get("location"));
    expect(location.origin + location.pathname).toBe(CLAUDE_CALLBACK);
    expect(location.searchParams.get("state")).toBe("xyz");
    expect(location.searchParams.get("iss")).toBe(ORIGIN);
    const code = location.searchParams.get("code");

    const tokenResponse = await exchange(request, {
      grant_type: "authorization_code",
      code,
      redirect_uri: CLAUDE_CALLBACK,
      client_id: client.client_id,
      code_verifier: VERIFIER,
      resource: `${ORIGIN}/mcp`,
    });
    expect(tokenResponse.status).toBe(200);
    const token = await tokenResponse.json();
    expect(token.token_type).toBe("Bearer");
    expect(token.access_token).toStartWith("eev_");

    const row = sqlite.query("SELECT name, token_value, workspace_id, scopes_json FROM api_tokens WHERE token_hash = ?")
      .get(await sha256(token.access_token));
    expect(row.name).toBe("Claude (OAuth)");
    expect(row.token_value).toBeNull();
    expect(row.workspace_id).toBe("ws_owner");
    expect(JSON.parse(row.scopes_json)).toContain("write:memos");

    const replay = await exchange(request, {
      grant_type: "authorization_code",
      code,
      redirect_uri: CLAUDE_CALLBACK,
      client_id: client.client_id,
      code_verifier: VERIFIER,
    });
    expect(replay.status).toBe(400);
    expect((await replay.json()).error).toBe("invalid_grant");
  });

  test("Codync approval finishes on a page with a single explicit, PKCE-bound return link", async () => {
    const callback = "https://api.codync.dev/v1/oauth/callback";
    expect(isAllowedRedirectUri(callback, undefined)).toBe(false);
    const { request, sqlite } = createApp({ session: ownerSession, extraRedirects: callback });
    const { body: client } = await register(request, [callback]);
    const state = 'a&b"><test>';
    const form = await authorizeForm(client.client_id, {
      redirect_uri: callback, state, decision: "approve", access: "full",
    });
    const page = await approve(request, form);
    expect(page.status).toBe(200);
    expect(page.headers.get("location")).toBeNull();
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(page.headers.get("content-security-policy")).toContain("form-action 'self';");
    const html = await page.text();
    expect(html).toContain("回到 Codync");
    expect(html).not.toContain(state);
    expect(html).not.toMatch(/<form|<script|http-equiv/i);
    const links = [...html.matchAll(/<a\b[^>]*href="([^"]+)"/g)];
    expect(links).toHaveLength(1);
    const url = new URL(links[0][1].replaceAll("&amp;", "&"));
    expect(url.origin + url.pathname).toBe(callback);
    expect(url.searchParams.get("state")).toBe(state);
    expect(url.searchParams.get("iss")).toBe(ORIGIN);
    expect(sqlite.query("SELECT count(*) AS n FROM api_tokens").get().n).toBe(0);
    const fields = {
      grant_type: "authorization_code", code: url.searchParams.get("code"),
      redirect_uri: callback, client_id: client.client_id, code_verifier: VERIFIER,
    };
    const token = await exchange(request, fields);
    expect(token.status).toBe(200);
    expect((await token.json()).scope.split(" ")).toContain("write:memos");
    expect((await exchange(request, fields)).status).toBe(400);
  });

  test("OpenAI, loopback and other paths on the Codync host still redirect directly", async () => {
    const callbacks = [
      "https://chatgpt.com/connector_platform_oauth_redirect",
      "http://127.0.0.1:19222/oauth/callback",
      "https://api.codync.dev/v1/oauth/callback/other",
    ];
    const { request } = createApp({ session: ownerSession, extraRedirects: callbacks.join(",") });
    const { body: client } = await register(request, callbacks);
    for (const redirect_uri of callbacks) {
      const form = await authorizeForm(client.client_id, { redirect_uri, decision: "approve" });
      const response = await approve(request, form);
      expect(response.status).toBe(302);
      expect(response.headers.get("location").split("?")[0]).toBe(redirect_uri);
    }
  });

  test("Gemini approval ends on a return page, then swaps the code with client_id in a Basic header", async () => {
    const { request } = createApp({ session: ownerSession });
    const { body: client } = await register(request, GEMINI_CALLBACKS);
    const redirectUri = GEMINI_CALLBACKS[0];
    const form = await authorizeForm(client.client_id, { redirect_uri: redirectUri, decision: "approve", access: "read" });
    const approved = await approve(request, form);
    expect(approved.status).toBe(200);
    expect(approved.headers.get("location")).toBeNull();
    const html = await approved.text();
    const callback = new URL(html.match(/<a href="([^"]+)"/)[1].replaceAll("&amp;", "&"));
    expect(`${callback.origin}${callback.pathname}`).toBe(redirectUri);
    expect(callback.searchParams.get("state")).toBe("xyz");

    const swap = (id) => request("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${btoa(`${id}:`)}` },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: callback.searchParams.get("code"),
        redirect_uri: redirectUri,
        code_verifier: VERIFIER,
      }),
    });
    expect((await swap("oac_other")).status).toBe(400);
    const token = await swap(client.client_id);
    expect(token.status).toBe(200);
    expect((await token.json()).scope).toBe(READ_ONLY_SCOPES.join(" "));
  });

  test("read-only approval grants only read scopes", async () => {
    const { sqlite, request } = createApp({ session: ownerSession });
    const { body: client } = await register(request);
    const form = await authorizeForm(client.client_id);
    form.set("decision", "approve");
    form.set("access", "read");
    const code = new URL((await approve(request, form)).headers.get("location")).searchParams.get("code");
    const token = await (await exchange(request, {
      grant_type: "authorization_code", code, redirect_uri: CLAUDE_CALLBACK,
      client_id: client.client_id, code_verifier: VERIFIER,
    })).json();
    const row = sqlite.query("SELECT scopes_json FROM api_tokens WHERE token_hash = ?").get(await sha256(token.access_token));
    expect(JSON.parse(row.scopes_json)).toEqual(READ_ONLY_SCOPES);
  });

  test("a wrong PKCE verifier is rejected", async () => {
    const { request } = createApp({ session: ownerSession });
    const { body: client } = await register(request);
    const form = await authorizeForm(client.client_id);
    form.set("decision", "approve");
    const code = new URL((await approve(request, form)).headers.get("location")).searchParams.get("code");
    const response = await exchange(request, {
      grant_type: "authorization_code", code, redirect_uri: CLAUDE_CALLBACK,
      client_id: client.client_id, code_verifier: "x".repeat(50),
    });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("invalid_grant");
  });

  test("without a session, a wrong password shows the form again and issues no code", async () => {
    const { request } = createApp({ login: { status: "invalid" } });
    const { body: client } = await register(request);
    const form = await authorizeForm(client.client_id);
    form.set("decision", "approve");
    form.set("username", "ben");
    form.set("password", "wrong");
    const response = await approve(request, form);
    expect(response.status).toBe(401);
    expect(response.headers.get("location")).toBeNull();
  });

  test("an account with two-factor sign-in cannot approve with a password alone", async () => {
    const { request } = createApp({ login: { status: "mfa_required" } });
    const { body: client } = await register(request);
    const form = await authorizeForm(client.client_id);
    form.set("decision", "approve");
    form.set("username", "ben");
    form.set("password", "right");
    const response = await approve(request, form);
    expect(response.status).toBe(401);
    expect(response.headers.get("location")).toBeNull();
  });

  test("without a session, the right password approves", async () => {
    const { request } = createApp({ login: { status: "ok", userId: "usr_owner", username: "ben" } });
    const { body: client } = await register(request);
    const form = await authorizeForm(client.client_id);
    form.set("decision", "approve");
    form.set("username", "ben");
    form.set("password", "right");
    const response = await approve(request, form);
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get("location")).searchParams.get("code")).toBeTruthy();
  });

  test("deny returns access_denied to the client", async () => {
    const { request } = createApp({ session: ownerSession });
    const { body: client } = await register(request);
    const form = await authorizeForm(client.client_id);
    form.set("decision", "deny");
    const location = new URL((await approve(request, form)).headers.get("location"));
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("code")).toBeNull();
  });

  test("cross-site form posts are refused", async () => {
    const { request } = createApp({ session: ownerSession });
    const { body: client } = await register(request);
    const form = await authorizeForm(client.client_id);
    form.set("decision", "approve");
    const response = await request("/oauth/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example" },
      body: form,
    });
    expect(response.status).toBe(403);
  });

  test("a same-origin post with Origin null (Safari, iOS in-app browser) is accepted", async () => {
    const { request } = createApp({ session: ownerSession });
    const { body: client } = await register(request);
    const form = await authorizeForm(client.client_id);
    form.set("decision", "approve");
    const response = await request("/oauth/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "null", "sec-fetch-site": "same-origin" },
      body: form,
    });
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get("location")).searchParams.get("code")).toBeTruthy();
  });

  test("Origin null without a same-origin fetch marker is refused", async () => {
    const { request } = createApp({ session: ownerSession });
    const { body: client } = await register(request);
    const form = await authorizeForm(client.client_id);
    form.set("decision", "approve");
    for (const extra of [{}, { "sec-fetch-site": "cross-site" }]) {
      const response = await request("/oauth/authorize", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: "null", ...extra },
        body: form,
      });
      expect(response.status).toBe(403);
    }
  });

  test("a cross-site fetch marker is refused even with a matching Origin", async () => {
    const { request } = createApp({ session: ownerSession });
    const { body: client } = await register(request);
    const form = await authorizeForm(client.client_id);
    form.set("decision", "approve");
    const response = await request("/oauth/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN, "sec-fetch-site": "cross-site" },
      body: form,
    });
    expect(response.status).toBe(403);
  });

  test("the consent page keeps its Origin on same-origin posts", async () => {
    const { request } = createApp({ session: ownerSession });
    const { body: client } = await register(request);
    const page = await request(`/oauth/authorize?${await authorizeForm(client.client_id)}`);
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
  });

  test("the consent page lets the form redirect back to the client's callback origin", async () => {
    const { request } = createApp({ session: ownerSession });
    const { body: client } = await register(request);
    const page = await request(`/oauth/authorize?${await authorizeForm(client.client_id)}`);
    const csp = page.headers.get("content-security-policy");
    const formAction = csp.split(";").map((part) => part.trim()).find((part) => part.startsWith("form-action"));
    expect(formAction).toBe(`form-action 'self' ${new URL(CLAUDE_CALLBACK).origin}`);
    expect(csp).toContain("frame-ancestors 'none'");
  });

  test("error pages allow form posts only to EdgeEver itself", async () => {
    const { request } = createApp({ session: ownerSession });
    const page = await request("/oauth/authorize?response_type=code");
    const csp = page.headers.get("content-security-policy");
    expect(csp).toContain("form-action 'self';");
  });

  test("an unregistered redirect URI is never redirected to", async () => {
    const { request } = createApp({ session: ownerSession });
    const { body: client } = await register(request);
    const form = await authorizeForm(client.client_id, { redirect_uri: "https://evil.example/cb" });
    const response = await request(`/oauth/authorize?${form}`);
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
  });

  test("plain PKCE is refused", async () => {
    const { request } = createApp({ session: ownerSession });
    const { body: client } = await register(request);
    const form = await authorizeForm(client.client_id, { code_challenge_method: "plain" });
    const response = await request(`/oauth/authorize?${form}`);
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get("location")).searchParams.get("error")).toBe("invalid_request");
  });
});
