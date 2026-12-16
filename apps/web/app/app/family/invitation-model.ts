import {
  accountDeletionRequestPayloadSchema,
  memberRemovalPayloadSchema,
  recentAuthPayloadSchema,
} from "@storytime/validators";
import { z } from "zod";
import type { Failure } from "./model";

export const invitationId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const timestamp = z.number().int().nonnegative().max(8_640_000_000_000_000);
const version = z.number().int().positive().safe();
const requestId = accountDeletionRequestPayloadSchema.shape.requestId;
export const invitationCode = z
  .string()
  .max(128)
  .trim()
  .toLowerCase()
  .pipe(z.string().regex(/^[0-9a-f]{64}$/));
const returnedCode = z.string().regex(/^[0-9a-f]{64}$/);
const role = z.literal("approved_adult");
const pending = z.object({
  invitationId,
  profileId: invitationId,
  invitedUserId: invitationId,
  role,
  status: z.literal("pending"),
  expiresAt: timestamp,
  version,
});

export const invitationScope = z
  .object({ familyId: invitationId, profileId: invitationId })
  .strict();
export const invitationActions = [
  "invitations:createInvitation",
  "invitations:revokeInvitation",
  "invitations:resendInvitation",
] as const;
export const memberRemovalAction = "profileMembers:removeMember";
type RecentAuthCommand = z.output<typeof recentAuthPayloadSchema>;
export type InvitationCommand = Extract<
  RecentAuthCommand,
  { action: (typeof invitationActions)[number] | typeof memberRemovalAction }
>;

export function parseInvitationCommand(input: unknown): InvitationCommand | null {
  const checked = recentAuthPayloadSchema.safeParse(input);
  if (!checked.success) return null;
  const command = checked.data;
  switch (command.action) {
    case "invitations:createInvitation":
    case "invitations:revokeInvitation":
    case "invitations:resendInvitation":
    case memberRemovalAction:
      return command;
    default:
      return null;
  }
}

const newInvitation = {
  invitationId,
  requestId,
  version: z.literal(1),
  status: z.literal("pending"),
  expiresAt: timestamp,
};
const created = z.object({ action: z.literal("invitations:createInvitation"), ...newInvitation });
const revoked = z.object({
  action: z.literal("invitations:revokeInvitation"),
  invitationId,
  requestId,
  status: z.literal("revoked"),
  version,
});
const replaced = z.object({
  action: z.literal("invitations:resendInvitation"),
  ...newInvitation,
  replacedInvitationId: invitationId,
});
const receipt = z.discriminatedUnion("action", [created, revoked, replaced]);
const removalReceipt = memberRemovalPayloadSchema
  .extend({ status: z.literal("revoked"), revokedAt: timestamp })
  .strict();
const self = z.object({ userId: invitationId });
const access = z.object({
  role: z.enum(["owner", "guardian"]),
  history: z.array(
    z.object({
      invitationId,
      invitedUserId: invitationId,
      status: z.enum(["accepted", "declined", "expired", "revoked", "superseded"]),
      updatedAt: timestamp,
    }),
  ),
  adults: z.array(
    z.object({ userId: invitationId, assignmentId: invitationId, updatedAt: timestamp }),
  ),
  truncated: z.boolean(),
});

export const invitationEndpoints = {
  [memberRemovalAction]: ["mutation", removalReceipt],
  "profileMembers:removalStatus": ["query", removalReceipt.nullable()],
  "invitationManagers:delegatedProfiles": [
    "query",
    z.object({
      profiles: z.array(invitationScope.extend({ displayName: z.string() })),
      truncated: z.boolean(),
    }),
  ],
  "invitationViews:self": ["query", self],
  "invitationViews:forProfile": ["query", access],
  "invitations:listPendingInvitations": ["query", z.array(pending)],
  "invitations:commandStatus": ["query", receipt.nullable()],
  "invitations:createInvitation": ["mutation", created.extend({ token: returnedCode.optional() })],
  "invitations:revokeInvitation": ["mutation", revoked],
  "invitations:resendInvitation": ["mutation", replaced.extend({ token: returnedCode.optional() })],
  "invitations:acceptInvitation": [
    "mutation",
    z.object({
      invitationId,
      status: z.literal("accepted"),
      membershipId: invitationId,
      assignmentId: invitationId,
    }),
  ],
  "invitations:declineInvitation": [
    "mutation",
    z.object({ invitationId, status: z.literal("declined") }),
  ],
} as const;

export type InvitationScope = z.output<typeof invitationScope>;
export type InvitationReceipt = z.output<typeof receipt> | z.output<typeof removalReceipt>;
export type InvitationProfileView = z.output<typeof access> & {
  pending: z.output<typeof pending>[];
};
export type DelegatedProfiles = z.output<
  (typeof invitationEndpoints)["invitationManagers:delegatedProfiles"][1]
>;
export type InvitationFailure = {
  ok: false;
  reason: Failure | "uncertain";
  retryAfterSeconds?: number;
};
export type InvitationResult<T> = { ok: true; value: T } | InvitationFailure;
export type InvitationManagement = InvitationResult<{
  receipt: InvitationReceipt;
  code?: string;
} | null>;
export type InvitationDecision = "accept" | "decline";

export function invitationsEnabled(env: Readonly<Record<string, string | undefined>>) {
  return env.APP_ENV === "development" || env.APP_ENV === "test";
}
