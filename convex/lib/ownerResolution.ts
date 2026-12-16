import { makeFunctionReference } from "convex/server";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { now } from "./time";

export const OWNER_QUARANTINE_BATCH_SIZE = 32;

const reconcileRef = makeFunctionReference<"mutation", { ownerUserId: Id<"users"> }, null>(
  "ownerResolution:reconcileDeletedOwner",
);

export async function quarantineDeletedClerkOwner(ctx: MutationCtx, ownerUserId: Id<"users">) {
  const owner = await ctx.db.get(ownerUserId);
  if (
    owner?.authProvider !== "clerk" ||
    (owner.status !== "deleted" && owner.identityStatus !== "deleted")
  ) {
    return;
  }

  // Re-read the head of the index each time because quarantined rows leave the active range.
  // Family authority also checks the owner tombstone, so overflow is already inaccessible.
  const families = await ctx.db
    .query("families")
    .withIndex("by_owner_status", (q) => q.eq("ownerUserId", ownerUserId).eq("status", "active"))
    .take(OWNER_QUARANTINE_BATCH_SIZE + 1);
  const quarantinedAt = now();
  for (const family of families.slice(0, OWNER_QUARANTINE_BATCH_SIZE)) {
    await ctx.db.patch(family._id, { status: "ownership_pending", updatedAt: quarantinedAt });
    await ctx.db.insert("familyOwnershipResolutions", {
      familyId: family._id,
      priorOwnerUserId: ownerUserId,
      status: "pending",
      reason: "clerk_owner_deleted",
      schemaVersion: 1,
      version: 1,
      ...(owner.deletedAt === undefined ? {} : { providerDeletedAt: owner.deletedAt }),
      ...(owner.identityStatus === "deleted" && owner.lastIdentityEventId !== undefined
        ? { providerDeletionEventId: owner.lastIdentityEventId }
        : {}),
      quarantinedAt,
    });
  }
  if (families.length > OWNER_QUARANTINE_BATCH_SIZE) {
    await ctx.scheduler.runAfter(0, reconcileRef, { ownerUserId });
  }
}
