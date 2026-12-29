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

// The pilot belongs to one explicitly configured installation, workspace and
// memo. Never derive destinations or identity from user/table contents.
export const attachHubDoorbell = (env: Bindings, origin: string, waitUntil: WaitUntil): Bindings => {
  if (env.EDGE_EVER_HUB_DOORBELL_ENABLED !== "true" || env.EDGE_EVER_DEMO_MODE?.trim().toLowerCase() === "true"
    || !env.EDGE_EVER_HUB_DOORBELL_ORIGIN || origin !== env.EDGE_EVER_HUB_DOORBELL_ORIGIN
    || !env.EDGE_EVER_HUB_DOORBELL_MEMO_ID || !env.EDGE_EVER_HUB_DOORBELL_WORKSPACE_ID
    || !env.EDGE_EVER_HUB_DOORBELL_SECRET || !env.publicNetworkFetch) return env;
  const secret = new TextEncoder().encode(env.EDGE_EVER_HUB_DOORBELL_SECRET);
  if (secret.length < 32) return env;
  let endpoint: URL;
  try {
    endpoint = new URL(env.EDGE_EVER_HUB_DOORBELL_URL ?? "");
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.hash
      || endpoint.search || endpoint.pathname !== "/doorbell" || endpoint.port) return env;
  } catch { return env; }
  const fetchPublic = env.publicNetworkFetch;
  const memoId = env.EDGE_EVER_HUB_DOORBELL_MEMO_ID;
  const workspaceId = env.EDGE_EVER_HUB_DOORBELL_WORKSPACE_ID;
  const original = env.storage.db;
  const db: DatabaseAdapter = {
    prepare: original.prepare.bind(original),
    batch: original.batch.bind(original),
    wantsHubTableCommit: (workspace, memo) => workspace === workspaceId && memo === memoId,
    hubTableCommitted(commit) {
      try {
        if (commit.workspaceId !== workspaceId || commit.memoId !== memoId
          || !Number.isSafeInteger(commit.revision) || commit.revision < 0) return;
        const target = uniqueSelect(commit.fields, "指派目標 Agent");
        const status = uniqueSelect(commit.fields, "狀態");
        const notify = uniqueSelect(commit.fields, "通知狀態");
        if (!target || !status || !notify) return;
        if (!commit.puts.some(row => row.cells[target] === "Grok-Bot"
          && (row.cells[status] === "待接單" || row.cells[notify] === "待通知 Ben"))) return;
        // Exactly these four fields; no memo id, row id, content or other metadata.
        const body = JSON.stringify({
          event_id: crypto.randomUUID(), timestamp: Math.floor(Date.now() / 1000),
          target_agent: "Grok-Bot", table_revision: commit.revision,
        });
        waitUntil(sendDoorbell(fetchPublic, endpoint.href, secret, body));
      } catch { /* best effort only: the committed write already succeeded */ }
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
  try {
    const work = (async () => {
      const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
      const signature = [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
      if (abort.signal.aborted) return;
      const response = await fetchPublic(endpoint, { method: "POST", body, redirect: "error",
        signal: abort.signal, headers: { "Content-Type": "application/json", "X-EdgeEver-Signature": "sha256=" + signature } });
      await response.body?.cancel();
    })();
    await Promise.race([work, new Promise<void>(resolve => {
      timer = setTimeout(() => { abort.abort(); resolve(); }, 2000);
    })]);
  } catch { /* no credentials, URLs, request or response data in logs */ }
  finally { if (timer !== undefined) clearTimeout(timer); }
}

export const signalHubTableCommit = (db: DatabaseAdapter, commit: HubTableCommit): void => {
  try { db.hubTableCommitted?.(commit); } catch { /* never fail a committed save */ }
};
