import assert from "node:assert/strict";
import { resolve, sep } from "node:path";
import { chromium, devices, webkit } from "@playwright/test";

// Exercise the built UI, with disposable Chrome profiles and synthetic local
// auth only. Real owner authentication and authorization are tested separately
// in apps/api/src/work-item-approval-routes.test.mjs.
const ios = process.argv.includes("--webkit-iphone");
const root = resolve(process.argv.slice(2).find((arg) => arg !== "--webkit-iphone") ?? "apps/web/dist");
const target = "/api/v1/work-item-approvals/lane";
const login = "/api/v1/auth/login";
const entry = "/?open=work-item-approval";
const apiCalls = [];
const fixtureSession = (authenticated) => ({
  authRequired: true, authenticated, demoMode: false,
  user: authenticated ? { id: "fixture-owner", username: "fixture-owner" } : null,
});
const app = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    const signedIn = request.headers.get("cookie")?.split(/;\s*/).includes("fixture_session=local") ?? false;
    if (url.pathname.startsWith("/api/")) apiCalls.push([request.method, url.pathname, signedIn]);
    if (url.pathname === "/api/v1/auth/session") return Response.json(fixtureSession(signedIn));
    if (url.pathname === login && request.method === "POST") {
      const credentials = await request.json();
      assert.equal(credentials.username, "fixture-owner");
      assert.equal(credentials.password, "fixture-only");
      return Response.json(fixtureSession(true), { headers: { "Set-Cookie": "fixture_session=local; Path=/; HttpOnly; SameSite=Lax" } });
    }
    if (url.pathname === target) return signedIn && request.method === "GET"
      ? new Response("<h1>Fixture owner approval gate</h1>", { headers: { "Content-Type": "text/html; charset=utf-8" } })
      : Response.json({ error: { code: "unauthorized" } }, { status: 401 });
    if (url.pathname.startsWith("/api/")) return Response.json({});
    const path = resolve(root, `.${decodeURIComponent(url.pathname)}`);
    if (path !== root && !path.startsWith(root + sep)) return new Response(null, { status: 404 });
    let file = Bun.file(path);
    if (path === root || !await file.exists()) file = Bun.file(resolve(root, "index.html"));
    return new Response(file, { headers: { "Cache-Control": "no-store" } });
  },
});
const origin = `http://127.0.0.1:${app.port}`;
const launch = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(
  `<a href="${origin}${entry}" target="_blank" rel="noopener">Approval</a>`,
  { headers: { "Content-Type": "text/html" } },
) });
const launchOrigin = `http://localhost:${launch.port}`;
let browser;
try {
  browser = ios ? await webkit.launch({ headless: true }) : await chromium.launch({ channel: "chrome", headless: true });
  const c = await browser.newContext({ ...(ios ? devices["iPhone 13"] : {}), locale: "en-US", serviceWorkers: "block" });
  await c.route("**/*", (route) => {
    const url = new URL(route.request().url());
    return [origin, launchOrigin].includes(url.origin) ? route.continue() : route.abort();
  });
  const source = await c.newPage();
  await source.goto(launchOrigin);
  const opened = async () => {
    const [tab] = await Promise.all([source.waitForEvent("popup"), source.getByRole("link", { name: "Approval" }).click()]);
    return tab;
  };
  const page = await opened();
  await page.locator('input[autocomplete="current-password"]').waitFor();
  assert.equal(page.url(), origin + entry);
  assert.equal(apiCalls.filter(([, url]) => url === target).length, 0);
  await page.locator('input[autocomplete="username"]').fill("fixture-owner");
  await page.locator('input[autocomplete="current-password"]').fill("fixture-only");
  await page.locator('button[type="submit"]').click();
  await page.getByRole("heading", { name: "Fixture owner approval gate" }).waitFor();
  assert.equal(page.url(), origin + target);
  const again = await opened();
  await again.getByRole("heading", { name: "Fixture owner approval gate" }).waitFor();
  assert.equal(again.url(), origin + target);
  assert.deepEqual(apiCalls.filter(([, url]) => url === target), [["GET", target, true], ["GET", target, true]]);
  assert.deepEqual(apiCalls.filter(([method]) => method !== "GET"), [["POST", login, false]]);
  const fresh = await browser.newContext();
  assert.equal((await fresh.request.get(origin + target)).status(), 401);
  await fresh.close();
  await c.close();
  console.log(`Passed (${ios ? "WebKit iPhone viewport" : "Chrome"}): external link opens usable login, sign-in resumes to the protected page, signed-in second open, no approval writes, bare API remains 401.`);
} finally {
  await browser?.close();
  launch.stop(true);
  app.stop(true);
}
