import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { expireVerifiedGrantAtDeadline } from "./lib/consentGrants";
import { now } from "./lib/time";

const defaultRecoveryBatchSize = 25;
const maxRecoveryBatchSize = 50;

export const expireAtDeadline = internalMutation({
  args: {
    grantId: v.id("consentGrants"),
    expectedVersion: v.number(),
    expectedExpiresAt: v.number(),
  },
  handler: (ctx, args) => expireVerifiedGrantAtDeadline(ctx, args, now()),
});

function recoveryBatchSize(requested: number | undefined) {
  if (requested === undefined) return defaultRecoveryBatchSize;
  if (!Number.isSafeInteger(requested) || requested < 1) return defaultRecoveryBatchSize;
  return Math.min(requested, maxRecoveryBatchSize);
}

/**
 * Finite, already-past verified deadlines that were missed by the transactional job (for example
 * a stale job after a provisional grant was rebound to a named profile). The index range excludes
 * null deadlines (open-ended grants), which deadline reconciliation never expires.
 */
export const reconcileExpired = internalMutation({
  args: { batchSize: v.optional(v.number()) },
  handler: async (ctx, { batchSize: requested }) => {
    const timestamp = now();
    const candidates = await ctx.db
      .query("consentGrants")
      .withIndex("by_status_expiry", (q) =>
        q.eq("status", "VERIFIED").gt("expiresAt", 0).lte("expiresAt", timestamp),
      )
      .take(recoveryBatchSize(requested));
    let expired = 0;
    for (const candidate of candidates) {
      if (candidate.status !== "VERIFIED" || candidate.expiresAt === null) continue;
      const transitioned = await expireVerifiedGrantAtDeadline(
        ctx,
        {
          grantId: candidate._id,
          expectedVersion: candidate.version,
          expectedExpiresAt: candidate.expiresAt,
        },
        timestamp,
      );
      if (transitioned) expired += 1;
    }
    return { inspected: candidates.length, expired };
  },
});
