import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { mutation, query } from "./_generated/server";
import { requireLegacyStoryAccess } from "./lib/storyAccess";

const role = v.union(v.literal("remote_adult"), v.literal("young_participant"));

export const listForSession = query({
  args: { sessionId: v.id("sessions") },
  handler: async (ctx, { sessionId }): Promise<Doc<"turns">[]> =>
    requireLegacyStoryAccess(ctx, { sessionId }),
});

export const addTurn = mutation({
  args: { sessionId: v.id("sessions"), participantId: v.string(), role },
  handler: async (ctx, { sessionId }): Promise<Id<"turns">> =>
    requireLegacyStoryAccess(ctx, { sessionId }),
});

export const finishTurn = mutation({
  args: {
    turnId: v.id("turns"),
    transcript: v.string(),
    storyBeat: v.string(),
    caption: v.string(),
    nextTurnPrompt: v.string(),
  },
  handler: async (): Promise<Id<"turns">> => {
    throw new ConvexError({ code: "story_output_unavailable" });
  },
});
