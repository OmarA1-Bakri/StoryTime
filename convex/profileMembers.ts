import { mutation, query } from "./_generated/server";
import { v } from "convex/values";
import { requireAuthenticatedUser, requireOwnerMemberListing } from "./guards";
import {
  atPublicMemberRemovalBoundary,
  commitMemberRemoval,
  readMemberRemovalStatus,
} from "./lib/memberRemoval";

export const listMembers = query({
  args: { profileId: v.id("profiles") },
  handler: async (ctx, args) => {
    await requireOwnerMemberListing(ctx, args.profileId);
    return await ctx.db
      .query("accessGrants")
      .withIndex("by_profile", (q) => q.eq("profileId", args.profileId))
      .collect();
  },
});

export const addMember = mutation({
  args: {
    profileId: v.id("profiles"),
    memberUserId: v.id("users"),
    role: v.literal("approved_adult"),
  },
  handler: async (ctx) => {
    await requireAuthenticatedUser(ctx);
    throw new Error("membership_lifecycle_not_implemented");
  },
});

export const removeMember = mutation({
  args: {
    profileId: v.id("profiles"),
    memberUserId: v.id("users"),
    assignmentId: v.id("familyProfileAssignments"),
    expectedUpdatedAt: v.number(),
    requestId: v.string(),
    recentAuthProof: v.string(),
  },
  handler: (ctx, { recentAuthProof, ...command }) =>
    atPublicMemberRemovalBoundary(() => commitMemberRemoval(ctx, command, recentAuthProof)),
});

export const removalStatus = query({
  args: { familyId: v.id("families"), requestId: v.string() },
  handler: (ctx, args) => atPublicMemberRemovalBoundary(() => readMemberRemovalStatus(ctx, args)),
});
