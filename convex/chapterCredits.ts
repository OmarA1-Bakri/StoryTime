import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import {
  chapterCreditRefundReason,
  consumeChapterCredit,
  reconcileOwnerChapterCredits,
  refundChapterCredit,
  releaseChapterCredit,
  reserveChapterCredit,
} from "./lib/chapterCredits";
import { hasRepairableStoppedChapter } from "./lib/chapterFinalization";

/**
 * Server-only repair and policy entrypoints for the chapter credit ledger.
 *
 * The normal reserve/consume/release transitions must run inline, in the same mutation as the
 * chapter state change they settle (`reserveChapterCredit`, `consumeChapterCredit`,
 * `releaseChapterCredit`). The mutations below exist for guarded operator recovery of a missed
 * in-transaction call and for the explicit refund policy operation; they are internal and are never
 * exposed to a client. None of them creates a grant, renewal, payment, or production capability.
 */

const callArgs = { callId: v.id("callSessions") };

/** Recovery-only: create the hold for a call already at the recording/start threshold. */
export const reserveRecordedChapter = internalMutation({
  args: callArgs,
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const call = await ctx.db.get(args.callId);
    return call ? await reserveChapterCredit(ctx, call, Date.now()) : false;
  },
});

/** Recovery-only: consume a persisted valid retained STOPPED chapter that missed settlement. */
export const consumeStoppedChapter = internalMutation({
  args: callArgs,
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const call = await ctx.db.get(args.callId);
    const now = Date.now();
    return call && (await hasRepairableStoppedChapter(ctx, call, now))
      ? await consumeChapterCredit(ctx, call, now)
      : false;
  },
});

/** Recovery-only: release a terminal cancellation that provably retained no meaningful work. */
export const releaseCancelledChapter = internalMutation({
  args: callArgs,
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const call = await ctx.db.get(args.callId);
    return call ? await releaseChapterCredit(ctx, call, Date.now()) : false;
  },
});

/**
 * Explicit idempotent policy refund. The caller owns authorization of the policy operation; the
 * ledger refuses a reused operation ID with different call/chapter/reason and allows exactly one
 * refund per consumption.
 */
export const refundPolicyOperation = internalMutation({
  args: {
    callId: v.id("callSessions"),
    policyOperationId: v.string(),
    reason: chapterCreditRefundReason,
  },
  returns: v.boolean(),
  handler: async (ctx, args) =>
    await refundChapterCredit(
      ctx,
      {
        callId: args.callId,
        policyOperationId: args.policyOperationId,
        reason: args.reason,
      },
      Date.now(),
    ),
});

/** Read-only reconciliation for operations, including lifecycle evidence for open holds. */
export const reconcileOwner = internalQuery({
  args: { ownerUserId: v.id("users") },
  handler: async (ctx, args) => await reconcileOwnerChapterCredits(ctx, args.ownerUserId),
});
