import type { TableDocument, TableRecord } from "@edgeever/shared";
import type { Bindings } from "./api-context";
import { notifyCookoutOnDoorbellFailure } from "./hub-doorbell-cookout";
import type { DatabaseAdapter } from "./storage-contract";

export type HubTableCommit = {
  workspaceId: string;
  memoId: string;
  revision: number;
  fields: TableDocument["fields"];
  puts: TableRecord[];
};

type WaitUntil = (job: Promise<void>) => void;

const LOG = "[hub-doorbell]";

// --- Personal hub per-agent routing (draft, JUY-37) -------------------------
// Opt-in via EDGE_EVER_HUB_DOORBELL_REGISTRY. When unset, behaviour is exactly
// the original Grok-only pilot. Destinations come only from the registry.
type PersonalRoute = {
  id: string;
  agent: string;
  assignees: string[];
  url: string;
  secretBinding: string;
  enabled: boolean;
};

const PERSONAL_SECRET_BINDING = /^EDGE_EVER_HUB_DOORBELL_SECRET_[A-Z0-9_]+$/;
const PERSONAL_TEST_MARK = /TEST|測試/i;
const PERSONAL_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

const envText = (env: Bindings, name: string): string | undefined => {
  const value = (env as Bindings & Record<string, unknown>)[name];
  return typeof value === "string" ? value : undefined;
};

const parsePersonalRegistry = (raw: string | undefined): PersonalRoute[] | undefined => {
  if (!raw?.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return undefined;
    const routes: PersonalRoute[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") return undefined;
      const row = item as Record<string, unknown>;
      if (typeof row.id !== "string" || !row.id.trim()
        || typeof row.agent !== "string" || !row.agent.trim()
        || !Array.isArray(row.assignees) || !row.assignees.length
        || row.assignees.some(a => typeof a !== "string" || !a.trim())
        || typeof row.url !== "string" || typeof row.secret_binding !== "string"
        || typeof row.enabled !== "boolean") return undefined;
      routes.push({
        id: row.id.trim(), agent: row.agent.trim(),
        assignees: (row.assignees as string[]).map(a => a.trim()),
        url: row.url, secretBinding: row.secret_binding, enabled: row.enabled,
      });
    }
    return routes;
  } catch {
    return undefined;
  }
};

const personalEndpoint = (value: string): URL | undefined => {
  try {
    const endpoint = new URL(value);
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.hash
      || endpoint.search || endpoint.pathname !== "/doorbell" || endpoint.port) return undefined;
    return endpoint;
  } catch {
    return undefined;
  }
};

const uniqueNamed = (fields: TableDocument["fields"], name: string): string | undefined => {
  const matches = fields.filter(field => field.name === name);
  return matches.length === 1 ? matches[0].id : undefined;
};

type CookoutFallback = { env: Bindings; recordRef: string; title: string; assignee: string };

const schedule = (
  fetchPublic: NonNullable<Bindings["publicNetworkFetch"]>, waitUntil: WaitUntil,
  endpoint: string, secret: Uint8Array<ArrayBuffer>, body: string,
  fallback?: CookoutFallback,
): void => {
  const job = (async () => {
    const ok = await sendDoorbell(fetchPublic, endpoint, secret, body);
    if (!ok && fallback) {
      await notifyCookoutOnDoorbellFailure(fallback.env, fetchPublic, fallback);
    }
  })();
  void job.then(() => undefined, error => {
    console.warn(LOG, "waitUntil rejection", errorName(error));
  });
  try {
    waitUntil(job);
  } catch (error) {
    console.warn(LOG, "waitUntil threw", errorName(error));
  }
};

const routePersonalAgents = (
  env: Bindings, fetchPublic: NonNullable<Bindings["publicNetworkFetch"]>, waitUntil: WaitUntil,
  commit: HubTableCommit, target: string, status: string,
): void => {
  const routes = parsePersonalRegistry(env.EDGE_EVER_HUB_DOORBELL_REGISTRY);
  if (!routes) {
    logSkip("personal_registry_invalid");
    return;
  }
  const refField = uniqueNamed(commit.fields, "單號／關聯卡號");
  const titleField = uniqueNamed(commit.fields, "任務標題");
  if (!refField || !titleField) {
    logSkip("personal_fields_missing", { ref: Boolean(refField), title: Boolean(titleField) });
    return;
  }
  const ringTests = env.EDGE_EVER_HUB_DOORBELL_RING_TESTS === "true";
  const sent = new Set<string>();
  for (const row of commit.puts) {
    if (row.cells[status] !== "待接單") continue;
    const assignee = typeof row.cells[target] === "string" ? (row.cells[target] as string).trim() : "";
    if (!assignee || assignee === "Grok-Bot") continue; // Grok keeps the original 4-field doorbell.
    const ref = typeof row.cells[refField] === "string" ? (row.cells[refField] as string).trim() : "";
    const title = typeof row.cells[titleField] === "string" ? (row.cells[titleField] as string) : "";
    if (!PERSONAL_REF_RE.test(ref)) {
      logSkip("personal_record_ref_invalid");
      continue;
    }
    if (!ringTests && (PERSONAL_TEST_MARK.test(ref) || PERSONAL_TEST_MARK.test(title))) {
      logSkip("personal_test_row");
      continue;
    }
    const matches = routes.filter(route => route.enabled && route.assignees.includes(assignee));
    if (matches.length !== 1) {
      logSkip(matches.length ? "personal_ambiguous_route" : "personal_no_route");
      continue;
    }
    const route = matches[0];
    const dedupeKey = route.id + "\u0000" + ref;
    if (sent.has(dedupeKey)) continue;
    if (!PERSONAL_SECRET_BINDING.test(route.secretBinding)) {
      logSkip("personal_secret_binding_rejected", { routeId: route.id });
      continue;
    }
    const secretText = envText(env, route.secretBinding);
    if (!secretText || new TextEncoder().encode(secretText).length < 32) {
      logSkip("personal_secret_unset_or_short", { routeId: route.id });
      continue;
    }
    const endpoint = personalEndpoint(route.url);
    if (!endpoint) {
      logSkip("personal_url_rejected", { routeId: route.id });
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
    schedule(fetchPublic, waitUntil, endpoint.href, new TextEncoder().encode(secretText), body, {
      env, recordRef: ref, title, assignee,
    });
    console.info(LOG, "personal send scheduled", { revision: commit.revision, routeId: route.id });
  }
};

const doorbellConfigured = (env: Bindings): boolean => Boolean(
  env.EDGE_EVER_HUB_DOORBELL_ENABLED
  || env.EDGE_EVER_HUB_DOORBELL_ORIGIN
  || env.EDGE_EVER_HUB_DOORBELL_MEMO_ID
  || env.EDGE_EVER_HUB_DOORBELL_WORKSPACE_ID
  || env.EDGE_EVER_HUB_DOORBELL_URL
  || env.EDGE_EVER_HUB_DOORBELL_SECRET,
);

const originHost = (value: string | undefined): string => {
  if (!value) return "";
  try { return new URL(value).host; } catch { return ""; }
};

const errorName = (error: unknown): string => error instanceof Error ? error.name : "unknown";

const logSkip = (reason: string, detail?: Record<string, string | number | boolean>): void => {
  if (detail) console.warn(LOG, "skipped:", reason, detail);
  else console.warn(LOG, "skipped:", reason);
};

// The pilot belongs to one explicitly configured installation, workspace and
// memo. Never derive destinations or identity from user/table contents.
export const attachHubDoorbell = (env: Bindings, origin: string, waitUntil: WaitUntil): Bindings => {
  const configured = doorbellConfigured(env);
  if (env.EDGE_EVER_HUB_DOORBELL_ENABLED !== "true" || env.EDGE_EVER_DEMO_MODE?.trim().toLowerCase() === "true"
    || !env.EDGE_EVER_HUB_DOORBELL_ORIGIN || origin !== env.EDGE_EVER_HUB_DOORBELL_ORIGIN
    || !env.EDGE_EVER_HUB_DOORBELL_MEMO_ID || !env.EDGE_EVER_HUB_DOORBELL_WORKSPACE_ID
    || !env.EDGE_EVER_HUB_DOORBELL_SECRET || !env.publicNetworkFetch) {
    if (configured) {
      if (env.EDGE_EVER_HUB_DOORBELL_ENABLED !== "true") {
        logSkip("disabled", { enabled: env.EDGE_EVER_HUB_DOORBELL_ENABLED ?? "" });
      } else if (env.EDGE_EVER_DEMO_MODE?.trim().toLowerCase() === "true") {
        logSkip("demo_mode");
      } else if (!env.EDGE_EVER_HUB_DOORBELL_ORIGIN) {
        logSkip("origin_unset");
      } else if (origin !== env.EDGE_EVER_HUB_DOORBELL_ORIGIN) {
        logSkip("origin_mismatch", {
          actualOrigin: origin,
          expectedOrigin: env.EDGE_EVER_HUB_DOORBELL_ORIGIN,
          actualHost: originHost(origin),
          expectedHost: originHost(env.EDGE_EVER_HUB_DOORBELL_ORIGIN),
        });
      } else if (!env.EDGE_EVER_HUB_DOORBELL_MEMO_ID) {
        logSkip("memo_unset");
      } else if (!env.EDGE_EVER_HUB_DOORBELL_WORKSPACE_ID) {
        logSkip("workspace_unset");
      } else if (!env.EDGE_EVER_HUB_DOORBELL_SECRET) {
        logSkip("secret_unset", { secretLength: 0 });
      } else if (!env.publicNetworkFetch) {
        logSkip("no_fetch");
      }
    }
    return env;
  }
  const secret = new TextEncoder().encode(env.EDGE_EVER_HUB_DOORBELL_SECRET);
  if (secret.length < 32) {
    logSkip("secret_too_short", { secretLength: secret.length });
    return env;
  }
  let endpoint: URL;
  try {
    endpoint = new URL(env.EDGE_EVER_HUB_DOORBELL_URL ?? "");
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.hash
      || endpoint.search || endpoint.pathname !== "/doorbell" || endpoint.port) {
      logSkip("url_rejected", {
        protocol: endpoint.protocol,
        pathname: endpoint.pathname,
        hasPort: Boolean(endpoint.port),
        hasSearch: Boolean(endpoint.search),
        hasHash: Boolean(endpoint.hash),
        hasUserinfo: Boolean(endpoint.username || endpoint.password),
      });
      return env;
    }
  } catch (error) {
    logSkip("url_invalid", { error: errorName(error) });
    return env;
  }
  const fetchPublic = env.publicNetworkFetch;
  const memoId = env.EDGE_EVER_HUB_DOORBELL_MEMO_ID;
  const workspaceId = env.EDGE_EVER_HUB_DOORBELL_WORKSPACE_ID;
  const original = env.storage.db;
  console.info(LOG, "attached", { originHost: originHost(origin) });
  const db: DatabaseAdapter = {
    prepare: original.prepare.bind(original),
    batch: original.batch.bind(original),
    wantsHubTableCommit: (workspace, memo) => workspace === workspaceId && memo === memoId,
    hubTableCommitted(commit) {
      try {
        console.info(LOG, "hook ran", {
          revision: commit.revision,
          puts: commit.puts.length,
          workspaceMatch: commit.workspaceId === workspaceId,
          memoMatch: commit.memoId === memoId,
        });
        if (commit.workspaceId !== workspaceId || commit.memoId !== memoId
          || !Number.isSafeInteger(commit.revision) || commit.revision < 0) {
          logSkip(commit.workspaceId !== workspaceId || commit.memoId !== memoId
            ? "memo_or_workspace_mismatch" : "revision_invalid", {
            workspaceMatch: commit.workspaceId === workspaceId,
            memoMatch: commit.memoId === memoId,
            revision: commit.revision,
          });
          return;
        }
        const target = uniqueSelect(commit.fields, "指派目標 Agent");
        const status = uniqueSelect(commit.fields, "狀態");
        const notify = uniqueSelect(commit.fields, "通知狀態");
        if (!target || !status || !notify) {
          logSkip("fields_missing", {
            target: Boolean(target),
            status: Boolean(status),
            notify: Boolean(notify),
          });
          return;
        }
        if (env.EDGE_EVER_HUB_DOORBELL_REGISTRY) {
          try {
            routePersonalAgents(env, fetchPublic, waitUntil, commit, target, status);
          } catch (error) {
            console.warn(LOG, "personal routing error", errorName(error));
          }
        }
        const matched = commit.puts.some(row => row.cells[target] === "Grok-Bot"
          && (row.cells[status] === "待接單" || row.cells[notify] === "待通知 Ben"));
        if (!matched) {
          logSkip("no_matching_row", {
            puts: commit.puts.length,
            assigneeMatch: commit.puts.some(row => row.cells[target] === "Grok-Bot"),
            statusMatch: commit.puts.some(row => row.cells[status] === "待接單"),
            notifyMatch: commit.puts.some(row => row.cells[notify] === "待通知 Ben"),
          });
          return;
        }
        // Exactly these four fields; no memo id, row id, content or other metadata.
        const body = JSON.stringify({
          event_id: crypto.randomUUID(), timestamp: Math.floor(Date.now() / 1000),
          target_agent: "Grok-Bot", table_revision: commit.revision,
        });
        const grokFallbacks = grokCookoutFallbacks(env, commit, target, status);
        const job = (async () => {
          const ok = await sendDoorbell(fetchPublic, endpoint.href, secret, body);
          if (!ok) {
            for (const fallback of grokFallbacks) {
              await notifyCookoutOnDoorbellFailure(env, fetchPublic, fallback);
            }
          }
        })();
        void job.then(() => undefined, error => {
          console.warn(LOG, "waitUntil rejection", errorName(error));
        });
        try {
          waitUntil(job);
        } catch (error) {
          console.warn(LOG, "waitUntil threw", errorName(error));
        }
        console.info(LOG, "send scheduled", { revision: commit.revision });
      } catch (error) {
        console.warn(LOG, "commit handler error", errorName(error));
      }
    },
  };
  return { ...env, storage: { ...env.storage, db } };
};

function uniqueSelect(fields: TableDocument["fields"], name: string): string | undefined {
  const matches = fields.filter(field => field.name === name && field.type === "select");
  return matches.length === 1 ? matches[0].id : undefined;
}

const grokCookoutFallbacks = (
  env: Bindings, commit: HubTableCommit, target: string, status: string,
): CookoutFallback[] => {
  const refField = uniqueNamed(commit.fields, "單號／關聯卡號");
  const titleField = uniqueNamed(commit.fields, "任務標題");
  if (!refField || !titleField) return [];
  const fallbacks: CookoutFallback[] = [];
  const seen = new Set<string>();
  for (const row of commit.puts) {
    if (row.cells[target] !== "Grok-Bot" || row.cells[status] !== "待接單") continue;
    const ref = typeof row.cells[refField] === "string" ? (row.cells[refField] as string).trim() : "";
    const title = typeof row.cells[titleField] === "string" ? (row.cells[titleField] as string) : "";
    if (!PERSONAL_REF_RE.test(ref) || seen.has(ref)) continue;
    seen.add(ref);
    fallbacks.push({ env, recordRef: ref, title, assignee: "Grok-Bot" });
  }
  return fallbacks;
};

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
  fetchPublic: NonNullable<Bindings["publicNetworkFetch"]>, endpoint: string, secret: Uint8Array<ArrayBuffer>, body: string,
): Promise<boolean> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let ok = false;
  try {
    const work = (async () => {
      const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
      const signature = [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
      if (abort.signal.aborted) {
        console.warn(LOG, "send aborted before fetch");
        return;
      }
      // compatibility_date 2026-06-26 rejects redirect:"error" before the request is sent.
      // manual never follows; Workers return the 3xx, browsers may return opaqueredirect.
      const response = await fetchPublic(endpoint, { method: "POST", body, redirect: "manual",
        signal: abort.signal, headers: { "Content-Type": "application/json", "X-EdgeEver-Signature": "sha256=" + signature } });
      if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
        console.warn(LOG, "send failed", "redirect", { status: response.status });
        await response.body?.cancel();
        return;
      }
      console.info(LOG, "fetch result", { status: response.status });
      await response.body?.cancel();
      ok = response.status >= 200 && response.status < 300;
    })();
    await Promise.race([work, new Promise<void>(resolve => {
      timer = setTimeout(() => { timedOut = true; abort.abort(); resolve(); }, 2000);
    })]);
    if (timedOut) {
      console.warn(LOG, "send timed out");
      return false;
    }
    return ok;
  } catch (error) {
    console.warn(LOG, "send failed", errorName(error));
    return false;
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
