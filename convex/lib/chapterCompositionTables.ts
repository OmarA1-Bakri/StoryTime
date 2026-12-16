import { defineTable } from "convex/server";
import { v } from "convex/values";

const objectFields = { objectKey: v.string(), sha256: v.string(), sizeBytes: v.number() };
const compositionObject = v.object({ ...objectFields, objectVersion: v.string() });
const pairFields = { video: compositionObject, captions: compositionObject };
const replayFields = { ...pairFields, thumbnail: compositionObject };
// Outbox rows can predate thumbnail publication.
export const compositionPair = v.union(v.object(pairFields), v.object(replayFields));
export const compositionAsset = v.object({
  ...objectFields,
  objectVersion: v.string(),
  sceneVersion: v.number(),
  kind: v.union(v.literal("scene"), v.literal("captions")),
});
const receiptFields = {
  schemaVersion: v.literal(1),
  binding: v.object({
    environment: v.union(v.literal("dev"), v.literal("test")),
    familyId: v.string(),
    callId: v.string(),
    chapterId: v.string(),
    recordingId: v.string(),
  }),
  manifestSha256: v.string(),
  manifestVersion: v.literal(1),
  attemptId: v.string(),
  leaseId: v.string(),
  stageId: v.string(),
};
export const compositionReceipt = v.union(
  v.object({ ...receiptFields, ...pairFields }),
  v.object({ ...receiptFields, ...replayFields }),
);

const environment = v.union(v.literal("development"), v.literal("test"));

const publicationFields = {
  environment,
  familyId: v.id("families"),
  profileId: v.id("profiles"),
  chapterId: v.id("chapters"),
  callId: v.id("callSessions"),
  recordingId: v.id("chapterRecordings"),
  boundaryId: v.id("chapterReplayBoundaries"),
  jobId: v.id("chapterCompositionOutbox"),
  chapterVersion: v.number(),
  manifestVersion: v.literal(1),
  manifestSha256: v.string(),
  durationMs: v.number(),
  captionCueCount: v.number(),
  createdAt: v.number(),
};

export const chapterCompositionTables = {
  chapterCompositionWrites: defineTable({
    schemaVersion: v.literal(1),
    environment,
    jobId: v.id("chapterCompositionOutbox"),
    chapterId: v.id("chapters"),
    attemptId: v.string(),
    kind: v.union(v.literal("asset"), v.literal("stage"), v.literal("final")),
    ...objectFields,
    objectVersion: v.optional(v.string()),
    manifestSha256: v.optional(v.string()),
    stageId: v.optional(v.string()),
    state: v.union(v.literal("OPEN"), v.literal("PUBLISHED"), v.literal("REMOVED")),
    cleanupAt: v.number(),
    cleanupAttempt: v.number(),
    cleanupLeaseId: v.optional(v.string()),
    cleanupVersion: v.optional(v.union(v.string(), v.null())),
  })
    .index("by_object_key", ["objectKey"])
    .index("by_job_attempt_kind", ["jobId", "attemptId", "kind"])
    .index("by_cleanup_due", ["environment", "state", "cleanupAt"]),

  chapterReplayPublications: defineTable(
    v.union(
      v.object({ ...publicationFields, ...pairFields, schemaVersion: v.literal(1) }),
      v.object({ ...publicationFields, ...replayFields, schemaVersion: v.literal(2) }),
    ),
  )
    .index("by_chapter", ["chapterId"])
    .index("by_family_environment", ["familyId", "environment"])
    .index("by_family_environment_chapter", ["familyId", "environment", "chapterId"]),
};
