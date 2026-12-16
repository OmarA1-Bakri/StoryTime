import {
  accountDeletionRequestPayloadSchema,
  isRecentAuthProofForAction,
  memberRemovalPayloadSchema,
  recentAuthPayloadSchema,
} from "@storytime/validators/src/recentAuth";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { z } from "zod";
import {
  AdultReverificationError,
  tokenMatchesAdultSession,
  type ReverificationClerkSession,
  type ReverificationCommand,
  type ReverificationContext,
} from "./adultReverification";

const createAction = "invitations:createInvitation";
const revokeAction = "invitations:revokeInvitation";
const replaceAction = "invitations:resendInvitation";
export const removeMemberAction = "profileMembers:removeMember";
export type MemberRemovalCommand = Extract<
  ReverificationCommand,
  { action: typeof removeMemberAction }
>;
export type InvitationCommand = Extract<
  ReverificationCommand,
  { action: typeof createAction | typeof revokeAction | typeof replaceAction }
>;
type VersionedCommand = Exclude<InvitationCommand, { action: typeof createAction }>;

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const requestId = accountDeletionRequestPayloadSchema.shape.requestId;
const timestamp = z.number().int().nonnegative().max(8_640_000_000_000_000);
const version = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const code = z.string().regex(/^[0-9a-f]{64}$/);

const selfView = z.object({ userId: id }).strict();
const delegatedView = z
  .object({
    profiles: z
      .array(
        z
          .object({
            familyId: id,
            profileId: id,
            displayName: z.string().trim().min(1).max(128),
          })
          .strict(),
      )
      .refine((items) => new Set(items.map(({ profileId }) => profileId)).size === items.length),
    truncated: z.boolean(),
  })
  .strict();
const profileView = z
  .object({
    role: z.enum(["owner", "guardian"]),
    history: z.array(
      z
        .object({
          invitationId: id,
          invitedUserId: id,
          status: z.enum(["accepted", "declined", "expired", "revoked", "superseded"]),
          updatedAt: timestamp,
        })
        .strict(),
    ),
    adults: z.array(z.object({ userId: id, assignmentId: id, updatedAt: timestamp }).strict()),
    truncated: z.boolean(),
  })
  .strict()
  .refine(({ role, adults }) => role === "owner" || adults.length === 0);
const pendingView = z.array(
  z
    .object({
      invitationId: id,
      profileId: id,
      invitedUserId: id,
      invitedByUserId: id,
      role: z.literal("approved_adult"),
      status: z.literal("pending"),
      expiresAt: timestamp,
      createdAt: timestamp,
      updatedAt: timestamp,
      version: version.max(Number.MAX_SAFE_INTEGER - 1),
    })
    .strict(),
);
const receiptFields = { invitationId: id, requestId };
const issuedFields = {
  ...receiptFields,
  status: z.literal("pending"),
  version: z.literal(1),
  expiresAt: timestamp,
};
const created = z.object({ ...issuedFields, action: z.literal(createAction) }).strict();
const replaced = z
  .object({ ...issuedFields, action: z.literal(replaceAction), replacedInvitationId: id })
  .strict();
const revoked = z
  .object({
    ...receiptFields,
    action: z.literal(revokeAction),
    status: z.literal("revoked"),
    version,
  })
  .strict();
const receipt = z.discriminatedUnion("action", [created, revoked, replaced]);
const result = z.discriminatedUnion("action", [
  created.extend({ token: code.optional() }),
  revoked,
  replaced.extend({ token: code.optional() }),
]);
const accepted = z
  .object({ invitationId: id, status: z.literal("accepted"), membershipId: id, assignmentId: id })
  .strict();
const declined = z.object({ invitationId: id, status: z.literal("declined") }).strict();
const removalReceipt = memberRemovalPayloadSchema
  .extend({ status: z.literal("revoked"), revokedAt: timestamp })
  .strict();

const self = makeFunctionReference<"query", Record<string, never>, unknown>("invitationViews:self");
const delegated = makeFunctionReference<"query", Record<string, never>, unknown>(
  "invitationManagers:delegatedProfiles",
);
const profile = makeFunctionReference<"query", { profileId: string }, unknown>(
  "invitationViews:forProfile",
);
const pending = makeFunctionReference<"query", { profileId: string }, unknown>(
  "invitations:listPendingInvitations",
);
const commandStatus = makeFunctionReference<
  "query",
  { familyId: string; requestId: string },
  unknown
>("invitations:commandStatus");
const removalStatus = makeFunctionReference<
  "query",
  { familyId: string; requestId: string },
  unknown
>("profileMembers:removalStatus");
const removeMember = makeFunctionReference<
  "mutation",
  MemberRemovalCommand["payload"] & { recentAuthProof: string },
  unknown
>(removeMemberAction);
const create = makeFunctionReference<
  "mutation",
  Extract<InvitationCommand, { action: typeof createAction }>["payload"] & {
    recentAuthProof: string;
  },
  unknown
>(createAction);
const revoke = makeFunctionReference<
  "mutation",
  VersionedCommand["payload"] & { recentAuthProof: string },
  unknown
>(revokeAction);
const replace = makeFunctionReference<
  "mutation",
  VersionedCommand["payload"] & { recentAuthProof: string },
  unknown
>(replaceAction);
const accept = makeFunctionReference<"mutation", { token: string }, unknown>(
  "invitations:acceptInvitation",
);
const decline = makeFunctionReference<"mutation", { token: string }, unknown>(
  "invitations:declineInvitation",
);

export type InvitationReceipt = z.infer<typeof receipt>;
export type InvitationResult = z.infer<typeof result>;
export type MemberRemovalReceipt = z.infer<typeof removalReceipt>;
export type InvitationProfileView = z.infer<typeof profileView> & {
  pending: z.infer<typeof pendingView>;
};

function matchReceipt<T extends InvitationReceipt>(value: T, command: InvitationCommand): T {
  if (value.action === command.action && value.requestId === command.payload.requestId) {
    if (command.action === createAction) return value;
    if (
      value.action === replaceAction &&
      value.replacedInvitationId === command.payload.invitationId &&
      value.invitationId !== value.replacedInvitationId
    )
      return value;
    if (
      value.action === revokeAction &&
      value.invitationId === command.payload.invitationId &&
      value.version === command.payload.expectedVersion + 1
    )
      return value;
  }
  throw new Error("Invitation response did not match the request");
}

function matchRemovalReceipt(value: unknown, payload: MemberRemovalCommand["payload"]) {
  const parsed = removalReceipt.parse(value);
  if (
    parsed.requestId !== payload.requestId ||
    parsed.profileId !== payload.profileId ||
    parsed.memberUserId !== payload.memberUserId ||
    parsed.assignmentId !== payload.assignmentId ||
    parsed.expectedUpdatedAt !== payload.expectedUpdatedAt
  ) {
    throw new Error("Removal response did not match the request");
  }
  return parsed;
}

export function normalizeInvitationCode(value: string) {
  const parsed = code.safeParse(value.trim().toLowerCase());
  return parsed.success ? parsed.data : null;
}

export function normalizeInvitationAdultId(value: string) {
  const parsed = id.safeParse(value.trim());
  return parsed.success ? parsed.data : null;
}

function errorCode(error: unknown): string | undefined {
  if (!(error instanceof ConvexError)) return undefined;
  const data: unknown = error.data;
  if (typeof data === "string") return data;
  if (typeof data === "object" && data !== null && "code" in data && typeof data.code === "string")
    return data.code;
  return undefined;
}

const changedCodes = new Set([
  "invitation_already_pending",
  "invitation_unavailable",
  "invitation_not_found",
  "invitation_not_pending",
  "invitation_status_invalid",
  "invitation_version_invalid",
  "member_removal_stale",
  "member_removal_request_conflict",
]);
const deniedCodes = new Set([
  "adult_identity_deleted",
  "adult_identity_inactive",
  "adult_not_registered",
  "authentication_required",
  "auth_required",
  "authorization_denied",
  "capability_denied",
  "child_mode_locked",
  "family_missing",
  "invitation_manage_denied",
  "invitation_denied",
  "invitation_recipient_mismatch",
  "invitation_recipient_missing",
  "invitation_recipient_inactive",
  "invitation_recipient_not_internal",
  "invitation_recipient_self",
  "invitation_recipient_already_member",
  "invitation_inviter_authority_invalid",
  "invitation_membership_revoked",
  "invitation_grant_revoked",
  "invitation_command_invalid",
  "invitation_request_conflict",
  "membership_missing",
  "profile_unavailable",
  "member_removal_denied",
  "member_removal_invalid",
]);

export function invitationFailure(error: unknown) {
  if (error instanceof AdultReverificationError) {
    return error.code === "reverification_cancelled" ||
      error.code === "reverification_session_changed"
      ? "cancelled"
      : "verification";
  }
  const reason = errorCode(error);
  if (reason === "recent_authentication_required") return "verification";
  if (reason === "invitation_expired") return "expired";
  if (reason === "invitation_token_invalid") return "invalid";
  if (reason && changedCodes.has(reason)) return "changed";
  if (reason && deniedCodes.has(reason)) return "denied";
  return "unavailable";
}

/** Bind every request to the displayed Clerk session, with no Convex logging or write queue. */
export function createInvitationTransport(input: {
  convexUrl: string;
  context: ReverificationContext;
  getToken: ReverificationClerkSession["getToken"];
  usesConvexAudience: boolean;
  isActive: () => boolean;
  fetch?: typeof fetch;
}) {
  const context = { ...input.context };
  const requireActive = () => {
    if (!input.isActive()) throw new AdultReverificationError("cancelled");
  };
  async function withClient<T>(
    run: (client: ConvexHttpClient) => Promise<T>,
    onDispatch?: () => void,
  ) {
    requireActive();
    const token = await input.getToken({
      skipCache: true,
      ...(input.usesConvexAudience ? {} : { template: "convex" }),
    });
    requireActive();
    if (!token || !tokenMatchesAdultSession(token, context))
      throw new AdultReverificationError("session_changed");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12_000);
    try {
      const client = new ConvexHttpClient(input.convexUrl, {
        auth: token,
        logger: false,
        fetch: (url, init) => {
          requireActive();
          onDispatch?.();
          return (input.fetch ?? fetch)(url, {
            ...init,
            cache: "no-store",
            signal: controller.signal,
          });
        },
      });
      const response = await run(client);
      requireActive();
      return response;
    } finally {
      clearTimeout(timeout);
    }
  }

  return {
    async self() {
      return selfView.parse(await withClient((client) => client.query(self, {})));
    },
    async delegated() {
      return delegatedView.parse(await withClient((client) => client.query(delegated, {})));
    },
    async profile(profileId: string): Promise<InvitationProfileView> {
      const args = { profileId: id.parse(profileId) };
      const [view, rows] = await withClient((client) =>
        Promise.all([client.query(profile, args), client.query(pending, args)]),
      );
      return {
        ...profileView.parse(view),
        pending: pendingView
          .refine((items) => items.every((item) => item.profileId === profileId))
          .parse(rows),
      };
    },
    async redeem(decision: "accept" | "decline", token: string) {
      const args = { token: code.parse(token) };
      const fn = decision === "accept" ? accept : decline;
      const response = await withClient((client) => client.mutation(fn, args, { skipQueue: true }));
      return decision === "accept" ? accepted.parse(response) : declined.parse(response);
    },
    async manage(command: InvitationCommand, recentAuthProof: string, onDispatch: () => void) {
      recentAuthPayloadSchema.parse(command);
      if (!isRecentAuthProofForAction(recentAuthProof, command.action))
        throw new AdultReverificationError("invalid_request");
      const response = await withClient((client) => {
        switch (command.action) {
          case createAction:
            return client.mutation(
              create,
              { ...command.payload, recentAuthProof },
              { skipQueue: true },
            );
          case revokeAction:
            return client.mutation(
              revoke,
              { ...command.payload, recentAuthProof },
              { skipQueue: true },
            );
          case replaceAction:
            return client.mutation(
              replace,
              { ...command.payload, recentAuthProof },
              { skipQueue: true },
            );
        }
      }, onDispatch);
      return matchReceipt(result.parse(response), command);
    },
    async status(familyId: string, command: InvitationCommand) {
      const args = {
        familyId: id.parse(familyId),
        requestId: requestId.parse(command.payload.requestId),
      };
      const response = await withClient((client) => client.query(commandStatus, args));
      return response === null ? null : matchReceipt(receipt.parse(response), command);
    },
    async removeMember(
      command: MemberRemovalCommand,
      recentAuthProof: string,
      onDispatch: () => void,
    ) {
      const parsed = recentAuthPayloadSchema.parse(command);
      if (
        parsed.action !== removeMemberAction ||
        !isRecentAuthProofForAction(recentAuthProof, removeMemberAction)
      )
        throw new AdultReverificationError("invalid_request");
      const target = parsed.payload;
      const response = await withClient(
        (client) =>
          client.mutation(removeMember, { ...target, recentAuthProof }, { skipQueue: true }),
        onDispatch,
      );
      return matchRemovalReceipt(response, target);
    },
    async removalStatus(familyId: string, command: MemberRemovalCommand) {
      const target = memberRemovalPayloadSchema.parse(command.payload);
      const args = { familyId: id.parse(familyId), requestId: target.requestId };
      const response = await withClient((client) => client.query(removalStatus, args));
      return response === null ? null : matchRemovalReceipt(response, target);
    },
  };
}
