import type { TableDocument, TableRecord } from "@edgeever/shared";
import type { Bindings } from "./api-context";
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
        const job = sendDoorbell(fetchPublic, endpoint.href, secret, body);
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
    })();
    await Promise.race([work, new Promise<void>(resolve => {
      timer = setTimeout(() => { timedOut = true; abort.abort(); resolve(); }, 2000);
    })]);
    if (timedOut) console.warn(LOG, "send timed out");
  } catch (error) {
    console.warn(LOG, "send failed", errorName(error));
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
