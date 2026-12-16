import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { mutation, query } from "./_generated/server";
import { requireLegacyStoryAccess } from "./lib/storyAccess";

const category = v.union(
  v.literal("character"),
  v.literal("setting"),
  v.literal("problem"),
  v.literal("tone"),
  v.literal("visual_format"),
);

export const listForSession = query({
  args: { sessionId: v.id("sessions") },
  handler: async (ctx, { sessionId }): Promise<Doc<"storyChoices">[]> =>
    requireLegacyStoryAccess(ctx, { sessionId }),
});

export const addChoiceSet = mutation({
  args: { sessionId: v.id("sessions"), category, options: v.array(v.string()) },
  handler: async (ctx, { sessionId }): Promise<Id<"storyChoices">> =>
    requireLegacyStoryAccess(ctx, { sessionId }),
});

export const selectChoice = mutation({
  args: {
    choiceId: v.id("storyChoices"),
    selectedValue: v.string(),
    selectedByParticipantId: v.string(),
  },
  handler: async (ctx, { choiceId }): Promise<void> => requireLegacyStoryAccess(ctx, { choiceId }),
});
