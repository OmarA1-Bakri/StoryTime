import { FAMILY_TENANT_MIGRATION_VERSION, resolveFamilyTenantConfig } from "@storytime/validators";
import { mutation, query } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { ConvexError, v } from "convex/values";
import {
  requireAuthenticatedUser,
  requireFamilyCapability,
  canListOwnedProfileFamily,
} from "./guards";
import {
  activationArgs,
  activationStatusArgs,
  activateFirstProfile,
  readActivationStatus,
} from "./lib/profileActivation";
import { DomainError } from "./lib/errors";
import { now } from "./lib/time";

const profileArgs = {
  displayName: v.string(),
  ageBand: v.union(v.literal("6-8"), v.literal("9-10"), v.literal("11-12")),
};

type ProfileCreationArgs = {
  displayName: string;
  ageBand: "6-8" | "9-10" | "11-12";
};

async function createSyntheticProfile(ctx: MutationCtx, args: ProfileCreationArgs) {
  const owner = await requireAuthenticatedUser(ctx);
  if (process.env.APP_ENV !== "development" && process.env.APP_ENV !== "test") {
    throw new Error("consent_first_profile_creation_not_implemented");
  }
  resolveFamilyTenantConfig({
    appEnvironment: process.env.APP_ENV,
    dataRegion: process.env.STORYTIME_DATA_REGION,
    deploymentConfigured: Boolean(process.env.CONVEX_DEPLOYMENT),
  });
  const families = await ctx.db
    .query("families")
    .withIndex("by_owner_status", (q) => q.eq("ownerUserId", owner._id).eq("status", "active"))
    .take(2);
  if (families.length !== 1) throw new Error("profile_family_ambiguous");
  const family = families[0];
  await requireFamilyCapability(ctx, family._id, "profiles:create", {
    authenticatedUser: owner,
  });
  return ctx.db.insert("profiles", {
    familyId: family._id,
    tenantMigrationVersion: FAMILY_TENANT_MIGRATION_VERSION,
    ownerUserId: family.ownerUserId,
    displayName: args.displayName,
    ageBand: args.ageBand,
    replayAllowedForProfile: true,
    status: "active",
    createdAt: now(),
    updatedAt: now(),
  });
}

export const createProfile = mutation({
  args: profileArgs,
  handler: createSyntheticProfile,
});

export const createMine = mutation({
  args: profileArgs,
  handler: createSyntheticProfile,
});

const activationResult = v.object({ profileId: v.id("profiles") });
const activationRecoveryCodes = new Set([
  "recent_authentication_required",
  "consent_grant_stale",
  "provisional_slot_unavailable",
]);

/** Consent-first activation of the first named child profile from verified slot evidence. */
export const activateFirst = mutation({
  args: { ...activationArgs, recentAuthProof: v.optional(v.string()) },
  returns: activationResult,
  handler: async (ctx, args) => {
    try {
      return await activateFirstProfile(ctx, args, now());
    } catch (error) {
      if (error instanceof DomainError && activationRecoveryCodes.has(error.code)) {
        throw new ConvexError({ code: error.code });
      }
      throw error;
    }
  },
});

export const activationStatus = query({
  args: activationStatusArgs,
  returns: v.union(activationResult, v.null()),
  handler: readActivationStatus,
});

async function listOwnedProfiles(ctx: QueryCtx) {
  const user = await requireAuthenticatedUser(ctx);
  const profiles = await ctx.db
    .query("profiles")
    .withIndex("by_owner", (q) => q.eq("ownerUserId", user._id))
    .collect();
  const familyAccess = new Map<Id<"families">, boolean>();
  const visibleProfiles: typeof profiles = [];
  for (const profile of profiles) {
    const { familyId, status, tenantMigrationVersion } = profile;
    if (
      !familyId ||
      status !== "active" ||
      tenantMigrationVersion !== FAMILY_TENANT_MIGRATION_VERSION
    ) {
      continue;
    }

    let allowed = familyAccess.get(familyId);
    if (allowed === undefined) {
      allowed = await canListOwnedProfileFamily(ctx, familyId, user);
      familyAccess.set(familyId, allowed);
    }
    if (allowed) visibleProfiles.push(profile);
  }
  return visibleProfiles;
}

export const listMine = query({
  args: {},
  handler: listOwnedProfiles,
});

export const listByOwner = query({
  args: {},
  handler: listOwnedProfiles,
});
