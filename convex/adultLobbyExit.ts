import { v } from "convex/values";
import { mutation } from "./_generated/server";
import { leaveAdultLobby } from "./lib/adultLobbyExit";

// Either bound adult may end an unrecorded pre-active lobby. The handler derives the adult, device
// and role from the trusted session, then pairs the terminal close with fenced room teardown.
export const leave = mutation({
  args: {
    callId: v.id("callSessions"),
    expectedCallVersion: v.number(),
    expectedAuthorityRevision: v.number(),
    requestId: v.string(),
  },
  handler: leaveAdultLobby,
});
