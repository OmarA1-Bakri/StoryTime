import { defineTable } from "convex/server";
import { v } from "convex/values";

export const chapterDeletionTables = {
  chapterDeletionRequests: defineTable({
    schemaVersion: v.literal(1),
    chapterId: v.id("chapters"),
    callId: v.id("callSessions"),
    familyId: v.id("families"),
    profileId: v.id("profiles"),
    environment: v.union(v.literal("development"), v.literal("test")),
    requestedByUserId: v.id("users"),
    requestId: v.string(),
    status: v.union(
      v.literal("quarantined"),
      v.literal("purging"),
      v.literal("partial"),
      v.literal("completed"),
    ),
    version: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_chapter", ["chapterId"])
    .index("by_environment_created", ["environment", "createdAt"])
    .index("by_requester_request", ["requestedByUserId", "requestId"])
    .index("by_environment_status_updated", ["environment", "status", "updatedAt"]),
};
