import { internalMutation, internalQuery } from "./_generated/server";
import { v } from "convex/values";
import { assert } from "./lib/errors";
import { now } from "./lib/time";
import { hasOwnerBetaGrants } from "./lib/betaGrants";
import { hasLegacyChapterCreditLedger } from "./lib/chapterCredits";

const plan = v.union(v.literal("free"), v.literal("family"), v.literal("pro"), v.literal("vault"));
const visualTier = v.union(
  v.literal("basic"),
  v.literal("standard"),
  v.literal("premium"),
  v.literal("best"),
);

// Legacy plan labels and stored flags are not commercial grants in private beta.
const betaCapabilities = { canDownload: false, canCloudBackup: false, canRemaster: false };

export const getForUser = internalQuery({
  args: { userId: v.id("users") },
  handler: async (ctx, args) => {
    if (await hasOwnerBetaGrants(ctx, args.userId)) return null;
    const rows = await ctx.db
      .query("entitlements")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .take(2);
    return rows.length === 1 ? { ...rows[0], ...betaCapabilities } : null;
  },
});

export const upsertManualPlan = internalMutation({
  args: {
    userId: v.id("users"),
    plan,
    storageLimitBytes: v.number(),
    weeklyAdventureCredits: v.number(),
    remainingAdventureCredits: v.number(),
    visualTier,
  },
  handler: async (ctx, args) => {
    assert(
      !(await hasOwnerBetaGrants(ctx, args.userId)),
      "managed_beta_grant",
      "Household grants own the allowance",
    );
    assert(
      Number.isSafeInteger(args.storageLimitBytes) && args.storageLimitBytes > 0,
      "invalid_storage_limit",
      "Storage limit must be a positive integer",
    );
    assert(
      Number.isSafeInteger(args.weeklyAdventureCredits) && args.weeklyAdventureCredits >= 0,
      "invalid_weekly_credits",
      "Weekly credits must not be negative",
    );
    assert(
      Number.isSafeInteger(args.remainingAdventureCredits) && args.remainingAdventureCredits >= 0,
      "invalid_remaining_credits",
      "Remaining credits must not be negative",
    );
    const existing = await ctx.db
      .query("entitlements")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .unique();
    if (await hasLegacyChapterCreditLedger(ctx, args.userId)) {
      assert(
        existing && existing.remainingAdventureCredits === args.remainingAdventureCredits,
        "legacy_credit_pool_in_use",
        "The chapter ledger owns the remaining allowance",
      );
    }
    const values = {
      plan: args.plan,
      storageLimitBytes: args.storageLimitBytes,
      weeklyAdventureCredits: args.weeklyAdventureCredits,
      remainingAdventureCredits: args.remainingAdventureCredits,
      visualTier: args.visualTier,
      ...betaCapabilities,
      active: true,
      provider: "manual" as const,
      updatedAt: now(),
    };
    if (existing) {
      await ctx.db.patch(existing._id, values);
      return existing._id;
    }
    return await ctx.db.insert("entitlements", { userId: args.userId, ...values });
  },
});
