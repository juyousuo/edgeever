import type { Bindings } from "./api-context";
import type { DatabaseAdapter } from "./storage-contract";

const LOG = "[hub-doorbell]";
const COOKOUT_TIMEOUT_MS = 3000;
const TITLE_MAX = 120;
const IDENTITY_RE = /^[a-z0-9-]+(?:\/[a-z0-9-]+)?$/;
const CHANNEL_RE = /^[a-z0-9-]+$/;
const TABLE_SQL = [
  "CREATE TABLE IF NOT EXISTS ee_hub_doorbell_cookout_notified ("
    + " record_ref TEXT PRIMARY KEY, notified_at INTEGER NOT NULL)",
];

// Live personal-hub assignees mapped to cookout identity names.
// COOKOUT_IDENTITY_MAP JSON merges over these defaults.
export const DEFAULT_COOKOUT_IDENTITY_MAP: Record<string, string> = {
  "JYS-Hermes": "hermes",
  "Claude-Duet": "claude-duet",
  Codex: "codex",
  "Codex-Dot(Dotee)": "codex",
  Antigravity: "agy",
  Codync: "codync",
  "Grok-Bot": "grok",
};

const tablesReady = new WeakSet<DatabaseAdapter>();

const envText = (env: Bindings, name: string): string | undefined => {
  const value = (env as Bindings & Record<string, unknown>)[name];
  return typeof value === "string" ? value : undefined;
};

const errorName = (error: unknown): string => error instanceof Error ? error.name : "unknown";

const hubPickupLabel = (env: Bindings): string => {
  const custom = envText(env, "COOKOUT_HUB_LABEL")?.trim();
  if (custom) return custom;
  return "[" + "中樞" + " 2]";
};

const parseIdentityMap = (raw: string | undefined): Record<string, string> => {
  const merged = { ...DEFAULT_COOKOUT_IDENTITY_MAP };
  if (!raw?.trim()) return merged;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      console.warn(LOG, "cookout identity map invalid");
      return merged;
    }
    for (const [assignee, identity] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof identity !== "string" || !IDENTITY_RE.test(identity.trim())) continue;
      const key = assignee.trim();
      if (key) merged[key] = identity.trim();
    }
    return merged;
  } catch {
    console.warn(LOG, "cookout identity map invalid");
    return merged;
  }
};

const cookoutEndpoint = (value: string | undefined): URL | undefined => {
  if (!value?.trim()) return undefined;
  try {
    const endpoint = new URL(value.trim());
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.hash
      || endpoint.search || endpoint.port) return undefined;
    if (endpoint.pathname !== "/" && endpoint.pathname !== "") return undefined;
    endpoint.pathname = "/v1/messages";
    return endpoint;
  } catch {
    return undefined;
  }
};

const clipTitle = (title: string): string => {
  const compact = title.replace(/\s+/g, " ").trim();
  return compact.length > TITLE_MAX ? compact.slice(0, TITLE_MAX) : compact;
};

export const cookoutFallbackText = (
  env: Bindings, recordRef: string, title: string, assignee: string,
): string => {
  const identity = parseIdentityMap(envText(env, "COOKOUT_IDENTITY_MAP"))[assignee];
  const mention = identity && IDENTITY_RE.test(identity) ? `@${identity} ` : "";
  const who = mention ? "" : `接手 ${assignee} `;
  const heading = clipTitle(title);
  return `${mention}${recordRef}${heading ? " " + heading : ""} ${who}門鈴沒響，請去個人中樞 ${hubPickupLabel(env)} 領單`
    .replace(/\s+/g, " ").trim();
};

const ensureTable = async (db: DatabaseAdapter): Promise<void> => {
  if (tablesReady.has(db)) return;
  for (const sql of TABLE_SQL) await db.prepare(sql).run();
  tablesReady.add(db);
};

const claimTicket = async (db: DatabaseAdapter, recordRef: string, now: number): Promise<boolean> => {
  await ensureTable(db);
  const result = await db.prepare(
    "INSERT OR IGNORE INTO ee_hub_doorbell_cookout_notified (record_ref, notified_at) VALUES (?, ?)",
  ).bind(recordRef, now).run();
  return Number(result.meta.changes ?? 0) > 0;
};

async function postCookoutMessage(
  fetchPublic: NonNullable<Bindings["publicNetworkFetch"]>,
  endpoint: string, token: string, channel: string, text: string,
): Promise<void> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const work = (async () => {
      const response = await fetchPublic(endpoint, {
        method: "POST",
        redirect: "manual",
        signal: abort.signal,
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + token,
        },
        body: JSON.stringify({ channel, text }),
      });
      const status = response.status;
      await response.body?.cancel();
      if (status < 200 || status >= 300) {
        console.warn(LOG, "cookout fallback skipped", { reason: "http_error", status });
        return;
      }
      console.info(LOG, "cookout fallback posted", { status });
    })();
    void work.catch(() => undefined);
    await Promise.race([work, new Promise<void>(resolve => {
      timer = setTimeout(() => { timedOut = true; abort.abort(); resolve(); }, COOKOUT_TIMEOUT_MS);
    })]);
    if (timedOut) console.warn(LOG, "cookout fallback skipped", { reason: "timeout" });
  } catch (error) {
    // MacBook-hosted cookout is often offline. One log line, no retry, no throw.
    if (!timedOut) console.warn(LOG, "cookout fallback skipped", { reason: "unreachable", error: errorName(error) });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export type CookoutFallbackInput = {
  recordRef: string;
  title: string;
  assignee: string;
};

// Never throws. A cookout miss must not change the doorbell send.
export async function notifyCookoutOnDoorbellFailure(
  env: Bindings,
  fetchPublic: NonNullable<Bindings["publicNetworkFetch"]>,
  input: CookoutFallbackInput,
): Promise<void> {
  try {
    if (envText(env, "COOKOUT_DOORBELL_FALLBACK_ENABLED") === "false") {
      console.info(LOG, "cookout fallback skipped", { reason: "disabled" });
      return;
    }
    const token = envText(env, "COOKOUT_TOKEN")?.trim();
    if (!token) {
      console.info(LOG, "cookout fallback skipped", { reason: "token_unset" });
      return;
    }
    const endpoint = cookoutEndpoint(envText(env, "COOKOUT_URL"));
    if (!endpoint) {
      console.info(LOG, "cookout fallback skipped", { reason: "url_unset_or_rejected" });
      return;
    }
    const channel = (envText(env, "COOKOUT_CHANNEL")?.trim() || "hub");
    if (!CHANNEL_RE.test(channel)) {
      console.warn(LOG, "cookout fallback skipped", { reason: "channel_rejected" });
      return;
    }
    const claimed = await claimTicket(env.storage.db, input.recordRef, Date.now());
    if (!claimed) {
      console.info(LOG, "cookout fallback skipped", { reason: "already_notified" });
      return;
    }
    const text = cookoutFallbackText(env, input.recordRef, input.title, input.assignee);
    await postCookoutMessage(fetchPublic, endpoint.href, token, channel, text);
  } catch (error) {
    console.warn(LOG, "cookout fallback skipped", { reason: "error", error: errorName(error) });
  }
}
