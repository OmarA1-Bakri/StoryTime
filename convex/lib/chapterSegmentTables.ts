import { defineTable } from "convex/server";
import { v, type Infer } from "convex/values";

export const segmentRole = v.union(v.literal("remote"), v.literal("child"));
export const segmentSource = v.union(v.literal("camera"), v.literal("microphone"));
export const providerPhase = v.union(
  v.literal("requested"),
  v.literal("active"),
  v.literal("stopping"),
  v.literal("stopped"),
  v.literal("failed"),
);
export const segmentFile = v.object({
  sizeBytes: v.union(v.number(), v.null()),
  durationMs: v.union(v.number(), v.null()),
});
export const segmentObservation = v.object({
  egressId: v.string(),
  phase: providerPhase,
  objectKeyPrefix: v.string(),
  outputPath: v.string(),
  objectKey: v.union(v.string(), v.null()),
  file: v.union(segmentFile, v.null()),
});

const eventFields = {
  eventId: v.string(),
  occurredAt: v.number(),
  roomName: v.string(),
  roomSid: v.string(),
  trackSid: v.string(),
};
export const segmentEvent = v.union(
  v.object({
    ...eventFields,
    kind: v.union(v.literal("published"), v.literal("unpublished")),
    identity: v.string(),
    participantSid: v.string(),
    source: segmentSource,
  }),
  v.object({
    ...eventFields,
    kind: v.literal("egress"),
    egressId: v.string(),
    phase: providerPhase,
    providerStartedAtNs: v.optional(v.string()),
    providerEndedAtNs: v.optional(v.string()),
  }),
);

const positiveInt64Decimal = /^[1-9][0-9]{0,18}$/;
const maxInt64 = 9_223_372_036_854_775_807n;

export function validEgressRuntime({
  phase,
  occurredAt,
  providerStartedAtNs,
  providerEndedAtNs,
}: {
  phase: Infer<typeof providerPhase>;
  occurredAt: number;
  providerStartedAtNs?: string;
  providerEndedAtNs?: string;
}): boolean {
  if (providerStartedAtNs === undefined && providerEndedAtNs === undefined) return true;
  if (
    (phase !== "stopped" && phase !== "failed") ||
    !Number.isSafeInteger(occurredAt) ||
    typeof providerStartedAtNs !== "string" ||
    typeof providerEndedAtNs !== "string" ||
    !positiveInt64Decimal.test(providerStartedAtNs) ||
    !positiveInt64Decimal.test(providerEndedAtNs)
  ) {
    return false;
  }

  const start = BigInt(providerStartedAtNs);
  const end = BigInt(providerEndedAtNs);
  // LiveKit reports the webhook creation time at second resolution.
  const latest = (BigInt(occurredAt) + 999n) * 1_000_000n + 999_999n;
  return start <= end && end <= maxInt64 && end <= latest;
}

const chapterBinding = v.object({
  environment: v.union(v.literal("development"), v.literal("test")),
  callId: v.string(),
  chapterId: v.string(),
  authorityRevision: v.number(),
  chapterRoomName: v.string(),
  roomSid: v.string(),
  remoteParticipantId: v.string(),
  childParticipantId: v.string(),
  supervisorParticipantId: v.string(),
});

const retentionEnvironment = v.union(v.literal("dev"), v.literal("test"));
const mediaKind = v.union(v.literal("audio"), v.literal("video"));
const mediaFacts = {
  kind: mediaKind,
  codec: v.string(),
  container: v.string(),
  timebase: v.string(),
  durationMs: v.number(),
  durationToleranceMs: v.number(),
  sizeBytes: v.number(),
  sha256: v.string(),
};
const retentionExpectation = v.object(mediaFacts);
const retentionBinding = v.object({
  environment: retentionEnvironment,
  familyId: v.string(),
  chapterId: v.string(),
  callId: v.string(),
  recordingId: v.string(),
  segmentId: v.string(),
  role: segmentRole,
  source: segmentSource,
  trackSid: v.string(),
  egressId: v.string(),
  objectKey: v.string(),
  objectVersion: v.string(),
  generation: v.number(),
  offsetMs: v.number(),
});
export const verifiedChapterInput = v.object({
  schemaVersion: v.literal(1),
  binding: retentionBinding,
  evidence: v.object({
    ...mediaFacts,
    schemaVersion: v.literal(1),
    status: v.literal("verified"),
    streamCount: v.literal(1),
    expectedDurationMs: v.number(),
    decoded: v.literal(true),
    scratchRemoved: v.literal(true),
  }),
});

export const chapterRetentionMetadata = v.object({
  schemaVersion: v.literal(1),
  environment: retentionEnvironment,
  visibility: v.literal("private"),
  immutable: v.literal(true),
  recordingId: v.id("chapterRecordings"),
  segmentId: v.id("chapterSegments"),
  participantSid: v.string(),
  trackSid: v.string(),
  egressId: v.string(),
  generation: v.number(),
  transportAttempt: v.number(),
  authorityVersion: v.number(),
  objectKey: v.string(),
  objectVersion: v.string(),
  firstSampleAt: v.number(),
  expectation: retentionExpectation,
});

export const chapterRetentionJob = v.object({
  environment: retentionEnvironment,
  jobId: v.id("chapterRetentionJobs"),
  leaseId: v.string(),
  attempt: v.number(),
});
export const chapterRetentionFence = v.object({
  job: chapterRetentionJob,
  expiresAt: v.number(),
  authorityVersion: v.number(),
  binding: retentionBinding,
  expectation: retentionExpectation,
});
export const chapterRetentionFailure = v.union(
  v.literal("timeout"),
  v.literal("worker_unavailable"),
  v.literal("verification_failed"),
);

const leaseFields = {
  leaseId: v.string(),
  expiresAt: v.number(),
  leaseUntil: v.number(),
  heartbeatAt: v.number(),
  recheckAt: v.number(),
};

export const chapterSegmentTables = {
  chapterSegments: defineTable({
    schemaVersion: v.literal(1),
    recordingId: v.id("chapterRecordings"),
    chapter: chapterBinding,
    role: segmentRole,
    source: segmentSource,
    participantSid: v.string(),
    trackSid: v.string(),
    segmentIndex: v.number(),
    publishedAt: v.number(),
    stopRequested: v.boolean(),
    open: v.boolean(),
    startDispatched: v.boolean(),
    observation: v.optional(segmentObservation),
    confirmedAt: v.optional(v.number()),
    attempt: v.number(),
    failures: v.number(),
    deadline: v.optional(v.number()),
    leaseUntil: v.optional(v.number()),
    heartbeatAt: v.optional(v.number()),
    dueAt: v.optional(v.number()),
    deadLetterAt: v.optional(v.number()),
    // A late signed egress event can wake an exhausted cleanup once, never replay a start.
    lateRecoveryUsed: v.boolean(),
  })
    .index("by_stream", ["recordingId", "role", "source", "segmentIndex"])
    .index("by_open", ["recordingId", "open", "role", "source", "segmentIndex"])
    .index("by_track", ["recordingId", "trackSid"])
    .index("by_due", ["dueAt"]),
  chapterSegmentEvents: defineTable({
    schemaVersion: v.literal(1),
    recordingId: v.id("chapterRecordings"),
    event: segmentEvent,
  })
    .index("by_event", ["event.eventId"])
    .index("by_track_kind", [
      "recordingId",
      "event.trackSid",
      "event.kind",
      "event.participantSid",
      "event.source",
      "event.occurredAt",
    ]),
  chapterRetentionJobs: defineTable({
    schemaVersion: v.literal(1),
    recordingId: v.id("chapterRecordings"),
    segmentId: v.id("chapterSegments"),
    inventoryDigest: v.string(),
    authorityVersion: v.number(),
    transportAttempt: v.number(),
    participantSid: v.string(),
    binding: retentionBinding,
    expectation: retentionExpectation,
    attempt: v.number(),
    state: v.union(
      v.object({ status: v.literal("queued"), notBefore: v.number() }),
      v.object({
        status: v.literal("retry_wait"),
        notBefore: v.number(),
        code: chapterRetentionFailure,
      }),
      v.object({ status: v.literal("leased"), ...leaseFields }),
      v.object({
        status: v.literal("verified"),
        ...leaseFields,
        committedAt: v.number(),
        receipt: verifiedChapterInput,
      }),
      v.object({
        status: v.literal("dead_letter"),
        failedAt: v.number(),
        code: chapterRetentionFailure,
      }),
      v.object({ status: v.literal("cancelled"), cancelledAt: v.number() }),
    ),
  })
    .index("by_segment_inventory", ["segmentId", "inventoryDigest"])
    .index("by_recording_inventory", ["recordingId", "inventoryDigest"])
    .index("by_ready", ["binding.environment", "state.status", "state.notBefore"]),
};
