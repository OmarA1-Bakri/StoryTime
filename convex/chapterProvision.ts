import { makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import type { ChapterRoomAdmissionRequest } from "../packages/validators/src/chapterRoomAdmission";
import type { ActionCtx } from "./_generated/server";
import { internalAction, internalMutation } from "./_generated/server";
import {
  admitChapterRoomPrepare,
  claimCleanup,
  claimProvision,
  completeProvision,
  dispatchChapterRoomPrepare,
  failProvision,
  heartbeatProvision,
  recoverProvisions,
  requestChapterRoom,
  retryCleanup,
  settleCleanup,
  settleChapterRoomPrepare,
  settleProvisionDiscard,
  type CleanupOutcome,
  type CompleteOutcome,
  type DiscardOutcome,
  type FailureOutcome,
  type FailArgs,
  type ProvisionArgs,
  type ProvisionLease,
  type ProvisionWork,
  type VerifiedChapterRoomBinding,
} from "./lib/chapterProvision";

const intentArgs = { intentId: v.id("chapterProvisionIntents") };
const leaseArgs = { ...intentArgs, attempt: v.number() };
const admissionArgs = {
  ...leaseArgs,
  roomGeneration: v.string(),
  binding: v.object({
    environment: v.union(v.literal("development"), v.literal("test")),
    callId: v.string(),
    chapterId: v.string(),
    authorityRevision: v.number(),
    chapterRoomName: v.string(),
    remoteParticipantId: v.string(),
    childParticipantId: v.string(),
    supervisorParticipantId: v.string(),
  }),
};
const discardFailure = v.union(
  v.literal("invalid"),
  v.literal("conflict"),
  v.literal("unavailable"),
);

const claimRef = makeFunctionReference<"mutation", ProvisionArgs, ProvisionWork | null>(
  "chapterProvision:claim",
);
const heartbeatRef = makeFunctionReference<"mutation", ProvisionLease, ProvisionWork | null>(
  "chapterProvision:heartbeat",
);
const dispatchPrepareRef = makeFunctionReference<
  "mutation",
  ProvisionLease,
  ChapterRoomAdmissionRequest | null
>("chapterProvision:dispatchPrepare");
const completeRef = makeFunctionReference<"mutation", ProvisionLease, CompleteOutcome>(
  "chapterProvision:complete",
);
const failRef = makeFunctionReference<"mutation", FailArgs, FailureOutcome>(
  "chapterProvision:fail",
);
const discardRef = makeFunctionReference<
  "mutation",
  ProvisionLease & { removed: boolean; reason?: "invalid" | "conflict" | "unavailable" },
  DiscardOutcome
>("chapterProvision:settleDiscard");
const claimCleanupRef = makeFunctionReference<
  "mutation",
  ProvisionArgs,
  (ProvisionLease & { binding: VerifiedChapterRoomBinding }) | null
>("chapterProvision:claimRoomCleanup");
const settleCleanupRef = makeFunctionReference<
  "mutation",
  ProvisionLease & CleanupOutcome,
  boolean
>("chapterProvision:settleRoomCleanup");
export const claim = internalMutation({ args: intentArgs, handler: claimProvision });
export const heartbeat = internalMutation({ args: leaseArgs, handler: heartbeatProvision });
export const dispatchPrepare = internalMutation({
  args: leaseArgs,
  handler: dispatchChapterRoomPrepare,
});
export const admitPrepare = internalMutation({
  args: admissionArgs,
  handler: admitChapterRoomPrepare,
});
export const settlePrepare = internalMutation({
  args: { ...admissionArgs, roomSid: v.string() },
  handler: settleChapterRoomPrepare,
});
export const complete = internalMutation({ args: leaseArgs, handler: completeProvision });
export const fail = internalMutation({
  args: {
    ...leaseArgs,
    reason: v.union(
      v.literal("invalid"),
      v.literal("conflict"),
      v.literal("unavailable"),
      v.literal("denied"),
    ),
    code: v.optional(v.string()),
  },
  handler: failProvision,
});
export const settleDiscard = internalMutation({
  args: {
    ...leaseArgs,
    removed: v.boolean(),
    reason: v.optional(discardFailure),
  },
  handler: settleProvisionDiscard,
});
export const recoverDue = internalMutation({ args: {}, handler: recoverProvisions });
export const claimRoomCleanup = internalMutation({ args: intentArgs, handler: claimCleanup });
export const settleRoomCleanup = internalMutation({
  args: v.union(
    v.object({ ...leaseArgs, removed: v.literal(true) }),
    v.object({ ...leaseArgs, removed: v.literal(false), reason: discardFailure }),
  ),
  handler: settleCleanup,
});
export const retryRoomCleanup = internalMutation({
  args: { ...intentArgs, expectedAttempt: v.number() },
  handler: retryCleanup,
});

export const cleanup = internalAction({
  args: intentArgs,
  handler: async (ctx, args) => {
    const work = await ctx.runMutation(claimCleanupRef, args);
    if (!work) return;
    const result = await requestChapterRoom("discard", work.binding);
    const outcome: CleanupOutcome = result.ok
      ? { removed: true }
      : { removed: false, reason: result.reason };
    await ctx.runMutation(settleCleanupRef, {
      intentId: work.intentId,
      attempt: work.attempt,
      ...outcome,
    });
  },
});

async function discardExact(ctx: ActionCtx, { intentId, attempt }: ProvisionLease) {
  const work = await ctx.runMutation(heartbeatRef, { intentId, attempt });
  if (work?.kind !== "discard") return;
  const result = await requestChapterRoom("discard", work.binding);
  await ctx.runMutation(discardRef, {
    intentId,
    attempt,
    removed: result.ok,
    ...(result.ok ? {} : { reason: result.reason }),
  });
}

async function verifyPreparedRoom(
  ctx: ActionCtx,
  lease: ProvisionLease,
  binding: VerifiedChapterRoomBinding,
) {
  const result = await requestChapterRoom("verify", binding);
  if (!result.ok) {
    const outcome = await ctx.runMutation(failRef, {
      intentId: lease.intentId,
      attempt: lease.attempt,
      reason: result.reason,
    });
    if (outcome.kind === "discard") await discardExact(ctx, lease);
    return;
  }
  const completion = await ctx.runMutation(completeRef, {
    intentId: lease.intentId,
    attempt: lease.attempt,
  });
  if (completion.kind === "discard") await discardExact(ctx, lease);
}

/**
 * Durable after-closure provisioning.
 *
 * The Web adapter needs a committed, single-use admission before it can create a room. It settles
 * any exact success directly with Convex before responding. A late exact SID can only be cleaned
 * up, and a missing result after admission requires reconciliation.
 */
export const process = internalAction({
  args: intentArgs,
  handler: async (ctx, args) => {
    const lease = await ctx.runMutation(claimRef, args);
    if (!lease) return;
    const work = await ctx.runMutation(heartbeatRef, {
      intentId: lease.intentId,
      attempt: lease.attempt,
    });
    if (!work) return;

    if (work.kind === "discard") {
      await discardExact(ctx, work);
      return;
    }
    if (work.kind === "verify") {
      await verifyPreparedRoom(ctx, work, work.binding);
      return;
    }

    const attempt = { intentId: work.intentId, attempt: work.attempt };
    const admission = await ctx.runMutation(dispatchPrepareRef, attempt);
    if (!admission) return;
    const result = await requestChapterRoom("prepare", admission);
    const settled = await ctx.runMutation(heartbeatRef, attempt);
    if (settled?.kind === "discard") await discardExact(ctx, attempt);
    else if (settled?.kind === "verify") await verifyPreparedRoom(ctx, attempt, settled.binding);
    else if (settled?.kind === "prepare") {
      await ctx.runMutation(failRef, {
        ...attempt,
        reason: result.ok ? "unavailable" : result.reason,
      });
    }
  },
});
