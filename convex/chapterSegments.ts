import { makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import { internalAction, internalMutation } from "./_generated/server";
import { segmentEvent, segmentObservation } from "./lib/chapterSegmentTables";
import {
  claimSegment,
  heartbeatSegment,
  ingestSegmentEvent,
  recoverSegments,
  requestSegment,
  settleSegment,
  type SegmentArgs,
  type SegmentLease,
  type SegmentResult,
  type SegmentWork,
} from "./lib/chapterSegments";

const segmentId = v.id("chapterSegments");
const leaseArgs = { segmentId, attempt: v.number() };
const resultValidator = v.union(
  v.object({ kind: v.literal("present"), observation: segmentObservation }),
  v.object({ kind: v.literal("absent") }),
  v.object({ kind: v.literal("unavailable") }),
);
const claimRef = makeFunctionReference<"mutation", SegmentArgs, SegmentLease | null>(
  "chapterSegments:claim",
);
const heartbeatRef = makeFunctionReference<"mutation", SegmentLease, SegmentWork | null>(
  "chapterSegments:heartbeat",
);
const settleRef = makeFunctionReference<"mutation", SegmentLease & { result: SegmentResult }, null>(
  "chapterSegments:settle",
);

export const ingest = internalMutation({
  args: segmentEvent,
  returns: v.boolean(),
  handler: (ctx, event) => ingestSegmentEvent(ctx, event),
});

export const claim = internalMutation({
  args: { segmentId },
  handler: (ctx, args): Promise<SegmentLease | null> => claimSegment(ctx, args),
});

export const heartbeat = internalMutation({
  args: leaseArgs,
  handler: (ctx, args): Promise<SegmentWork | null> => heartbeatSegment(ctx, args),
});

export const settle = internalMutation({
  args: { ...leaseArgs, result: resultValidator },
  returns: v.null(),
  handler: (ctx, { result, ...lease }) => settleSegment(ctx, lease, result),
});

export const process = internalAction({
  args: { segmentId },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const lease = await ctx.runMutation(claimRef, args);
    if (!lease) return null;
    const work = await ctx.runMutation(heartbeatRef, lease);
    if (!work) return null;
    const result = await requestSegment(work);
    return ctx.runMutation(settleRef, { ...lease, result });
  },
});

export const recoverDue = internalMutation({
  args: {},
  returns: v.number(),
  handler: (ctx) => recoverSegments(ctx),
});
