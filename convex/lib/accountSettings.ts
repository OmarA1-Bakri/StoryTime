import { familyTenantMetadataSchema } from "@storytime/validators";
import { defineTable } from "convex/server";
import { ConvexError, type Infer, v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { requireAuthenticatedUser } from "../guards";
import { resolveFamilyChapterEntitlement } from "./chapterCredits";
import { deviceEnvironment } from "./devices";
import { requireCanonicalOwnerMembership } from "./familyMembership";

export const accountNotificationPreferences = defineTable({
  adultUserId: v.id("users"),
  environment: deviceEnvironment,
  schemaVersion: v.literal(1),
  version: v.number(),
  storyReminders: v.boolean(),
}).index("by_adult_environment", ["adultUserId", "environment"]);

type EnvironmentArgs = { environment: Infer<typeof deviceEnvironment> };

async function readPreferences(ctx: QueryCtx | MutationCtx, { environment }: EnvironmentArgs) {
  const adult = await requireAuthenticatedUser(ctx);
  if (environment !== process.env.APP_ENV) {
    throw new ConvexError({ code: "notification_environment_mismatch" });
  }
  const stored = await ctx.db
    .query("accountNotificationPreferences")
    .withIndex("by_adult_environment", (q) =>
      q.eq("adultUserId", adult._id).eq("environment", environment),
    )
    .unique();
  return {
    adultUserId: adult._id,
    stored,
    preferences: { version: stored?.version ?? 0, storyReminders: stored?.storyReminders ?? false },
  };
}

export async function readNotificationPreferences(ctx: QueryCtx, args: EnvironmentArgs) {
  return (await readPreferences(ctx, args)).preferences;
}

export async function updateNotificationPreferences(
  ctx: MutationCtx,
  args: EnvironmentArgs & { expectedVersion: number; storyReminders: boolean },
) {
  const { adultUserId, stored, preferences } = await readPreferences(ctx, args);
  const { environment, expectedVersion, storyReminders } = args;
  // A no-op at the current version and an identical retry of the last change both keep its version.
  if (
    storyReminders === preferences.storyReminders &&
    (expectedVersion === preferences.version || (stored && expectedVersion === stored.version - 1))
  ) {
    return preferences;
  }
  if (expectedVersion !== preferences.version || preferences.version >= Number.MAX_SAFE_INTEGER) {
    throw new ConvexError({ code: "notification_version_conflict" });
  }
  const update = { version: preferences.version + 1, storyReminders };
  if (stored) {
    await ctx.db.patch(stored._id, update);
  } else {
    await ctx.db.insert("accountNotificationPreferences", {
      adultUserId,
      environment,
      schemaVersion: 1,
      ...update,
    });
  }
  return update;
}

export async function readFamilyCredits(ctx: QueryCtx, familyId: Id<"families">, now: number) {
  const adult = await requireAuthenticatedUser(ctx);
  const family = await ctx.db.get(familyId);
  if (
    family?.status !== "active" ||
    family.ownerUserId !== adult._id ||
    !familyTenantMetadataSchema.safeParse(family).success
  ) {
    throw new ConvexError({ code: "account_settings_owner_required" });
  }
  await requireCanonicalOwnerMembership(ctx, family).catch((error: unknown) => {
    if (error instanceof Error && error.message === "family_owner_invariant_broken") {
      throw new ConvexError({ code: "account_settings_owner_required" });
    }
    throw error;
  });

  const environment = process.env.APP_ENV;
  if (environment !== "development" && environment !== "test") return null;
  const entitlement = await resolveFamilyChapterEntitlement(
    ctx,
    { familyId, ownerUserId: adult._id, environment },
    now,
  );
  return entitlement
    ? {
        source: entitlement.source,
        available: entitlement.available,
        expiresAt: entitlement.source === "beta" ? entitlement.expiresAt : null,
      }
    : null;
}
