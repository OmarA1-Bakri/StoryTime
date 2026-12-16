import { internalMutation, internalQuery } from "./_generated/server";
import { v } from "convex/values";
import { DomainError } from "./lib/errors";

// Legacy metering lacks trusted attribution. Reject stale internal calls before accessing storage.
export const listForUser = internalQuery({
  args: { userId: v.id("users") },
  handler: async () => {
    throw new DomainError("legacy_metering_disabled", "Legacy metering is disabled");
  },
});

export const addMeter = internalMutation({
  args: {
    userId: v.id("users"),
    sessionId: v.optional(v.id("sessions")),
    type: v.string(),
    quantity: v.number(),
    provider: v.optional(v.string()),
  },
  handler: async () => {
    throw new DomainError("legacy_metering_disabled", "Legacy metering is disabled");
  },
});
