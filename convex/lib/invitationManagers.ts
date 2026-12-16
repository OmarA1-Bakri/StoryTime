import { FAMILY_TENANT_MIGRATION_VERSION } from "@storytime/validators";
import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { requireAuthenticatedUser, requireFamilyCapability } from "../guards";
import { DomainError } from "./errors";

const membershipLimit = 25;
const assignmentLimit = 25;
const profileLimit = 25;

type DelegatedProfile = {
  familyId: Id<"families">;
  profileId: Id<"profiles">;
  displayName: string;
};

export async function readDelegatedProfiles(ctx: QueryCtx) {
  const adult = await requireAuthenticatedUser(ctx);
  const memberships = await ctx.db
    .query("familyMembers")
    .withIndex("by_adult_status", (q) => q.eq("adultUserId", adult._id).eq("status", "active"))
    .take(membershipLimit + 1);

  const profiles: DelegatedProfile[] = [];
  let truncated = memberships.length > membershipLimit;
  for (const candidate of memberships.slice(0, membershipLimit)) {
    if (candidate.role !== "guardian" || !candidate.canInviteApprovedAdults) continue;

    const assignments = await ctx.db
      .query("familyProfileAssignments")
      .withIndex("by_member_status", (q) => q.eq("memberId", candidate._id).eq("status", "active"))
      .take(assignmentLimit + 1);
    truncated ||= assignments.length > assignmentLimit;

    for (const assignment of assignments.slice(0, assignmentLimit)) {
      if (assignment.familyId !== candidate.familyId) continue;
      const profile = await ctx.db.get(assignment.profileId);
      if (
        profile?.familyId !== candidate.familyId ||
        profile.status !== "active" ||
        profile.tenantMigrationVersion !== FAMILY_TENANT_MIGRATION_VERSION
      ) {
        continue;
      }

      // Discovery uses the same view authority as invitationViews:forProfile.
      // Invitation commands still require their own recent-authentication proof.
      try {
        const { member } = await requireFamilyCapability(ctx, candidate.familyId, "profiles:view", {
          authenticatedUser: adult,
          profileId: profile._id,
          profileOwnerUserId: profile.ownerUserId,
        });
        if (member._id !== candidate._id) continue;
      } catch (error) {
        if (
          error instanceof DomainError ||
          (error instanceof Error &&
            (error.name === "ZodError" || error.message === "family_owner_invariant_broken"))
        ) {
          continue;
        }
        throw error;
      }

      if (profiles.length === profileLimit) return { profiles, truncated: true };
      profiles.push({
        familyId: candidate.familyId,
        profileId: profile._id,
        displayName: profile.displayName,
      });
    }
  }
  return { profiles, truncated };
}
