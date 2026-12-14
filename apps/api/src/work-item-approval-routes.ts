import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppContext, AppEnv } from "./api-context";
import { isDemoModeEnabled } from "./demo-mode";
import { badRequest, conflict, forbidden, notFound } from "./http-errors";
import {
  claimApproval, decideApproval, isEnrolledBrowserOwner, isEnrolledRequester, isEnrolledStatusObserver, isEnrolledTask, issueApproval,
  parseEnrollment, parseWorkItem, readApproval, validRequestId,
} from "./work-item-approval";
import { WORK_ITEM_APPROVAL_PATH, WORK_ITEM_NATIVE_LIFETIME_MS, WORK_ITEM_NATIVE_MODE } from "./work-item-status-policy";

export { WORK_ITEM_APPROVAL_PATH };
const htmlEscape = (s: string) => s.replace(/[&<>"']/g, c => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" } as const
)[c as "&" | "<" | ">" | '"' | "'"]);
const sha = /^[a-f0-9]{64}$/;
const page = (inner: string) => '<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>工作單核准</title>'
  + '<style>body{margin:0;background:#f1f4f2;color:#163a32;font:16px/1.65 system-ui}main{max-width:36rem;margin:8vh auto;background:#fff;padding:2rem;border-radius:1rem}p,dd{overflow-wrap:anywhere}dt{font-weight:650}dd{margin:0 0 1rem}button{margin:.35rem;padding:.65rem .95rem;font:inherit}label{display:block}</style></head><body><main>'
  + inner + "</main></body></html>";

const originEnabled = (s: string | undefined, href: string) => {
  if (!s) return false;
  try { const u = new URL(s); return u.protocol === "https:" && u.origin === s && new URL(href).origin === s; }
  catch { return false; }
};
const formFromSameOrigin = (r: Request) => r.headers.get("origin") === new URL(r.url).origin
  && ["same-origin",null].includes(r.headers.get("sec-fetch-site"))
  && r.headers.get("content-type")?.split(";")[0]?.trim() === "application/x-www-form-urlencoded";

type Mode = "owner" | "worker" | "status";
export function registerWorkItemApprovalRoutes(app: Hono<AppEnv>) {
  const gate = (c: AppContext, mode: Mode) => {
    c.header("Cache-Control", "no-store");
    c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    c.header("Referrer-Policy", "same-origin");
    c.header("X-Content-Type-Options", "nosniff");
    const e = parseEnrollment(c.env.EDGE_EVER_WORK_ITEM_APPROVAL_ENROLLMENT);
    if (!e || isDemoModeEnabled(c.env.EDGE_EVER_DEMO_MODE) || !originEnabled(c.env.EDGE_EVER_WORK_ITEM_APPROVAL_ORIGIN, c.req.url)) {
      return { ok:false, response:notFound(c,"Work item approval is disabled.") } as const;
    }
    if (e.mode === WORK_ITEM_NATIVE_MODE) {
      const remaining = (e.nativeDeadlineMs ?? 0) - Date.now();
      if (remaining <= 0 || remaining > WORK_ITEM_NATIVE_LIFETIME_MS) {
        return { ok:false, response:notFound(c,"The native approval enrollment is not active.") } as const;
      }
    }
    const a = c.get("auth");
    const allowed = mode === "owner" ? isEnrolledBrowserOwner(a,e,c.req.raw)
      : isEnrolledRequester(a,e) || (mode === "status" && isEnrolledStatusObserver(a,e));
    if (!allowed) return { ok:false, response:forbidden(c,"This surface is not authorized for the requested action.") } as const;
    return {ok:true,e} as const;
  };
  const load = async (c: AppContext, e: NonNullable<ReturnType<typeof parseEnrollment>>) => {
    const id = c.req.param("id") ?? "";
    return validRequestId(id) ? readApproval(c.env.storage.db,e,id) : null;
  };
  const getTaskState = (r: NonNullable<Awaited<ReturnType<typeof readApproval>>>) =>
    r.consumed_at !== null ? "claimed" : r.decision === "deny" ? "denied" : r.expires_at <= Date.now() ? "expired" : r.decision === "approve" ? "approved" : "pending";
  const smallBody = bodyLimit({maxSize:4096});

  app.post(WORK_ITEM_APPROVAL_PATH, smallBody, async c => {
    const g = gate(c,"worker");
    if (!g.ok) return g.response;
    if (c.req.header("content-type")?.split(";")[0]?.trim() !== "application/json") return badRequest(c,"JSON required.");
    const t = parseWorkItem(await c.req.json().catch(() => null));
    if (!t) return badRequest(c,"An exact work item, revision and instruction digest are required.");
    if (!isEnrolledTask(t,g.e)) return forbidden(c,"This exact work item revision and scope are not enrolled.");
    const row = await issueApproval(c.env.storage.db,g.e,t,Date.now());
    if (!row) return conflict(c,"approval_scope_conflict","This task revision already has a different immutable request.");
    return c.json({id:row.id,taskId:row.task_id,version:row.task_revision,link:WORK_ITEM_APPROVAL_PATH+"/"+row.id,state:getTaskState(row),expiresAt:row.expires_at,...(g.e.mode?{mode:g.e.mode}:{})});
  });

  app.get(WORK_ITEM_APPROVAL_PATH+"/:id", async c => {
    const g = gate(c,"owner");
    if (!g.ok) return g.response;
    const row = await load(c,g.e);
    if (!row) return notFound(c,"Work item approval not found.");
    const link = WORK_ITEM_APPROVAL_PATH+"/"+row.id;
    const state = getTaskState(row);
    const decision = state === "pending"
      ? '<form method="post" action="'+link+'/decision"><input type="hidden" name="version" value="'+row.task_revision+'">'
        + '<input type="hidden" name="digest" value="'+row.instruction_sha+'"><button type="submit" name="decision" value="approve">只核准這一筆</button>'
        + '<button type="submit" name="decision" value="deny">拒絕</button></form>'
      : "<p role=\"status\">"+({claimed:"已核准，工作端已領取回執",denied:"已拒絕",expired:"已逾期，不再放行",approved:"已核准，等待原工作端領取"}[state])+"</p>";
    return c.html(page("<h1>工作單核准</h1><p>只適用下列工作單及版本，不增加代理人、工具或部署權限。</p>"+(g.e.mode==="workitem-pilot" ? "<p>這是工作單試點，只放行指定流程。Hermes 或 Codync 的原生指令權限仍須在 App 內確認。</p>" : g.e.mode===WORK_ITEM_NATIVE_MODE ? "<p>只核准原 Hermes 正在等待的這一筆請求，不核准其他指令，也不記住這次權限。</p>" : "")+"<dl><dt>工作單</dt><dd>"+htmlEscape(row.task_id)
      +"｜版本 "+row.task_revision+"</dd><dt>申請動作</dt><dd>"+htmlEscape(row.display_summary)
      +"</dd><dt>既定範圍摘要碼</dt><dd>"+row.instruction_sha
      +"</dd><dt>到期</dt><dd>"+new Date(row.expires_at).toISOString()+"</dd></dl>"+decision));
  });

  app.post(WORK_ITEM_APPROVAL_PATH+"/:id/decision", smallBody, async c => {
    const g = gate(c,"owner");
    if (!g.ok) return g.response;
    if (!formFromSameOrigin(c.req.raw)) return forbidden(c,"A same-origin browser decision is required.");
    const row = await load(c,g.e);
    if (!row) return notFound(c,"Work item approval not found.");
    const form = new URLSearchParams(await c.req.text());
    const version = form.get("version");
    const digest = form.get("digest");
    const decision = form.get("decision");
    if ([...form.keys()].length !== 3 || !version || !/^[1-9]\d{0,15}$/.test(version)
      || !digest || !sha.test(digest) || (decision !== "approve" && decision !== "deny")) return badRequest(c,"Decision version and scope are required.");
    const settled = await decideApproval(c.env.storage.db,g.e,row.id,Number(version),digest,decision,Date.now());
    return settled ? c.redirect(WORK_ITEM_APPROVAL_PATH+"/"+row.id,303) : conflict(c,"approval_not_pending","This request is expired, changed, or already decided.");
  });

  app.get(WORK_ITEM_APPROVAL_PATH+"/:id/status", async c => {
    const g = gate(c,"status");
    if (!g.ok) return g.response;
    const r = await load(c,g.e);
    if (!r) return notFound(c,"Work item approval not found.");
    return c.json({id:r.id, taskId:r.task_id, version:r.task_revision, state:getTaskState(r), decidedAt:r.decided_at, link:WORK_ITEM_APPROVAL_PATH+"/"+r.id, statusOnly:true,...(g.e.mode?{mode:g.e.mode}:{})});
  });

  app.post(WORK_ITEM_APPROVAL_PATH+"/:id/claim", smallBody, async c => {
    const g = gate(c,"worker");
    if (!g.ok) return g.response;
    const r = await load(c,g.e);
    if (!r) return notFound(c,"Work item approval not found.");
    if (c.req.header("content-type")?.split(";")[0]?.trim() !== "application/json") return badRequest(c,"JSON required.");
    const t = parseWorkItem(await c.req.json().catch(() => null));
    if (!t) return badRequest(c,"An exact work item, revision and instruction digest are required.");
    const out = await claimApproval(c.env.storage.db,g.e,r.id,t,Date.now());
    return out
      ? c.json({id:out.id,taskId:out.task_id,version:out.task_revision,instructionSha:out.instruction_sha,decision:"approve",source:"edgeever-owner",decidedAt:out.decided_at,...(g.e.mode?{mode:g.e.mode,expiresAt:out.expires_at}:{}),...(g.e.mode===WORK_ITEM_NATIVE_MODE?{ownerId:g.e.ownerId}:{})})
      : conflict(c,"approval_not_claimable","No matching unexpired and unclaimed approval.");
  });
}
