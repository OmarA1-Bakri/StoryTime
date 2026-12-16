import { defineTable } from "convex/server";
import { v } from "convex/values";
import { setupRole } from "./chapterSetupTables";

export const turnCommand = v.union(
  v.literal("start"),
  v.literal("cancel"),
  v.literal("submit"),
  v.literal("pass"),
  v.literal("continue"),
  v.literal("pause"),
  v.literal("ending"),
  v.literal("end"),
);
export const turnPhase = v.union(
  v.literal("open"),
  v.literal("capturing"),
  v.literal("processing"),
  v.literal("checkpoint"),
  v.literal("locked"),
);
const sampleScene = {
  version: v.number(),
  art: v.union(v.literal("garden"), v.literal("ocean"), v.literal("stars")),
  caption: v.string(),
  fallback: v.boolean(),
};

export const chapterTurnView = v.object({
  callId: v.id("callSessions"),
  version: v.number(),
  authorityRevision: v.number(),
  chapterVersion: v.number(),
  role: setupRole,
  holder: setupRole,
  batonVersion: v.number(),
  phase: turnPhase,
  serverNow: v.number(),
  checkpointAt: v.union(v.number(), v.null()),
  hardEndAt: v.number(),
  expiresAt: v.union(v.number(), v.null()),
  scene: v.union(v.object(sampleScene), v.null()),
});

const capture = {
  segmentId: v.id("chapterSegments"),
  trackSid: v.string(),
  participantSid: v.string(),
  peerSid: v.string(),
  recordingVersion: v.number(),
  callVersion: v.number(),
  authorityRevision: v.number(),
  chapterVersion: v.number(),
  startedAt: v.number(),
  startOffsetMs: v.number(),
};

export const chapterTurnTables = {
  chapterTurns: defineTable({
    schemaVersion: v.literal(1),
    callId: v.id("callSessions"),
    chapterId: v.id("chapters"),
    batonId: v.id("chapterBatons"),
    recordingId: v.id("chapterRecordings"),
    role: setupRole,
    speakerId: v.string(),
    sequence: v.number(),
    openedBatonVersion: v.number(),
    openedAt: v.number(),
    state: v.union(
      v.object({ kind: v.literal("open") }),
      v.object({ kind: v.literal("capturing"), capture: v.object(capture) }),
      v.object({
        kind: v.literal("submitted"),
        interval: v.object({ ...capture, endedAt: v.number(), endOffsetMs: v.number() }),
        jobId: v.id("chapterTurnJobs"),
      }),
      v.object({
        kind: v.literal("published"),
        interval: v.object({ ...capture, endedAt: v.number(), endOffsetMs: v.number() }),
        sceneId: v.id("chapterTurnScenes"),
        publishedAt: v.number(),
      }),
      v.object({ kind: v.literal("cancelled"), cancelledAt: v.number() }),
    ),
  }).index("by_chapter_sequence", ["chapterId", "sequence"]),

  chapterTurnJobs: defineTable({
    schemaVersion: v.literal(1),
    environment: v.union(v.literal("development"), v.literal("test")),
    callId: v.id("callSessions"),
    chapterId: v.id("chapters"),
    batonVersion: v.number(),
    turnId: v.id("chapterTurns"),
    status: v.union(
      v.literal("pending"),
      v.literal("running"),
      v.literal("published"),
      v.literal("cancelled"),
      v.literal("dead_letter"),
    ),
    attempt: v.number(),
    dueAt: v.optional(v.number()),
    leaseUntil: v.optional(v.number()),
    heartbeatAt: v.optional(v.number()),
    fallbackAt: v.number(),
    terminalAt: v.optional(v.number()),
  }).index("by_due", ["dueAt"]),

  chapterTurnScenes: defineTable(
    v.union(
      v.object({
        schemaVersion: v.literal(1),
        chapterId: v.id("chapters"),
        turnId: v.id("chapterTurns"),
        illustrationJobId: v.optional(v.id("chapterTurnJobs")),
        source: v.literal("reviewed_sample"),
        sampleVersion: v.literal(1),
        publishedAt: v.number(),
        ...sampleScene,
      }),
      v.object({
        schemaVersion: v.literal(1),
        chapterId: v.id("chapters"),
        source: v.literal("reviewed_ending"),
        sampleVersion: v.literal(1),
        publishedAt: v.number(),
        ...sampleScene,
      }),
    ),
  ).index("by_chapter_version", ["chapterId", "version"]),

  chapterTurnReceipts: defineTable({
    callId: v.id("callSessions"),
    deviceId: v.id("trustedDevices"),
    adultId: v.id("users"),
    requestId: v.string(),
    participantSid: v.string(),
    command: turnCommand,
    expectedCallVersion: v.number(),
    expectedAuthorityRevision: v.number(),
    expectedChapterVersion: v.number(),
    expectedBatonVersion: v.number(),
    resultBatonVersion: v.number(),
    createdAt: v.number(),
  }).index("by_call_device_request", ["callId", "deviceId", "requestId"]),
};
