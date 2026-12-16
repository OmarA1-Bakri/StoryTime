import {
  accountDeletionRequestPayloadSchema,
  recentAuthPayloadSchema,
} from "@storytime/validators";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { requireAuthenticatedUser, requireProfileCapability } from "../guards";
import { assert } from "./errors";
import {
  createInvitationForProfile,
  requireInvitationById,
  requireInvitationManager,
  resendInvitationById,
  revokeInvitationById,
} from "./invitations";
import { requireRecentAuthentication } from "./recentAuth";
import { now } from "./time";

type CreatePayload = {
  profileId: Id<"profiles">;
  invitedUserId: Id<"users">;
  requestId: string;
};

type VersionedPayload = {
  invitationId: Id<"invitations">;
  expectedVersion: number;
  requestId: string;
};

type Command =
  | { action: "invitations:createInvitation"; payload: CreatePayload }
  | { action: "invitations:revokeInvitation"; payload: VersionedPayload }
  | { action: "invitations:resendInvitation"; payload: VersionedPayload };

type Receipt = Doc<"invitationCommandReceipts">;
export type InvitationCommandReceipt = Receipt["result"] & { requestId: string };
export type InvitationCommandResult = InvitationCommandReceipt & { token?: string };

function receiptFor(
  ctx: MutationCtx | QueryCtx,
  familyId: Id<"families">,
  actorUserId: Id<"users">,
  requestId: string,
) {
  return ctx.db
    .query("invitationCommandReceipts")
    .withIndex("by_family_actor_request", (q) =>
      q.eq("familyId", familyId).eq("actorUserId", actorUserId).eq("requestId", requestId),
    )
    .unique();
}

async function recoverReceipt(
  ctx: MutationCtx | QueryCtx,
  { familyId, profileId, requestId, result }: Receipt,
): Promise<InvitationCommandReceipt> {
  const targetId =
    result.action === "invitations:resendInvitation"
      ? result.replacedInvitationId
      : result.invitationId;
  const invitation = await requireInvitationById(ctx, targetId);
  assert(
    invitation.familyId === familyId && invitation.profileId === profileId,
    "invitation_tenancy_invalid",
    "Invitation does not belong to the authorized family and profile",
  );
  // This read uses the management capability to evaluate current role and delegation.
  await requireInvitationManager(ctx, invitation, { recentAuthenticationVerified: true });
  return { ...result, requestId };
}

export async function readInvitationCommandStatus(
  ctx: QueryCtx,
  { familyId, requestId }: { familyId: Id<"families">; requestId: string },
): Promise<InvitationCommandReceipt | null> {
  const user = await requireAuthenticatedUser(ctx);
  assert(
    accountDeletionRequestPayloadSchema.shape.requestId.safeParse(requestId).success,
    "invitation_command_invalid",
    "Invitation request ID is invalid",
  );
  const receipt = await receiptFor(ctx, familyId, user._id, requestId);
  return receipt && (await recoverReceipt(ctx, receipt));
}

export async function runInvitationCommand(
  ctx: MutationCtx,
  command: Command,
  proof: string,
): Promise<InvitationCommandResult> {
  const user = await requireAuthenticatedUser(ctx);
  assert(
    typeof proof === "string" && proof.length > 0,
    "recent_authentication_required",
    "Recent adult authentication is required",
  );
  const validated = recentAuthPayloadSchema.safeParse(command);
  assert(validated.success, "invitation_command_invalid", "Invitation command is invalid");
  const timestamp = now();
  await requireRecentAuthentication(ctx, timestamp, { ...validated.data, proof });

  const options = { nowMs: timestamp, recentAuthenticationVerified: true };
  let target: { familyId: Id<"families">; profileId: Id<"profiles">; version?: number };
  if (command.action === "invitations:createInvitation") {
    const { profile, family } = await requireProfileCapability(
      ctx,
      command.payload.profileId,
      "invites:create",
      options,
    );
    target = { familyId: family._id, profileId: profile._id };
  } else {
    const invitation = await requireInvitationById(ctx, command.payload.invitationId);
    await requireInvitationManager(ctx, invitation, options);
    target = invitation;
  }
  const { familyId, profileId } = target;
  const { requestId } = command.payload;
  const commandBinding = JSON.stringify(validated.data);
  const receipt = await receiptFor(ctx, familyId, user._id, requestId);
  if (receipt) {
    assert(
      receipt.commandBinding === commandBinding && receipt.profileId === profileId,
      "invitation_request_conflict",
      "Invitation request ID was already used for another command",
    );
    return recoverReceipt(ctx, receipt);
  }

  const commit = async (result: Receipt["result"], token?: string) => {
    await ctx.db.insert("invitationCommandReceipts", {
      familyId,
      actorUserId: user._id,
      profileId,
      requestId,
      commandBinding,
      result,
    });
    return token === undefined ? { ...result, requestId } : { ...result, requestId, token };
  };

  if (command.action === "invitations:createInvitation") {
    const { token, ...result } = await createInvitationForProfile(ctx, command.payload, options);
    return commit({ ...result, action: command.action, version: 1 }, token);
  }

  assert(
    target.version === command.payload.expectedVersion,
    "invitation_version_invalid",
    "Invitation version changed",
  );
  if (command.action === "invitations:revokeInvitation") {
    const result = await revokeInvitationById(ctx, command.payload, options);
    return commit({
      ...result,
      action: command.action,
      version: command.payload.expectedVersion + 1,
    });
  }
  const { token, ...result } = await resendInvitationById(ctx, command.payload, options);
  return commit({ ...result, action: command.action, version: 1 }, token);
}
