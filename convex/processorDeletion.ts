import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import {
  authorizeProcessorDeletion,
  claimProcessorDeletion,
  heartbeatProcessorDeletion,
  registerProcessorDeletionTarget,
  settleProcessorDeletion,
} from "./lib/processorDeletion";
import {
  processorDeletionFence,
  processorDeletionMode,
  processorDeletionResult,
} from "./lib/processorDeletionTables";

const deletion = { deletionId: v.id("chapterDeletionRequests") };

export const registerTarget = internalMutation({
  args: {
    ...deletion,
    chapterId: v.id("chapters"),
    targetDigest: v.string(),
    mode: processorDeletionMode,
  },
  handler: (ctx, args) => registerProcessorDeletionTarget(ctx, args),
});

export const claim = internalMutation({
  args: deletion,
  handler: (ctx, { deletionId }) => claimProcessorDeletion(ctx, deletionId),
});

export const authorize = internalMutation({
  args: { lease: processorDeletionFence },
  handler: (ctx, { lease }) => authorizeProcessorDeletion(ctx, lease),
});

export const heartbeat = internalMutation({
  args: { lease: processorDeletionFence },
  handler: (ctx, { lease }) => heartbeatProcessorDeletion(ctx, lease),
});

export const settle = internalMutation({
  args: { lease: processorDeletionFence, result: processorDeletionResult },
  handler: (ctx, { lease, result }) => settleProcessorDeletion(ctx, lease, result),
});
