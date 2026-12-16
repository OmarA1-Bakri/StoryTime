import { defineTable } from "convex/server";
import { v } from "convex/values";

export const betaEnvironment = v.union(v.literal("development"), v.literal("test"));
export const betaGrantStatus = v.union(
  v.literal("active"),
  v.literal("revoked"),
  v.literal("expired"),
);
export const betaGrantResult = v.object({
  grantId: v.id("betaGrants"),
  version: v.number(),
  status: betaGrantStatus,
});

export const betaGrantScope = {
  environment: betaEnvironment,
  familyId: v.id("families"),
  ownerUserId: v.id("users"),
};

export const betaGrantTables = {
  betaGrants: defineTable({
    ...betaGrantScope,
    status: betaGrantStatus,
    version: v.number(),
    expiresAt: v.number(),
    credits: v.number(),
    storageLimitBytes: v.number(),
    remainingAdventureCredits: v.number(),
    reserved: v.number(),
    consumed: v.number(),
    released: v.number(),
    refunded: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_scope_status", ["familyId", "environment", "ownerUserId", "status"])
    .index("by_family_environment", ["familyId", "environment"])
    .index("by_owner", ["ownerUserId"]),
  betaGrantOperations: defineTable({
    ...betaGrantScope,
    operationKey: v.string(),
    payload: v.string(),
    result: betaGrantResult,
    createdAt: v.number(),
  }).index("by_operation", ["operationKey"]),
};
