import { defineTable } from "convex/server";
import { v } from "convex/values";

export const chapterPlaybackResource = v.union(
  v.literal("video"),
  v.literal("captions"),
  v.literal("thumbnail"),
);

export const chapterVaultTables = {
  chapterPlaybackGrants: defineTable({
    schemaVersion: v.literal(1),
    chapterId: v.id("chapters"),
    chapterVersion: v.number(),
    publicationId: v.id("chapterReplayPublications"),
    deviceId: v.id("trustedDevices"),
    adultUserId: v.id("users"),
    memberId: v.id("familyMembers"),
    memberUpdatedAt: v.number(),
    environment: v.union(v.literal("development"), v.literal("test")),
    audience: v.union(v.literal("web"), v.literal("ios"), v.literal("android")),
    issuedAt: v.number(),
    expiresAt: v.number(),
  })
    .index("by_device_chapter", ["deviceId", "chapterId"])
    .index("by_adult_environment", ["adultUserId", "environment"]),
};
