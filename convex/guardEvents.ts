import { internalMutation, internalQuery } from "./_generated/server";
import { v } from "convex/values";
import { DomainError } from "./lib/errors";

const severity = v.union(v.literal("low"), v.literal("medium"), v.literal("high"));
const action = v.union(v.literal("allowed"), v.literal("modified"), v.literal("blocked"));

// Reject stale internal calls before accessing stored safety evidence.
export const listForSession = internalQuery({
  args: { sessionId: v.id("sessions") },
  handler: async () => {
    throw new DomainError("legacy_safety_disabled", "Legacy safety operations are disabled");
  },
});

export const addGuardEvent = internalMutation({
  args: {
    sessionId: v.optional(v.id("sessions")),
    userId: v.optional(v.id("users")),
    profileId: v.optional(v.id("profiles")),
    type: v.string(),
    severity,
    action,
    reason: v.string(),
  },
  handler: async () => {
    throw new DomainError("legacy_safety_disabled", "Legacy safety operations are disabled");
  },
});
