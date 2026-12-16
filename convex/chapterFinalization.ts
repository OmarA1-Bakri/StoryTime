import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import {
  reconcileChapterFinalization,
  recoverChapterFinalizations,
} from "./lib/chapterFinalization";

export const reconcile = internalMutation({
  args: { recordingId: v.id("chapterRecordings") },
  handler: (ctx, { recordingId }) => reconcileChapterFinalization(ctx, recordingId, Date.now()),
});

export const recoverDue = internalMutation({
  args: {},
  handler: (ctx) => recoverChapterFinalizations(ctx, Date.now()),
});
