import { defineTable } from "convex/server";
import { v } from "convex/values";

const environment = v.union(v.literal("development"), v.literal("test"));

export const vaultInventoryTables = {
  vaultInventories: defineTable({
    schemaVersion: v.literal(1),
    familyId: v.id("families"),
    environment,
    generation: v.number(),
    snapshot: v.optional(
      v.object({
        generation: v.number(),
        usedBytes: v.number(),
        calculatedAt: v.number(),
      }),
    ),
  }).index("by_family_environment", ["familyId", "environment"]),

  vaultReconciliationSweeps: defineTable({
    environment,
    cursor: v.union(v.string(), v.null()),
  }).index("by_environment", ["environment"]),

  vaultReconciliationProgress: defineTable({
    jobId: v.id("jobs"),
    inventoryId: v.id("vaultInventories"),
    generation: v.number(),
    cursor: v.string(),
    lastChapterId: v.optional(v.id("chapters")),
    usedBytes: v.number(),
  }).index("by_job", ["jobId"]),
};
