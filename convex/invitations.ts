import { v } from "convex/values";
import { internalMutation, mutation, query } from "./_generated/server";
import { readInvitationCommandStatus, runInvitationCommand } from "./lib/invitationCommands";
import { atPublicInvitationBoundary } from "./lib/invitationErrors";
import {
  acceptInvitationByToken,
  declineInvitationByToken,
  INVITATION_EXPIRY_BATCH_SIZE,
  listPendingInvitationsForProfile,
  reconcileExpiredInvitations,
} from "./lib/invitations";

export const createInvitation = mutation({
  args: {
    profileId: v.id("profiles"),
    invitedUserId: v.id("users"),
    requestId: v.string(),
    recentAuthProof: v.string(),
  },
  handler: (ctx, { recentAuthProof, ...payload }) =>
    atPublicInvitationBoundary("manage", () =>
      runInvitationCommand(
        ctx,
        { action: "invitations:createInvitation", payload },
        recentAuthProof,
      ),
    ),
});

export const acceptInvitation = mutation({
  args: { token: v.string() },
  handler: (ctx, args) =>
    atPublicInvitationBoundary("respond", () => acceptInvitationByToken(ctx, args)),
});

export const declineInvitation = mutation({
  args: { token: v.string() },
  handler: (ctx, args) =>
    atPublicInvitationBoundary("respond", () => declineInvitationByToken(ctx, args)),
});

const versionedCommandArgs = {
  invitationId: v.id("invitations"),
  expectedVersion: v.number(),
  requestId: v.string(),
  recentAuthProof: v.string(),
};

export const revokeInvitation = mutation({
  args: versionedCommandArgs,
  handler: (ctx, { recentAuthProof, ...payload }) =>
    atPublicInvitationBoundary("manage", () =>
      runInvitationCommand(
        ctx,
        { action: "invitations:revokeInvitation", payload },
        recentAuthProof,
      ),
    ),
});

export const resendInvitation = mutation({
  args: versionedCommandArgs,
  handler: (ctx, { recentAuthProof, ...payload }) =>
    atPublicInvitationBoundary("manage", () =>
      runInvitationCommand(
        ctx,
        { action: "invitations:resendInvitation", payload },
        recentAuthProof,
      ),
    ),
});

export const commandStatus = query({
  args: { familyId: v.id("families"), requestId: v.string() },
  handler: readInvitationCommandStatus,
});

export const listPendingInvitations = query({
  args: { profileId: v.id("profiles") },
  handler: async (ctx, args) => {
    return await listPendingInvitationsForProfile(ctx, args);
  },
});

export const reconcileExpired = internalMutation({
  args: { batchSize: v.optional(v.number()) },
  handler: async (ctx, args) => {
    return await reconcileExpiredInvitations(ctx, args.batchSize ?? INVITATION_EXPIRY_BATCH_SIZE);
  },
});

/**
 * Short aliases kept for compatibility with the legacy profileInvites stubs and the plan
 * vocabulary. They are the same Convex function objects.
 */
export const createInvite = createInvitation;
export const acceptInvite = acceptInvitation;
export const declineInvite = declineInvitation;
export const revokeInvite = revokeInvitation;
export const resendInvite = resendInvitation;
export const listPendingInvites = listPendingInvitations;
