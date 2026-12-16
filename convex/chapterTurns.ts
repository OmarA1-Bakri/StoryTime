import { internalQueryGeneric, type QueryBuilder } from "convex/server";
import { v } from "convex/values";
import type { DataModel } from "./_generated/dataModel";
import { internalMutation, mutation, query } from "./_generated/server";
import { stopChapterAtHardEnd } from "./lib/chapterRecording";
import {
  claimWorkerTurn,
  confirmWorkerIllustration,
  failWorkerTurn,
  finishWorkerTurn,
  heartbeatWorkerTurn,
  listWorkerTurnJobs,
  reserveWorkerIllustration,
} from "./lib/chapterTurnProcessing";
import {
  workerClaimArgs,
  workerFailureCode,
  workerFenceArgs,
  workerOutput,
  workerUsage,
} from "./lib/chapterTurnProcessingTables";
import { chapterTurnView, turnCommand } from "./lib/chapterTurnTables";
import {
  claimSampleJob,
  commandChapterTurn,
  completeSampleJob,
  expireChapterTurn,
  readChapterTurn,
  recoverChapterTurns,
  resolveActiveChapterIllustration,
} from "./lib/chapterTurns";

const readArgs = { callId: v.id("callSessions"), participantSid: v.string() };

export const read = query({
  args: readArgs,
  returns: v.union(v.null(), chapterTurnView),
  handler: readChapterTurn,
});

export const command = mutation({
  args: {
    ...readArgs,
    expectedCallVersion: v.number(),
    expectedAuthorityRevision: v.number(),
    expectedChapterVersion: v.number(),
    expectedBatonVersion: v.number(),
    requestId: v.string(),
    command: turnCommand,
  },
  returns: v.union(v.null(), chapterTurnView),
  handler: commandChapterTurn,
});

export const expire = internalMutation({
  args: { batonId: v.id("chapterBatons") },
  handler: (ctx, { batonId }) => expireChapterTurn(ctx, batonId, Date.now()),
});

export const hardEnd = internalMutation({
  args: { recordingId: v.id("chapterRecordings") },
  handler: async (ctx, { recordingId }) => {
    const recording = await ctx.db.get(recordingId);
    if (recording) await stopChapterAtHardEnd(ctx, recording, Date.now());
  },
});

export const claim = internalMutation({
  args: { jobId: v.id("chapterTurnJobs") },
  handler: (ctx, { jobId }) => claimSampleJob(ctx, jobId, Date.now()),
});

export const complete = internalMutation({
  args: { jobId: v.id("chapterTurnJobs"), attempt: v.number() },
  handler: (ctx, { jobId, attempt }) => completeSampleJob(ctx, jobId, attempt, Date.now()),
});

export const recoverDue = internalMutation({
  args: {},
  handler: (ctx) => recoverChapterTurns(ctx, Date.now()),
});

export const listWorkerReady = internalMutation({
  args: { limit: v.optional(v.number()) },
  handler: (ctx, { limit }) => listWorkerTurnJobs(ctx, limit, Date.now()),
});

export const claimWorker = internalMutation({
  args: workerClaimArgs,
  handler: (ctx, args) => claimWorkerTurn(ctx, args, Date.now()),
});

export const heartbeatWorker = internalMutation({
  args: workerFenceArgs,
  handler: (ctx, args) => heartbeatWorkerTurn(ctx, args, Date.now()),
});

const workerIllustrationFields = {
  key: v.string(),
  sha256: v.string(),
  byteLength: v.number(),
  width: v.number(),
  height: v.number(),
  contentType: v.literal("image/webp"),
};
const workerIllustrationResult = v.object({ accepted: v.boolean() });
const confirmedIllustration = v.object({ ...workerIllustrationFields, version: v.string() });
const workerIllustrationArgs = { ...workerFenceArgs, localStoreId: v.optional(v.string()) };
const internalQuery: QueryBuilder<DataModel, "internal"> = internalQueryGeneric;

export const resolveIllustration = internalQuery({
  args: { callId: v.string(), participantSid: v.string(), sceneVersion: v.number() },
  returns: v.union(v.null(), confirmedIllustration),
  handler: (ctx, args) => {
    const callId = ctx.db.normalizeId("callSessions", args.callId);
    return callId ? resolveActiveChapterIllustration(ctx, { ...args, callId }) : null;
  },
});

export const reserveIllustration = internalMutation({
  args: { ...workerIllustrationArgs, image: v.object(workerIllustrationFields) },
  returns: workerIllustrationResult,
  handler: (ctx, args) => reserveWorkerIllustration(ctx, args, Date.now()),
});

export const confirmIllustration = internalMutation({
  args: {
    ...workerIllustrationArgs,
    image: confirmedIllustration,
  },
  returns: workerIllustrationResult,
  handler: (ctx, args) => confirmWorkerIllustration(ctx, args, Date.now()),
});

export const finishWorker = internalMutation({
  args: { ...workerFenceArgs, output: workerOutput },
  handler: (ctx, args) => finishWorkerTurn(ctx, args, Date.now()),
});

export const failWorker = internalMutation({
  args: { ...workerFenceArgs, code: workerFailureCode, usage: workerUsage },
  handler: (ctx, args) => failWorkerTurn(ctx, args, Date.now()),
});
