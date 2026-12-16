import { v } from "convex/values";
import { query } from "./_generated/server";
import { readAdultLobbyView } from "./lib/adultLobbyView";
import { callStatus } from "./lib/callState";

/**
 * The exact lobby projection contract. It contains no room, chapter, profile, adult or device
 * identifier beyond the call ID the caller already supplied.
 */
const adultLobbyView = v.object({
  callId: v.id("callSessions"),
  status: callStatus,
  version: v.number(),
  authorityRevision: v.number(),
  role: v.union(v.literal("remote"), v.literal("nearby")),
  noticeVersion: v.union(v.string(), v.null()),
  remotePresent: v.boolean(),
  nearbyPresent: v.boolean(),
  remoteAccepted: v.boolean(),
  nearbyAccepted: v.boolean(),
  canJoin: v.boolean(),
  canVerify: v.boolean(),
  canAccept: v.boolean(),
  canRefuse: v.boolean(),
  canHandoff: v.boolean(),
  canLeave: v.boolean(),
});

export const read = query({
  args: { callId: v.id("callSessions") },
  returns: v.union(adultLobbyView, v.null()),
  handler: (ctx, args) => readAdultLobbyView(ctx, args.callId),
});
