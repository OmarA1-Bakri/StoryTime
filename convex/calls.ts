import { v } from "convex/values";
import { internalMutation, mutation } from "./_generated/server";
import { callStatus } from "./lib/callState";
import {
  createCall,
  recordCallDelivery,
  runAdultCallCommand,
  runInternalCallCommand,
} from "./lib/calls";

const commandArgs = {
  callId: v.id("callSessions"),
  expectedVersion: v.number(),
  requestId: v.string(),
};

// Every call command returns the same exact summary the clients parse. Declaring it here makes a
// runtime drift a validation failure instead of an untyped response.
const callSummary = v.object({
  callId: v.id("callSessions"),
  chapterId: v.id("chapters"),
  expiresAt: v.number(),
  status: callStatus,
  version: v.number(),
  authorityRevision: v.number(),
});

export const create = mutation({
  args: {
    familyId: v.id("families"),
    profileId: v.id("profiles"),
    recipientAdultId: v.id("users"),
    requestId: v.string(),
  },
  returns: callSummary,
  handler: createCall,
});

export const accept = mutation({
  args: commandArgs,
  returns: callSummary,
  handler: (ctx, args) => runAdultCallCommand(ctx, args, "accept"),
});

export const decline = mutation({
  args: commandArgs,
  returns: callSummary,
  handler: (ctx, args) => runAdultCallCommand(ctx, args, "decline"),
});

export const cancel = mutation({
  args: commandArgs,
  returns: callSummary,
  handler: (ctx, args) => runAdultCallCommand(ctx, args, "cancel"),
});

export const beginNotification = internalMutation({
  args: commandArgs,
  returns: callSummary,
  handler: (ctx, args) => runInternalCallCommand(ctx, args, "dispatch"),
});

// Only the trusted notification adapter can attest to accepted deliveries for this intent.
export const recordDelivery = internalMutation({
  args: {
    ...commandArgs,
    intentId: v.id("callNotificationIntents"),
    deviceIds: v.array(v.id("trustedDevices")),
  },
  returns: callSummary,
  handler: recordCallDelivery,
});

export const expire = internalMutation({
  args: commandArgs,
  returns: callSummary,
  handler: (ctx, args) => runInternalCallCommand(ctx, args, "expire"),
});

export const fail = internalMutation({
  args: commandArgs,
  returns: callSummary,
  handler: (ctx, args) => runInternalCallCommand(ctx, args, "fail"),
});
