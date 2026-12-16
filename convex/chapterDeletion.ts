import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { quarantineChapter, readChapterDeletionStatus } from "./lib/chapterDeletion";

export const requestChapterDeletion = mutation({
  args: { chapterId: v.id("chapters"), requestId: v.string(), recentAuthProof: v.string() },
  handler: (ctx, args) => quarantineChapter(ctx, args, Date.now()),
});

export const getChapterDeletionStatus = query({
  args: { chapterId: v.id("chapters") },
  handler: (ctx, { chapterId }) => readChapterDeletionStatus(ctx, chapterId),
});
