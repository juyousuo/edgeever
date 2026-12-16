import { Hono } from "hono";
import { z } from "zod";
import type { AppContext, AppEnv } from "./api-context";
import { AppError } from "./app-error";
import { authenticateTeamHubPerson, openTeamHub, readTeamHubBody } from "./team-hub-auth";
import { TEAM_HUB_PATH, TeamHubAssignForm, TeamHubDecisionForm, TeamHubOperationForm, type TeamHubActor } from "./team-hub-policy";
import { decideTeamHubDraft, getTeamHubDraft, getTeamHubTask, listPendingTeamHubDrafts, listTeamHubHistory, listTeamHubTasks, mutateTeamHubTask } from "./team-hub-service";

type WebEnv = { Bindings: AppEnv["Bindings"]; Variables: AppEnv["Variables"] & { actor: TeamHubActor; form: Record<string, string> } };
const WEB = TEAM_HUB_PATH + "/web";
const statusText = { unassigned: "待分派", assigned: "已指派，等待接手人領單", claimed: "已領單" };
const actionText = { created: "建單", assigned: "指派", claimed: "領單" };

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const page = (inner: string) => '<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>團隊中樞</title>'
  + "<style>body{margin:0;background:#f1f4f2;color:#163a32;font:16px/1.65 system-ui}main{max-width:36rem;margin:0 auto;background:#fff;padding:1.5rem;min-height:100vh;box-sizing:border-box}"
  + "dd,li,p{overflow-wrap:anywhere}dt{font-weight:650}dd{margin:0 0 1rem;white-space:pre-wrap}form{margin:1.25rem 0}button,select{padding:.65rem .95rem;font:inherit;max-width:100%}button{margin:.5rem .5rem 0 0}label{display:block}</style></head><body><main>"
  + inner + "</main></body></html>";
const home = `<p><a href="${WEB}">回團隊中樞首頁</a></p>`;
const notice = (text: string) => page(`<h1>團隊中樞</h1><p role="alert">${esc(text)}</p>`);
// Taiwan time (UTC+8, no daylight saving).
const when = (iso: string) => new Date(Date.parse(iso) + 8 * 3_600_000).toISOString().slice(0, 16).replace("T", " ") + "（台灣時間）";
const fields = (rows: [string, string][]) => "<dl>" + rows.map(([term, text]) => `<dt>${term}</dt><dd>${esc(text)}</dd>`).join("") + "</dl>";
const newOperation = (revision: number) => `<input type="hidden" name="requestId" value="${crypto.randomUUID()}"><input type="hidden" name="expectedRevision" value="${revision}">`;

/** Enrolled members by account, so two people with one display name stay distinct. */
async function memberNames(env: AppEnv["Bindings"], { enrollment }: TeamHubActor) {
  const ids = enrollment.members.map((m) => m.userId);
  const rows = await env.storage.db.prepare(`SELECT id,username,display_name FROM users WHERE id IN (${ids.map(() => "?").join(",")})`)
    .bind(...ids).all<{ id: string; username: string; display_name: string | null }>();
  const names = new Map(rows.results.map((u) => [u.id, `${u.display_name ?? u.username}（${u.username}）`]));
  return (id: string | null) => id === null ? "未指派" : names.get(id) ?? id;
}

/** Pages for the signed-in member. Every create, assign and claim happens here. */
export function createTeamHubWebApp() {
  const app = new Hono<WebEnv>();
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    c.header("X-Robots-Tag", "noindex, nofollow");
    c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    c.header("Referrer-Policy", "same-origin");
    c.header("X-Content-Type-Options", "nosniff");
    const enrollment = openTeamHub(c.req.raw, c.env);
    if (!enrollment) return c.html(notice("找不到這個頁面。"), 404);
    const actor = await authenticateTeamHubPerson(c as unknown as AppContext, enrollment);
    if (actor === "signed-out") {
      return c.html(page('<h1>團隊中樞</h1><p role="alert">請先登入 EdgeEver，再重新開啟這個連結。</p><p><a href="/">前往登入</a></p>'), 401);
    }
    if (actor === "not-enrolled") return c.html(notice("這個 EdgeEver 帳號沒有加入團隊中樞。"), 403);
    c.set("actor", actor);
    if (c.req.method === "POST") {
      const { headers } = c.req.raw;
      if (headers.get("origin") !== c.env.EDGE_EVER_TEAM_HUB_ORIGIN || !["same-origin", null].includes(headers.get("sec-fetch-site"))
        || headers.get("content-type")?.split(";")[0]?.trim() !== "application/x-www-form-urlencoded") {
        return c.html(notice("只能從團隊中樞的頁面送出。"), 403);
      }
      const entries = [...new URLSearchParams(await readTeamHubBody(c.req.raw) ?? "")];
      const form = Object.fromEntries(entries);
      if (Object.keys(form).length !== entries.length) return c.html(notice("表單內容不正確，請重新開啟頁面再試。"), 400);
      c.set("form", form);
    }
    await next();
  });
  app.onError((error, c) => {
    const status = error instanceof AppError ? error.status : error instanceof z.ZodError ? 400 : 503;
    const text = error instanceof AppError && error.code === "team_hub_paused" ? "團隊中樞目前暫停收件，原有紀錄仍可查看。" : {
      400: "表單內容不正確，請重新開啟頁面再試。",
      403: "你的帳號不能做這個動作。",
      404: "找不到這筆資料，或你沒有權限查看。",
      409: "沒有完成：狀態已經變更、這則回報已有工作單，或相關成員已停權。請重新開啟頁面查看最新狀態。",
    }[status] ?? "服務暫時無法使用。請先重新開啟頁面確認狀態，再決定要不要重送。";
    return c.html(page(`<h1>團隊中樞</h1><p role="alert">${text}</p>${home}`), status as 400);
  });

  app.get("/", async (c) => {
    const { db } = c.env.storage, actor = c.get("actor");
    const [drafts, { tasks, nextCursor }] = await Promise.all([listPendingTeamHubDrafts(db, actor), listTeamHubTasks(db, actor)]);
    const items = (kind: string, rows: { id: string; title: string; note: string }[], empty: string) => rows.length
      ? "<ul>" + rows.map((r) => `<li><a href="${WEB}/${kind}/${r.id}">${esc(r.title)}</a>${r.note}</li>`).join("") + "</ul>" : `<p>${empty}</p>`;
    return c.html(page("<h1>團隊中樞</h1><h2>等你確認的草稿</h2>" + items("drafts", drafts.map((d) => ({ ...d, note: "" })), "目前沒有。")
      + "<h2>工作單</h2>" + items("tasks", tasks.map((t) => ({ ...t, note: "｜" + statusText[t.status] })), "目前沒有。")
      + (nextCursor ? "<p>只列出前 50 張，其餘請由你的 Muse 查詢。</p>" : "")));
  });

  app.get("/drafts/:id", async (c) => {
    const actor = c.get("actor"), draft = await getTeamHubDraft(c.env.storage.db, actor, c.req.param("id")), name = await memberNames(c.env, actor);
    const button = (value: string, text: string) => `<button name="decision" value="${value}">${text}</button>`;
    const task = draft.taskId ? `<p><a href="${WEB}/tasks/${draft.taskId}">開啟這則回報的工作單</a></p>` : "";
    const state = draft.status === "confirmed" ? "<p>你已確認建單。</p>" : draft.status === "declined" ? "<p>你已退回，沒有建單。</p>"
      : (task ? "<p>這則回報已經有工作單，不會再建一張。</p>" : "<p>確認後才會建單。內容不對就退回，請你的 Muse 重送。</p>")
        + `<form method="post" action="${WEB}/drafts/${draft.id}/decision">${task ? "" : button("confirm", "確認建單")}${button("decline", "退回")}</form>`;
    return c.html(page("<h1>工作單草稿</h1>" + fields([["標題", draft.title], ["內容", draft.description], ["接手人", name(draft.assigneeId)],
      ["協作者", draft.collaboratorIds.map(name).join("、") || "無"], ["來源訊息", draft.sourceMessageId], ["送出時間", when(draft.createdAt)]]) + state + task + home));
  });
  app.post("/drafts/:id/decision", async (c) => {
    const { decision } = TeamHubDecisionForm.parse(c.get("form"));
    const draft = await decideTeamHubDraft(c.env.storage.db, c.get("actor"), c.req.param("id"), decision);
    return c.redirect(decision === "confirm" ? `${WEB}/tasks/${draft.taskId}` : `${WEB}/drafts/${draft.id}`, 303);
  });

  app.get("/tasks/:id", async (c) => {
    const { db } = c.env.storage, actor = c.get("actor"), { member, enrollment } = actor;
    const task = await getTeamHubTask(db, actor, c.req.param("id"));
    const [name, history] = await Promise.all([memberNames(c.env, actor), listTeamHubHistory(db, actor, task.id)]);
    const open = task.status !== "claimed" && member.manager;
    const form = (action: string, inner: string) => `<form method="post" action="${WEB}/tasks/${task.id}/${action}">${newOperation(task.revision)}${inner}</form>`;
    const option = (id: string, text: string) => `<option value="${id}"${id === (task.assigneeId ?? "") ? " selected" : ""}>${esc(text)}</option>`;
    return c.html(page("<h1>工作單</h1>" + fields([["標題", task.title], ["內容", task.description], ["狀態", statusText[task.status]], ["接手人", name(task.assigneeId)],
      ["協作者", task.collaboratorIds.map(name).join("、") || "無"], ["建單人", name(task.senderId)], ["單號", task.id + "｜版本 " + task.revision]])
      + (open && task.assigneeId === member.userId ? form("claim", "<button>由我領單</button>") : "")
      + (open ? form("assign", '<label>指派給 <select name="assigneeId">' + option("", "暫不指派")
        + enrollment.members.filter((m) => m.manager).map((m) => option(m.userId, name(m.userId))).join("") + "</select></label><button>確認指派</button>") : "")
      + "<h2>紀錄</h2><ul>" + history.map((e) => `<li>版本 ${e.revision}｜${esc(name(e.actorId))}｜${actionText[e.action]}｜${when(e.createdAt)}</li>`).join("") + "</ul>" + home));
  });
  app.post("/tasks/:id/assign", async (c) => {
    const task = await mutateTeamHubTask(c.env.storage.db, c.get("actor"), c.req.param("id"), "assigned", TeamHubAssignForm.parse(c.get("form")));
    return c.redirect(`${WEB}/tasks/${task.id}`, 303);
  });
  app.post("/tasks/:id/claim", async (c) => {
    const task = await mutateTeamHubTask(c.env.storage.db, c.get("actor"), c.req.param("id"), "claimed", TeamHubOperationForm.parse(c.get("form")));
    return c.redirect(`${WEB}/tasks/${task.id}`, 303);
  });
  app.all("*", (c) => c.html(page(`<h1>團隊中樞</h1><p role="alert">找不到這個頁面。</p>${home}`), 404));
  return app;
}
