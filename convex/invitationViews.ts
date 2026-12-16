import { v } from "convex/values";
import { query } from "./_generated/server";
import { readInvitationProfile, readInvitationSelf } from "./lib/invitationViews";

export const self = query({
  args: {},
  returns: v.object({ userId: v.id("users") }),
  handler: readInvitationSelf,
});

export const forProfile = query({
  args: { profileId: v.id("profiles") },
  returns: v.object({
    role: v.union(v.literal("owner"), v.literal("guardian")),
    history: v.array(
      v.object({
        invitationId: v.id("invitations"),
        invitedUserId: v.id("users"),
        status: v.union(
          v.literal("accepted"),
          v.literal("declined"),
          v.literal("expired"),
          v.literal("revoked"),
          v.literal("superseded"),
        ),
        updatedAt: v.number(),
      }),
    ),
    adults: v.array(
      v.object({
        userId: v.id("users"),
        assignmentId: v.id("familyProfileAssignments"),
        updatedAt: v.number(),
      }),
    ),
    truncated: v.boolean(),
  }),
  handler: readInvitationProfile,
});
