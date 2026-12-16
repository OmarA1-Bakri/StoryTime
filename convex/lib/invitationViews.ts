import {
  familyMemberPolicyMetadataSchema,
  familyProfileAssignmentMetadataSchema,
  INVITATION_POLICY_VERSION,
  INVITATION_SCHEMA_VERSION,
} from "@storytime/validators";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { requireAuthenticatedUser, requireProfileCapability } from "../guards";
import { assert } from "./errors";

const terminalStatuses = ["accepted", "declined", "expired", "revoked", "superseded"] as const;
const historyLimit = 25;
const adultLimit = 25;
const assignmentScanLimit = 100;

export async function readInvitationSelf(ctx: QueryCtx) {
  const user = await requireAuthenticatedUser(ctx);
  return { userId: user._id };
}

function validTimestamp(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

async function readHistory(
  ctx: QueryCtx,
  familyId: Id<"families">,
  profileId: Id<"profiles">,
  issuerId?: Id<"users">,
) {
  const results = await Promise.all(
    terminalStatuses.map(async (status) => {
      const scoped = issuerId
        ? ctx.db
            .query("invitations")
            .withIndex("by_family_profile_issuer_status_updated", (q) =>
              q
                .eq("familyId", familyId)
                .eq("profileId", profileId)
                .eq("invitedByUserId", issuerId)
                .eq("status", status),
            )
        : ctx.db
            .query("invitations")
            .withIndex("by_family_profile_status_updated", (q) =>
              q.eq("familyId", familyId).eq("profileId", profileId).eq("status", status),
            );
      const rows = await scoped.order("desc").take(historyLimit + 1);
      const entries = rows
        .slice(0, historyLimit)
        .filter(
          (row) =>
            row.schemaVersion === INVITATION_SCHEMA_VERSION &&
            row.policyVersion === INVITATION_POLICY_VERSION &&
            validTimestamp(row.updatedAt),
        )
        .map((row) => ({
          invitationId: row._id,
          invitedUserId: row.invitedUserId,
          status,
          updatedAt: row.updatedAt,
        }));
      return { entries, truncated: rows.length > historyLimit };
    }),
  );

  const entries = results
    .flatMap((result) => result.entries)
    .sort((left, right) => right.updatedAt - left.updatedAt);
  return {
    entries: entries.slice(0, historyLimit),
    truncated: entries.length > historyLimit || results.some((result) => result.truncated),
  };
}

async function currentApprovedAdult(ctx: QueryCtx, assignment: Doc<"familyProfileAssignments">) {
  if (
    assignment.status !== "active" ||
    !familyProfileAssignmentMetadataSchema.safeParse(assignment).success ||
    !validTimestamp(assignment.updatedAt)
  ) {
    return null;
  }

  const member = await ctx.db.get(assignment.memberId);
  if (
    !member ||
    member.familyId !== assignment.familyId ||
    member.role !== "approved_adult" ||
    member.status !== "active" ||
    !familyMemberPolicyMetadataSchema.safeParse(member).success
  ) {
    return null;
  }

  // Both independent keys must resolve uniquely, including any conflicting revoked rows.
  const [memberships, assignments, adult] = await Promise.all([
    ctx.db
      .query("familyMembers")
      .withIndex("by_family_adult", (q) =>
        q.eq("familyId", assignment.familyId).eq("adultUserId", member.adultUserId),
      )
      .take(2),
    ctx.db
      .query("familyProfileAssignments")
      .withIndex("by_profile_member", (q) =>
        q.eq("profileId", assignment.profileId).eq("memberId", member._id),
      )
      .take(2),
    ctx.db.get(member.adultUserId),
  ]);
  if (
    memberships.length !== 1 ||
    memberships[0]._id !== member._id ||
    assignments.length !== 1 ||
    assignments[0]._id !== assignment._id ||
    adult?.status !== "active" ||
    adult.identityStatus === "disabled" ||
    adult.identityStatus === "deleted"
  ) {
    return null;
  }

  return { userId: adult._id, assignmentId: assignment._id, updatedAt: assignment.updatedAt };
}

async function readApprovedAdults(
  ctx: QueryCtx,
  familyId: Id<"families">,
  profileId: Id<"profiles">,
) {
  const candidates = await ctx.db
    .query("familyProfileAssignments")
    .withIndex("by_family_profile", (q) => q.eq("familyId", familyId).eq("profileId", profileId))
    .order("desc")
    .take(assignmentScanLimit + 1);
  const adults = (
    await Promise.all(
      candidates
        .slice(0, assignmentScanLimit)
        .map((assignment) => currentApprovedAdult(ctx, assignment)),
    )
  ).filter((adult) => adult !== null);

  return {
    entries: adults.slice(0, adultLimit),
    truncated: candidates.length > assignmentScanLimit || adults.length > adultLimit,
  };
}

export async function readInvitationProfile(
  ctx: QueryCtx,
  { profileId }: { profileId: Id<"profiles"> },
) {
  const { user, member, family } = await requireProfileCapability(ctx, profileId, "profiles:view");
  const role = member.role;
  assert(
    role === "owner" || role === "guardian",
    "capability_denied",
    "Only the owner or a delegated guardian can view invitations",
  );
  assert(
    role === "owner" || member.canInviteApprovedAdults,
    "invite_delegation_required",
    "Guardian invitation delegation is required",
  );

  const [history, adults] = await Promise.all([
    readHistory(ctx, family._id, profileId, role === "guardian" ? user._id : undefined),
    role === "owner"
      ? readApprovedAdults(ctx, family._id, profileId)
      : { entries: [], truncated: false },
  ]);
  return {
    role,
    history: history.entries,
    adults: adults.entries,
    truncated: history.truncated || adults.truncated,
  };
}
