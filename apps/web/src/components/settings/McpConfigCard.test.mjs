import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { ApiRequestError } from "@edgeever/client";
import { enUS } from "@/i18n/resources/en-US";
import { zhCN } from "@/i18n/resources/zh-CN";
import { api } from "@/lib/api";
import { formatMcpActionError } from "./mcp-error.ts";
import { McpConfigCard } from "./McpConfigCard.tsx";

const globals = ["window", "document", "localStorage", "location", "edgeeverDesktop", "Event", "Node", "HTMLElement", "isSecureContext", "IS_REACT_ACT_ENVIRONMENT"];
const originals = new Map(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
const originalApiMethods = {
  listApiTokens: api.listApiTokens,
  listMcpOAuthGrants: api.listMcpOAuthGrants,
  listNotebooks: api.listNotebooks,
  createApiToken: api.createApiToken,
};
let root;

afterEach(async () => {
  if (root) await act(async () => root.unmount());
  root = undefined;
  Object.assign(api, originalApiMethods);
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
  }
});

const createI18n = async (lng = "zh-CN") => {
  const i18n = createInstance();
  await i18n.init({
    lng,
    resources: {
      "zh-CN": { translation: zhCN },
      "en-US": { translation: enUS },
    },
  });
  return i18n;
};

const flushMicrotasks = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
};

const mountCard = async ({ props = {}, lng = "zh-CN", secure = false } = {}) => {
  const { window } = parseHTML("<!DOCTYPE html><html><body><div id='root'></div></body></html>");
  const storage = new Map();
  Object.defineProperty(window, "isSecureContext", { configurable: true, writable: true, value: secure });
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => { storage.set(key, String(value)); },
      removeItem: (key) => { storage.delete(key); },
      clear: () => { storage.clear(); },
    },
  });
  Object.defineProperty(window, "location", {
    configurable: true,
    writable: true,
    value: { origin: "https://app.edgeever.app", href: "https://app.edgeever.app/settings?tab=mcp" },
  });
  Object.defineProperty(window, "edgeeverDesktop", {
    configurable: true,
    writable: true,
    value: { isAvailable: false },
  });
  for (const [key, value] of [
    ["window", window],
    ["document", window.document],
    ["localStorage", window.localStorage],
    ["Event", window.Event],
    ["Node", window.Node],
    ["HTMLElement", window.HTMLElement],
    ["IS_REACT_ACT_ENVIRONMENT", true],
  ]) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }

  const i18n = await createI18n(lng);
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  const container = window.document.getElementById("root");
  root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(McpConfigCard, props),
        ),
      ),
    );
  });
  await flushMicrotasks();
  return { container, queryClient, window };
};

describe("formatMcpActionError", () => {
  test("maps cloud quota, plan, read-only, rate-limit, auth, and network errors to clear localized messages", async () => {
    const i18n = await createI18n("zh-CN");
    const t = i18n.t.bind(i18n);

    expect(
      formatMcpActionError(
        new ApiRequestError("Daily API request limit reached", 429, "api_daily_limit_exceeded"),
        t,
        "mcp.createTokenError",
      ),
    ).toEqual({
      message: zhCN.mcp.errorApiDailyLimit,
      showUpgradeLink: true,
    });

    expect(
      formatMcpActionError(
        new ApiRequestError("Daily DB write limit reached", 429, "sql_daily_write_limit_exceeded"),
        t,
        "mcp.createTokenError",
      ),
    ).toEqual({
      message: zhCN.mcp.errorSqlDailyWriteLimit,
      showUpgradeLink: true,
    });

    expect(
      formatMcpActionError(
        new ApiRequestError("DB limit reached", 507, "db_storage_quota_exceeded"),
        t,
        "mcp.createTokenError",
      ),
    ).toEqual({
      message: zhCN.mcp.errorDbQuotaExceeded,
      showUpgradeLink: true,
    });

    expect(
      formatMcpActionError(
        new ApiRequestError("Paid plan required", 403, "paid_plan_required"),
        t,
        "mcp.createTokenError",
      ),
    ).toEqual({
      message: zhCN.mcp.errorPaidPlanRequired,
      showUpgradeLink: true,
    });

    expect(
      formatMcpActionError(
        new ApiRequestError("Read only", 403, "instance_read_only"),
        t,
        "mcp.createTokenError",
      ),
    ).toEqual({
      message: zhCN.mcp.errorReadOnly,
      showUpgradeLink: true,
    });

    expect(
      formatMcpActionError(
        new ApiRequestError("Maintenance", 503, "maintenance_read_only"),
        t,
        "mcp.createTokenError",
      ),
    ).toEqual({
      message: zhCN.mcp.errorMaintenanceReadOnly,
      showUpgradeLink: false,
    });

    expect(
      formatMcpActionError(
        new ApiRequestError("Suspended", 402, "tenant_suspended"),
        t,
        "mcp.createTokenError",
      ),
    ).toEqual({
      message: zhCN.mcp.errorSuspended,
      showUpgradeLink: true,
    });

    expect(
      formatMcpActionError(
        new ApiRequestError("Too many requests", 429, "rate_limit_exceeded", undefined, undefined, 45),
        t,
        "mcp.createTokenError",
      ),
    ).toEqual({
      message: "请求过于频繁，请 45 秒后重试。",
      showUpgradeLink: false,
    });

    expect(
      formatMcpActionError(
        new ApiRequestError("Unauthorized", 401, "unauthorized"),
        t,
        "mcp.createTokenError",
      ),
    ).toEqual({
      message: zhCN.mcp.errorUnauthorized,
      showUpgradeLink: false,
    });

    expect(
      formatMcpActionError(
        new ApiRequestError("Token scope is not supported.", 400, "bad_request"),
        t,
        "mcp.createTokenError",
      ),
    ).toEqual({
      message: `${zhCN.mcp.createTokenError}（Token scope is not supported.）`,
      showUpgradeLink: false,
    });

    expect(
      formatMcpActionError(new TypeError("Failed to fetch"), t, "mcp.createTokenError"),
    ).toEqual({
      message: zhCN.mcp.errorNetwork,
      showUpgradeLink: false,
    });
  });
});

describe("McpConfigCard feedback UI", () => {
  test("displays explicit error alert and upgrade link when Free user token creation fails", async () => {
    api.listApiTokens = async () => ({ apiTokens: [], availableScopes: ["read:memos", "write:memos"] });
    api.listMcpOAuthGrants = async () => ({ grants: [] });
    api.listNotebooks = async () => ({ notebooks: [] });
    api.createApiToken = async () => {
      throw new ApiRequestError("Daily API limit reached", 429, "api_daily_limit_exceeded");
    };

    const { container } = await mountCard({
      props: {
        cloud: {
          name: "EdgeEver",
          planCode: "free",
          isTrial: false,
          billingUrl: "https://app.edgeever.app/_cloud/billing",
        },
      },
    });

    const form = container.querySelector("form");
    expect(form).toBeTruthy();
    await act(async () => {
      form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    });
    await flushMicrotasks();

    const alert = container.querySelector('[data-mcp-create-error="true"]');
    expect(alert).toBeTruthy();
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain(zhCN.mcp.errorApiDailyLimit);
    const upgradeLink = alert.querySelector("a");
    expect(upgradeLink).toBeTruthy();
    expect(upgradeLink.getAttribute("href")).toBe("/_cloud/billing");
    expect(upgradeLink.textContent).toContain(zhCN.mcp.upgradePlanCta);
  });

  test("displays explicit success status when token creation succeeds", async () => {
    api.listApiTokens = async () => ({ apiTokens: [], availableScopes: ["read:memos", "write:memos"] });
    api.listMcpOAuthGrants = async () => ({ grants: [] });
    api.listNotebooks = async () => ({ notebooks: [] });
    api.createApiToken = async (payload) => ({
      token: "eev_secret_123",
      apiToken: {
        id: "tok_1",
        name: payload.name,
        token: "eev_secret_123",
        scopes: payload.scopes,
        notebookAccess: null,
        notebookAccessLevel: "read",
        lastUsedAt: null,
        expiresAt: null,
        isRevoked: false,
        createdAt: "2027-01-01T00:00:00.000Z",
      },
    });

    const { container } = await mountCard();
    const form = container.querySelector("form");
    await act(async () => {
      form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-mcp-create-error="true"]')).toBeNull();
    const success = container.querySelector('[data-mcp-create-success="true"]');
    expect(success).toBeTruthy();
    expect(success.getAttribute("role")).toBe("status");
    expect(success.textContent).toContain("已创建");
  });

  test("displays load error alert with retry button instead of empty state when token list fails to load", async () => {
    api.listApiTokens = async () => {
      throw new ApiRequestError("Daily API limit reached", 429, "api_daily_limit_exceeded");
    };
    api.listMcpOAuthGrants = async () => ({ grants: [] });
    api.listNotebooks = async () => ({ notebooks: [] });

    const { container } = await mountCard();
    const alert = container.querySelector('[data-mcp-tokens-error="true"]');
    expect(alert).toBeTruthy();
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain(zhCN.mcp.errorApiDailyLimit);
    expect(alert.textContent).toContain(zhCN.mcp.retry);
    expect(container.textContent).not.toContain(zhCN.mcp.emptyTokens);
  });

  test("displays read-only notice and disables create button when workspace is read-only", async () => {
    api.listApiTokens = async () => ({ apiTokens: [], availableScopes: ["read:memos"] });
    api.listMcpOAuthGrants = async () => ({ grants: [] });
    api.listNotebooks = async () => ({ notebooks: [] });

    const { container } = await mountCard({
      props: {
        readOnly: true,
        cloud: {
          name: "EdgeEver",
          planCode: "free",
          isTrial: false,
          billingUrl: "https://app.edgeever.app/_cloud/billing",
        },
      },
    });

    expect(container.textContent).toContain(zhCN.mcp.readOnlyNotice);
    const submitBtn = container.querySelector('form button[type="submit"]');
    expect(submitBtn?.hasAttribute("disabled")).toBe(true);
  });
});

describe("fork MCP credential isolation", () => {
  const tokens = [
    ["ordinary", ["read:memos"]],
    ["pilot", ["workitem:pilot"]],
    ["observer", ["workitem:status"]],
    ["native", ["workitem:hermes-native"]],
    ["mixed", ["read:memos", "workitem:pilot"]],
  ].map(([id, scopes]) => ({
    id, name: `fixture-${id}`, scopes, token: null, isRevoked: false,
    notebookAccess: [], notebookAccessLevel: "read", expiresAt: null,
    lastUsedAt: null, createdAt: "2026-01-01T00:00:00.000Z",
  }));

  const mountWithCredentials = async (props, secure = true) => {
    let grantCalls = 0;
    api.listMcpOAuthGrants = async () => { grantCalls++; return { grants: [] }; };
    api.listApiTokens = async () => ({ apiTokens: tokens, availableScopes: ["read:memos"] });
    api.listNotebooks = async () => ({ notebooks: [] });
    const { container, queryClient } = await mountCard({ props, lng: "en-US", secure });
    expect(grantCalls).toBe(0);
    expect(queryClient.getQueryState(["mcp-oauth-grants"])).toBeUndefined();
    expect(container.textContent).not.toContain(enUS.mcp.oauthGrants.title);
    expect(container.textContent).toContain("fixture-ordinary");
    expect(container.textContent).not.toContain("fixture-mixed");
    expect(container.querySelectorAll(`button[aria-label="${enUS.mcp.editToken}"]`)).toHaveLength(1);
    return container;
  };

  test("settings passes the owner gate independently of cloud and workspace read-only flags", async () => {
    const source = await Bun.file(new URL("../SettingsPane.tsx", import.meta.url)).text();
    const tag = source.match(/<McpConfigCard\b[^>]*\/>/)?.[0];
    expect(tag).toContain("showWorkItemCredentials={isOwner && !demoMode}");
    expect(tag).toContain("cloud={cloud}");
    expect(tag).toContain("readOnly={authSession?.readOnly === true}");
  });

  test("default and non-owner views hide dedicated credentials even when cached", async () => {
    const container = await mountWithCredentials({});
    expect(container.querySelector("#workitem-credentials-title")).toBeNull();
    for (const token of tokens.slice(1)) expect(container.textContent).not.toContain(token.name);
  });

  test("a secure, writable owner sees only the three dedicated roles in the panel", async () => {
    const container = await mountWithCredentials({ showWorkItemCredentials: true });
    const panel = container.querySelector('section[aria-labelledby="workitem-credentials-title"]');
    expect(panel.querySelectorAll("li")).toHaveLength(3);
    expect(panel.textContent).not.toContain("fixture-ordinary");
    for (const token of tokens.slice(1, 4)) expect(panel.textContent).toContain(token.name);
    expect(panel.querySelectorAll("button:disabled")).toHaveLength(0);
    expect(container.querySelector('form button[type="submit"]').hasAttribute("disabled")).toBe(false);
  });

  test("read-only disables issuance, revocation and ordinary token mutations", async () => {
    const container = await mountWithCredentials({ showWorkItemCredentials: true, readOnly: true });
    const buttons = container.querySelectorAll('section[aria-labelledby="workitem-credentials-title"] button');
    expect(buttons).toHaveLength(4);
    for (const button of buttons) expect(button.hasAttribute("disabled")).toBe(true);
    for (const label of [enUS.mcp.editToken, enUS.mcp.rotateToken, enUS.mcp.deleteToken]) {
      expect(container.querySelector(`button[aria-label="${label}"]`)?.hasAttribute("disabled")).toBe(true);
    }
    expect(container.textContent).not.toContain(enUS.workItemCredentials.secureContext);
  });

  test("insecure context cannot issue dedicated credentials", async () => {
    const container = await mountWithCredentials({ showWorkItemCredentials: true }, false);
    expect(container.querySelector('section[aria-labelledby="workitem-credentials-title"] button').hasAttribute("disabled")).toBe(true);
    expect(container.textContent).toContain(enUS.workItemCredentials.secureContext);
  });

  test("failed token list cannot enable issuance", async () => {
    api.listApiTokens = async () => { throw new TypeError("Failed to fetch"); };
    api.listNotebooks = async () => ({ notebooks: [] });
    api.listMcpOAuthGrants = async () => ({ grants: [] });
    const { container } = await mountCard({ props: { showWorkItemCredentials: true }, secure: true });
    expect(container.querySelector('[data-mcp-tokens-error="true"]')).toBeTruthy();
    expect(container.querySelector('section[aria-labelledby="workitem-credentials-title"] button').hasAttribute("disabled")).toBe(true);
  });
});
