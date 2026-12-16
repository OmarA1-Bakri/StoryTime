import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { expireCallAtDeadline, scheduleCallExpiry } from "./lib/calls";

const batchSizePerStatus = 25;
const unansweredStatuses = ["CREATED", "NOTIFYING", "RINGING"] as const;

export const expireAtDeadline = internalMutation({
  args: { callId: v.id("callSessions") },
  handler: (ctx, { callId }) => expireCallAtDeadline(ctx, callId),
});

export const reconcileExpired = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    for (const status of unansweredStatuses) {
      const overdue = await ctx.db
        .query("callSessions")
        .withIndex("by_status_expiry", (q) => q.eq("status", status).lte("expiresAt", now))
        .take(batchSizePerStatus);
      for (const call of overdue) {
        if (call.open) await scheduleCallExpiry(ctx, call._id, now);
      }
    }
  },
});
