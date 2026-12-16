import { defineTable } from "convex/server";
import { v } from "convex/values";
import { chapterRetentionMetadata, segmentRole, segmentSource } from "./chapterSegmentTables";

const { visibility, immutable, objectVersion, ...evidence } = chapterRetentionMetadata.fields;
export const chapterCaptureManifest = v.object({
  ...evidence,
  chapterId: v.id("chapters"),
  callId: v.id("callSessions"),
  familyId: v.id("families"),
  role: segmentRole,
  source: segmentSource,
});
export const chapterCaptureAdmission = v.object({ ...evidence, objectVersion });

export const chapterRetentionTables = {
  chapterCaptureIntents: defineTable({
    chapterId: v.id("chapters"),
    recordingId: v.id("chapterRecordings"),
    segmentId: v.id("chapterSegments"),
    inventoryDigest: v.string(),
    manifest: chapterCaptureManifest,
    reservedAt: v.number(),
    writeUntil: v.number(),
    objectVersion: v.optional(v.string()),
    jobId: v.optional(v.id("chapterRetentionJobs")),
  })
    .index("by_chapter", ["chapterId"])
    .index("by_segment_inventory", ["segmentId", "inventoryDigest"])
    .index("by_target", ["manifest.environment", "manifest.objectKey"]),
};
