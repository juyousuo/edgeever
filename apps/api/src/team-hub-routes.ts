import { Hono } from "hono";
import { z } from "zod";
import type { Bindings } from "./api-context";
import { AppError } from "./app-error";
import { isDatabaseDailyQuotaError } from "./database-errors";
import { authenticateTeamHubMuse, openTeamHub, readTeamHubBody } from "./team-hub-auth";
import { TEAM_HUB_PATH, TeamHubDraftSchema, TeamHubRecoverySchema, type TeamHubActor } from "./team-hub-policy";
import { getTeamHubDraft, getTeamHubTask, listTeamHubTasks, recoverTeamHubTask, submitTeamHubDraft } from "./team-hub-service";
import { createTeamHubWebApp } from "./team-hub-web";

type TeamHubEnv = { Bindings: Bindings; Variables: { actor: TeamHubActor } };
const invalid = (message = "Invalid Team Hub request.") => new AppError("invalid_request", message, 400);

async function readJson(request: Request): Promise<unknown> {
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const body = type === "application/json" ? await readTeamHubBody(request) : null;
  if (body === null) throw invalid("Send one unencoded JSON body of at most 16 KiB.");
  return JSON.parse(body);
}

export function createTeamHubApp() {
  const app = new Hono<TeamHubEnv>();
  // Registered first: pages use the member's login and never reach the token
  // check below; token requests never reach a page.
  app.route("/web", createTeamHubWebApp());
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    c.header("X-Robots-Tag", "noindex, nofollow");
    const enrollment = openTeamHub(c.req.raw, c.env);
    if (!enrollment) return c.json({ error: { code: "not_found", message: "Not found." } }, 404);
    const actor = await authenticateTeamHubMuse(c.req.raw, c.env, enrollment);
    if (!actor) return c.json({ error: { code: "unauthorized", message: "An enrolled Muse token is required." } }, 401);
    c.set("actor", actor);
    await next();
  });
  app.onError((error, c) => {
    if (error instanceof AppError) return c.json({ error: { code: error.code, message: error.message } }, error.status as 400);
    if (error instanceof z.ZodError || error instanceof SyntaxError) return c.json({ error: { code: "invalid_request", message: "Invalid Team Hub request." } }, 400);
    if (isDatabaseDailyQuotaError(error)) return c.json({ error: { code: "database_daily_quota_exceeded", message: "Database daily quota is exhausted. Intake is unavailable; do not retry mutations until the quota is restored and current status is checked." } }, 503);
    // Do not log request bodies, enrollment, tokens or member identifiers.
    return c.json({ error: { code: "team_hub_unavailable", message: "Read current draft and task status before retrying." } }, 503);
  });
  const link = <T extends { id: string }>(env: Bindings, kind: "drafts" | "tasks", item: T) =>
    ({ ...item, webUrl: `${env.EDGE_EVER_TEAM_HUB_ORIGIN}${TEAM_HUB_PATH}/web/${kind}/${item.id}` });
  const list = async (env: Bindings, actor: TeamHubActor, after?: string) => {
    const page = await listTeamHubTasks(env.storage.db, actor, after);
    return { ...page, tasks: page.tasks.map((task) => link(env, "tasks", task)) };
  };

  // Creating, assigning and claiming have no route here: only the signed-in
  // member can do that, on the pages under /web.
  app.post("/drafts", async (c) => {
    const input = TeamHubDraftSchema.parse(await readJson(c.req.raw));
    const { draft, replayed } = await submitTeamHubDraft(c.env.storage.db, c.get("actor"), input);
    return c.json({ draft: link(c.env, "drafts", draft), replayed }, replayed ? 200 : 201);
  });
  app.get("/drafts/:id", async (c) => c.json({ draft: link(c.env, "drafts", await getTeamHubDraft(c.env.storage.db, c.get("actor"), c.req.param("id"))) }));
  app.get("/tasks", async (c) => c.json(await list(c.env, c.get("actor"))));
  app.get("/tasks/after/:cursor", async (c) => {
    if (!/^th_[a-f0-9]{32}$/.test(c.req.param("cursor"))) throw invalid("Invalid cursor.");
    return c.json(await list(c.env, c.get("actor"), c.req.param("cursor")));
  });
  app.post("/tasks/recover", async (c) => {
    const { sourceMessageId } = TeamHubRecoverySchema.parse(await readJson(c.req.raw));
    return c.json({ task: link(c.env, "tasks", await recoverTeamHubTask(c.env.storage.db, c.get("actor"), sourceMessageId)) });
  });
  app.get("/tasks/:id", async (c) => c.json({ task: link(c.env, "tasks", await getTeamHubTask(c.env.storage.db, c.get("actor"), c.req.param("id"))) }));
  return app;
}

export { TEAM_HUB_PATH };
