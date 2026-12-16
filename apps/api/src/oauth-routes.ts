import type { Hono } from "hono";
import type { AppContext, AppEnv, AuthContext } from "./api-context";
import { auditStatement } from "./audit";
import { randomToken } from "./auth-crypto";
import { createId, isoNow, parseJsonArray } from "./entity-utils";
import { ALL_TOKEN_SCOPES, type TokenScope } from "./request-auth";

/**
 * OAuth 2.1 authorization server for the MCP endpoint.
 *
 * MCP clients that only speak OAuth (for example Claude custom connectors)
 * discover this server through the 401 on /mcp, register themselves with
 * Dynamic Client Registration, send the owner to /oauth/authorize, and swap
 * the code for a token with PKCE (S256).
 *
 * The access token is an ordinary EdgeEver API token. It lands in api_tokens,
 * so the existing Bearer path in authenticateRequest serves it unchanged, API
 * keys used by other agents keep working, and the owner can revoke an OAuth
 * grant from the same API token list in Settings.
 *
 * Approval needs the EdgeEver account itself: either an existing signed-in
 * session in the same browser, or the account's username and password on the
 * consent page (rate limited like the normal login).
 */

export const OAUTH_AUTHORIZE_PATH = "/oauth/authorize";
export const OAUTH_TOKEN_PATH = "/oauth/token";
export const OAUTH_REGISTER_PATH = "/oauth/register";
export const PROTECTED_RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource";
export const AUTHORIZATION_SERVER_METADATA_PATH = "/.well-known/oauth-authorization-server";

const MCP_PATH = "/mcp";
const CODE_TTL_MS = 10 * 60 * 1000;
const CODE_BYTES = 32;
const API_TOKEN_BYTES = 32;
const API_TOKEN_PREFIX = "eev";
const MAX_CLIENTS = 1000;
// Gemini registers six callbacks in a single request.
const MAX_REDIRECT_URIS = 10;
const MAX_CLIENT_NAME_LENGTH = 80;

/** Redirect URIs every client may use without extra configuration. */
export const DEFAULT_ALLOWED_REDIRECT_URIS = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
] as const;

/**
 * Gemini custom apps call back through Google's OAuth relay. One registration
 * lists /r/ and /a/ on the production, sandbox and test hosts:
 * https://developers.google.com/connected-apps/mcp/oauth
 *
 * The relay also forwards /r/<project-id> to any Google Cloud project, so only
 * Gemini's own `user_bound_custom-mcp-` form is allowed. The raw string is
 * matched, which leaves no room for ports, userinfo, queries or dot segments.
 */
const GEMINI_RELAY_REDIRECT_PATTERN =
  /^https:\/\/oauth-redirect(?:-sandbox|-test)?\.googleusercontent\.com\/[ra]\/user_bound_custom-mcp-[A-Za-z0-9_-]{1,256}$/;

export const isGeminiRelayRedirect = (value: string) => GEMINI_RELAY_REDIRECT_PATTERN.test(value);

/** Every client is public: it proves itself with PKCE, never with a secret. */
const REPLACEABLE_AUTH_METHODS = ["none", "client_secret_post", "client_secret_basic"];

export const READ_ONLY_SCOPES = ALL_TOKEN_SCOPES.filter((scope) => scope.startsWith("read:")) as TokenScope[];

type LoginCheck =
  | { status: "ok"; userId: string; username: string }
  | { status: "invalid" }
  | { status: "mfa_required" }
  | { status: "rate_limited"; retryAfterSeconds: number };

export type OAuthRouteDependencies = {
  sha256: (value: string) => Promise<string>;
  /** Returns the signed-in EdgeEver user from the session cookie, if any. */
  authenticateSession: (context: AppContext) => Promise<AuthContext | null>;
  /**
   * Checks a username and password with the same rate limits as /api/v1/auth/login.
   * Accounts with two-factor sign-in return mfa_required: they approve through a
   * signed-in session instead, so a password alone never bypasses the second factor.
   */
  checkLogin: (context: AppContext, username: string, password: string) => Promise<LoginCheck>;
  /** Returns the workspace a password-approved user acts in. */
  resolveWorkspace: (context: AppContext, userId: string, username: string) => Promise<string>;
};

type ClientRow = {
  id: string;
  client_name: string;
  redirect_uris_json: string;
};

type CodeRow = {
  code_hash: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  scopes_json: string;
  user_id: string;
  workspace_id: string;
  expires_at: string;
  used_at: string | null;
};

type AuthorizeParams = {
  responseType: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  state: string;
  scope: string;
  resource: string;
};

const issuerFor = (context: AppContext) => new URL(context.req.url).origin;
const resourceFor = (context: AppContext) => `${issuerFor(context)}${MCP_PATH}`;

export const protectedResourceMetadataUrl = (requestUrl: string) =>
  `${new URL(requestUrl).origin}${PROTECTED_RESOURCE_METADATA_PATH}${MCP_PATH}`;

const isLoopbackRedirect = (value: string) => {
  try {
    const url = new URL(value);
    return url.protocol === "http:"
      && (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]")
      && !url.username
      && !url.password
      && !url.hash;
  } catch {
    return false;
  }
};

export const isAllowedRedirectUri = (value: string, extraAllowed: string | undefined) => {
  if (typeof value !== "string" || value.length > 2048) return false;
  if ((DEFAULT_ALLOWED_REDIRECT_URIS as readonly string[]).includes(value)) return true;
  if (isLoopbackRedirect(value) || isGeminiRelayRedirect(value)) return true;
  const extra = (extraAllowed ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return extra.includes(value);
};

const base64UrlFromBytes = (bytes: Uint8Array) => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export const pkceS256 = async (verifier: string) => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64UrlFromBytes(new Uint8Array(digest));
};

const PKCE_VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/;
const PKCE_CHALLENGE_PATTERN = /^[A-Za-z0-9\-_]{43}$/;

const escapeHtml = (value: string) => value
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;")
  .replace(/'/g, "&#39;");

// Browsers also apply CSP form-action to the redirect that follows a form post
// (Safari/WebKit does), so the consent page must allow the client's callback
// origin, or the 302 back to Claude is silently dropped.
const contentSecurityPolicy = (formActionOrigin?: string) =>
  `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${formActionOrigin ? ` ${formActionOrigin}` : ""}; frame-ancestors 'none'; base-uri 'none'`;

const securityHeaders = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "same-origin",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
};

const htmlPage = (context: AppContext, title: string, body: string, status = 200, formActionOrigin?: string) => {
  for (const [name, value] of Object.entries(securityHeaders)) context.header(name, value);
  context.header("Content-Security-Policy", contentSecurityPolicy(formActionOrigin));
  return context.html(
    `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
body{font-family:system-ui,-apple-system,"PingFang TC","Noto Sans TC",sans-serif;max-width:420px;margin:48px auto;padding:0 20px;color:#1f2328}
h1{font-size:20px}p{line-height:1.5}.muted{color:#656d76;font-size:14px}
label{display:block;margin:12px 0 4px}input[type=text],input[type=password]{width:100%;padding:8px;box-sizing:border-box;font-size:16px}
.choice{display:flex;gap:8px;align-items:center;margin:6px 0}.choice label{margin:0}
.actions{display:flex;gap:12px;margin-top:20px}button{padding:10px 16px;font-size:16px;border-radius:6px;border:1px solid #d0d7de;background:#f6f8fa;cursor:pointer}
button.primary{background:#1f6feb;color:#fff;border-color:#1f6feb}.error{color:#cf222e}
code{background:#f6f8fa;padding:1px 4px;border-radius:4px}
</style></head><body>${body}</body></html>`,
    status as 200,
  );
};

const errorPage = (context: AppContext, message: string, status = 400) =>
  htmlPage(context, "EdgeEver", `<h1>無法授權</h1><p class="error">${escapeHtml(message)}</p>`, status);

const oauthJsonError = (context: AppContext, error: string, description: string, status = 400) => {
  context.header("Cache-Control", "no-store");
  return context.json({ error, error_description: description }, status as 400);
};

const redirectWith = (redirectUri: string, params: Record<string, string>) => {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value) url.searchParams.set(key, value);
  }
  return url.toString();
};

/** Reads client_id from an HTTP Basic header, for clients that send it there. */
const basicAuthClientId = (context: AppContext) => {
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(context.req.header("Authorization") ?? "");
  if (!match) return "";
  try {
    return decodeURIComponent(atob(match[1]).split(":")[0] ?? "");
  } catch {
    return "";
  }
};

const readAuthorizeParams = (source: Record<string, string | undefined>): AuthorizeParams => ({
  responseType: source.response_type ?? "",
  clientId: source.client_id ?? "",
  redirectUri: source.redirect_uri ?? "",
  codeChallenge: source.code_challenge ?? "",
  codeChallengeMethod: source.code_challenge_method ?? "",
  state: source.state ?? "",
  scope: source.scope ?? "",
  resource: source.resource ?? "",
});

const getClient = (context: AppContext, clientId: string) =>
  context.env.storage.db.prepare(
    `SELECT id, client_name, redirect_uris_json FROM oauth_clients WHERE id = ?`,
  ).bind(clientId).first<ClientRow>();

type ValidatedRequest =
  | { ok: true; client: ClientRow; params: AuthorizeParams }
  | { ok: false; response: Response };

/**
 * Validates an authorize request. Problems with the client or redirect URI are
 * shown on a page (never redirected); other problems go back to the client.
 */
const validateAuthorizeRequest = async (
  context: AppContext,
  params: AuthorizeParams,
): Promise<ValidatedRequest> => {
  if (!params.clientId) return { ok: false, response: await errorPage(context, "缺少 client_id。") };
  const client = await getClient(context, params.clientId);
  if (!client) return { ok: false, response: await errorPage(context, "這個應用程式沒有註冊。請在 Claude 重新加入連接器。") };

  const registered = parseJsonArray(client.redirect_uris_json);
  if (!params.redirectUri || !registered.includes(params.redirectUri)) {
    return { ok: false, response: await errorPage(context, "redirect_uri 和註冊時不同。") };
  }

  const fail = (error: string, description: string) => ({
    ok: false as const,
    response: context.redirect(redirectWith(params.redirectUri, {
      error,
      error_description: description,
      state: params.state,
      iss: issuerFor(context),
    }), 302),
  });

  if (params.responseType !== "code") return fail("unsupported_response_type", "Only response_type=code is supported.");
  if (params.codeChallengeMethod !== "S256" || !PKCE_CHALLENGE_PATTERN.test(params.codeChallenge)) {
    return fail("invalid_request", "PKCE with code_challenge_method=S256 is required.");
  }
  if (params.resource && params.resource !== resourceFor(context)) {
    return fail("invalid_target", `resource must be ${resourceFor(context)}.`);
  }

  return { ok: true, client, params };
};

const hiddenFields = (params: AuthorizeParams) => ([
  ["response_type", params.responseType],
  ["client_id", params.clientId],
  ["redirect_uri", params.redirectUri],
  ["code_challenge", params.codeChallenge],
  ["code_challenge_method", params.codeChallengeMethod],
  ["state", params.state],
  ["scope", params.scope],
  ["resource", params.resource],
] as const)
  .map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`)
  .join("");

const consentPage = (
  context: AppContext,
  client: ClientRow,
  params: AuthorizeParams,
  signedInAs: string | null,
  errorMessage?: string,
  status = 200,
) => {
  const redirectHost = new URL(params.redirectUri).host;
  const identity = signedInAs
    ? `<p>你已用 <strong>${escapeHtml(signedInAs)}</strong> 登入 EdgeEver。</p>`
    : `<p class="muted">請輸入你的 EdgeEver 帳號和密碼來確認是你本人。</p>
<label for="username">帳號</label><input id="username" name="username" type="text" autocomplete="username" required>
<label for="password">密碼</label><input id="password" name="password" type="password" autocomplete="current-password" required>`;

  return htmlPage(context, "授權 EdgeEver", `
<h1>讓「${escapeHtml(client.client_name)}」使用你的 EdgeEver？</h1>
<p>核准後，它會透過 MCP 讀取或修改你工作區裡的筆記（看你下面選的權限）。授權完成後會回到 <code>${escapeHtml(redirectHost)}</code>。</p>
<p class="muted">之後可以在 EdgeEver 的 API token 清單撤銷這個授權。</p>
${errorMessage ? `<p class="error">${escapeHtml(errorMessage)}</p>` : ""}
<form method="post" action="${OAUTH_AUTHORIZE_PATH}">
${hiddenFields(params)}
${identity}
<p><strong>權限</strong></p>
<div class="choice"><input type="radio" id="access_full" name="access" value="full" checked><label for="access_full">讀取和寫入（新增、修改筆記）</label></div>
<div class="choice"><input type="radio" id="access_read" name="access" value="read"><label for="access_read">只能讀取</label></div>
<div class="actions">
<button class="primary" type="submit" name="decision" value="approve">核准</button>
<button type="submit" name="decision" value="deny" formnovalidate>拒絕</button>
</div>
</form>`, status, new URL(params.redirectUri).origin);
};

const formValues = async (context: AppContext) => {
  const body = await context.req.parseBody();
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(body)) {
    if (typeof value === "string") values[key] = value;
  }
  return values;
};

// Browsers send `Origin: null` on a form post from a page whose Referrer-Policy is
// `no-referrer` (Safari and the iOS in-app browser do this). In that case trust
// Sec-Fetch-Site, which pages cannot set: only `same-origin` passes.
const isSameOriginPost = (context: AppContext) => {
  const origin = context.req.header("Origin");
  const fetchSite = context.req.header("Sec-Fetch-Site");
  if (fetchSite && fetchSite !== "same-origin") return false;
  if (!origin) return true;
  if (origin === "null") return fetchSite === "same-origin";
  try {
    return new URL(origin).origin === issuerFor(context);
  } catch {
    return false;
  }
};

export const registerOAuthRoutes = (app: Hono<AppEnv>, dependencies: OAuthRouteDependencies) => {
  const protectedResourceMetadata = (context: AppContext) => {
    context.header("Cache-Control", "public, max-age=3600");
    return context.json({
      resource: resourceFor(context),
      authorization_servers: [issuerFor(context)],
      scopes_supported: [...ALL_TOKEN_SCOPES],
      bearer_methods_supported: ["header"],
      resource_name: "EdgeEver",
    });
  };
  app.get(PROTECTED_RESOURCE_METADATA_PATH, protectedResourceMetadata);
  app.get(`${PROTECTED_RESOURCE_METADATA_PATH}${MCP_PATH}`, protectedResourceMetadata);

  const authorizationServerMetadata = (context: AppContext) => {
    const issuer = issuerFor(context);
    context.header("Cache-Control", "public, max-age=3600");
    return context.json({
      issuer,
      authorization_endpoint: `${issuer}${OAUTH_AUTHORIZE_PATH}`,
      token_endpoint: `${issuer}${OAUTH_TOKEN_PATH}`,
      registration_endpoint: `${issuer}${OAUTH_REGISTER_PATH}`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [...ALL_TOKEN_SCOPES],
      authorization_response_iss_parameter_supported: true,
    });
  };
  app.get(AUTHORIZATION_SERVER_METADATA_PATH, authorizationServerMetadata);
  app.get(`${AUTHORIZATION_SERVER_METADATA_PATH}${MCP_PATH}`, authorizationServerMetadata);

  app.post(OAUTH_REGISTER_PATH, async (context) => {
    let body: Record<string, unknown>;
    try {
      body = await context.req.json();
    } catch {
      return oauthJsonError(context, "invalid_client_metadata", "Body must be JSON.");
    }

    const redirectUris = body.redirect_uris;
    if (
      !Array.isArray(redirectUris)
      || redirectUris.length === 0
      || redirectUris.length > MAX_REDIRECT_URIS
      || redirectUris.some((uri) => typeof uri !== "string")
    ) {
      return oauthJsonError(context, "invalid_redirect_uri", `redirect_uris must list 1 to ${MAX_REDIRECT_URIS} URIs.`);
    }
    const rejected = (redirectUris as string[]).filter(
      (uri) => !isAllowedRedirectUri(uri, context.env.EDGE_EVER_OAUTH_REDIRECT_URIS),
    );
    if (rejected.length > 0) {
      return oauthJsonError(
        context,
        "invalid_redirect_uri",
        `Redirect URI not allowed: ${rejected.join(", ")}. Add it to EDGE_EVER_OAUTH_REDIRECT_URIS to allow it.`,
      );
    }

    // Gemini asks for client_secret_post. RFC 7591 section 3.2.1 lets the server
    // replace requested metadata, so the response below registers it as a public
    // client and issues no secret. PKCE (S256) stays mandatory for everyone.
    const authMethod = body.token_endpoint_auth_method;
    if (authMethod !== undefined && !REPLACEABLE_AUTH_METHODS.includes(authMethod as string)) {
      return oauthJsonError(context, "invalid_client_metadata", "Only public clients (token_endpoint_auth_method=none) are supported.");
    }

    const db = context.env.storage.db;
    const rawName = typeof body.client_name === "string" ? body.client_name.trim() : "";
    const fallbackName = (redirectUris as string[]).every(isGeminiRelayRedirect) ? "Gemini" : "MCP client";
    const clientName = (rawName || fallbackName).slice(0, MAX_CLIENT_NAME_LENGTH);
    const redirectUrisJson = JSON.stringify(redirectUris);

    // Some clients register again on every retry. Public clients hold no secret,
    // so an identical registration gets the client_id it already has, and the cap
    // counts distinct clients. Otherwise one looping client locks out all others.
    const existing = await db.prepare(
      `SELECT id, created_at FROM oauth_clients
       WHERE client_name = ? AND redirect_uris_json = ?
       ORDER BY created_at DESC LIMIT 1`,
    ).bind(clientName, redirectUrisJson).first<{ id: string; created_at: string }>();

    let clientId: string;
    let issuedAt: string;
    if (existing) {
      clientId = existing.id;
      issuedAt = existing.created_at;
    } else {
      const count = await db.prepare(
        `SELECT COUNT(*) AS total FROM (SELECT DISTINCT client_name, redirect_uris_json FROM oauth_clients)`,
      ).first<{ total: number }>();
      if ((count?.total ?? 0) >= MAX_CLIENTS) {
        return oauthJsonError(context, "invalid_client_metadata", "Too many registered clients.", 429);
      }
      clientId = createId("oac");
      issuedAt = isoNow();
      await db.prepare(
        `INSERT INTO oauth_clients (id, client_name, redirect_uris_json, created_at) VALUES (?, ?, ?, ?)`,
      ).bind(clientId, clientName, redirectUrisJson, issuedAt).run();
    }

    context.header("Cache-Control", "no-store");
    return context.json({
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.parse(issuedAt) / 1000),
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }, 201);
  });

  app.get(OAUTH_AUTHORIZE_PATH, async (context) => {
    const validated = await validateAuthorizeRequest(context, readAuthorizeParams(context.req.query()));
    if (!validated.ok) return validated.response;
    const session = await dependencies.authenticateSession(context);
    return consentPage(context, validated.client, validated.params, session?.username ?? null);
  });

  app.post(OAUTH_AUTHORIZE_PATH, async (context) => {
    if (!isSameOriginPost(context)) return errorPage(context, "請從 EdgeEver 的授權頁送出。", 403);

    const values = await formValues(context);
    const validated = await validateAuthorizeRequest(context, readAuthorizeParams(values));
    if (!validated.ok) return validated.response;
    const { client, params } = validated;
    const issuer = issuerFor(context);

    if (values.decision !== "approve") {
      return context.redirect(redirectWith(params.redirectUri, {
        error: "access_denied",
        state: params.state,
        iss: issuer,
      }), 302);
    }

    let userId: string;
    let workspaceId: string;
    const session = await dependencies.authenticateSession(context);
    if (session?.kind === "user" && session.actorId && session.workspaceId) {
      userId = session.actorId;
      workspaceId = session.workspaceId;
    } else {
      const username = values.username?.trim() ?? "";
      const password = values.password ?? "";
      if (!username || !password) {
        return consentPage(context, client, params, null, "請輸入帳號和密碼。", 400);
      }
      const login = await dependencies.checkLogin(context, username, password);
      if (login.status === "rate_limited") {
        context.header("Retry-After", String(login.retryAfterSeconds));
        return consentPage(context, client, params, null, "嘗試次數太多，請稍後再試。", 429);
      }
      if (login.status === "mfa_required") {
        return consentPage(context, client, params, null, "這個帳號開了兩步驟驗證。請先在這個瀏覽器登入 EdgeEver，再重新整理這頁核准。", 401);
      }
      if (login.status !== "ok") {
        return consentPage(context, client, params, null, "帳號或密碼不正確。", 401);
      }
      userId = login.userId;
      workspaceId = await dependencies.resolveWorkspace(context, login.userId, login.username);
    }

    const scopes = values.access === "read" ? READ_ONLY_SCOPES : [...ALL_TOKEN_SCOPES];
    const code = randomToken(CODE_BYTES);
    const now = new Date();
    const db = context.env.storage.db;
    await db.batch([
      db.prepare(`DELETE FROM oauth_authorization_codes WHERE expires_at < ?`).bind(now.toISOString()),
      db.prepare(
        `INSERT INTO oauth_authorization_codes (
          code_hash, client_id, redirect_uri, code_challenge, scopes_json, user_id, workspace_id, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        await dependencies.sha256(code),
        client.id,
        params.redirectUri,
        params.codeChallenge,
        JSON.stringify(scopes),
        userId,
        workspaceId,
        new Date(now.getTime() + CODE_TTL_MS).toISOString(),
        now.toISOString(),
      ),
    ]);

    const callback = redirectWith(params.redirectUri, { code, state: params.state, iss: issuer });
    // Codync's HTTPS callback redirects again to its app scheme, and Google's
    // relay redirects again to Gemini. Browsers apply form-action to that whole
    // chain, so end the form POST here and let the user open it as a new
    // navigation, without relaxing form-action. Registration and exact redirect
    // validation still apply.
    const returnApp = params.redirectUri === "https://api.codync.dev/v1/oauth/callback"
      ? "Codync"
      : isGeminiRelayRedirect(params.redirectUri) ? "Gemini" : null;
    if (returnApp) {
      const openHint = returnApp === "Codync" ? "若瀏覽器詢問是否開啟 Codync，請選擇「開啟」。" : "";
      return htmlPage(context, `回到 ${returnApp}`, `
<h1>EdgeEver 已核准授權</h1>
<p>請按下方按鈕完成連線。${openHint}</p>
<p><a href="${escapeHtml(callback)}" rel="noreferrer" style="display:inline-block;padding:12px 20px;border-radius:8px;background:#07130b;color:#fff;text-decoration:none;font-weight:600">回到 ${returnApp}</a></p>`);
    }
    return context.redirect(callback, 302);
  });

  app.post(OAUTH_TOKEN_PATH, async (context) => {
    const contentType = context.req.header("Content-Type")?.toLowerCase() ?? "";
    let values: Record<string, string> = {};
    if (contentType.startsWith("application/json")) {
      try {
        const json = await context.req.json<Record<string, unknown>>();
        for (const [key, value] of Object.entries(json)) {
          if (typeof value === "string") values[key] = value;
        }
      } catch {
        return oauthJsonError(context, "invalid_request", "Body could not be parsed.");
      }
    } else {
      values = await formValues(context);
    }

    if (values.grant_type !== "authorization_code") {
      return oauthJsonError(context, "unsupported_grant_type", "Only grant_type=authorization_code is supported.");
    }
    const code = values.code ?? "";
    const verifier = values.code_verifier ?? "";
    const clientId = values.client_id || basicAuthClientId(context);
    if (!code || !values.redirect_uri || !clientId) {
      return oauthJsonError(context, "invalid_request", "code, redirect_uri and client_id are required.");
    }
    if (!PKCE_VERIFIER_PATTERN.test(verifier)) {
      return oauthJsonError(context, "invalid_grant", "A valid code_verifier is required.");
    }
    if (values.resource && values.resource !== resourceFor(context)) {
      return oauthJsonError(context, "invalid_target", `resource must be ${resourceFor(context)}.`);
    }

    const db = context.env.storage.db;
    const codeHash = await dependencies.sha256(code);
    const row = await db.prepare(
      `SELECT code_hash, client_id, redirect_uri, code_challenge, scopes_json, user_id, workspace_id, expires_at, used_at
       FROM oauth_authorization_codes WHERE code_hash = ?`,
    ).bind(codeHash).first<CodeRow>();

    if (
      !row
      || row.used_at
      || Date.parse(row.expires_at) <= Date.now()
      || row.client_id !== clientId
      || row.redirect_uri !== values.redirect_uri
      || (await pkceS256(verifier)) !== row.code_challenge
    ) {
      return oauthJsonError(context, "invalid_grant", "The authorization code is invalid, expired or already used.");
    }

    // Single use: only the request that flips used_at may mint a token.
    const claimed = await db.prepare(
      `UPDATE oauth_authorization_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL`,
    ).bind(isoNow(), codeHash).run();
    if (Number(claimed.meta?.changes ?? 0) !== 1) {
      return oauthJsonError(context, "invalid_grant", "The authorization code was already used.");
    }

    const client = await getClient(context, row.client_id);
    const scopes = parseJsonArray(row.scopes_json);
    const tokenId = createId("tok");
    const accessToken = `${API_TOKEN_PREFIX}_${randomToken(API_TOKEN_BYTES)}`;
    const now = isoNow();
    const tokenName = `${client?.client_name ?? "MCP client"} (OAuth)`.slice(0, 80);
    await db.batch([
      // token_value stays NULL so the secret is never shown again in the token list.
      db.prepare(
        `INSERT INTO api_tokens (id, workspace_id, name, token_hash, token_value, scopes_json, expires_at, created_at)
         VALUES (?, ?, ?, ?, NULL, ?, NULL, ?)`,
      ).bind(tokenId, row.workspace_id, tokenName, await dependencies.sha256(accessToken), JSON.stringify(scopes), now),
      auditStatement(db, "user", row.user_id, "oauth.token_issued", "api_token", tokenId, {
        clientId: row.client_id,
        clientName: client?.client_name ?? null,
        scopes,
      }),
    ]);

    context.header("Cache-Control", "no-store");
    context.header("Pragma", "no-cache");
    return context.json({
      access_token: accessToken,
      token_type: "Bearer",
      scope: scopes.join(" "),
    });
  });
};
