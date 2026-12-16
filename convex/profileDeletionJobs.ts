import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import {
  minimizeArchivedProfile,
  reconcileProfileChapters,
  reconcileProfileInvitations,
  recoverDueProfileDeletionJobs,
  requeueStoppedProfileDeletionJob,
} from "./lib/profileDeletionJobs";
import { now } from "./lib/time";

export const recoverDue = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    await recoverDueProfileDeletionJobs(ctx, now());
    return null;
  },
});

export const requeueStopped = internalMutation({
  args: { jobId: v.id("profileDeletionJobs"), version: v.number() },
  returns: v.boolean(),
  handler: (ctx, claim) => requeueStoppedProfileDeletionJob(ctx, claim, now()),
});

export const reconcileChapters = internalMutation({
  args: { jobId: v.id("profileDeletionJobs"), version: v.number() },
  returns: v.null(),
  handler: async (ctx, claim) => {
    await reconcileProfileChapters(ctx, claim, now());
    return null;
  },
});

export const reconcileInvitations = internalMutation({
  args: { jobId: v.id("profileDeletionJobs"), version: v.number() },
  returns: v.null(),
  handler: async (ctx, claim) => {
    await reconcileProfileInvitations(ctx, claim, now());
    return null;
  },
});

export const minimizeProfile = internalMutation({
  args: { jobId: v.id("profileDeletionJobs"), version: v.number() },
  returns: v.null(),
  handler: async (ctx, claim) => {
    await minimizeArchivedProfile(ctx, claim, now());
    return null;
  },
});
