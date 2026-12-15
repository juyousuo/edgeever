import { Hono } from "hono";
import { z } from "zod";
import type { Bindings } from "./api-context";
import { AppError } from "./app-error";
import { isDatabaseDailyQuotaError } from "./database-errors";
import { authenticateTeamHub } from "./team-hub-auth";
import { parseTeamHubEnrollment, TEAM_HUB_PATH, TeamHubAssignSchema, TeamHubCreateSchema, TeamHubOperationSchema, type TeamHubActor } from "./team-hub-policy";
import { createTeamHubTask, getTeamHubOperation, getTeamHubTask, listTeamHubTasks, mutateTeamHubTask, recoverTeamHubTask } from "./team-hub-service";

type TeamHubEnv = { Bindings: Bindings; Variables: { actor: TeamHubActor; verifiedBody: string } };
const recoverySchema = z.object({ sourceMessageId: TeamHubCreateSchema.shape.source.shape.messageId }).strict();
const taskId = /^th_[a-f0-9]{32}$/;

export function createTeamHubApp() {
  const app = new Hono<TeamHubEnv>();
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    c.header("X-Robots-Tag", "noindex, nofollow");
    if (!parseTeamHubEnrollment(c.env.EDGE_EVER_TEAM_HUB_ENROLLMENT) || !c.env.EDGE_EVER_TEAM_HUB_ORIGIN) {
      return c.json({ error: { code: "not_found", message: "Not found." } }, 404);
    }
    const verified = await authenticateTeamHub(c.req.raw, c.env);
    if (!verified) return c.json({ error: { code: "unauthorized", message: "An enrolled Muse signature is required." } }, 401);
    c.set("actor", verified);
    c.set("verifiedBody", verified.body);
    await next();
  });
  app.onError((error, c) => {
    if (error instanceof AppError) return c.json({ error: { code: error.code, message: error.message } }, error.status as 400);
    if (error instanceof z.ZodError || error instanceof SyntaxError) return c.json({ error: { code: "invalid_request", message: "Invalid Team Hub request." } }, 400);
    if (isDatabaseDailyQuotaError(error)) return c.json({ error: { code: "database_daily_quota_exceeded", message: "Database daily quota is exhausted. Intake is unavailable; do not retry mutations until the quota is restored and current status is checked." } }, 503);
    // Do not log request bodies, enrollment, signatures or member identifiers.
    return c.json({ error: { code: "team_hub_unavailable", message: "Read current task and operation status before retrying." } }, 503);
  });
  app.get("/tasks", async (c) => c.json(await listTeamHubTasks(c.env.storage.db, c.get("actor"))));
  app.get("/tasks/after/:cursor", async (c) => {
    if (!taskId.test(c.req.param("cursor"))) throw new AppError("invalid_request", "Invalid cursor.", 400);
    return c.json(await listTeamHubTasks(c.env.storage.db, c.get("actor"), c.req.param("cursor")));
  });
  app.post("/tasks/recover", async (c) => {
    const input = recoverySchema.parse(JSON.parse(c.get("verifiedBody")));
    return c.json({ task: await recoverTeamHubTask(c.env.storage.db, c.get("actor"), input.sourceMessageId) });
  });
  app.post("/tasks", async (c) => {
    const input = TeamHubCreateSchema.parse(JSON.parse(c.get("verifiedBody")));
    const result = await createTeamHubTask(c.env.storage.db, c.get("actor"), input);
    return c.json(result, result.replayed ? 200 : 201);
  });
  app.get("/tasks/:id", async (c) => c.json({ task: await getTeamHubTask(c.env.storage.db, c.get("actor"), c.req.param("id")) }));
  app.get("/tasks/:id/operations/:requestId", async (c) => c.json({ operation: await getTeamHubOperation(c.env.storage.db, c.get("actor"), c.req.param("id"), c.req.param("requestId")) }));
  for (const [path, action, schema] of [["assign", "assigned", TeamHubAssignSchema], ["claim", "claimed", TeamHubOperationSchema]] as const) {
    app.post("/tasks/:id/" + path, async (c) => {
      const input = schema.parse(JSON.parse(c.get("verifiedBody")));
      return c.json(await mutateTeamHubTask(c.env.storage.db, c.get("actor"), c.req.param("id") ?? "", action, input));
    });
  }
  return app;
}

export { TEAM_HUB_PATH };
