import { defineTable } from "convex/server";
import { v } from "convex/values";
import { verifiedChapterInput } from "./chapterSegmentTables";
import { setupCategory, setupRole } from "./chapterSetupTables";
import { compositionAsset, compositionPair, compositionReceipt } from "./chapterCompositionTables";

const sealedEvent = v.object({
  schemaVersion: v.literal(1),
  setupId: v.id("chapterSetupStates"),
  callId: v.id("callSessions"),
  chapterId: v.id("chapters"),
  sequence: v.number(),
  kind: v.union(
    v.literal("seed_choice"),
    v.literal("seed_lock"),
    v.literal("baton_open"),
    v.literal("turn_started"),
    v.literal("turn_submitted"),
    v.literal("turn_cancelled"),
    v.literal("scene_published"),
    v.literal("scene_fallback"),
    v.literal("baton_passed"),
    v.literal("baton_locked"),
    v.literal("checkpoint_shown"),
    v.literal("chapter_continued"),
    v.literal("chapter_pausing"),
    v.literal("chapter_ending"),
    v.literal("chapter_hard_end"),
  ),
  role: setupRole,
  callVersion: v.number(),
  authorityRevision: v.number(),
  chapterVersion: v.number(),
  batonVersion: v.number(),
  occurredAt: v.number(),
  recordingOffsetMs: v.number(),
  category: v.optional(setupCategory),
  optionId: v.optional(v.string()),
  turnId: v.optional(v.id("chapterTurns")),
  sceneVersion: v.optional(v.number()),
  reason: v.optional(
    v.union(
      v.literal("cancelled"),
      v.literal("passed"),
      v.literal("expired"),
      v.literal("interrupted"),
      v.literal("closed"),
      v.literal("processing_failed"),
    ),
  ),
});

export const chapterFinalizationTables = {
  chapterReplayBoundaries: defineTable({
    schemaVersion: v.literal(1),
    environment: v.union(v.literal("development"), v.literal("test")),
    familyId: v.id("families"),
    profileId: v.id("profiles"),
    callId: v.id("callSessions"),
    chapterId: v.id("chapters"),
    recordingId: v.id("chapterRecordings"),
    shutdownIntentId: v.id("chapterShutdownIntents"),
    revocationRequestId: v.string(),
    callVersion: v.number(),
    authorityRevision: v.number(),
    chapterVersion: v.number(),
    recordingVersion: v.number(),
    startedAt: v.number(),
    stoppedAt: v.number(),
    ledger: v.object({
      setupId: v.id("chapterSetupStates"),
      authorityRevision: v.number(),
      closedSequence: v.number(),
      events: v.array(sealedEvent),
    }),
    inputs: v.array(verifiedChapterInput),
    createdAt: v.number(),
  })
    .index("by_chapter", ["chapterId"])
    .index("by_recording", ["recordingId"]),

  chapterCompositionOutbox: defineTable({
    schemaVersion: v.literal(1),
    kind: v.literal("COMPOSE_REPLAY"),
    status: v.union(
      v.literal("PENDING"),
      v.literal("RUNNING"),
      v.literal("READY"),
      v.literal("CANCELLED"),
      v.literal("DEAD_LETTER"),
    ),
    chapterId: v.id("chapters"),
    boundaryId: v.id("chapterReplayBoundaries"),
    manifestVersion: v.literal(1),
    idempotencyKey: v.string(),
    attempt: v.number(),
    notBefore: v.number(),
    createdAt: v.number(),
    chapterVersion: v.optional(v.number()),
    attemptId: v.optional(v.string()),
    leaseId: v.optional(v.string()),
    leaseUntil: v.optional(v.number()),
    attemptDeadline: v.optional(v.number()),
    heartbeatAt: v.optional(v.number()),
    terminalAt: v.optional(v.number()),
    failureCode: v.optional(
      v.union(
        v.literal("transient"),
        v.literal("invalid_input"),
        v.literal("verification_failed"),
        v.literal("cancelled"),
        v.literal("authority_lost"),
        v.literal("lease_expired"),
        v.literal("attempt_limit"),
        v.literal("credit_unsettled"),
      ),
    ),
    sceneSha256: v.optional(v.string()),
    commitSha256: v.optional(v.string()),
    assets: v.optional(v.array(compositionAsset)),
    stagingReceipt: v.optional(compositionReceipt),
    stageVerified: v.optional(v.literal(true)),
    finalObjects: v.optional(compositionPair),
    computeAttempts: v.optional(
      v.array(
        v.object({
          attemptId: v.string(),
          claimedAt: v.number(),
          observations: v.array(
            v.object({
              stage: v.union(
                v.literal("render"),
                v.literal("thumbnail"),
                v.literal("replayProbe"),
                v.literal("replayDecode"),
                v.literal("thumbnailVerify"),
              ),
              cpuMicros: v.union(v.number(), v.null()),
            }),
          ),
          sealed: v.boolean(),
          terminalAt: v.optional(v.number()),
          outcome: v.optional(
            v.union(
              v.literal("committed"),
              v.literal("failed"),
              v.literal("expired"),
              v.literal("cancelled"),
            ),
          ),
        }),
      ),
    ),
  })
    .index("by_chapter", ["chapterId"])
    .index("by_status_not_before", ["status", "notBefore"])
    .index("by_status_lease", ["status", "leaseUntil"]),
};
