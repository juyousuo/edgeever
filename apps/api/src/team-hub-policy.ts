import { z } from "zod";

export const TEAM_HUB_PATH = "/api/team-hub/v1";
export const TEAM_HUB_TOKEN = /^thm_[A-Za-z0-9_-]{43}$/;
const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const messageId = z.string().min(1).max(256).refine((value) => [...value].every((char) => char.charCodeAt(0) > 32 && !/\s/.test(char)));
const memberSchema = z.object({
  userId: identifier,
  museId: identifier,
  // Only the hash is configured; the token itself stays with the member's Muse.
  tokenSha256: z.string().regex(/^[a-f0-9]{64}$/),
  messengerSenderId: identifier,
  conversationId: messageId,
  manager: z.boolean(),
}).strict();
const enrollmentSchema = z.object({
  projectId: identifier,
  intakeEnabled: z.boolean(),
  // An operator records evidence only after verifying both the account and
  // trusted Muse host. This is not a client-supplied attestation.
  identityEvidence: z.string().min(1).max(512),
  members: z.array(memberSchema).min(2).max(20),
}).strict();
export type TeamHubEnrollment = z.infer<typeof enrollmentSchema>;
export type TeamHubMember = z.infer<typeof memberSchema>;
export type TeamHubActor = { enrollment: TeamHubEnrollment; member: TeamHubMember };

export function parseTeamHubEnrollment(value: string | undefined): TeamHubEnrollment | null {
  if (!value || value.length > 24_000) return null;
  try {
    const parsed = enrollmentSchema.safeParse(JSON.parse(value));
    if (!parsed.success) return null;
    const e = parsed.data;
    for (const field of ["userId", "museId", "tokenSha256", "messengerSenderId"] as const) {
      if (new Set(e.members.map((m) => m[field])).size !== e.members.length) return null;
    }
    return e;
  } catch { return null; }
}

export const TeamHubDraftSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().min(1).max(6000),
  assigneeId: identifier.nullable(),
  collaboratorIds: z.array(identifier).max(18),
  source: z.object({
    channel: z.literal("messenger"),
    senderId: identifier,
    conversationId: messageId,
    messageId,
  }).strict(),
}).strict().refine((v) => new Set(v.collaboratorIds).size === v.collaboratorIds.length);
export type TeamHubDraftInput = z.infer<typeof TeamHubDraftSchema>;
export const TeamHubRecoverySchema = z.object({ sourceMessageId: messageId }).strict();

// Browser forms send text only.
export const TeamHubDecisionForm = z.object({ decision: z.enum(["confirm", "decline"]) }).strict();
export const TeamHubOperationForm = z.object({
  requestId: z.uuid(),
  expectedRevision: z.string().regex(/^[1-9]\d{0,14}$/).transform(Number),
}).strict();
export const TeamHubAssignForm = TeamHubOperationForm.extend({
  assigneeId: z.union([z.literal("").transform(() => null), identifier]),
});
export type TeamHubOperation = { requestId: string; expectedRevision: number };
export type TeamHubAssign = TeamHubOperation & { assigneeId: string | null };
