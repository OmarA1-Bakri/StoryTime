import { v } from "convex/values";
import { mutation } from "./_generated/server";
import { requireLegacyStoryAccess } from "./lib/storyAccess";

export const passBaton = mutation({
  args: { sessionId: v.id("sessions"), fromParticipantId: v.string(), toParticipantId: v.string() },
  handler: async (ctx, { sessionId }): Promise<void> =>
    requireLegacyStoryAccess(ctx, { sessionId }),
});
