import { defineTable } from "convex/server";
import { v } from "convex/values";

export const purgeFence = v.object({
  deletionId: v.id("chapterDeletionRequests"),
  targetId: v.id("chapterPurgeTargets"),
  attempt: v.number(),
});
export const purgeOutcome = v.union(
  v.literal("deleted"),
  v.literal("absent"),
  v.literal("retryable"),
  v.literal("conflict"),
  v.literal("provider_pending"),
  v.literal("provider_final"),
);

const captureFields = {
  environment: v.union(v.literal("dev"), v.literal("test")),
  familyId: v.id("families"),
  chapterId: v.id("chapters"),
  recordingId: v.id("chapterRecordings"),
  segmentId: v.id("chapterSegments"),
  egressId: v.string(),
  key: v.string(),
  byteLength: v.number(),
};

const hold = v.union(
  v.literal("scope_mismatch"),
  v.literal("object_ownership"),
  v.literal("provider_pending"),
  v.literal("write_pending"),
);

export const chapterPurgeTables = {
  chapterPurgeProgress: defineTable({
    deletionId: v.id("chapterDeletionRequests"),
    step: v.union(
      v.literal("writes"),
      v.literal("publications"),
      v.literal("composition"),
      v.literal("boundaries"),
      v.literal("retention"),
      v.literal("captures"),
      v.literal("segments"),
      v.literal("wait"),
      v.literal("content"),
    ),
    cursor: v.union(v.string(), v.null()),
    hold: v.optional(hold),
    turnProcessorCursor: v.optional(v.string()),
    turnProcessorHeld: v.optional(v.literal(true)),
  }).index("by_deletion", ["deletionId"]),
  chapterPurgeTargets: defineTable({
    deletionId: v.id("chapterDeletionRequests"),
    identity: v.string(),
    kind: v.union(v.literal("object"), v.literal("capture"), v.literal("illustration")),
    attempt: v.number(),
    dueAt: v.number(),
    state: v.union(
      v.literal("open"),
      v.literal("awaiting_provider"),
      v.literal("done"),
      v.literal("failed"),
    ),
    object: v.optional(
      v.object({
        source: v.union(v.literal("composition"), v.literal("raw"), v.literal("illustration")),
        key: v.string(),
        versionId: v.union(v.string(), v.null()),
        sha256: v.string(),
        byteLength: v.number(),
      }),
    ),
    illustrationBinding: v.optional(v.string()),
    capture: v.optional(
      v.object({
        kind: v.literal("capture"),
        ...captureFields,
        sha256: v.string(),
      }),
    ),
    captureProbe: v.optional(
      v.object({
        ...captureFields,
        kind: v.literal("capture_probe"),
        sha256: v.union(v.string(), v.null()),
      }),
    ),
    probeBackoff: v.optional(v.number()),
    finalityAttempt: v.optional(v.number()),
    absoluteExpiry: v.optional(v.number()),
    authorizedVersion: v.optional(v.union(v.string(), v.null())),
    heartbeatAt: v.optional(v.number()),
    result: v.optional(v.union(purgeOutcome, v.literal("shared"))),
    settledAt: v.optional(v.number()),
  })
    .index("by_identity", ["deletionId", "identity"])
    .index("by_state_due", ["deletionId", "state", "dueAt"])
    .index("by_kind_state_due", ["deletionId", "kind", "state", "dueAt"]),
};
