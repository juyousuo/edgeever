import { z } from "zod";
import { sha256 } from "./hash-utils";

export const TEAM_HUB_PATH = "/api/team-hub/v1";
const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const messageId = z.string().min(1).max(256).refine((value) => [...value].every((char) => char.charCodeAt(0) > 32 && !/\s/.test(char)));
const memberSchema = z.object({
  userId: identifier,
  museId: identifier,
  publicKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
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
    for (const field of ["userId", "museId", "publicKey", "messengerSenderId"] as const) {
      if (new Set(e.members.map((m) => m[field])).size !== e.members.length) return null;
    }
    return e;
  } catch { return null; }
}

const draftFields = {
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().min(1).max(6000),
  assigneeId: identifier.nullable(),
  collaboratorIds: z.array(identifier).max(18),
};
export const TeamHubCreateSchema = z.object({
  ...draftFields,
  source: z.object({
    channel: z.literal("messenger"),
    senderId: identifier,
    conversationId: messageId,
    messageId,
  }).strict(),
  confirmation: z.object({
    messageId,
    draftSha256: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict(),
}).strict().refine((v) => new Set(v.collaboratorIds).size === v.collaboratorIds.length);
export type TeamHubCreate = z.infer<typeof TeamHubCreateSchema>;
export const TeamHubOperationSchema = z.object({
  requestId: z.uuid(),
  expectedRevision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
}).strict();
export const TeamHubAssignSchema = TeamHubOperationSchema.extend({ assigneeId: identifier.nullable() });
export type TeamHubOperation = z.infer<typeof TeamHubOperationSchema>;
export type TeamHubAssign = z.infer<typeof TeamHubAssignSchema>;

/** Same canonical field order on both sides; invitations are a set. */
export function teamHubDraftDigest(draft: Pick<TeamHubCreate, keyof typeof draftFields>) {
  return sha256(JSON.stringify({
    title: draft.title,
    description: draft.description,
    assigneeId: draft.assigneeId,
    collaboratorIds: [...draft.collaboratorIds].sort(),
  }));
}
