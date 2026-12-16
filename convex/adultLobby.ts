import { v } from "convex/values";
import { internalMutation, mutation } from "./_generated/server";
import { beginAdultLobby, recordAdultPresence, verifyAdultLobby } from "./lib/adultLobby";

const binding = {
  callId: v.id("callSessions"),
  expectedAuthorityRevision: v.number(),
};
const versioned = { ...binding, expectedCallVersion: v.number() };
/** Optional ADR-031 proof; absent preserves the trusted-claim path, supplied always verifies. */
const recentAuthProof = { recentAuthProof: v.optional(v.string()) };

// Invoke only after trusted transport has provisioned the canonical adult room.
export const begin = internalMutation({
  args: { ...versioned, roomSid: v.string() },
  handler: beginAdultLobby,
});

// Feed normalized room and participant evidence from verified transport ingress.
export const recordPresence = internalMutation({
  args: {
    ...binding,
    roomName: v.string(),
    roomSid: v.string(),
    identity: v.string(),
    connectionId: v.string(),
    eventId: v.string(),
    kind: v.union(v.literal("joined"), v.literal("left")),
    occurredAt: v.number(),
  },
  handler: recordAdultPresence,
});

export const verify = mutation({
  args: {
    ...versioned,
    requestId: v.string(),
    callerConfirmed: v.literal(true),
    ...recentAuthProof,
  },
  handler: verifyAdultLobby,
});
