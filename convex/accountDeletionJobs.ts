import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import {
  recoverDueAccountDeletionJobs,
  requeueStoppedAccountDeletionJob,
  removeAccountDevices,
  removeAccountInventory,
  removeAccountPreferences,
} from "./lib/accountDeletionJobs";
import { now } from "./lib/time";

export const recoverDue = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    await recoverDueAccountDeletionJobs(ctx, now());
    return null;
  },
});

export const requeueStopped = internalMutation({
  args: { jobId: v.id("accountDeletionJobs"), version: v.number() },
  returns: v.boolean(),
  handler: (ctx, args) => requeueStoppedAccountDeletionJob(ctx, args, now()),
});

export const removePreferences = internalMutation({
  args: { jobId: v.id("accountDeletionJobs"), version: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await removeAccountPreferences(ctx, args, now());
    return null;
  },
});

export const removeDevices = internalMutation({
  args: { jobId: v.id("accountDeletionJobs"), version: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await removeAccountDevices(ctx, args, now());
    return null;
  },
});

export const removeInventory = internalMutation({
  args: { jobId: v.id("accountDeletionJobs"), version: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await removeAccountInventory(ctx, args, now());
    return null;
  },
});
