import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import {
  admitRetention,
  admitCapture,
  claimRetention,
  commitRetention,
  failRetention,
  heartbeatRetention,
  listCaptureCandidates,
  listReadyRetention,
  loadRetentionLease,
  recoverRetentionLease,
  reserveCapture,
} from "./lib/chapterRetention";
import { chapterCaptureAdmission, chapterCaptureManifest } from "./lib/chapterRetentionTables";
import {
  chapterRetentionFailure,
  chapterRetentionFence,
  chapterRetentionJob,
  chapterRetentionMetadata,
  verifiedChapterInput,
} from "./lib/chapterSegmentTables";

export const admit = internalMutation({
  args: { metadata: chapterRetentionMetadata },
  handler: (ctx, { metadata }) => admitRetention(ctx, metadata),
});

export const captureList = internalQuery({
  args: { cursor: v.optional(v.string()) },
  handler: (ctx, { cursor }) => listCaptureCandidates(ctx, cursor),
});

export const captureReserve = internalMutation({
  args: { manifest: chapterCaptureManifest },
  handler: (ctx, { manifest }) => reserveCapture(ctx, manifest),
});

export const captureAdmit = internalMutation({
  args: { intentId: v.id("chapterCaptureIntents"), metadata: chapterCaptureAdmission },
  handler: (ctx, { intentId, metadata }) => admitCapture(ctx, intentId, metadata),
});

export const listReady = internalQuery({
  args: {},
  handler: (ctx) => listReadyRetention(ctx),
});

export const claim = internalMutation({
  args: { jobId: v.id("chapterRetentionJobs") },
  handler: (ctx, { jobId }) => claimRetention(ctx, jobId),
});

export const loadLease = internalQuery({
  args: { job: chapterRetentionJob },
  handler: (ctx, { job }) => loadRetentionLease(ctx, job),
});

export const heartbeat = internalMutation({
  args: { job: chapterRetentionJob },
  handler: (ctx, { job }) => heartbeatRetention(ctx, job),
});

export const fail = internalMutation({
  args: { job: chapterRetentionJob, code: chapterRetentionFailure },
  handler: (ctx, { job, code }) => failRetention(ctx, job, code),
});

export const recoverLease = internalMutation({
  args: { jobId: v.id("chapterRetentionJobs"), attempt: v.number() },
  handler: (ctx, { jobId, attempt }) => recoverRetentionLease(ctx, jobId, attempt),
});

export const commit = internalMutation({
  args: { fence: chapterRetentionFence, receipt: verifiedChapterInput },
  handler: (ctx, { fence, receipt }) => commitRetention(ctx, fence, receipt),
});
