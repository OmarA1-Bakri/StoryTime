import {
  authorizeFamilyCapability,
  FAMILY_TENANT_MIGRATION_VERSION,
  familyMemberPolicyMetadataSchema,
  familyProfileAssignmentMetadataSchema,
  familyTenantMetadataSchema,
} from "@storytime/validators";
import type { FamilyCapability } from "@storytime/validators";
import type { UserIdentity } from "convex/server";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { requireAdultSession } from "./lib/childMode";
import { assert, DomainError } from "./lib/errors";
import { requireCanonicalOwnerMembership } from "./lib/familyMembership";

type FamilyCapabilityOptions = {
  profileId?: Id<"profiles">;
  profileOwnerUserId?: Id<"users">;
  recentAuthenticationVerified?: boolean;
  consentVerified?: boolean;
  entitlementVerified?: boolean;
  authenticatedUser?: Doc<"users">;
};

export async function requireAuthenticatedUser(ctx: QueryCtx | MutationCtx) {
  return activeAdultFor(ctx, await requireAdultSession(ctx));
}

/** Identity alone carries no adult permissions during a handed-off session. */
export async function requireAuthenticatedAdultIdentity(ctx: QueryCtx | MutationCtx) {
  const identity = await ctx.auth.getUserIdentity();
  assert(identity, "authentication_required", "Adult authentication is required");
  return activeAdultFor(ctx, identity);
}

async function activeAdultFor(ctx: QueryCtx | MutationCtx, identity: UserIdentity) {
  const user = await ctx.db
    .query("users")
    .withIndex("by_auth_subject", (q) => q.eq("authSubject", identity.subject))
    .unique();
  assert(
    user &&
      user.status === "active" &&
      user.identityStatus !== "disabled" &&
      user.identityStatus !== "deleted",
    "adult_not_registered",
    "Authenticated adult is not registered",
  );
  return user;
}

export async function requireFamilyCapability(
  ctx: QueryCtx | MutationCtx,
  familyId: Id<"families">,
  capability: FamilyCapability,
  options: FamilyCapabilityOptions = {},
) {
  // An explicit actor is a server-resolved participant evaluated by a scoped or internal caller.
  const user = options.authenticatedUser ?? (await requireAuthenticatedUser(ctx));
  const family = await ctx.db.get(familyId);
  assert(family && family.status === "active", "family_missing", "Active family is missing");
  familyTenantMetadataSchema.parse(family);

  await requireCanonicalOwnerMembership(ctx, family);

  assert(
    options.profileOwnerUserId === undefined || family.ownerUserId === options.profileOwnerUserId,
    "profile_tenant_mismatch",
    "Profile does not belong to the family owner",
  );

  const memberships = await ctx.db
    .query("familyMembers")
    .withIndex("by_family_adult", (q) => q.eq("familyId", familyId).eq("adultUserId", user._id))
    .take(2);
  assert(memberships.length === 1, "membership_missing", "Family membership is missing");
  const storedMembership = memberships[0];
  familyMemberPolicyMetadataSchema.parse(storedMembership);

  let profileAssigned = false;
  let replayPermitted = false;
  if (options.profileId) {
    const assignments = await ctx.db
      .query("familyProfileAssignments")
      .withIndex("by_profile_member", (q) =>
        q.eq("profileId", options.profileId!).eq("memberId", storedMembership._id),
      )
      .take(2);
    assert(
      assignments.length <= 1,
      "profile_assignment_conflict",
      "Profile assignment is not canonical",
    );
    const assignment = assignments[0];
    if (assignment) {
      familyProfileAssignmentMetadataSchema.parse(assignment);
      assert(
        assignment.familyId === familyId &&
          assignment.profileId === options.profileId &&
          assignment.memberId === storedMembership._id,
        "profile_assignment_invalid",
        "Profile assignment is invalid",
      );
      profileAssigned = assignment.status === "active";
      replayPermitted = assignment.replayPermitted;
    }
  }

  const decision = authorizeFamilyCapability({
    role: storedMembership.role,
    status: storedMembership.status,
    capability,
    profileAssigned,
    delegatedInvite: storedMembership.canInviteApprovedAdults,
    replayPermitted,
    recentAuthenticationVerified: options.recentAuthenticationVerified,
    consentVerified: options.consentVerified,
    entitlementVerified: options.entitlementVerified,
  });
  assert(
    decision.allowed,
    decision.allowed ? "capability_denied" : decision.reason,
    "Family capability is denied",
  );

  return { family, member: storedMembership };
}

async function requireActiveProfile(ctx: QueryCtx | MutationCtx, profileId: Id<"profiles">) {
  const profile = await ctx.db.get(profileId);
  const familyId = profile?.familyId;
  assert(
    profile &&
      familyId &&
      profile.status === "active" &&
      profile.tenantMigrationVersion === FAMILY_TENANT_MIGRATION_VERSION,
    "profile_unavailable",
    "Profile is unavailable or has not completed tenant migration",
  );
  return { profile, familyId, ownerUserId: profile.ownerUserId };
}

export async function requireProfileCapability(
  ctx: QueryCtx | MutationCtx,
  profileId: Id<"profiles">,
  capability: FamilyCapability,
  gates: FamilyCapabilityOptions = {},
) {
  const user = await requireAuthenticatedUser(ctx);
  const { profile, familyId, ownerUserId } = await requireActiveProfile(ctx, profileId);
  const authorization = await requireFamilyCapability(ctx, familyId, capability, {
    ...gates,
    consentVerified: gates.consentVerified,
    profileId,
    profileOwnerUserId: ownerUserId,
    authenticatedUser: user,
  });
  return { user, profile, ...authorization };
}

export async function requireOwnerMemberListing(
  ctx: QueryCtx | MutationCtx,
  profileId: Id<"profiles">,
) {
  const user = await requireAuthenticatedUser(ctx);
  const { profile, familyId, ownerUserId } = await requireActiveProfile(ctx, profileId);
  const authorization = await requireFamilyCapability(ctx, familyId, "members:list", {
    profileOwnerUserId: ownerUserId,
    authenticatedUser: user,
  });
  return { user, profile, ...authorization };
}

export async function canListOwnedProfileFamily(
  ctx: QueryCtx,
  familyId: Id<"families">,
  user: Doc<"users">,
) {
  try {
    await requireFamilyCapability(ctx, familyId, "profiles:view", {
      profileOwnerUserId: user._id,
      authenticatedUser: user,
    });
    return true;
  } catch (error) {
    if (error instanceof DomainError && error.code === "family_missing") return false;
    throw error;
  }
}
