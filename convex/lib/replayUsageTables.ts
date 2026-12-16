import { defineTable } from "convex/server";
import { v } from "convex/values";
import { chapterPlaybackResource } from "./chapterVaultTables";

export const replayUsageTransfers = defineTable({
  responseId: v.string(),
  chapterId: v.id("chapters"),
  familyId: v.id("families"),
  environment: v.union(v.literal("development"), v.literal("test")),
  deviceId: v.id("trustedDevices"),
  grantDigest: v.string(),
  publicationId: v.id("chapterReplayPublications"),
  resource: chapterPlaybackResource,
  maxBytes: v.number(),
  bytes: v.number(),
  final: v.boolean(),
  expiresAt: v.number(),
})
  .index("by_chapter", ["chapterId"])
  .index("by_response", ["responseId"]);
