import { v } from "convex/values";
import { mutation } from "./_generated/server";
import { authorizeAdultLobbyAccess, requestAdultLobbyProvisioning } from "./lib/lobbyTransport";

/**
 * Public launch grants for the adult lobby. Both handlers derive the adult, device, role and
 * participant identity from the verified Clerk session and the claimed call row. The provider room
 * SID is deliberately absent here: only the trusted service boundary may bind it after provider
 * confirmation.
 */
const binding = {
  callId: v.id("callSessions"),
  expectedCallVersion: v.number(),
  expectedAuthorityRevision: v.number(),
};

export const request = mutation({
  args: binding,
  handler: requestAdultLobbyProvisioning,
});

export const authorize = mutation({
  args: binding,
  handler: authorizeAdultLobbyAccess,
});
