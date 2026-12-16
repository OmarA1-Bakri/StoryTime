import { v } from "convex/values";
import { mutation } from "./_generated/server";
import { downloadPrivacyExport } from "./lib/privacyExportDelivery";

export const download = mutation({
  args: { familyId: v.id("families"), requestId: v.string(), recentAuthProof: v.string() },
  returns: v.object({
    schemaVersion: v.literal(1),
    policy: v.literal("synthetic_v1"),
    requestedAt: v.number(),
    ownerMembership: v.object({ role: v.literal("owner"), createdAt: v.number() }),
  }),
  handler: (ctx, args) => downloadPrivacyExport(ctx, args, Date.now()),
});
