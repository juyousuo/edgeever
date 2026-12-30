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
        for (const job of jobs) {
          const send = sendDoorbell(fetchPublic, job.endpoint, job.secret, job.body, job.entryId);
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

type SendJob = { endpoint: string; secret: Uint8Array<ArrayBuffer>; body: string; entryId: string };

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
      jobs.push({ endpoint: endpoint.href, secret, body, entryId: entry.id });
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
): Promise<void> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const work = (async () => {
      const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
      const signature = [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
      if (abort.signal.aborted) {
        console.warn(LOG, "send aborted before fetch", { entryId });
        return;
      }
      // compatibility_date 2026-06-26 rejects redirect:"error" before the request is sent.
      // manual never follows; Workers return the 3xx, browsers may return opaqueredirect.
      const response = await fetchPublic(endpoint, { method: "POST", body, redirect: "manual",
        signal: abort.signal, headers: { "Content-Type": "application/json", "X-EdgeEver-Signature": "sha256=" + signature } });
      if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
        console.warn(LOG, "send failed", "redirect", { status: response.status, entryId });
        await response.body?.cancel();
        return;
      }
      console.info(LOG, "fetch result", { status: response.status, entryId });
      await response.body?.cancel();
    })();
    await Promise.race([work, new Promise<void>(resolve => {
      timer = setTimeout(() => { timedOut = true; abort.abort(); resolve(); }, SEND_TIMEOUT_MS);
    })]);
    if (timedOut) console.warn(LOG, "send timed out", { entryId });
  } catch (error) {
    console.warn(LOG, "send failed", errorName(error), { entryId });
  }
  finally { if (timer !== undefined) clearTimeout(timer); }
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
    const send = sendDoorbell(fetchPublic, endpoint.href, new TextEncoder().encode(secretText), body, route.id);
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
