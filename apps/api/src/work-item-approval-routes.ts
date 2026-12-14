import type { Hono, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppContext, AppEnv } from "./api-context";
import { isDemoModeEnabled } from "./demo-mode";
import { badRequest, conflict, forbidden, notFound } from "./http-errors";
import {
  bindNativeLane, claimApproval, decideApproval, isEnrolledBrowserOwner, isEnrolledRequester, isEnrolledStatusObserver, managedNativeLane,
  isEnrolledTask, issueApproval, issueNativeLaneApproval, parseEnrollment, parseNativeLane, parseNativeLaneWork,
  parseWorkItem, readApproval, readNativeLaneApproval, readPendingNativeLaneLink, validRequestId,
  type Enrollment, type NativeLane, type ReceiptRow,
} from "./work-item-approval";
import { loadManagedNativeLane, parsePairForm, readNativePair, setNativePair } from "./work-item-native-pairing";
import { WORK_ITEM_APPROVAL_PATH, WORK_ITEM_NATIVE_LIFETIME_MS, WORK_ITEM_NATIVE_MODE } from "./work-item-status-policy";
import { hasFreshDeviceOwnerSession, parseDevicePairForm, readNativeDevicePair, updateNativeDevicePair } from "./work-item-device-auth";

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
type Scope = {kind:"fixed"; e:Enrollment} | {kind:"lane"; e:NativeLane};
export function registerWorkItemApprovalRoutes(app: Hono<AppEnv>) {
  const headers = (c: AppContext) => {
    c.header("Cache-Control", "no-store");
    c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    c.header("Referrer-Policy", "same-origin");
    c.header("X-Content-Type-Options", "nosniff");
  };
  const correctHostedOrigin = (c: AppContext) => !isDemoModeEnabled(c.env.EDGE_EVER_DEMO_MODE)
    && originEnabled(c.env.EDGE_EVER_WORK_ITEM_APPROVAL_ORIGIN, c.req.url);
  const gate = async (c: AppContext, mode: Mode) => {
    headers(c);
    if (!correctHostedOrigin(c)) return {ok:false,response:notFound(c,"Work item approval is disabled.")} as const;
    const fixedConfig = c.env.EDGE_EVER_WORK_ITEM_APPROVAL_ENROLLMENT;
    const laneConfig = c.env.EDGE_EVER_WORK_ITEM_NATIVE_LANE;
    // Never mix a fixed pilot with a live lane, or fall back from a malformed selected mode.
    const fixed = laneConfig === undefined ? parseEnrollment(fixedConfig) : null;
    const configured = fixedConfig === undefined ? parseNativeLane(laneConfig) : null;
    const lane = configured && "laneId" in configured
      ? await loadManagedNativeLane(c.env.storage.db,configured) : configured;
    const scope: Scope | null = fixed ? {kind:"fixed",e:fixed} : lane ? {kind:"lane",e:lane} : null;
    if (!scope) {
      return { ok:false, response:notFound(c,"Work item approval is disabled.") } as const;
    }
    if (scope.kind === "fixed" && scope.e.mode === WORK_ITEM_NATIVE_MODE) {
      const remaining = (scope.e.nativeDeadlineMs ?? 0) - Date.now();
      if (remaining <= 0 || remaining > WORK_ITEM_NATIVE_LIFETIME_MS) {
        return { ok:false, response:notFound(c,"The native approval enrollment is not active.") } as const;
      }
    }
    const a = c.get("auth");
    const allowed = mode === "owner" ? isEnrolledBrowserOwner(a,scope.e,c.req.raw)
      : isEnrolledRequester(a,scope.e) || (mode === "status" && isEnrolledStatusObserver(a,scope.e));
    if (!allowed) return { ok:false, response:forbidden(c,"This surface is not authorized for the requested action.") } as const;
    return {ok:true, ...scope} as const;
  };
  const load = async (c: AppContext, scope: Scope) => {
    const id = c.req.param("id") ?? "";
    if (!validRequestId(id)) return null;
    return scope.kind === "fixed" ? readApproval(c.env.storage.db,scope.e,id) : readNativeLaneApproval(c.env.storage.db,scope.e,id);
  };
  const receiptScope = (scope: Scope, row: ReceiptRow): Enrollment => scope.kind === "fixed" ? scope.e
    : bindNativeLane(scope.e, {taskId:row.task_id, taskRevision:row.task_revision, instructionSha:row.instruction_sha,
      summary:row.display_summary},row.expires_at);
  const getTaskState = (r: ReceiptRow) =>
    r.consumed_at !== null ? "claimed" : r.decision === "deny" ? "denied" : r.expires_at <= Date.now() ? "expired" : r.decision === "approve" ? "approved" : "pending";
  const legacyBodyLimit = bodyLimit({maxSize:4096});
  const smallBody: MiddlewareHandler<AppEnv> = (c,next) =>
    c.get("workItemDeviceBody")===undefined ? legacyBodyLimit(c,next) : next();
  async function requestJson(c:AppContext):Promise<unknown> {
    const verified=c.get("workItemDeviceBody");
    try { return verified===undefined ? await c.req.json() : JSON.parse(verified); }
    catch { return null; }
  }

  const laneSettings = WORK_ITEM_APPROVAL_PATH+"/lane";
  const devicesSettings = laneSettings+"/devices";
  const pairingIdentity = (c: AppContext) => {
    headers(c);
    if (!correctHostedOrigin(c) || c.env.EDGE_EVER_WORK_ITEM_APPROVAL_ENROLLMENT !== undefined) return null;
    const identity = parseNativeLane(c.env.EDGE_EVER_WORK_ITEM_NATIVE_LANE);
    return identity && "laneId" in identity ? identity : null;
  };
  app.get(laneSettings, async c => {
    const identity = pairingIdentity(c);
    if (!identity) return notFound(c,"Manageable native lane is disabled.");
    if (!isEnrolledBrowserOwner(c.get("auth"),identity,c.req.raw)) return forbidden(c,"Only the signed-in owner can pair this lane.");
    const devices = await readNativeDevicePair(c.env.storage.db,identity);
    const pair = devices ? null : await readNativePair(c.env.storage.db,identity);
    const managed = devices && devices.revoked_at===null ? managedNativeLane(identity,devices,true) : pair ? managedNativeLane(identity,pair) : null;
    const now = new Date();
    const pending = managed && await readPendingNativeLaneLink(c.env.storage.db,managed,now.getTime(),now.toISOString());
    const link = pending && validRequestId(pending.id)
      ? '<p><a data-pending-work-item href="'+WORK_ITEM_APPROVAL_PATH+'/'+pending.id+'">開啟這筆待核准工作單</a></p>'
      : "<p>目前沒有待核准的工作單。</p>";
    const current = pair ? ("<p>目前登錄：Hermes "+htmlEscape(pair.requester_token_id)
      +"；Codync "+htmlEscape(pair.status_token_id)+"。</p>") : "<p>尚未登錄。</p>";
    const dailyLink = '<p><a href="'+devicesSettings+'">管理 Hermes／Codync 日用裝置</a></p>';
    if (devices) {
      return c.html(page("<h1>逐筆核准接線</h1>"+link+dailyLink+
        (devices.revoked_at!==null ? "<p>日用裝置已撤銷；不會回用舊測試憑證。</p>" : "<p>使用日用裝置；每張單仍須本人核准。</p>")));
    }
    return c.html(page("<h1>逐筆核准接線</h1>"+dailyLink+"<p>只填兩枚專用憑證的公開 ID（tok_ 開頭），不要貼 Token 值。"
      +"換綁會撤下舊配對的待辦，每筆指令仍需本人核准。</p>"+link+current
      +'<form method="post" action="'+laneSettings+'"><input type="hidden" name="revision" value="'+htmlEscape(pair?.revision ?? "")
      +'"><label>Hermes（原生核准）憑證 ID <input name="requester" required maxlength="120" autocomplete="off"></label>'
      +'<label>Codync（唯讀）憑證 ID <input name="status" required maxlength="120" autocomplete="off"></label>'
      +'<button type="submit">僅登錄這組角色</button></form>'));
  });
  app.post(laneSettings, smallBody, async c => {
    const identity = pairingIdentity(c);
    if (!identity) return notFound(c,"Manageable native lane is disabled.");
    if (!isEnrolledBrowserOwner(c.get("auth"),identity,c.req.raw) || !formFromSameOrigin(c.req.raw))
      return forbidden(c,"A same-origin signed-in owner is required to pair roles.");
    const form = parsePairForm(new URLSearchParams(await c.req.text()));
    if (!form) return badRequest(c,"Two separate public credential IDs and the expected pairing revision are required.");
    const pair = await setNativePair(c.env.storage.db,identity,form,new Date().toISOString());
    return pair ? c.redirect(laneSettings,303)
      : conflict(c,"work_item_pair_conflict","The pairing changed, or these are not active dedicated credentials in this workspace.");
  });

  app.get(devicesSettings, async c => {
    const identity = pairingIdentity(c);
    if (!identity) return notFound(c,"Manageable native lane is disabled.");
    if (!isEnrolledBrowserOwner(c.get("auth"),identity,c.req.raw)) return forbidden(c,"Only the signed-in owner can pair this lane.");
    const pair=await readNativeDevicePair(c.env.storage.db,identity);
    const revision=htmlEscape(pair?.revision??"");
    const view=pair && pair.revoked_at===null
      ? "<p>已配對 Hermes "+htmlEscape(pair.requester_token_id)+"；Codync "+htmlEscape(pair.status_token_id)+"。</p>"
      : "<p>目前無有效的日用裝置。</p>";
    const revoke=pair && pair.revoked_at===null
      ? '<form method="post"><input name="revision" type="hidden" value="'+revision+
        '"><button name="action" value="revoke">撤銷兩台日用裝置</button></form>' : "";
    return c.html(page('<h1>日用裝置配對</h1><p>從你管理的兩個裝置複製各自的公開金鑰。不要貼私鑰、密碼或 Token。<br>配對或換綁時，擁有者必須在 10 分鐘內重新登入；撤銷不受此限。<br>Hermes 只能送件和領取本人核准的那張單；Codync 只能讀取確切回執。</p>'+
      view+'<form method="post"><input name="revision" type="hidden" value="'+revision+
      '"><label>Hermes 公開金鑰 <input name="requesterKey" required minlength="43" maxlength="43" autocomplete="off"></label>'+
      '<label>Codync 公開金鑰 <input name="statusKey" required minlength="43" maxlength="43" autocomplete="off"></label>'+
      '<button name="action" value="pair">由本人配對這組裝置</button></form>'+revoke+
      '<p><a href="'+laneSettings+'">返回逐筆核准入口</a></p>'));
  });

  app.post(devicesSettings, smallBody, async c => {
    const identity = pairingIdentity(c);
    if (!identity) return notFound(c,"Manageable native lane is disabled.");
    if (!isEnrolledBrowserOwner(c.get("auth"),identity,c.req.raw) || !formFromSameOrigin(c.req.raw))
      return forbidden(c,"A same-origin signed-in owner is required to pair or revoke devices.");
    const data=parseDevicePairForm(new URLSearchParams(await c.req.text()));
    if (!data) return badRequest(c,"Two distinct public keys and the pairing revision are required.");
    if (data.action==="pair" && !await hasFreshDeviceOwnerSession(c,identity,Date.now()))
      return forbidden(c,"Sign in again as owner within ten minutes to enroll or replace devices.");
    const result=await updateNativeDevicePair(c.env.storage.db,identity,data,new Date().toISOString());
    return result ? c.redirect(devicesSettings,303)
      : conflict(c,"work_item_device_pair_conflict","The device configuration changed or the public keys are invalid.");
  });

  app.post(WORK_ITEM_APPROVAL_PATH, smallBody, async c => {
    const g = await gate(c,"worker");
    if (!g.ok) return g.response;
    if (c.req.header("content-type")?.split(";")[0]?.trim() !== "application/json") return badRequest(c,"JSON required.");
    const body = await requestJson(c);
    let row: ReceiptRow | null;
    if (g.kind === "lane") {
      const t = parseNativeLaneWork(body);
      if (!t) return badRequest(c,"An exact work item, revision, instruction digest, redacted summary and deadline are required.");
      row = await issueNativeLaneApproval(c.env.storage.db,g.e,t,Date.now());
      if (!row) return conflict(c,"approval_lane_not_available","This lane already has a request in flight, is cooling down, or this revision is not reusable.");
    } else {
      const t = parseWorkItem(body);
      if (!t) return badRequest(c,"An exact work item, revision and instruction digest are required.");
      if (!isEnrolledTask(t,g.e)) return forbidden(c,"This exact work item revision and scope are not enrolled.");
      row = await issueApproval(c.env.storage.db,g.e,t,Date.now());
      if (!row) return conflict(c,"approval_scope_conflict","This task revision already has a different immutable request.");
    }
    return c.json({id:row.id,taskId:row.task_id,version:row.task_revision,link:WORK_ITEM_APPROVAL_PATH+"/"+row.id,state:getTaskState(row),expiresAt:row.expires_at,...(g.e.mode?{mode:g.e.mode}:{})});
  });

  app.get(WORK_ITEM_APPROVAL_PATH+"/:id", async c => {
    const g = await gate(c,"owner");
    if (!g.ok) return g.response;
    const row = await load(c,g);
    if (!row) return notFound(c,"Work item approval not found.");
    const link = WORK_ITEM_APPROVAL_PATH+"/"+row.id;
    const state = getTaskState(row);
    const decision = state === "pending"
      ? '<form method="post" action="'+link+'/decision"><input type="hidden" name="version" value="'+row.task_revision+'">'
        + '<input type="hidden" name="digest" value="'+row.instruction_sha+'"><button type="submit" name="decision" value="approve">只核准這一筆</button>'
        + '<button type="submit" name="decision" value="deny">拒絕</button></form>'
      : "<p role=\"status\">"+({claimed:"已核准，工作端已領取回執",denied:"已拒絕",expired:"已逾期，不再放行",approved:"已核准，等待原工作端領取"}[state])+"</p>";
    return c.html(page("<h1>工作單核准</h1><p>只適用下列工作單及版本，不增加代理人、工具或部署權限。</p>"+(g.e.mode==="workitem-pilot" ? "<p>這是工作單試點，只放行指定流程。Hermes 或 Codync 的原生指令權限仍須在 App 內確認。</p>" : g.e.mode===WORK_ITEM_NATIVE_MODE ? "<p>只核准原 Hermes 正在等待的這一筆請求，不核准其他指令，也不記住這次權限。</p>" : "")+"<dl><dt>工作單</dt><dd>"+htmlEscape(row.task_id)
      +"｜版本 "+row.task_revision+"</dd><dt>"+(g.kind==="lane" ? "申請端提供的動作摘要" : "申請動作")+"</dt><dd>"+htmlEscape(row.display_summary)
      +"</dd><dt>既定範圍摘要碼</dt><dd>"+row.instruction_sha
      +"</dd><dt>到期</dt><dd>"+new Date(row.expires_at).toISOString()+"</dd></dl>"+decision));
  });

  app.post(WORK_ITEM_APPROVAL_PATH+"/:id/decision", smallBody, async c => {
    const g = await gate(c,"owner");
    if (!g.ok) return g.response;
    if (!formFromSameOrigin(c.req.raw)) return forbidden(c,"A same-origin browser decision is required.");
    const row = await load(c,g);
    if (!row) return notFound(c,"Work item approval not found.");
    const form = new URLSearchParams(await c.req.text());
    const version = form.get("version");
    const digest = form.get("digest");
    const decision = form.get("decision");
    if ([...form.keys()].length !== 3 || !version || !/^[1-9]\d{0,15}$/.test(version)
      || !digest || !sha.test(digest) || (decision !== "approve" && decision !== "deny")) return badRequest(c,"Decision version and scope are required.");
    const settled = await decideApproval(c.env.storage.db,receiptScope(g,row),row.id,Number(version),digest,decision,Date.now());
    return settled ? c.redirect(WORK_ITEM_APPROVAL_PATH+"/"+row.id,303) : conflict(c,"approval_not_pending","This request is expired, changed, or already decided.");
  });

  app.get(WORK_ITEM_APPROVAL_PATH+"/:id/status", async c => {
    const g = await gate(c,"status");
    if (!g.ok) return g.response;
    const r = await load(c,g);
    if (!r) return notFound(c,"Work item approval not found.");
    return c.json({id:r.id, taskId:r.task_id, version:r.task_revision, state:getTaskState(r), decidedAt:r.decided_at, link:WORK_ITEM_APPROVAL_PATH+"/"+r.id, statusOnly:true,...(g.e.mode?{mode:g.e.mode}:{})});
  });

  app.post(WORK_ITEM_APPROVAL_PATH+"/:id/claim", smallBody, async c => {
    const g = await gate(c,"worker");
    if (!g.ok) return g.response;
    const r = await load(c,g);
    if (!r) return notFound(c,"Work item approval not found.");
    if (c.req.header("content-type")?.split(";")[0]?.trim() !== "application/json") return badRequest(c,"JSON required.");
    const t = parseWorkItem(await requestJson(c));
    if (!t) return badRequest(c,"An exact work item, revision and instruction digest are required.");
    const out = await claimApproval(c.env.storage.db,receiptScope(g,r),r.id,t,Date.now());
    return out
      ? c.json({id:out.id,taskId:out.task_id,version:out.task_revision,instructionSha:out.instruction_sha,decision:"approve",source:"edgeever-owner",decidedAt:out.decided_at,...(g.e.mode?{mode:g.e.mode,expiresAt:out.expires_at}:{}),...(g.e.mode===WORK_ITEM_NATIVE_MODE?{ownerId:g.e.ownerId}:{})})
      : conflict(c,"approval_not_claimable","No matching unexpired and unclaimed approval.");
  });
}
