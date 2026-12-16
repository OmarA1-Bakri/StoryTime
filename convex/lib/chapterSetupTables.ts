import { defineTable } from "convex/server";
import { v } from "convex/values";

/**
 * Persistent tables for the five-choice family story setup and the first chapter baton.
 *
 * These definitions live beside the setup functions and are spread into the single canonical
 * schema (by the schema owner) so every module shares one generated data model. The tables are
 * deliberately separate from `storyChoices`, `sessions` and `campaigns`: those are the legacy
 * scaffold and are not the canonical chapter lifecycle.
 */

export const setupRole = v.union(v.literal("remote"), v.literal("child"));
export const firstChapterCheckpointMs = 15 * 60_000;
export const chapterExtensionMs = 5 * 60_000;
export const chapterHardLimitMs = 30 * 60_000;
export const setupPhase = v.union(
  v.literal("choosing"),
  v.literal("confirming"),
  v.literal("locked"),
);
export const setupCategory = v.union(
  v.literal("character"),
  v.literal("setting"),
  v.literal("problem"),
  v.literal("tone"),
  v.literal("visualFormat"),
);
export const batonStatus = v.union(
  v.literal("OPEN"),
  v.literal("CAPTURING"),
  v.literal("PROCESSING"),
  v.literal("CHECKPOINT"),
  v.literal("LOCKED"),
);

/** The exact persisted provider/authority chain the setup state was created under. */
const setupBinding = v.object({
  environment: v.union(v.literal("development"), v.literal("test")),
  callId: v.string(),
  chapterId: v.string(),
  /** Committed handoff authority revision, never the current call revision. */
  authorityRevision: v.number(),
  chapterRoomName: v.string(),
  roomSid: v.string(),
  remoteParticipantId: v.string(),
  childParticipantId: v.string(),
  supervisorParticipantId: v.string(),
});

export const setupChoice = v.object({
  category: setupCategory,
  optionId: v.string(),
  label: v.string(),
  role: setupRole,
  /** Server-allocated one-based order in which the choice was accepted. */
  sequence: v.number(),
  decidedAt: v.number(),
});

export const setupSeed = v.object({
  character: v.string(),
  setting: v.string(),
  problem: v.string(),
  tone: v.string(),
  visualFormat: v.string(),
});

export const chapterSetupTables = {
  /**
   * One immutable-once-locked setup per chapter. `chapterVersion` is the version the setup was
   * accepted under; the lock atomically advances the chapter twice (SEED_LOCKED then STORY_ACTIVE),
   * so a locked row records the final version and the version it locked from.
   */
  chapterSetupStates: defineTable({
    schemaVersion: v.literal(1),
    environment: v.union(v.literal("development"), v.literal("test")),
    familyId: v.id("families"),
    profileId: v.id("profiles"),
    callId: v.id("callSessions"),
    chapterId: v.id("chapters"),
    recordingId: v.id("chapterRecordings"),
    binding: setupBinding,
    phase: setupPhase,
    /** The role expected to act next; the remote adult holds the baton after lock. */
    actor: setupRole,
    category: v.optional(setupCategory),
    choices: v.array(setupChoice),
    seed: v.optional(setupSeed),
    batonVersion: v.number(),
    chapterVersion: v.number(),
    lockedFromVersion: v.optional(v.number()),
    lockedAt: v.optional(v.number()),
    lockedByAdultId: v.optional(v.id("users")),
    lockedByDeviceId: v.optional(v.id("trustedDevices")),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_call", ["callId"])
    .index("by_chapter", ["chapterId"]),

  /** Ordered server ledger for setup and story turns. */
  chapterSetupEvents: defineTable({
    schemaVersion: v.literal(1),
    callId: v.id("callSessions"),
    chapterId: v.id("chapters"),
    setupId: v.id("chapterSetupStates"),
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
    category: v.optional(setupCategory),
    optionId: v.optional(v.string()),
    label: v.optional(v.string()),
    callVersion: v.number(),
    authorityRevision: v.number(),
    chapterVersion: v.number(),
    batonVersion: v.number(),
    occurredAt: v.number(),
    recordingOffsetMs: v.optional(v.number()),
    idempotencyKey: v.optional(v.string()),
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
    createdAt: v.number(),
  })
    .index("by_call_sequence", ["callId", "sequence"])
    .index("by_chapter_sequence", ["chapterId", "sequence"]),

  /**
   * Idempotency receipts for setup commands, one row per call, trusted device and request ID.
   * A duplicate delivery replays only when the actor, SID, command, option and expected versions
   * still match; it retains no labels, room name or participant identity.
   */
  chapterSetupReceipts: defineTable({
    callId: v.id("callSessions"),
    chapterId: v.id("chapters"),
    adultId: v.id("users"),
    deviceId: v.id("trustedDevices"),
    participantSid: v.string(),
    requestId: v.string(),
    command: v.union(v.literal("choose"), v.literal("lock")),
    category: v.optional(setupCategory),
    optionId: v.optional(v.string()),
    expectedCallVersion: v.number(),
    expectedAuthorityRevision: v.number(),
    expectedChapterVersion: v.number(),
    /** Choices accepted at the time of the result; the lock result is five. */
    resultSequence: v.number(),
    resultPhase: setupPhase,
    resultCallVersion: v.number(),
    resultAuthorityRevision: v.number(),
    resultChapterVersion: v.number(),
    resultBatonVersion: v.number(),
    createdAt: v.number(),
  }).index("by_call_device_request", ["callId", "deviceId", "requestId"]),

  /** Versioned singleton, allocated atomically with SEED_LOCKED -> STORY_ACTIVE. */
  chapterBatons: defineTable({
    schemaVersion: v.literal(1),
    callId: v.id("callSessions"),
    chapterId: v.id("chapters"),
    setupId: v.id("chapterSetupStates"),
    version: v.number(),
    status: batonStatus,
    holderRole: setupRole,
    holderParticipantId: v.string(),
    openedAt: v.number(),
    /** Capture deadline when capturing, current story boundary otherwise. */
    expiresAt: v.number(),
    /** Absent on legacy batons; the first boundary is derived from recording start. */
    checkpointAt: v.optional(v.number()),
    chapterClosed: v.optional(v.literal(true)),
    dueAt: v.optional(v.number()),
    resumeOnRecovery: v.optional(v.literal(true)),
    currentTurnId: v.optional(v.id("chapterTurns")),
    sceneId: v.optional(v.id("chapterTurnScenes")),
    chapterVersion: v.number(),
    callVersion: v.number(),
    authorityRevision: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_call", ["callId"])
    .index("by_due", ["dueAt"])
    .index("by_chapter_version", ["chapterId", "version"])
    .index("by_chapter_status", ["chapterId", "status"]),
};
