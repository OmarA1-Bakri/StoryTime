import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { callStatus } from "./lib/callState";
import {
  acknowledgeCall,
  acknowledgePendingSafetyAlert,
  listCallInbox,
  listCallRecipients,
  listPendingSafetyAlerts,
  readCallDetail,
} from "./lib/callInbox";

const callView = v.object({
  callId: v.id("callSessions"),
  status: callStatus,
  version: v.number(),
  authorityRevision: v.number(),
  expiresAt: v.number(),
  role: v.union(v.literal("caller"), v.literal("recipient")),
  canAcknowledge: v.boolean(),
  canAccept: v.boolean(),
  canDecline: v.boolean(),
  canCancel: v.boolean(),
  childSafetyRequested: v.optional(v.literal(true)),
});

const recipient = v.object({ adultId: v.id("users"), label: v.string() });

export const recipients = query({
  args: { familyId: v.id("families"), profileId: v.id("profiles") },
  returns: v.array(recipient),
  handler: listCallRecipients,
});

export const list = query({
  args: {},
  returns: v.array(callView),
  handler: listCallInbox,
});

export const detail = query({
  args: { callId: v.id("callSessions") },
  returns: v.union(callView, v.null()),
  handler: (ctx, args) => readCallDetail(ctx, args.callId),
});

export const pendingSafetyAlerts = query({
  args: {},
  returns: v.array(
    v.object({ callId: v.id("callSessions"), childSafetyRequested: v.literal(true) }),
  ),
  handler: listPendingSafetyAlerts,
});

export const acknowledgeSafetyAlert = mutation({
  args: { callId: v.id("callSessions") },
  returns: v.object({ ok: v.literal(true) }),
  handler: acknowledgePendingSafetyAlert,
});

export const acknowledge = mutation({
  args: {
    callId: v.id("callSessions"),
    expectedVersion: v.number(),
    requestId: v.string(),
  },
  returns: callView,
  handler: acknowledgeCall,
});
