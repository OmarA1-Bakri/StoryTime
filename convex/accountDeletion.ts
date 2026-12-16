import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import {
  readAccountDeletionEligibility,
  readAccountDeletionStatus,
  requestAccountDeletion,
} from "./lib/accountDeletion";
import { now } from "./lib/time";

export const status = query({
  args: {},
  returns: v.union(
    v.object({ state: v.literal("active") }),
    v.object({ state: v.literal("quarantined"), version: v.literal(1) }),
    v.object({ state: v.literal("review_required"), version: v.literal(1) }),
    v.object({ state: v.literal("unavailable") }),
  ),
  handler: (ctx) => readAccountDeletionStatus(ctx),
});

export const eligibility = query({
  args: {},
  returns: v.object({
    state: v.union(
      v.literal("eligible"),
      v.literal("ownership_required"),
      v.literal("membership_review"),
      v.literal("unavailable"),
    ),
  }),
  handler: async (ctx) => ({ state: await readAccountDeletionEligibility(ctx, now()) }),
});

export const request = mutation({
  args: { requestId: v.string(), recentAuthProof: v.string() },
  returns: v.object({ state: v.literal("quarantined"), version: v.literal(1) }),
  handler: (ctx, args) => requestAccountDeletion(ctx, args, now()),
});
