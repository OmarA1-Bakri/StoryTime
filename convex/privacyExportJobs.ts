import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import {
  claimPrivacyExport,
  expirePrivacyExport,
  heartbeatPrivacyExport,
  publishPrivacyExport,
  recoverPrivacyExport,
} from "./lib/privacyExportJobs";

const fence = { jobId: v.id("jobs"), version: v.number() };

export const claim = internalMutation({
  args: fence,
  handler: (ctx, args) => claimPrivacyExport(ctx, args, Date.now()),
});

export const heartbeat = internalMutation({
  args: fence,
  handler: (ctx, args) => heartbeatPrivacyExport(ctx, args, Date.now()),
});

export const publish = internalMutation({
  args: fence,
  handler: (ctx, args) => publishPrivacyExport(ctx, args, Date.now()),
});

export const recover = internalMutation({
  args: fence,
  handler: (ctx, args) => recoverPrivacyExport(ctx, args, Date.now()),
});

export const expire = internalMutation({
  args: { exportRequestId: v.id("privacyExportRequests") },
  handler: (ctx, { exportRequestId }) => expirePrivacyExport(ctx, exportRequestId, Date.now()),
});
