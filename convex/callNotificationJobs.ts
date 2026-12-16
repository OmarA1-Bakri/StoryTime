import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import {
  authorizeCallPromptDispatch,
  claimCallPrompt,
  heartbeatCallPrompt,
  listDueCallPrompts,
  maintainCallPrompt,
  prepareCallPrompt,
  purgeCallPrompt,
  recordCallPromptReceipt,
} from "./lib/callNotificationJobs";

const target = { jobId: v.id("jobs") };
const fence = { ...target, version: v.number(), workerId: v.string() };

export const listDue = internalQuery({
  args: {},
  handler: (ctx) => listDueCallPrompts(ctx, Date.now()),
});

export const claim = internalMutation({
  args: fence,
  handler: (ctx, args) => claimCallPrompt(ctx, args, Date.now()),
});

export const heartbeat = internalMutation({
  args: fence,
  handler: (ctx, args) => heartbeatCallPrompt(ctx, args, Date.now()),
});

export const prepare = internalMutation({
  args: fence,
  handler: (ctx, args) => prepareCallPrompt(ctx, args, Date.now()),
});

export const authorizeDispatch = internalMutation({
  args: fence,
  handler: (ctx, args) => authorizeCallPromptDispatch(ctx, args, Date.now()),
});

export const receipt = internalMutation({
  args: {
    ...fence,
    outcome: v.union(v.literal("accepted"), v.literal("unknown"), v.literal("retryable")),
  },
  handler: (ctx, args) => recordCallPromptReceipt(ctx, args, Date.now()),
});

export const maintain = internalMutation({
  args: target,
  handler: (ctx, args) => maintainCallPrompt(ctx, args, Date.now()),
});

export const purge = internalMutation({
  args: target,
  handler: (ctx, args) => purgeCallPrompt(ctx, args, Date.now()),
});
