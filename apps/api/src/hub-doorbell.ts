import type { TableDocument, TableRecord } from "@edgeever/shared";
import type { Bindings } from "./api-context";
import type { DatabaseAdapter } from "./storage-contract";

export type HubTableCommit = {
  workspaceId: string;
  memoId: string;
  revision: number;
  fields: TableDocument["fields"];
  puts: TableRecord[];
  previousRecordIds: readonly string[] | null;
};

type WaitUntil = (job: Promise<void>) => void;
type DoorbellKind = "ticket" | "message";
type RegistryEntry = {
  id: string;
  person: string;
  agent: string;
  url: string;
  secretBinding: string;
  enabled: boolean;
  intake: boolean;
};

const LOG = "[hub-doorbell]";
const DEFAULT_TICKET_MEMO_ID = "memo_b3933eed15b24ad684518ea45a636aca";
const DEFAULT_MESSAGE_MEMO_ID = "memo_6a3e1b3f39564a0e946d670ef20adc53";
const SECRET_BINDING = /^EDGE_EVER_TEAM_DOORBELL_SECRET_[A-Z0-9_]+$/;
const SEND_TIMEOUT_MS = 2000;

const originHost = (value: string | undefined): string => {
  if (!value) return "";
  try { return new URL(value).host; } catch { return ""; }
};

const errorName = (error: unknown): string => error instanceof Error ? error.name : "unknown";

const logSkip = (reason: string, detail?: Record<string, string | number | boolean>): void => {
  if (detail) console.warn(LOG, "skipped:", reason, detail);
  else console.warn(LOG, "skipped:", reason);
};

const envString = (env: Bindings, name: string): string | undefined => {
  const value = (env as Bindings & Record<string, unknown>)[name];
  return typeof value === "string" ? value : undefined;
};

const doorbellConfigured = (env: Bindings): boolean => Boolean(
  env.EDGE_EVER_TEAM_DOORBELL_ENABLED
  || env.EDGE_EVER_TEAM_DOORBELL_ORIGIN
  || env.EDGE_EVER_TEAM_DOORBELL_REGISTRY
  || env.EDGE_EVER_TEAM_DOORBELL_TICKET_MEMO_ID
  || env.EDGE_EVER_TEAM_DOORBELL_MESSAGE_MEMO_ID
  || env.EDGE_EVER_TEAM_DOORBELL_RING_TESTS,
);

const ticketMemoId = (env: Bindings): string =>
  env.EDGE_EVER_TEAM_DOORBELL_TICKET_MEMO_ID?.trim() || DEFAULT_TICKET_MEMO_ID;

const messageMemoId = (env: Bindings): string =>
  env.EDGE_EVER_TEAM_DOORBELL_MESSAGE_MEMO_ID?.trim() || DEFAULT_MESSAGE_MEMO_ID;

const httpsEndpoint = (value: string): URL | undefined => {
  try {
    const endpoint = new URL(value);
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password) return undefined;
    return endpoint;
  } catch {
    return undefined;
  }
};

const parseRegistry = (raw: string | undefined): RegistryEntry[] | undefined => {
  if (!raw?.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return undefined;
    const entries: RegistryEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") return undefined;
      const row = item as Record<string, unknown>;
      if (typeof row.id !== "string" || !row.id.trim()
        || typeof row.person !== "string" || !row.person.trim()
        || typeof row.agent !== "string" || !row.agent.trim()
        || typeof row.url !== "string"
        || typeof row.secret_binding !== "string"
        || typeof row.enabled !== "boolean"
        || typeof row.intake !== "boolean") {
        return undefined;
      }
      entries.push({
        id: row.id.trim(),
        person: row.person.trim(),
        agent: row.agent.trim(),
        url: row.url,
        secretBinding: row.secret_binding,
        enabled: row.enabled,
        intake: row.intake,
      });
    }
    return entries;
  } catch {
    return undefined;
  }
};

const uniqueField = (fields: TableDocument["fields"], name: string): string | undefined => {
  const matches = fields.filter(field => field.name === name);
  return matches.length === 1 ? matches[0].id : undefined;
};

const cellText = (value: unknown): string => typeof value === "string" ? value.trim() : "";

const checkboxChecked = (value: unknown): boolean => value === true || value === "true";

const personName = (value: unknown): string | undefined => {
  const name = cellText(value);
  return name ? name : undefined;
};

export const readExistingTableRecordIds = async (
  db: DatabaseAdapter, workspaceId: string, memoId: string, recordIds: readonly string[],
): Promise<string[] | null> => {
  try {
    if (!recordIds.length) return [];
    const rows = await db.prepare(
      `SELECT record_id FROM ee_table_records
       WHERE workspace_id = ? AND table_id = ? AND record_id IN (SELECT value FROM json_each(?))`,
    ).bind(workspaceId, memoId, JSON.stringify(recordIds)).all<{ record_id: string }>();
    return rows.results.map(row => row.record_id);
  } catch (error) {
    console.warn(LOG, "previous record lookup failed", errorName(error));
    return null;
  }
};

// Team doorbell is opt-in and origin-locked. Destinations come only from the
// registry, never from table titles or message text.
const attachTeamHubDoorbell = (env: Bindings, origin: string, waitUntil: WaitUntil): Bindings => {
  const configured = doorbellConfigured(env);
  const registry = parseRegistry(env.EDGE_EVER_TEAM_DOORBELL_REGISTRY);
  if (env.EDGE_EVER_TEAM_DOORBELL_ENABLED !== "true" || env.EDGE_EVER_DEMO_MODE?.trim().toLowerCase() === "true"
    || !env.EDGE_EVER_TEAM_DOORBELL_ORIGIN || origin !== env.EDGE_EVER_TEAM_DOORBELL_ORIGIN
    || !registry || !env.publicNetworkFetch) {
    if (configured) {
      if (env.EDGE_EVER_TEAM_DOORBELL_ENABLED !== "true") {
        logSkip("disabled", { enabled: env.EDGE_EVER_TEAM_DOORBELL_ENABLED ?? "" });
      } else if (env.EDGE_EVER_DEMO_MODE?.trim().toLowerCase() === "true") {
        logSkip("demo_mode");
      } else if (!env.EDGE_EVER_TEAM_DOORBELL_ORIGIN) {
        logSkip("origin_unset");
      } else if (origin !== env.EDGE_EVER_TEAM_DOORBELL_ORIGIN) {
        logSkip("origin_mismatch", {
          actualOrigin: origin,
          expectedOrigin: env.EDGE_EVER_TEAM_DOORBELL_ORIGIN,
          actualHost: originHost(origin),
          expectedHost: originHost(env.EDGE_EVER_TEAM_DOORBELL_ORIGIN),
        });
      } else if (!registry) {
        logSkip("registry_invalid");
      } else if (!env.publicNetworkFetch) {
        logSkip("no_fetch");
      }
    }
    return env;
  }
  const fetchPublic = env.publicNetworkFetch;
  const tickets = ticketMemoId(env);
  const messages = messageMemoId(env);
  const ringTests = env.EDGE_EVER_TEAM_DOORBELL_RING_TESTS === "true";
  const original = env.storage.db;
  console.info(LOG, "attached", { originHost: originHost(origin), registrySize: registry.length });
  const db: DatabaseAdapter = {
    prepare: original.prepare.bind(original),
    batch: original.batch.bind(original),
    wantsHubTableCommit: (_workspace, memo) => memo === tickets || memo === messages,
    hubTableCommitted(commit) {
      try {
        const kind: DoorbellKind | undefined = commit.memoId === tickets ? "ticket"
          : commit.memoId === messages ? "message" : undefined;
        console.info(LOG, "hook ran", {
          revision: commit.revision,
          puts: commit.puts.length,
          kind: kind ?? "",
        });
        if (!kind || !Number.isSafeInteger(commit.revision) || commit.revision < 0) {
          logSkip(!kind ? "memo_mismatch" : "revision_invalid", { revision: commit.revision });
          return;
        }
        const jobs = collectSendJobs(env, registry, commit, kind, ringTests);
        const retry = retryStore(env, original);
        for (const job of jobs) {
          const send = deliverDoorbell(retry, fetchPublic, job.endpoint, job.secret, job.body, job.entryId, job.pending);
          void send.then(() => undefined, error => {
            console.warn(LOG, "waitUntil rejection", errorName(error));
          });
          try {
            waitUntil(send);
          } catch (error) {
            console.warn(LOG, "waitUntil threw", errorName(error));
          }
        }
        if (jobs.length) console.info(LOG, "send scheduled", { revision: commit.revision, sends: jobs.length, kind });
      } catch (error) {
        console.warn(LOG, "commit handler error", errorName(error));
      }
    },
  };
  return { ...env, storage: { ...env.storage, db } };
};

type RetryKind = "ticket" | "message" | "personal_ticket";
type PendingRef = { kind: RetryKind; entryId: string; workspaceId: string; memoId: string; recordId: string; recordRef: string };
type SendJob = { endpoint: string; secret: Uint8Array<ArrayBuffer>; body: string; entryId: string; pending: PendingRef };
type SendOutcome = { ok: boolean; status: string };

function collectSendJobs(
  env: Bindings, registry: RegistryEntry[], commit: HubTableCommit, kind: DoorbellKind, ringTests: boolean,
): SendJob[] {
  const targetName = kind === "ticket" ? "接手人" : "收件人";
  const requesterName = kind === "ticket" ? "建單人" : "寄件人";
  const testName = kind === "ticket" ? "測試單" : "測試訊息";
  const refName = kind === "ticket" ? "單號" : "訊息編號";
  const statusName = "狀態";
  const targetField = uniqueField(commit.fields, targetName);
  const requesterField = uniqueField(commit.fields, requesterName);
  const testField = uniqueField(commit.fields, testName);
  const refField = uniqueField(commit.fields, refName);
  const statusField = uniqueField(commit.fields, statusName);
  if (!targetField || !requesterField || !testField || !refField || !statusField) {
    logSkip("fields_missing", {
      target: Boolean(targetField),
      requester: Boolean(requesterField),
      test: Boolean(testField),
      recordRef: Boolean(refField),
      status: Boolean(statusField),
    });
    return [];
  }
  if (kind === "message" && commit.previousRecordIds === null) {
    logSkip("previous_records_unknown");
    return [];
  }
  const previous = new Set(commit.previousRecordIds ?? []);
  const expectedStatus = kind === "ticket" ? "已指派" : "未讀";
  const expectedPrefix = kind === "ticket" ? "TH-" : "MSG-";
  const jobs: SendJob[] = [];
  for (const row of commit.puts) {
    if (kind === "message" && previous.has(row.id)) continue;
    if (!ringTests && checkboxChecked(row.cells[testField])) {
      logSkip("test_row", { kind });
      continue;
    }
    const targetPerson = personName(row.cells[targetField]);
    const requestingPerson = personName(row.cells[requesterField]) ?? "";
    const recordRef = cellText(row.cells[refField]);
    if (!targetPerson || row.cells[statusField] !== expectedStatus || !recordRef.startsWith(expectedPrefix)) {
      continue;
    }
    const matches = registry.filter(entry => entry.enabled && entry.intake && entry.person === targetPerson);
    if (!matches.length) {
      logSkip("no_intake_target", { kind });
      continue;
    }
    for (const entry of matches) {
      if (!SECRET_BINDING.test(entry.secretBinding)) {
        logSkip("secret_binding_rejected", { entryId: entry.id });
        continue;
      }
      const secretText = envString(env, entry.secretBinding);
      if (!secretText) {
        logSkip("secret_unset", { entryId: entry.id, secretLength: 0 });
        continue;
      }
      const secret = new TextEncoder().encode(secretText);
      if (secret.length < 32) {
        logSkip("secret_too_short", { entryId: entry.id, secretLength: secret.length });
        continue;
      }
      const endpoint = httpsEndpoint(entry.url);
      if (!endpoint) {
        logSkip("url_rejected", { entryId: entry.id });
        continue;
      }
      const body = JSON.stringify({
        event_id: crypto.randomUUID(),
        timestamp: Math.floor(Date.now() / 1000),
        table_revision: commit.revision,
        kind,
        record_ref: recordRef,
        target_person: targetPerson,
        requesting_person: requestingPerson,
        target_agent: entry.agent,
      });
      jobs.push({ endpoint: endpoint.href, secret, body, entryId: entry.id, pending: {
        kind, entryId: entry.id, workspaceId: commit.workspaceId, memoId: commit.memoId,
        recordId: row.id, recordRef,
      } });
    }
  }
  if (!jobs.length) logSkip("no_matching_row", { puts: commit.puts.length, kind });
  return jobs;
}

export const changedTableRows = (before: TableDocument | null, after: TableDocument): TableRecord[] => {
  const old = new Map(before?.records.map(row => [row.id, row.cells]));
  return after.records.filter(row => {
    const prior = old.get(row.id);
    if (!prior) return true;
    const keys = new Set([...Object.keys(prior), ...Object.keys(row.cells)]);
    return [...keys].some(key => JSON.stringify(prior[key]) !== JSON.stringify(row.cells[key]));
  });
};

async function sendDoorbell(
  fetchPublic: NonNullable<Bindings["publicNetworkFetch"]>, endpoint: string, secret: Uint8Array<ArrayBuffer>,
  body: string, entryId: string,
): Promise<SendOutcome> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let outcome: SendOutcome = { ok: false, status: "not_sent" };
  try {
    const work = (async () => {
      const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
      const signature = [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
      if (abort.signal.aborted) {
        console.warn(LOG, "send aborted before fetch", { entryId });
        outcome = { ok: false, status: "aborted" };
        return;
      }
      // compatibility_date 2026-06-26 rejects redirect:"error" before the request is sent.
      // manual never follows; Workers return the 3xx, browsers may return opaqueredirect.
      const response = await fetchPublic(endpoint, { method: "POST", body, redirect: "manual",
        signal: abort.signal, headers: { "Content-Type": "application/json", "X-EdgeEver-Signature": "sha256=" + signature } });
      if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
        console.warn(LOG, "send failed", "redirect", { status: response.status, entryId });
        await response.body?.cancel();
        outcome = { ok: false, status: "redirect_" + response.status };
        return;
      }
      console.info(LOG, "fetch result", { status: response.status, entryId });
      await response.body?.cancel();
      outcome = { ok: response.status >= 200 && response.status < 300, status: String(response.status) };
    })();
    await Promise.race([work, new Promise<void>(resolve => {
      timer = setTimeout(() => { timedOut = true; abort.abort(); resolve(); }, SEND_TIMEOUT_MS);
    })]);
    if (timedOut) console.warn(LOG, "send timed out", { entryId });
    return timedOut ? { ok: false, status: "timeout" } : outcome;
  } catch (error) {
    console.warn(LOG, "send failed", errorName(error), { entryId });
    return timedOut ? { ok: false, status: "timeout" } : { ok: false, status: "error_" + errorName(error) };
  }
  finally { if (timer !== undefined) clearTimeout(timer); }
}

// --- Failed ring retry (JUY-47) ----------------------------------------------
// A ring that gets a non-2xx answer, a redirect, a timeout or a network error is
// stored in D1 (references only) and retried by the 5-minute cron with backoff.
// Before each retry the record is re-read: it must still be in the ringing state,
// with the same assignee/recipient, the same destination entry, and not a test row.
// Rows are dropped when delivered, ineligible, or older than 24 h.
// Off-switch: EDGE_EVER_TEAM_DOORBELL_RETRY_ENABLED="false" restores send-once behaviour.
const RETRY_TABLE_SQL = [
  "CREATE TABLE IF NOT EXISTS ee_hub_doorbell_pending ("
    + " id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('ticket','message','personal_ticket')),"
    + " entry_id TEXT NOT NULL, workspace_id TEXT NOT NULL, memo_id TEXT NOT NULL, record_id TEXT NOT NULL,"
    + " record_ref TEXT NOT NULL, attempts INTEGER NOT NULL, first_failed_at INTEGER NOT NULL,"
    + " next_attempt_at INTEGER NOT NULL, lease_until INTEGER NOT NULL DEFAULT 0, last_status TEXT NOT NULL DEFAULT '',"
    + " UNIQUE(kind, entry_id, memo_id, record_id))",
  "CREATE INDEX IF NOT EXISTS ee_hub_doorbell_pending_due ON ee_hub_doorbell_pending(next_attempt_at)",
];
const RETRY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const RETRY_BASE_MS = 5 * 60 * 1000;
const RETRY_MAX_DELAY_MS = 60 * 60 * 1000;
const RETRY_LEASE_MS = 4 * 60 * 1000;
const RETRY_BATCH = 25;

type RetryStore = { db: DatabaseAdapter };

const retryStore = (env: Bindings, db: DatabaseAdapter): RetryStore | undefined => {
  if (envString(env, "EDGE_EVER_TEAM_DOORBELL_RETRY_ENABLED") === "false") return undefined;
  if (env.EDGE_EVER_TEAM_DOORBELL_ENABLED !== "true") return undefined;
  return { db };
};

const retryDelayMs = (attempts: number): number =>
  Math.min(RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1), RETRY_MAX_DELAY_MS);

const pendingId = (ref: PendingRef): string => [ref.kind, ref.entryId, ref.memoId, ref.recordId].join("\u0000");

const retryTablesReady = new WeakSet<DatabaseAdapter>();
const ensureRetryTable = async (db: DatabaseAdapter): Promise<void> => {
  if (retryTablesReady.has(db)) return;
  for (const sql of RETRY_TABLE_SQL) await db.prepare(sql).run();
  retryTablesReady.add(db);
};

async function recordFailedRing(store: RetryStore, ref: PendingRef, status: string, now: number): Promise<void> {
  await ensureRetryTable(store.db);
  await store.db.prepare(
    "INSERT INTO ee_hub_doorbell_pending (id, kind, entry_id, workspace_id, memo_id, record_id, record_ref,"
    + " attempts, first_failed_at, next_attempt_at, lease_until, last_status)"
    + " VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 0, ?)"
    + " ON CONFLICT(kind, entry_id, memo_id, record_id) DO UPDATE SET"
    + " attempts = attempts + 1, last_status = excluded.last_status",
  ).bind(pendingId(ref), ref.kind, ref.entryId, ref.workspaceId, ref.memoId, ref.recordId, ref.recordRef,
    now, now + RETRY_BASE_MS, status.slice(0, 40)).run();
  console.warn(LOG, "retry queued", { entryId: ref.entryId, kind: ref.kind, recordRef: ref.recordRef, status });
}

async function clearPendingRing(store: RetryStore, ref: PendingRef): Promise<void> {
  try {
    await ensureRetryTable(store.db);
    await store.db.prepare("DELETE FROM ee_hub_doorbell_pending WHERE id = ?").bind(pendingId(ref)).run();
  } catch (error) {
    console.warn(LOG, "retry clear failed", errorName(error), { entryId: ref.entryId });
  }
}

// Sends one ring. On success clears any pending retry for the same destination and
// record (so a later edit that rang successfully is not rung again by the cron).
// On failure stores it for the cron. Storage errors never change the send itself.
async function deliverDoorbell(
  store: RetryStore | undefined, fetchPublic: NonNullable<Bindings["publicNetworkFetch"]>,
  endpoint: string, secret: Uint8Array<ArrayBuffer>, body: string, entryId: string, ref: PendingRef,
): Promise<void> {
  const outcome = await sendDoorbell(fetchPublic, endpoint, secret, body, entryId);
  if (!store) return;
  if (outcome.ok) {
    await clearPendingRing(store, ref);
    return;
  }
  try {
    await recordFailedRing(store, ref, outcome.status, Date.now());
  } catch (error) {
    console.warn(LOG, "retry store failed", errorName(error), { entryId });
  }
}

export const signalHubTableCommit = (db: DatabaseAdapter, commit: HubTableCommit): void => {
  try {
    if (!db.hubTableCommitted) {
      console.info(LOG, "hook missing after save", { revision: commit.revision, puts: commit.puts.length });
      return;
    }
    console.info(LOG, "hook invoked after save", { revision: commit.revision, puts: commit.puts.length });
    db.hubTableCommitted(commit);
  } catch (error) {
    console.warn(LOG, "hook threw after save", errorName(error));
  }
};

// --- Personal hub doorbell on the team site (JUY-38) -------------------------
// Opt-in via EDGE_EVER_TEAM_PERSONAL_DOORBELL_MEMO_ID + _REGISTRY. When either is
// unset the team doorbell behaves exactly as before. Personal hub tables live in
// workspaces on this same Worker, so the team site can ring them. Destinations
// come only from the registry.
// Registry: JSON array of {id, agent, assignees[], url, secret_binding, enabled}
// plus optional memo_id and workspace_id. Entries without memo_id use MEMO_ID.
// Matching is limited to entries for the memo (and workspace, if set) that was written.
// Payload: event_id, timestamp, table_revision, kind="personal_ticket", record_ref, target_agent.
type TeamPersonalRoute = {
  id: string;
  agent: string;
  assignees: string[];
  url: string;
  secretBinding: string;
  enabled: boolean;
  memoId?: string;
  workspaceId?: string;
};

const TEAM_PERSONAL_SECRET_BINDING = /^EDGE_EVER_TEAM_PERSONAL_DOORBELL_SECRET_[A-Z0-9_]+$/;
const TEAM_PERSONAL_TEST_MARK = /TEST|測試/i;
const TEAM_PERSONAL_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

const parseTeamPersonalRegistry = (raw: string | undefined): TeamPersonalRoute[] | undefined => {
  if (!raw?.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return undefined;
    const routes: TeamPersonalRoute[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") return undefined;
      const row = item as Record<string, unknown>;
      if (typeof row.id !== "string" || !row.id.trim()
        || typeof row.agent !== "string" || !row.agent.trim()
        || !Array.isArray(row.assignees) || !row.assignees.length
        || row.assignees.some(a => typeof a !== "string" || !a.trim())
        || typeof row.url !== "string" || typeof row.secret_binding !== "string"
        || typeof row.enabled !== "boolean") return undefined;
      if (row.memo_id !== undefined && (typeof row.memo_id !== "string" || !row.memo_id.trim())) return undefined;
      if (row.workspace_id !== undefined && (typeof row.workspace_id !== "string" || !row.workspace_id.trim())) {
        return undefined;
      }
      routes.push({
        id: row.id.trim(), agent: row.agent.trim(),
        assignees: (row.assignees as string[]).map(a => a.trim()),
        url: row.url, secretBinding: row.secret_binding, enabled: row.enabled,
        ...(typeof row.memo_id === "string" ? { memoId: row.memo_id.trim() } : {}),
        ...(typeof row.workspace_id === "string" ? { workspaceId: row.workspace_id.trim() } : {}),
      });
    }
    return routes;
  } catch {
    return undefined;
  }
};

const teamPersonalRouteMemoId = (route: TeamPersonalRoute, defaultMemoId: string): string =>
  route.memoId || defaultMemoId;

const teamPersonalRouteMatches = (
  route: TeamPersonalRoute, defaultMemoId: string, workspaceId: string, memoId: string,
): boolean => teamPersonalRouteMemoId(route, defaultMemoId) === memoId
  && (!route.workspaceId || route.workspaceId === workspaceId);

const teamPersonalWatchesMemo = (
  routes: TeamPersonalRoute[], defaultMemoId: string, memoId: string,
): boolean => memoId === defaultMemoId || routes.some(route => route.memoId === memoId);

const teamPersonalEndpoint = (value: string): URL | undefined => {
  try {
    const endpoint = new URL(value);
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.hash
      || endpoint.search || endpoint.pathname !== "/doorbell" || endpoint.port) return undefined;
    return endpoint;
  } catch {
    return undefined;
  }
};

const routeTeamPersonalAgents = (
  env: Bindings, fetchPublic: NonNullable<Bindings["publicNetworkFetch"]>, waitUntil: WaitUntil,
  commit: HubTableCommit, routes: TeamPersonalRoute[],
): void => {
  const target = uniqueField(commit.fields, "指派目標 Agent");
  const status = uniqueField(commit.fields, "狀態");
  const refField = uniqueField(commit.fields, "單號／關聯卡號");
  const titleField = uniqueField(commit.fields, "任務標題");
  if (!target || !status || !refField || !titleField) {
    logSkip("team_personal_fields_missing", {
      target: Boolean(target), status: Boolean(status), ref: Boolean(refField), title: Boolean(titleField),
    });
    return;
  }
  const ringTests = envString(env, "EDGE_EVER_TEAM_PERSONAL_DOORBELL_RING_TESTS") === "true";
  const sent = new Set<string>();
  let scheduled = 0;
  for (const row of commit.puts) {
    if (row.cells[status] !== "待接單") continue;
    const assignee = cellText(row.cells[target]);
    if (!assignee) continue;
    const ref = cellText(row.cells[refField]);
    const title = typeof row.cells[titleField] === "string" ? (row.cells[titleField] as string) : "";
    if (!TEAM_PERSONAL_REF_RE.test(ref)) {
      logSkip("team_personal_record_ref_invalid");
      continue;
    }
    if (!ringTests && (TEAM_PERSONAL_TEST_MARK.test(ref) || TEAM_PERSONAL_TEST_MARK.test(title))) {
      logSkip("team_personal_test_row");
      continue;
    }
    const matches = routes.filter(route => route.enabled && route.assignees.includes(assignee));
    if (matches.length !== 1) {
      logSkip(matches.length ? "team_personal_ambiguous_route" : "team_personal_no_route");
      continue;
    }
    const route = matches[0];
    const dedupeKey = route.id + "\u0000" + ref;
    if (sent.has(dedupeKey)) continue;
    if (!TEAM_PERSONAL_SECRET_BINDING.test(route.secretBinding)) {
      logSkip("team_personal_secret_binding_rejected", { routeId: route.id });
      continue;
    }
    const secretText = envString(env, route.secretBinding);
    if (!secretText || new TextEncoder().encode(secretText).length < 32) {
      logSkip("team_personal_secret_unset_or_short", { routeId: route.id });
      continue;
    }
    const endpoint = teamPersonalEndpoint(route.url);
    if (!endpoint) {
      logSkip("team_personal_url_rejected", { routeId: route.id });
      continue;
    }
    sent.add(dedupeKey);
    const body = JSON.stringify({
      event_id: crypto.randomUUID(),
      timestamp: Math.floor(Date.now() / 1000),
      table_revision: commit.revision,
      kind: "personal_ticket",
      record_ref: ref,
      target_agent: route.agent,
    });
    const send = deliverDoorbell(retryStore(env, env.storage.db), fetchPublic, endpoint.href,
      new TextEncoder().encode(secretText), body, route.id, {
        kind: "personal_ticket", entryId: route.id, workspaceId: commit.workspaceId, memoId: commit.memoId,
        recordId: row.id, recordRef: ref,
      });
    void send.then(() => undefined, error => {
      console.warn(LOG, "waitUntil rejection", errorName(error));
    });
    try {
      waitUntil(send);
    } catch (error) {
      console.warn(LOG, "waitUntil threw", errorName(error));
    }
    scheduled += 1;
    console.info(LOG, "team personal send scheduled", { revision: commit.revision, routeId: route.id });
  }
  if (!scheduled) logSkip("team_personal_no_matching_row", { puts: commit.puts.length });
};

export const attachHubDoorbell = (env: Bindings, origin: string, waitUntil: WaitUntil): Bindings => {
  const teamEnv = attachTeamHubDoorbell(env, origin, waitUntil);
  const memoId = envString(env, "EDGE_EVER_TEAM_PERSONAL_DOORBELL_MEMO_ID")?.trim();
  const rawRegistry = envString(env, "EDGE_EVER_TEAM_PERSONAL_DOORBELL_REGISTRY");
  if (!memoId && !rawRegistry?.trim()) return teamEnv;
  if (env.EDGE_EVER_TEAM_DOORBELL_ENABLED !== "true" || env.EDGE_EVER_DEMO_MODE?.trim().toLowerCase() === "true"
    || !env.EDGE_EVER_TEAM_DOORBELL_ORIGIN || origin !== env.EDGE_EVER_TEAM_DOORBELL_ORIGIN
    || !env.publicNetworkFetch) {
    logSkip("team_personal_disabled_or_origin");
    return teamEnv;
  }
  const routes = parseTeamPersonalRegistry(rawRegistry);
  if (!memoId || !routes) {
    logSkip(!memoId ? "team_personal_memo_unset" : "team_personal_registry_invalid");
    return teamEnv;
  }
  const watchedMemos = new Set<string>([memoId, ...routes.flatMap(route => route.memoId ? [route.memoId] : [])]);
  for (const watched of watchedMemos) {
    if (watched === ticketMemoId(env) || watched === messageMemoId(env)) {
      logSkip("team_personal_memo_conflicts_with_team_table");
      return teamEnv;
    }
  }
  const fetchPublic = env.publicNetworkFetch;
  const inner = teamEnv.storage.db;
  console.info(LOG, "team personal attached", { routes: routes.length, memos: watchedMemos.size });
  const db: DatabaseAdapter = {
    ...inner,
    prepare: inner.prepare.bind(inner),
    batch: inner.batch.bind(inner),
    wantsHubTableCommit: (workspace, memo) => routes.some(route =>
      teamPersonalRouteMatches(route, memoId, workspace, memo))
      || inner.wantsHubTableCommit?.(workspace, memo) === true,
    hubTableCommitted(commit) {
      if (teamPersonalWatchesMemo(routes, memoId, commit.memoId)) {
        try {
          if (!Number.isSafeInteger(commit.revision) || commit.revision < 0) {
            logSkip("team_personal_revision_invalid", { revision: commit.revision });
            return;
          }
          const matching = routes.filter(route =>
            teamPersonalRouteMatches(route, memoId, commit.workspaceId, commit.memoId));
          if (!matching.length) {
            logSkip("team_personal_workspace_mismatch");
            return;
          }
          routeTeamPersonalAgents(env, fetchPublic, waitUntil, commit, matching);
        } catch (error) {
          console.warn(LOG, "team personal commit handler error", errorName(error));
        }
        return;
      }
      inner.hubTableCommitted?.(commit);
    },
  };
  return { ...teamEnv, storage: { ...teamEnv.storage, db } };
};

type PendingRow = {
  id: string; kind: RetryKind; entry_id: string; workspace_id: string; memo_id: string; record_id: string;
  record_ref: string; attempts: number; first_failed_at: number;
};

type RetryTarget = { endpoint: string; secret: Uint8Array<ArrayBuffer>; body: string };

const readCurrentRow = async (
  db: DatabaseAdapter, workspaceId: string, memoId: string, recordId: string,
): Promise<{ fields: TableDocument["fields"]; cells: Record<string, unknown>; revision: number } | undefined> => {
  const row = await db.prepare(
    "SELECT r.cells_json AS cells_json, h.header_json AS header_json, h.revision AS revision"
    + " FROM ee_table_records r JOIN ee_table_heads h ON h.workspace_id = r.workspace_id AND h.table_id = r.table_id"
    + " JOIN memos m ON m.id = r.table_id AND m.is_deleted = 0"
    + " WHERE r.workspace_id = ? AND r.table_id = ? AND r.record_id = ?",
  ).bind(workspaceId, memoId, recordId).first<{ cells_json: string; header_json: string; revision: number }>();
  if (!row) return undefined;
  const header = JSON.parse(row.header_json) as { fields?: TableDocument["fields"] };
  const cells = JSON.parse(row.cells_json) as Record<string, unknown>;
  if (!Array.isArray(header.fields) || !cells || typeof cells !== "object") return undefined;
  return { fields: header.fields, cells, revision: row.revision };
};

const secretFor = (env: Bindings, binding: string, pattern: RegExp): Uint8Array<ArrayBuffer> | undefined => {
  if (!pattern.test(binding)) return undefined;
  const text = envString(env, binding);
  if (!text) return undefined;
  const secret = new TextEncoder().encode(text);
  return secret.length >= 32 ? secret : undefined;
};

// Returns the ring to send, "ineligible" to drop, or "unavailable" to try again later
// (destination temporarily misconfigured, e.g. secret missing).
const resolveRetry = async (
  env: Bindings, db: DatabaseAdapter, pending: PendingRow,
): Promise<RetryTarget | "ineligible" | "unavailable"> => {
  const current = await readCurrentRow(db, pending.workspace_id, pending.memo_id, pending.record_id);
  if (!current) return "ineligible";
  const { fields, cells, revision } = current;
  if (pending.kind === "personal_ticket") {
    const defaultMemo = envString(env, "EDGE_EVER_TEAM_PERSONAL_DOORBELL_MEMO_ID")?.trim();
    const routes = parseTeamPersonalRegistry(envString(env, "EDGE_EVER_TEAM_PERSONAL_DOORBELL_REGISTRY"));
    if (!defaultMemo || !routes) return "ineligible";
    const target = uniqueField(fields, "指派目標 Agent");
    const status = uniqueField(fields, "狀態");
    const refField = uniqueField(fields, "單號／關聯卡號");
    const titleField = uniqueField(fields, "任務標題");
    if (!target || !status || !refField || !titleField) return "ineligible";
    const assignee = cellText(cells[target]);
    const ref = cellText(cells[refField]);
    const title = typeof cells[titleField] === "string" ? (cells[titleField] as string) : "";
    const ringTests = envString(env, "EDGE_EVER_TEAM_PERSONAL_DOORBELL_RING_TESTS") === "true";
    if (cells[status] !== "待接單" || !assignee || ref !== pending.record_ref || !TEAM_PERSONAL_REF_RE.test(ref)) {
      return "ineligible";
    }
    if (!ringTests && (TEAM_PERSONAL_TEST_MARK.test(ref) || TEAM_PERSONAL_TEST_MARK.test(title))) return "ineligible";
    const matches = routes.filter(route => route.enabled
      && teamPersonalRouteMatches(route, defaultMemo, pending.workspace_id, pending.memo_id)
      && route.assignees.includes(assignee));
    if (matches.length !== 1 || matches[0].id !== pending.entry_id) return "ineligible";
    const route = matches[0];
    const secret = secretFor(env, route.secretBinding, TEAM_PERSONAL_SECRET_BINDING);
    const endpoint = teamPersonalEndpoint(route.url);
    if (!secret || !endpoint) return "unavailable";
    return { endpoint: endpoint.href, secret, body: JSON.stringify({
      event_id: crypto.randomUUID(),
      timestamp: Math.floor(Date.now() / 1000),
      table_revision: revision,
      kind: "personal_ticket",
      record_ref: ref,
      target_agent: route.agent,
    }) };
  }
  const kind = pending.kind;
  const memo = kind === "ticket" ? ticketMemoId(env) : messageMemoId(env);
  if (memo !== pending.memo_id) return "ineligible";
  const registry = parseRegistry(env.EDGE_EVER_TEAM_DOORBELL_REGISTRY);
  if (!registry) return "unavailable";
  const targetField = uniqueField(fields, kind === "ticket" ? "接手人" : "收件人");
  const requesterField = uniqueField(fields, kind === "ticket" ? "建單人" : "寄件人");
  const testField = uniqueField(fields, kind === "ticket" ? "測試單" : "測試訊息");
  const refField = uniqueField(fields, kind === "ticket" ? "單號" : "訊息編號");
  const statusField = uniqueField(fields, "狀態");
  if (!targetField || !requesterField || !testField || !refField || !statusField) return "ineligible";
  const ringTests = env.EDGE_EVER_TEAM_DOORBELL_RING_TESTS === "true";
  const targetPerson = personName(cells[targetField]);
  const ref = cellText(cells[refField]);
  const expectedStatus = kind === "ticket" ? "已指派" : "未讀";
  if (!targetPerson || cells[statusField] !== expectedStatus || ref !== pending.record_ref) return "ineligible";
  if (!ringTests && checkboxChecked(cells[testField])) return "ineligible";
  const entry = registry.find(item => item.id === pending.entry_id);
  if (!entry || !entry.enabled || !entry.intake || entry.person !== targetPerson) return "ineligible";
  const secret = secretFor(env, entry.secretBinding, SECRET_BINDING);
  const endpoint = httpsEndpoint(entry.url);
  if (!secret || !endpoint) return "unavailable";
  return { endpoint: endpoint.href, secret, body: JSON.stringify({
    event_id: crypto.randomUUID(),
    timestamp: Math.floor(Date.now() / 1000),
    table_revision: revision,
    kind,
    record_ref: ref,
    target_person: targetPerson,
    requesting_person: personName(cells[requesterField]) ?? "",
    target_agent: entry.agent,
  }) };
};

export type HubDoorbellRetrySummary = {
  checked: number; delivered: number; dropped: number; failed: number; deferred: number;
};

// Called by the 5-minute cron. Never throws.
export const retryPendingHubDoorbells = async (
  env: Bindings, now: number = Date.now(),
): Promise<HubDoorbellRetrySummary> => {
  const summary: HubDoorbellRetrySummary = { checked: 0, delivered: 0, dropped: 0, failed: 0, deferred: 0 };
  try {
    if (envString(env, "EDGE_EVER_TEAM_DOORBELL_RETRY_ENABLED") === "false") return summary;
    if (env.EDGE_EVER_TEAM_DOORBELL_ENABLED !== "true" || env.EDGE_EVER_DEMO_MODE?.trim().toLowerCase() === "true") {
      return summary;
    }
    const fetchPublic = env.publicNetworkFetch;
    if (!fetchPublic) return summary;
    const db = env.storage.db;
    const exists = await db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ee_hub_doorbell_pending'",
    ).first<{ name: string }>();
    if (!exists) return summary;
    const due = await db.prepare(
      "SELECT id, kind, entry_id, workspace_id, memo_id, record_id, record_ref, attempts, first_failed_at"
      + " FROM ee_hub_doorbell_pending WHERE next_attempt_at <= ? AND lease_until <= ?"
      + " ORDER BY next_attempt_at LIMIT ?",
    ).bind(now, now, RETRY_BATCH).all<PendingRow>();
    for (const pending of due.results) {
      const lease = await db.prepare(
        "UPDATE ee_hub_doorbell_pending SET lease_until = ? WHERE id = ? AND lease_until <= ?",
      ).bind(now + RETRY_LEASE_MS, pending.id, now).run();
      if (Number(lease.meta.changes ?? 1) === 0) continue;
      summary.checked += 1;
      const drop = async (reason: string) => {
        await db.prepare("DELETE FROM ee_hub_doorbell_pending WHERE id = ?").bind(pending.id).run();
        summary.dropped += 1;
        console.info(LOG, "retry dropped", { reason, entryId: pending.entry_id, kind: pending.kind, recordRef: pending.record_ref });
      };
      if (now - pending.first_failed_at >= RETRY_MAX_AGE_MS) {
        await drop("expired");
        continue;
      }
      let target: RetryTarget | "ineligible" | "unavailable";
      try {
        target = await resolveRetry(env, db, pending);
      } catch (error) {
        console.warn(LOG, "retry eligibility check failed", errorName(error), { entryId: pending.entry_id });
        target = "unavailable";
      }
      if (target === "ineligible") {
        await drop("ineligible");
        continue;
      }
      const attempts = pending.attempts + 1;
      const postpone = async (status: string) => {
        await db.prepare(
          "UPDATE ee_hub_doorbell_pending SET attempts = ?, next_attempt_at = ?, lease_until = 0, last_status = ? WHERE id = ?",
        ).bind(attempts, now + retryDelayMs(attempts), status.slice(0, 40), pending.id).run();
      };
      if (target === "unavailable") {
        await postpone("unavailable");
        summary.deferred += 1;
        continue;
      }
      const outcome = await sendDoorbell(fetchPublic, target.endpoint, target.secret, target.body, pending.entry_id);
      if (outcome.ok) {
        await db.prepare("DELETE FROM ee_hub_doorbell_pending WHERE id = ?").bind(pending.id).run();
        summary.delivered += 1;
        console.info(LOG, "retry delivered", { entryId: pending.entry_id, kind: pending.kind, recordRef: pending.record_ref, attempts });
      } else {
        await postpone(outcome.status);
        summary.failed += 1;
      }
    }
    if (summary.checked) console.info(LOG, "retry run", summary);
  } catch (error) {
    console.warn(LOG, "retry run failed", errorName(error));
  }
  return summary;
};
