import { childModeReturnPayloadSchema, type ChildModeState } from "@storytime/validators";
import { ConvexError, v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { requireAuthenticatedAdultIdentity } from "./guards";
import { requireRequestId } from "./lib/calls";
import { callStatus } from "./lib/callState";
import {
  fencePendingChildModeHandoff,
  readActiveChildModeLock,
  requireChildModeSession,
  requireLockedCall,
} from "./lib/childMode";
import {
  readChildModeTerminalEvidence,
  requestChildModeStop,
  requestLockedChildSafetyStop,
} from "./lib/childModeTermination";
import { recordChildSafetyAlert } from "./lib/childSafetyAlerts";
import { DomainError } from "./lib/errors";
import { requireRecentAuthentication } from "./lib/recentAuth";

const mode = v.union(
  v.object({ state: v.literal("adult") }),
  v.object({
    state: v.literal("child"),
    lockId: v.id("childModeLocks"),
    revision: v.number(),
    callId: v.id("callSessions"),
    canReturn: v.boolean(),
  }),
);

const adult = { state: "adult" } as const;

async function viewLock(ctx: QueryCtx | MutationCtx, lock: Doc<"childModeLocks"> | null) {
  if (!lock) return adult;
  return {
    state: "child",
    lockId: lock._id,
    revision: lock.revision,
    callId: lock.callId,
    canReturn: await readChildModeTerminalEvidence(ctx, lock),
  } as const satisfies ChildModeState;
}

export const state = query({
  args: {},
  returns: mode,
  handler: async (ctx) => {
    await requireChildModeSession(ctx);
    return viewLock(ctx, await readActiveChildModeLock(ctx));
  },
});

export const reconcileHandoff = mutation({
  args: { callId: v.id("callSessions"), requestId: v.string() },
  returns: mode,
  handler: async (ctx, args) => {
    requireRequestId(args.requestId);
    await requireChildModeSession(ctx);
    const lock = await readActiveChildModeLock(ctx);
    if (lock) return viewLock(ctx, lock);
    await fencePendingChildModeHandoff(ctx, args);
    return adult;
  },
});

export const call = query({
  args: { callId: v.id("callSessions") },
  returns: v.object({ status: callStatus }),
  handler: async (ctx, { callId }) => {
    const lock = await requireLockedCall(ctx, callId);
    const session = await ctx.db.get(lock.callId);
    if (
      !session ||
      session.recipientAdultId !== lock.userId ||
      session.recipientDeviceId !== lock.deviceId ||
      session.environment !== process.env.APP_ENV
    ) {
      throw new ConvexError({ code: "child_mode_unavailable" });
    }
    return { status: session.status };
  },
});

async function stopAndRecordPreCaptureAlert(
  ctx: MutationCtx,
  lock: Doc<"childModeLocks">,
  requestStop: typeof requestChildModeStop,
) {
  const before = await ctx.db.get(lock.callId);
  const preCaptureVersion =
    before?.open && before.status === "HANDOFF_CONFIRMED" ? before.version : undefined;
  if (!(await requestStop(ctx, lock))) {
    throw new ConvexError({ code: "child_mode_stop_unavailable" });
  }
  if (preCaptureVersion === undefined) return;
  // A terminal replay can succeed without changing the call. Only a committed cancellation
  // in this transaction can establish a new child safety cause before capture.
  const after = await ctx.db.get(lock.callId);
  if (after?.status === "CANCELLED" && !after.open && after.version === preCaptureVersion + 1) {
    await recordChildSafetyAlert(ctx, after);
  }
}

export const stop = mutation({
  args: { callId: v.id("callSessions") },
  returns: v.object({ ok: v.literal(true) }),
  handler: async (ctx, { callId }) => {
    const lock = await requireLockedCall(ctx, callId);
    await stopAndRecordPreCaptureAlert(ctx, lock, requestChildModeStop);
    return { ok: true } as const;
  },
});

export const requestSafetyStop = mutation({
  args: {
    callId: v.id("callSessions"),
    lockId: v.id("childModeLocks"),
    expectedRevision: v.number(),
    requestId: v.string(),
    action: v.union(v.literal("stop"), v.literal("help")),
  },
  returns: v.object({ ok: v.literal(true) }),
  handler: async (ctx, { callId, lockId, expectedRevision, requestId }) => {
    requireRequestId(requestId);
    const lock = await requireLockedCall(ctx, callId);
    if (lock._id !== lockId || lock.revision !== expectedRevision) {
      throw new ConvexError({ code: "child_mode_unavailable" });
    }
    // Stop and Help both request the same irreversible safety transition for this lock.
    // The persisted call and recording state make redelivery safe even with a fresh request ID.
    await stopAndRecordPreCaptureAlert(ctx, lock, requestLockedChildSafetyStop);
    return { ok: true } as const;
  },
});

export const returnToAdult = mutation({
  args: {
    lockId: v.id("childModeLocks"),
    expectedRevision: v.number(),
    requestId: v.string(),
    recentAuthProof: v.string(),
  },
  returns: v.object({ state: v.literal("adult") }),
  handler: async (ctx, { recentAuthProof, ...payload }) => {
    const lock = await readActiveChildModeLock(ctx);
    if (
      !childModeReturnPayloadSchema.safeParse(payload).success ||
      !lock ||
      lock._id !== payload.lockId ||
      lock.revision !== payload.expectedRevision
    ) {
      throw new ConvexError({ code: "child_mode_return_stale" });
    }
    await requireAuthenticatedAdultIdentity(ctx);
    const timestamp = Date.now();
    if (!(await readChildModeTerminalEvidence(ctx, lock, timestamp))) {
      throw new ConvexError({ code: "child_mode_return_not_ready" });
    }
    try {
      await requireRecentAuthentication(ctx, timestamp, {
        action: "childMode:returnToAdult",
        payload,
        proof: recentAuthProof,
        factorVerifiedAfterMs: lock.handedOffAt,
      });
    } catch (error) {
      if (error instanceof DomainError && error.code === "recent_authentication_required") {
        throw new ConvexError({ code: error.code });
      }
      throw error;
    }
    await ctx.db.patch(lock._id, { releasedAt: timestamp });
    return adult;
  },
});
