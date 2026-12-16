import { FAMILY_TENANT_MIGRATION_VERSION } from "@storytime/validators";
import { ZodError } from "zod";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { requireFamilyCapability } from "../guards";
import { optionalAdultSession } from "./chapterVault";
import { DomainError } from "./errors";

export async function resolveProfileDeletionAuthority(
  ctx: QueryCtx | MutationCtx,
  profileId: Id<"profiles">,
  mode: "request" | "receipt",
) {
  const session = await optionalAdultSession(ctx);
  if (!session) return null;

  const profile = await ctx.db.get(profileId);
  if (
    !profile?.familyId ||
    profile._id !== profileId ||
    profile.status !== (mode === "request" ? "active" : "archived") ||
    profile.tenantMigrationVersion !== FAMILY_TENANT_MIGRATION_VERSION
  ) {
    return null;
  }

  try {
    // Profile management supplies the owner or assigned-guardian role check. The caller must
    // consume fresh action-bound proof before creating a deletion request.
    const { family } = await requireFamilyCapability(ctx, profile.familyId, "profiles:manage", {
      authenticatedUser: session.adult,
      profileId,
      profileOwnerUserId: profile.ownerUserId,
    });
    return { ...session, family, profile };
  } catch (error) {
    if (
      error instanceof DomainError ||
      error instanceof ZodError ||
      (error instanceof Error && error.message === "family_owner_invariant_broken")
    ) {
      return null;
    }
    throw error;
  }
}
