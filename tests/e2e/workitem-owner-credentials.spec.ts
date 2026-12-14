import { expect, test, type Page } from "@playwright/test";

const tokenFixture = "SYNTHETIC-LOCAL-TEST-NOT-A-CREDENTIAL";
test.use({ trace: "off", screenshot: "off", video: "off" });
test.beforeEach(async ({ page, baseURL }) => {
  const origin = new URL(baseURL ?? "http://127.0.0.1:5173").origin;
  // This fixture never calls a real API or leaves the local app origin.
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith("/api/")) return route.fulfill({ status: 404, json: {} });
    return route.continue();
  });
});

const openMcp = async (page: Page, role: "owner" | "member", demoMode = false) => {
  // Keep this settings contract independent of public plugin services.
  await page.route("**/api/v1/plugins/**", (route) => route.abort());
  await page.route("**/api/v1/auth/session", (route) => route.fulfill({
    json: {
      authRequired: true,
      authenticated: true,
      demoMode,
      user: { id: "synthetic-browser-user", username: "fixture", displayName: "Fixture", role },
    },
  }));
  await page.goto("/");
  await page.getByRole("button", { name: "个人中心", exact: true }).click();
  await page.getByRole("button", { name: "API / MCP", exact: true }).click();
  await expect(page.getByRole("heading", { name: "API Token 与 MCP 配置", exact: true })).toBeVisible();
};

test("owner issues one scope at a time, then can find the ID but cannot recover the value", async ({ page }) => {
  const records: Record<string, unknown>[] = [];
  const issuedScopes: string[][] = [];
  await page.route("**/api/v1/api-tokens", async (route) => {
    if (route.request().method() !== "POST") {
      await route.fulfill({ json: { apiTokens: records, availableScopes: ["read:memos", "write:memos"] } });
      return;
    }
    const payload = route.request().postDataJSON();
    issuedScopes.push(payload.scopes);
    expect(payload.notebookAccess).toEqual([]);
    expect(Object.keys(payload).sort()).toEqual(["expiresAt", "name", "notebookAccess", "scopes"]);
    const ttl = Date.parse(payload.expiresAt) - Date.now();
    expect(ttl).toBeLessThanOrEqual(30 * 60_000 + 1_000);
    expect(ttl).toBeGreaterThan(29 * 60_000);
    const row = { id: `synthetic-id-${records.length + 1}`, name: payload.name, scopes: payload.scopes,
      expiresAt: payload.expiresAt, token: null, isRevoked: false,
      notebookAccess: [], notebookAccessLevel: "read", lastUsedAt: null, createdAt: new Date().toISOString() };
    records.push(row);
    await route.fulfill({ status: 201, headers: { "Cache-Control": "no-store" }, json: { apiToken: row, token: tokenFixture } });
  });

  await page.route("**/api/v1/api-tokens/synthetic-id-1", async (route) => {
    expect(route.request().method()).toBe("DELETE");
    records.shift();
    await route.fulfill({ json: { ok: true } });
  });
  await openMcp(page, "owner");
  await expect(page.getByRole("heading", { name: "WorkItem 短效凭证" })).toBeVisible();
  const dialog = page.getByRole("dialog", { name: "签发 WorkItem 凭证" });
  for (const [i, option] of [/Hermes.*请求与领取/, /Codync.*仅读取状态/, /Hermes.*已登记的原生核准回执/].entries()) {
    await page.getByRole("button", { name: "新增短效凭证" }).click();
    const issue = dialog.getByRole("button", { name: "签发凭证", exact: true });
    await expect(issue).toBeDisabled();
    await dialog.getByLabel("标签（测试或工作项名称）").fill(`Local fixture ${i}`);
    await dialog.getByRole("radio", { name: option }).check();
    await issue.click();
    await expect(dialog.getByText(`synthetic-id-${i + 1}`, { exact: true })).toBeVisible();
    await expect(dialog.getByText(tokenFixture, { exact: true })).toHaveCount(0);
    await dialog.getByRole("button", { name: "显示凭证", exact: true }).click();
    await expect(dialog.getByText(tokenFixture, { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "关闭", exact: true }).last().click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText(tokenFixture, { exact: true })).toHaveCount(0);
    await expect(page.getByText(`synthetic-id-${i + 1}`, { exact: true })).toBeVisible();
  }
  expect(issuedScopes).toEqual([["workitem:pilot"], ["workitem:status"], ["workitem:hermes-native"]]);
  const credentialInStorage = await page.evaluate((marker) =>
    Object.values(localStorage).some((value) => value.includes(marker))
    || Object.values(sessionStorage).some((value) => value.includes(marker)), tokenFixture);
  expect(credentialInStorage).toBe(false);
  await page.getByRole("listitem").filter({ hasText: "synthetic-id-1" }).getByRole("button", { name: "撤销", exact: true }).click();
  await page.getByRole("dialog", { name: "撤销「Local fixture 0」？" }).getByRole("button", { name: "撤销", exact: true }).click();
  await expect(page.getByText("synthetic-id-1", { exact: true })).toHaveCount(0);
  await expect(page.getByText("synthetic-id-2", { exact: true })).toBeVisible();
});

test("does not retry an issuance when the response is lost", async ({ page }) => {
  let attempts = 0;
  await page.route("**/api/v1/api-tokens", async (route) => {
    if (route.request().method() === "POST") {
      attempts++;
      await route.abort();
      return;
    }
    await route.fulfill({ json: { apiTokens: [], availableScopes: ["read:memos"] } });
  });
  await openMcp(page, "owner");
  await page.getByRole("button", { name: "新增短效凭证" }).click();
  const dialog = page.getByRole("dialog", { name: "签发 WorkItem 凭证" });
  await dialog.getByLabel("标签（测试或工作项名称）").fill("Lost response fixture");
  await dialog.getByRole("radio", { name: /Codync.*仅读取状态/ }).check();
  await dialog.getByRole("button", { name: "签发凭证", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("无法确认签发结果");
  await expect(dialog.getByRole("button", { name: "签发凭证", exact: true })).toHaveCount(0);
  expect(attempts).toBe(1);
});

for (const [role, demo] of [["member", false], ["owner", true]] as const) {
  test(`no WorkItem issuance entry for ${role}, demo=${demo}`, async ({ page }) => {
    await page.route("**/api/v1/api-tokens", (route) => route.fulfill({ json: { apiTokens: [], availableScopes: [] } }));
    await openMcp(page, role, demo);
    await expect(page.getByRole("button", { name: "新增短效凭证" })).toHaveCount(0);
  });
}
