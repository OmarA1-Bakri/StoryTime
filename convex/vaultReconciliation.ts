import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import {
  advanceVaultRecount,
  discoverVaultRecounts,
  dispatchVaultRecounts,
  vaultEnvironment,
} from "./lib/vaultReconciliation";

export const discover = internalMutation({
  args: {},
  returns: v.number(),
  handler: (ctx) => {
    const environment = vaultEnvironment();
    return environment ? discoverVaultRecounts(ctx, environment, Date.now()) : 0;
  },
});

export const dispatch = internalMutation({
  args: {},
  returns: v.number(),
  handler: (ctx) => {
    const environment = vaultEnvironment();
    return environment ? dispatchVaultRecounts(ctx, environment, Date.now()) : 0;
  },
});

export const advance = internalMutation({
  args: { jobId: v.id("jobs"), version: v.number() },
  returns: v.union(
    v.literal("stale"),
    v.literal("cancelled"),
    v.literal("invalid_inventory"),
    v.literal("retry_wait"),
    v.literal("dead_letter"),
    v.literal("invalid_publication"),
    v.literal("complete"),
    v.literal("pending"),
  ),
  handler: (ctx, fence) => {
    const environment = vaultEnvironment();
    return environment ? advanceVaultRecount(ctx, environment, fence, Date.now()) : "stale";
  },
});
