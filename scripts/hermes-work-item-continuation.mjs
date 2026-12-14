import { createHash } from "node:crypto";

// Adapter boundary for the JYS durable session authority, not a shell runner.
// Only a trusted host may supply the immutable registration or the three ports.
export const JYS_EXACT_AUTHORITY = "jys-hermes-session-authority-v1";
const id = /^[A-Za-z0-9][A-Za-z0-9_:.@-]{0,159}$/;
const receiptId = /^wi-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const positiveInt = (n) => Number.isSafeInteger(n) && n > 0;
const validId = (s) => typeof s === "string" && id.test(s);
const bindingFields = ["workspaceId", "executorId", "taskId", "taskRevision", "profileId", "sessionId", "promptId", "generation", "summary"];

export function digestWorkItemBinding(item) {
  if (!item || !bindingFields.filter(k => !["generation", "taskRevision", "summary"].includes(k)).every(k => validId(item[k]))
    || !positiveInt(item.taskRevision) || !positiveInt(item.generation)
    || typeof item.summary !== "string" || !/^[^\p{C}]{1,500}$/u.test(item.summary) || item.summary.trim() !== item.summary) return null;
  return createHash("sha256").update(JSON.stringify(["edgeever-jys-work-item-v1", ...bindingFields.map(k => item[k])])).digest("hex");
}

const samePrompt = (waiting, target) => waiting?.transport === JYS_EXACT_AUTHORITY
  && waiting.state === "waiting_for_approval" && waiting.kind === "approval"
  && waiting.profileId === target.profileId && waiting.sessionId === target.sessionId
  && waiting.promptId === target.promptId && waiting.generation === target.generation
  && Array.isArray(waiting.choices) && waiting.choices.includes("once");

const outcome = (state) => ({state});

/**
 * journal.reserve must be a durable compare-and-set for (workspace, task, revision);
 * it cannot be a cache or a per-app latch. authority.pending/approveOnce are from the
 * same verified, enrolled owner connection. No generic API, Agent message, or legacy
 * FIFO transport may be wrapped as JYS_EXACT_AUTHORITY. Do not retry ambiguous I/O.
 */
export async function continueEnrolledWorkItem({target, receipt, receipts, authority, journal, now = Date.now}) {
  const digest = digestWorkItemBinding(target);
  if (!digest || target.instructionSha !== digest || !receipt || !receiptId.test(receipt.id)
    || receipt.taskId !== target.taskId || receipt.version !== target.taskRevision || !positiveInt(receipt.expiresAt)) {
    return outcome("binding_mismatch");
  }
  if (receipt.expiresAt <= now()) return outcome("expired");
  let waiting;
  try {
    waiting = await authority.pending(target);
  } catch {
    return outcome("authority_unavailable");
  }
  if (!samePrompt(waiting, target)) return outcome("not_the_waiting_prompt");

  // Status only tells us when to request the authoritative single-use receipt, never when to resume.
  let status;
  try {
    status = await receipts.status(receipt.id);
  } catch {
    return outcome("status_unavailable");
  }
  if (status?.statusOnly !== true || status.id !== receipt.id || status.taskId !== target.taskId
    || status.version !== target.taskRevision) return outcome("status_mismatch");
  if (status.state !== "approved") return outcome("not_approved");
  if (receipt.expiresAt <= now()) return outcome("expired");
  const key = JSON.stringify([target.workspaceId, target.taskId, target.taskRevision]);
  try {
    if (!await journal.reserve(key, {receiptId:receipt.id, digest})) return outcome("already_reserved");
  } catch {
    return outcome("reservation_unavailable");
  }

  // Keep the reservation if either response is lost. A human can reconcile with the actual
  // authoritative session; do not attempt an automatic retry or apply through Buzz.
  let claimed;
  try {
    claimed = await receipts.claim(receipt.id, {taskId:target.taskId,taskRevision:target.taskRevision,instructionSha:digest});
  } catch {
    return outcome("claim_unconfirmed");
  }
  if (claimed?.statusOnly === true || claimed?.mode !== undefined || claimed?.id !== receipt.id || claimed.taskId !== target.taskId || claimed.version !== target.taskRevision
    || claimed.instructionSha !== digest || claimed.decision !== "approve" || claimed.source !== "edgeever-owner"
    || !positiveInt(claimed.decidedAt) || claimed.decidedAt > now() || claimed.decidedAt >= receipt.expiresAt) {
    return outcome("claim_not_authoritative");
  }
  if (receipt.expiresAt <= now()) return outcome("expired_after_claim");
  try {
    // The real JYS authority must enforce the exact pending prompt + generation again atomically.
    const result = await authority.approveOnce({
      profileId:target.profileId, sessionId:target.sessionId, promptId:target.promptId, generation:target.generation,
    });
    if (result?.confirmed !== true || result.sessionId !== target.sessionId || result.promptId !== target.promptId
      || result.generation !== target.generation) return outcome("native_settlement_unconfirmed");
  } catch {
    return outcome("native_settlement_unconfirmed");
  }
  return outcome("native_approval_confirmed");
}
