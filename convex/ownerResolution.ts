import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { quarantineDeletedClerkOwner } from "./lib/ownerResolution";

export const reconcileDeletedOwner = internalMutation({
  args: { ownerUserId: v.id("users") },
  handler: async (ctx, { ownerUserId }) => {
    await quarantineDeletedClerkOwner(ctx, ownerUserId);
    return null;
  },
});
