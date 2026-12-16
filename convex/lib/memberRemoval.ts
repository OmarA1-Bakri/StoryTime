import {
  decideAcceptedInvitationMembershipRevocation,
  familyMemberPolicyMetadataSchema,
  familyProfileAssignmentMetadataSchema,
  memberRemovalPayloadSchema,
} from "@storytime/validators";
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import {
  requireAuthenticatedUser,
  requireFamilyCapability,
  requireOwnerMemberListing,
} from "../guards";
import { assert, DomainError } from "./errors";
import { endCallsForMemberLoss } from "./memberCallShutdown";
import { requireRecentAuthentication } from "./recentAuth";
import { now } from "./time";

type Command = {
  profileId: Id<"profiles">;
  memberUserId: Id<"users">;
  assignmentId: Id<"familyProfileAssignments">;
  expectedUpdatedAt: number;
  requestId: string;
};
type Receipt = Command & { status: "revoked"; revokedAt: number };
type Context = MutationCtx | QueryCtx;
const maxAcceptedInvitations = 32;

function receiptResult({
  requestId,
  profileId,
  memberUserId,
  assignmentId,
  expectedUpdatedAt,
  status,
  revokedAt,
}: Doc<"memberRemovalReceipts">): Receipt {
  return { requestId, profileId, memberUserId, assignmentId, expectedUpdatedAt, status, revokedAt };
}

function receiptFor(
  ctx: Context,
  familyId: Id<"families">,
  actorUserId: Id<"users">,
  requestId: string,
) {
  return ctx.db
    .query("memberRemovalReceipts")
    .withIndex("by_family_actor_request", (q) =>
      q.eq("familyId", familyId).eq("actorUserId", actorUserId).eq("requestId", requestId),
    )
    .unique();
}

export async function readMemberRemovalStatus(
  ctx: QueryCtx,
  { familyId, requestId }: { familyId: Id<"families">; requestId: string },
): Promise<Receipt | null> {
  const user = await requireAuthenticatedUser(ctx);
  assert(
    memberRemovalPayloadSchema.shape.requestId.safeParse(requestId).success,
    "member_removal_invalid",
    "Invalid removal request",
  );
  await requireFamilyCapability(ctx, familyId, "members:list", {
    authenticatedUser: user,
    profileOwnerUserId: user._id,
  });
  const receipt = await receiptFor(ctx, familyId, user._id, requestId);
  return receipt ? receiptResult(receipt) : null;
}

async function revokeAcceptedInvitations(
  ctx: MutationCtx,
  member: Doc<"familyMembers">,
  actorUserId: Id<"users">,
  timestamp: number,
) {
  const invitations = await ctx.db
    .query("invitations")
    .withIndex("by_accepted_membership_status", (q) =>
      q.eq("acceptedMembershipId", member._id).eq("status", "accepted"),
    )
    .take(maxAcceptedInvitations + 1);
  if (invitations.length > maxAcceptedInvitations) throw new Error("Member invitation limit");

  for (const invitation of invitations) {
    const decision = decideAcceptedInvitationMembershipRevocation({
      status: invitation.status,
      membershipRevoked: member.status === "revoked",
    });
    const assignment = invitation.acceptedAssignmentId
      ? await ctx.db.get(invitation.acceptedAssignmentId)
      : null;
    if (
      !decision.ok ||
      invitation.familyId !== member.familyId ||
      invitation.invitedUserId !== member.adultUserId ||
      assignment?.memberId !== member._id ||
      assignment.familyId !== member.familyId ||
      assignment.profileId !== invitation.profileId ||
      assignment.status !== "revoked" ||
      !Number.isSafeInteger(invitation.version) ||
      invitation.version < 1 ||
      !Number.isSafeInteger(invitation.version + 1)
    ) {
      throw new Error("Invalid accepted invitation binding");
    }
    await ctx.db.patch(invitation._id, {
      status: decision.to,
      version: invitation.version + 1,
      revokedAt: timestamp,
      revokedByUserId: actorUserId,
      updatedAt: timestamp,
    });
    await ctx.db.insert("auditLogs", {
      actorUserId,
      action: "invitation.revoked",
      targetType: "invitation",
      targetId: invitation._id,
      metadata: { role: invitation.role, status: decision.to, reason: decision.cascade },
      createdAt: timestamp,
    });
  }
}

export async function commitMemberRemoval(
  ctx: MutationCtx,
  command: Command,
  proof: string,
): Promise<Receipt> {
  const validated = memberRemovalPayloadSchema.safeParse(command);
  assert(validated.success, "member_removal_invalid", "Invalid removal command");
  const { family, user } = await requireOwnerMemberListing(ctx, command.profileId);
  const { profileId, memberUserId, assignmentId, expectedUpdatedAt, requestId } = command;
  const familyId = family._id;
  const actorUserId = user._id;
  assert(
    family.ownerUserId === actorUserId && actorUserId !== memberUserId,
    "member_removal_denied",
    "Removal is denied",
  );
  const timestamp = now();
  await requireRecentAuthentication(ctx, timestamp, {
    action: "profileMembers:removeMember",
    payload: validated.data,
    proof,
  });

  const receipt = await receiptFor(ctx, familyId, actorUserId, requestId);
  if (receipt) {
    assert(
      receipt.profileId === profileId &&
        receipt.memberUserId === memberUserId &&
        receipt.assignmentId === assignmentId &&
        receipt.expectedUpdatedAt === expectedUpdatedAt,
      "member_removal_request_conflict",
      "Removal request ID was already used",
    );
    return receiptResult(receipt);
  }

  const members = await ctx.db
    .query("familyMembers")
    .withIndex("by_family_adult", (q) => q.eq("familyId", familyId).eq("adultUserId", memberUserId))
    .take(2);
  const [member] = members;
  assert(
    members.length === 1 &&
      member.role === "approved_adult" &&
      member.status === "active" &&
      familyMemberPolicyMetadataSchema.safeParse(member).success,
    "member_removal_denied",
    "Removal target is unavailable",
  );
  const [assignments, grants] = await Promise.all([
    ctx.db
      .query("familyProfileAssignments")
      .withIndex("by_profile_member", (q) =>
        q.eq("profileId", profileId).eq("memberId", member._id),
      )
      .take(2),
    ctx.db
      .query("accessGrants")
      .withIndex("by_profile_adult", (q) =>
        q.eq("profileId", profileId).eq("adultUserId", memberUserId),
      )
      .take(2),
  ]);
  const [assignment] = assignments;
  const [grant] = grants;
  assert(
    assignments.length === 1 &&
      assignment._id === assignmentId &&
      assignment.familyId === familyId &&
      assignment.status === "active" &&
      familyProfileAssignmentMetadataSchema.safeParse(assignment).success &&
      grants.length <= 1 &&
      grant?.role !== "owner",
    "member_removal_denied",
    "Removal target is unavailable",
  );
  assert(
    assignment.updatedAt === expectedUpdatedAt,
    "member_removal_stale",
    "Removal target changed",
  );

  const revocation = {
    status: "revoked" as const,
    revokedAt: timestamp,
    revokedByUserId: actorUserId,
    updatedAt: timestamp,
  };
  await ctx.db.patch(assignmentId, revocation);
  if (grant && grant.status !== "revoked") {
    await ctx.db.patch(grant._id, { status: "revoked", updatedAt: timestamp });
  }
  const sibling = await ctx.db
    .query("familyProfileAssignments")
    .withIndex("by_member_status", (q) => q.eq("memberId", member._id).eq("status", "active"))
    .first();
  if (sibling && sibling.familyId !== familyId)
    throw new Error("Invalid sibling assignment tenant");
  if (!sibling) {
    await ctx.db.patch(member._id, revocation);
    await revokeAcceptedInvitations(ctx, { ...member, ...revocation }, actorUserId, timestamp);
  }

  await endCallsForMemberLoss(ctx, {
    familyId,
    profileId,
    memberUserId,
    assignmentId,
    actorUserId,
    now: timestamp,
  });
  await ctx.db.insert("auditLogs", {
    actorUserId,
    action: "member.profile_assignment_revoked",
    targetType: "familyProfileAssignment",
    targetId: assignmentId,
    metadata: { familyId, profileId, memberUserId, membershipRevoked: !sibling },
    createdAt: timestamp,
  });
  const result: Receipt = { ...command, status: "revoked", revokedAt: timestamp };
  await ctx.db.insert("memberRemovalReceipts", { familyId, actorUserId, ...result });
  return result;
}

export async function atPublicMemberRemovalBoundary<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof DomainError) {
      switch (error.code) {
        case "recent_authentication_required":
        case "member_removal_invalid":
        case "member_removal_stale":
        case "member_removal_request_conflict":
          throw new ConvexError({ code: error.code });
        default:
          throw new ConvexError({ code: "member_removal_denied" });
      }
    }
    if (error instanceof Error && error.message === "family_owner_invariant_broken") {
      throw new ConvexError({ code: "member_removal_denied" });
    }
    throw new ConvexError({ code: "member_removal_unavailable" });
  }
}
