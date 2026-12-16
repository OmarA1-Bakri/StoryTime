import { defineTable } from "convex/server";
import { v } from "convex/values";

export const childModeTables = {
  childModeLocks: defineTable({
    sessionHash: v.string(),
    userId: v.id("users"),
    deviceId: v.id("trustedDevices"),
    callId: v.id("callSessions"),
    requestId: v.string(),
    revision: v.number(),
    handedOffAt: v.number(),
    terminalAt: v.optional(v.number()),
    releasedAt: v.optional(v.number()),
  })
    .index("by_session_release", ["sessionHash", "releasedAt"])
    .index("by_user_release", ["userId", "releasedAt"])
    .index("by_call", ["callId"]),
  childModeHandoffFences: defineTable({
    sessionHash: v.string(),
    callId: v.id("callSessions"),
    requestId: v.string(),
  }).index("by_session_call_request", ["sessionHash", "callId", "requestId"]),
};
