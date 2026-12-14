import type { Hono } from "hono";
import type { AppContext, AppEnv } from "./api-context";
import { isDemoModeEnabled } from "./demo-mode";
import { badRequest, conflict, forbidden, notFound } from "./http-errors";
import {
  CANARY_PATH, canaryReceipt, createCanary, decideCanary, interactiveCanaryOwner, isCanaryId,
  isSameOriginForm, parseCanaryChoice, approvalCanaryEnabled, readCanary,
} from "./approval-canary";

const htmlEscape = (value: string) => value.replace(/[&<>"']/g, (symbol) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[symbol] ?? symbol);

const page = (inner: string) => `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>私人核准測試</title>
<style>
:root{color-scheme:light;--ink:#182d29;--muted:#53635d;--paper:#f3f5f0;--line:#dbe4d9;--accent:#174d42}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.65 system-ui,sans-serif}
main{max-width:640px;margin:clamp(1rem,9vh,6rem) auto;padding:clamp(1.1rem,5vw,2.7rem);background:white;border:1px solid var(--line);border-radius:20px}
h1{font-size:clamp(1.6rem,5vw,2.2rem);line-height:1.2;margin:.65em 0}p{color:var(--muted)}
.test{display:inline-block;font-weight:700;background:#e1eee5;border-radius:999px;padding:.25rem .7rem;color:#1a493b}
dl{padding:1rem;background:#f4f7f2;border-radius:12px;margin:1.25rem 0}dt{font-size:.85rem;color:var(--muted)}dd{margin:0 0 .5em;overflow-wrap:anywhere}
button{border:1px solid var(--accent);font:inherit;font-weight:700;padding:.6rem 1.1rem;border-radius:10px;margin:.25rem;text-align:center;cursor:pointer;background:white;color:var(--accent)}
button.primary{background:var(--accent);color:white}button:focus-visible{outline:3px solid #268775;outline-offset:3px}
</style></head><body><main><span class="test">隔離測試 · 不影響正式單</span>${inner}</main></body></html>`;

export function registerApprovalCanaryRoutes(app: Hono<AppEnv>) {
  const access = (c: AppContext) => {
    c.header("Cache-Control", "no-store");
    c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    // Preserve the Origin on same-origin form navigation, while never leaking the test URL off-site.
    c.header("Referrer-Policy", "same-origin");
    c.header("X-Content-Type-Options", "nosniff");
    if (isDemoModeEnabled(c.env.EDGE_EVER_DEMO_MODE) || !approvalCanaryEnabled(c.env.EDGE_EVER_APPROVAL_CANARY_ORIGIN, c.req.url)) {
      return { ok: false, failure: notFound(c, "Approval canary is not available.") } as const;
    }
    const owner = interactiveCanaryOwner(c.get("auth"), c.req.raw);
    return owner ? { ok: true, owner } as const
      : { ok: false, failure: forbidden(c, "A signed-in owner browser is required.") } as const;
  };

  app.get(CANARY_PATH, (c) => {
    const gate = access(c);
    if (!gate.ok) return gate.failure;
    return c.html(page(`<h1>開啟私人測試單</h1><p>這只驗證本人登入與核准紀錄。測試單不會喚醒 Agent、改任務或改動 Buzz。</p>
<form method="post" action="${CANARY_PATH}"><button class="primary" type="submit">建立或開啟本輪測試單</button></form>`));
  });

  app.post(CANARY_PATH, async (c) => {
    const gate = access(c);
    if (!gate.ok) return gate.failure;
    if (!isSameOriginForm(c.req.raw)) return forbidden(c, "Only a same-origin browser form can create a test.");
    const id = await createCanary(c.env.storage.db, gate.owner, Date.now());
    if (!id) return conflict(c, "canary_unavailable", "No test request could be created or read.");
    return c.redirect(`${CANARY_PATH}/${id}`, 303);
  });

  app.get(`${CANARY_PATH}/:id`, async (c) => {
    const gate = access(c);
    if (!gate.ok) return gate.failure;
    const id = c.req.param("id") ?? "";
    if (!isCanaryId(id)) return notFound(c, "Test request not found.");
    const item = await readCanary(c.env.storage.db, gate.owner, id);
    if (!item) return notFound(c, "Test request not found.");
    const expired = Date.now() >= item.expires_at;
    const applied = item.decision === "approve" ? "已核准（僅測試）" : "已拒絕（僅測試）";
    const response = item.decision
      ? `<p role="status">${applied} · 版本 ${item.decided_version} · <time datetime="${new Date(item.decided_at!).toISOString()}">${new Date(item.decided_at!).toISOString()}</time></p>`
      : expired ? '<p role="status">測試單已逾期，未登記決定。</p>'
      : `<form method="post" action="${CANARY_PATH}/${id}"><input type="hidden" name="version" value="${item.request_version}">
<button class="primary" name="decision" value="approve" type="submit">核准測試</button>
<button name="decision" value="deny" type="submit">拒絕測試</button></form>`;
    return c.html(page(`<h1>${htmlEscape(item.subject)}</h1><p>${htmlEscape(item.action_summary)}</p>
<dl><dt>測試單號</dt><dd>${htmlEscape(id)}</dd><dt>版本</dt><dd>${item.request_version}</dd></dl>${response}`));
  });

  app.get(`${CANARY_PATH}/:id/receipt`, async (c) => {
    const gate = access(c);
    if (!gate.ok) return gate.failure;
    const id = c.req.param("id") ?? "";
    if (!isCanaryId(id)) return notFound(c, "Test request not found.");
    const row = await readCanary(c.env.storage.db, gate.owner, id);
    if (!row) return notFound(c, "Test request not found.");
    const receipt = canaryReceipt(row);
    return receipt ? c.json(receipt) : conflict(c, "canary_no_decision", "No test decision is recorded.");
  });

  app.post(`${CANARY_PATH}/:id`, async (c) => {
    const gate = access(c);
    if (!gate.ok) return gate.failure;
    if (!isSameOriginForm(c.req.raw)) return forbidden(c, "Only a same-origin browser form can record a decision.");
    const id = c.req.param("id") ?? "";
    if (!isCanaryId(id) || !await readCanary(c.env.storage.db, gate.owner, id)) {
      return notFound(c, "Test request not found.");
    }
    const choice = parseCanaryChoice(await c.req.text());
    if (!choice) return badRequest(c, "An exact test version and decision are required.");
    const updated = await decideCanary(c.env.storage.db, gate.owner, id, choice.version, choice.decision, Date.now());
    if (!updated) return conflict(c, "test_decision_conflict", "The test is expired, already decided, or no longer at that version.");
    return c.redirect(`${CANARY_PATH}/${id}`, 303);
  });
}
