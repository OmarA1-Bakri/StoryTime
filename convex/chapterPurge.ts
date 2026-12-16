import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import {
  authorizePurge,
  claimPurge,
  commitPurge,
  heartbeatPurge,
  listPurgePage,
  listReadyPurges,
  reconcilePurge,
} from "./lib/chapterPurge";
import { purgeFence, purgeOutcome } from "./lib/chapterPurgeTables";

const deletionArgs = { deletionId: v.id("chapterDeletionRequests") };

export const listReady = internalQuery({
  args: { limit: v.optional(v.number()), cursor: v.optional(v.union(v.string(), v.null())) },
  handler: (ctx, { limit, cursor }) =>
    cursor === undefined ? listReadyPurges(ctx, limit) : listPurgePage(ctx, cursor, limit),
});

export const claim = internalMutation({
  args: { ...deletionArgs, captureEnabled: v.optional(v.boolean()) },
  handler: (ctx, { deletionId, captureEnabled }) => claimPurge(ctx, deletionId, captureEnabled),
});

export const heartbeat = internalMutation({
  args: { fence: purgeFence },
  handler: (ctx, { fence }) => heartbeatPurge(ctx, fence),
});

export const authorize = internalMutation({
  args: { fence: purgeFence, versionId: v.union(v.string(), v.null()) },
  handler: (ctx, { fence, versionId }) => authorizePurge(ctx, fence, versionId),
});

export const commit = internalMutation({
  args: { fence: purgeFence, outcome: purgeOutcome, sha256: v.optional(v.string()) },
  handler: (ctx, { fence, outcome, sha256 }) =>
    commitPurge(ctx, fence, outcome, Date.now(), sha256),
});

export const reconcile = internalMutation({
  args: deletionArgs,
  handler: (ctx, { deletionId }) => reconcilePurge(ctx, deletionId),
});
