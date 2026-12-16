import { defineTable } from "convex/server";
import { v } from "convex/values";

export const processorDeletionMode = v.union(v.literal("delete"), v.literal("expiry"));

export const processorDeletionFence = v.object({
  deletionId: v.id("chapterDeletionRequests"),
  targetId: v.id("chapterProcessorDeletionTargets"),
  attempt: v.number(),
});

const processorDeletionState = v.union(
  v.literal("requested"),
  v.literal("executed"),
  v.literal("unsupported"),
  v.literal("expiry_pending"),
  v.literal("confirmed"),
  v.literal("expiry_confirmed"),
);

export const processorDeletionResult = v.object({
  targetDigest: v.string(),
  operationDigest: v.string(),
  attempt: v.number(),
  mode: processorDeletionMode,
  state: processorDeletionState,
  evidenceDigest: v.optional(v.string()),
});

export const chapterProcessorDeletionTargets = defineTable({
  schemaVersion: v.literal(1),
  deletionId: v.id("chapterDeletionRequests"),
  chapterId: v.id("chapters"),
  environment: v.union(v.literal("development"), v.literal("test")),
  targetDigest: v.string(),
  operationDigest: v.string(),
  mode: processorDeletionMode,
  expiryDeadline: v.optional(v.number()),
  phase: v.union(v.literal("request"), v.literal("verify")),
  state: v.union(v.literal("open"), v.literal("confirmed"), v.literal("dead_letter")),
  attempt: v.number(),
  dueAt: v.number(),
  lease: v.optional(
    v.object({ heartbeatAt: v.number(), absoluteExpiry: v.number(), authorized: v.boolean() }),
  ),
  settlement: v.optional(
    v.object({
      attempt: v.number(),
      state: processorDeletionState,
      evidenceDigest: v.optional(v.string()),
      settledAt: v.number(),
    }),
  ),
})
  .index("by_deletion_target", ["deletionId", "targetDigest"])
  .index("by_deletion_state_due", ["deletionId", "state", "dueAt"]);
