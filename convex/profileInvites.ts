import { query } from "./_generated/server";
import { v } from "convex/values";
import { requireOwnerMemberListing } from "./guards";
import { acceptInvitation, createInvitation } from "./invitations";

/**
 * Legacy owner-only member/invite listing is preserved unchanged. The canonical ST-104 lifecycle
 * lives in `convex/invitations.ts`; the two mutation stubs are now thin compatibility wrappers so
 * no caller can hit the old `invitation_lifecycle_not_implemented` path.
 */

export const listInvites = query({
  args: { profileId: v.id("profiles") },
  handler: async (ctx, args) => {
    await requireOwnerMemberListing(ctx, args.profileId);
    const grants = await ctx.db
      .query("accessGrants")
      .withIndex("by_profile", (q) => q.eq("profileId", args.profileId))
      .collect();
    return grants.filter((grant) => grant.status === "invited");
  },
});

export const createInvite = createInvitation;

export const acceptInvite = acceptInvitation;
