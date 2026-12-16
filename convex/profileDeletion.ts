import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { readProfileDeletionStatus, requestProfileDeletion } from "./lib/profileDeletion";

export { readProfileDeletionStatus } from "./lib/profileDeletion";

export const request = mutation({
  args: { profileId: v.id("profiles"), requestId: v.string(), recentAuthProof: v.string() },
  handler: (ctx, args) => requestProfileDeletion(ctx, args, Date.now()),
});

export const status = query({
  args: { profileId: v.id("profiles") },
  handler: (ctx, { profileId }) => readProfileDeletionStatus(ctx, profileId),
});
