import { v } from "convex/values";
import { replayUsageCommandSchema } from "../packages/validators/src/deliveryUsage";
import { internalMutation } from "./_generated/server";
import { chapterPlaybackResource } from "./lib/chapterVaultTables";
import { applyReplayUsage } from "./lib/replayUsage";

const scope = { responseId: v.string(), chapterId: v.string(), resource: chapterPlaybackResource };

export const apply = internalMutation({
  args: {
    command: v.union(
      v.object({ ...scope, kind: v.literal("open"), grantId: v.string() }),
      v.object({ ...scope, kind: v.literal("checkpoint"), bytes: v.number(), final: v.boolean() }),
    ),
  },
  handler: (ctx, { command }) => {
    const parsed = replayUsageCommandSchema.safeParse(command);
    return parsed.success ? applyReplayUsage(ctx, parsed.data, Date.now()) : false;
  },
});

export const expire = internalMutation({
  args: { transferId: v.id("replayUsageTransfers") },
  handler: async (ctx, { transferId }) => {
    const transfer = await ctx.db.get(transferId);
    if (transfer && Date.now() >= transfer.expiresAt) await ctx.db.delete(transferId);
  },
});
