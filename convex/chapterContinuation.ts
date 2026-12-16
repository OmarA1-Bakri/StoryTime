import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { previewChapterContinuation, startChapterContinuation } from "./lib/chapterContinuation";

export const preview = query({
  args: { chapterId: v.id("chapters") },
  returns: v.union(
    v.null(),
    v.object({
      chapterNumber: v.number(),
      nextChapterNumber: v.number(),
      title: v.string(),
      summary: v.string(),
    }),
  ),
  handler: (ctx, { chapterId }) => previewChapterContinuation(ctx, chapterId),
});

export const start = mutation({
  args: {
    chapterId: v.id("chapters"),
    requestId: v.string(),
    expectedChapterNumber: v.number(),
  },
  returns: v.object({
    callId: v.id("callSessions"),
    chapterId: v.id("chapters"),
    chapterNumber: v.number(),
  }),
  handler: startChapterContinuation,
});
