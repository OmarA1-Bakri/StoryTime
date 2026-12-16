import {
  PROVISIONAL_SLOT_TTL_MS,
  PROVISIONAL_SLOT_VERSION,
  provisionalEligibilitySchema,
} from "@storytime/validators";
import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, mutation, query } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { requireFamilyCapability } from "./guards";
import { assert } from "./lib/errors";
import { now } from "./lib/time";

const expiryBatchSize = 100;

async function requireSlotOwner(ctx: QueryCtx | MutationCtx, familyId: Id<"families">) {
  const { family, member } = await requireFamilyCapability(ctx, familyId, "profiles:create");
  assert(
    member.adultUserId === family.ownerUserId,
    "provisional_slot_owner_required",
    "Provisional slots require the family owner",
  );
  return family.ownerUserId;
}

async function findSlot(
  ctx: QueryCtx | MutationCtx,
  familyId: Id<"families">,
  ownerUserId: Id<"users">,
) {
  const slots = await ctx.db
    .query("provisionalChildSlots")
    .withIndex("by_family_owner", (q) => q.eq("familyId", familyId).eq("ownerUserId", ownerUserId))
    .take(2);
  assert(slots.length <= 1, "provisional_slot_conflict", "Family provisional slot state conflicts");
  return slots[0] ?? null;
}

function requireSlotVersion(slot: Doc<"provisionalChildSlots">) {
  assert(
    slot.schemaVersion === PROVISIONAL_SLOT_VERSION,
    "provisional_slot_version_invalid",
    "Provisional slot version is unsupported",
  );
}

export const begin = mutation({
  args: { familyId: v.id("families"), jurisdiction: v.string(), ageBand: v.string() },
  returns: v.object({ expiresAt: v.number() }),
  handler: async (ctx, { familyId, jurisdiction, ageBand }) => {
    const ownerUserId = await requireSlotOwner(ctx, familyId);
    // Hosted Convex clients redact ordinary thrown errors, so this consent-gate denial crosses the
    // public boundary as safe data. Authorization stays first and nothing is read or written.
    if (process.env.APP_ENV !== "development" && process.env.APP_ENV !== "test") {
      throw new ConvexError({ code: "provisional_slot_environment_denied" });
    }
    const eligibility = provisionalEligibilitySchema.safeParse({ jurisdiction, ageBand });
    assert(
      eligibility.success,
      "provisional_slot_eligibility_invalid",
      "Provisional slot eligibility input is invalid",
    );

    const createdAt = now();
    const slot = await findSlot(ctx, familyId, ownerUserId);
    if (slot && slot.expiresAt > createdAt) {
      requireSlotVersion(slot);
      assert(
        slot.jurisdiction === eligibility.data.jurisdiction &&
          slot.ageBand === eligibility.data.ageBand,
        "provisional_slot_conflict",
        "A provisional slot is already active for this family",
      );
      return { expiresAt: slot.expiresAt };
    }

    const expiresAt = createdAt + PROVISIONAL_SLOT_TTL_MS;
    if (slot) await ctx.db.delete(slot._id);
    await ctx.db.insert("provisionalChildSlots", {
      familyId,
      ownerUserId,
      ...eligibility.data,
      schemaVersion: PROVISIONAL_SLOT_VERSION,
      createdAt,
      expiresAt,
    });
    return { expiresAt };
  },
});

export const current = query({
  args: { familyId: v.id("families") },
  returns: v.union(v.object({ expiresAt: v.number() }), v.null()),
  handler: async (ctx, { familyId }) => {
    const ownerUserId = await requireSlotOwner(ctx, familyId);
    const slot = await findSlot(ctx, familyId, ownerUserId);
    if (!slot || slot.expiresAt <= now()) return null;
    requireSlotVersion(slot);
    return { expiresAt: slot.expiresAt };
  },
});

export const purgeExpired = internalMutation({
  args: {},
  returns: v.object({ deletedCount: v.number() }),
  handler: async (ctx) => {
    const cutoff = now();
    const expiredSlots = await ctx.db
      .query("provisionalChildSlots")
      .withIndex("by_expiry", (q) => q.lte("expiresAt", cutoff))
      .take(expiryBatchSize);
    for (const slot of expiredSlots) {
      await ctx.db.delete(slot._id);
    }
    return { deletedCount: expiredSlots.length };
  },
});
