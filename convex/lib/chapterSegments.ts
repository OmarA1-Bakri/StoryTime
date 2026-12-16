import { makeFunctionReference } from "convex/server";
import type { Infer } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, MutationCtx } from "../_generated/server";
import { checkRecordingAuthority, refreshRecording } from "./chapterRecording";
import {
  validEgressRuntime,
  type segmentEvent,
  type segmentObservation,
} from "./chapterSegmentTables";
import { wakeChapterFinalization } from "./chapterShutdown";

type Segment = Doc<"chapterSegments">;
type Recording = Doc<"chapterRecordings">;
type RecordingId = Id<"chapterRecordings">;
type SegmentId = Id<"chapterSegments">;
type Event = Infer<typeof segmentEvent>;
type Observation = Infer<typeof segmentObservation>;
type Operation = "start" | "observe" | "reconcile" | "stop";
type Target = Pick<
  Segment,
  "chapter" | "participantSid" | "role" | "source" | "trackSid" | "segmentIndex"
>;
export type SegmentArgs = { segmentId: SegmentId };
export type SegmentLease = SegmentArgs & { attempt: number };
export type SegmentWork = {
  input: Target;
  operation: Operation;
  egressId?: string;
};
export type SegmentResult =
  { kind: "present"; observation: Observation } | { kind: "absent" } | { kind: "unavailable" };

const processSegment = makeFunctionReference<"action", SegmentArgs>("chapterSegments:process");
const roles = ["remote", "child"] as const;
const sources = ["camera", "microphone"] as const;
const opaque = /^[A-Za-z0-9_-]{1,256}$/;
const participantSid = /^PA_[A-Za-z0-9_-]{1,120}$/;
const trackSid = /^TR_[A-Za-z0-9_-]{1,120}$/;
const egressId = /^EG_[A-Za-z0-9_-]{1,120}$/;
const leaseMs = 45_000;
const timeoutMs = 25_000;
const pollMs = 10_000;
const retryWindowMs = 120_000;
const maxFailures = 7;
const maxResponseBytes = 8_192;
const batchSize = 25;
const unavailable = { kind: "unavailable" } as const;

function sandbox(environment: string) {
  return (
    (environment === "development" || environment === "test") && process.env.APP_ENV === environment
  );
}

function currentParticipant(recording: Recording, role: Segment["role"]) {
  return role === "remote" ? recording.remoteParticipantSid : recording.childParticipantSid;
}

function sameRecordingBinding(segment: Segment, recording: Recording) {
  const binding = recording.binding;
  return (
    segment.chapter.environment === binding.environment &&
    segment.chapter.callId === binding.callId &&
    segment.chapter.chapterId === binding.chapterId &&
    segment.chapter.authorityRevision === binding.authorityRevision &&
    segment.chapter.chapterRoomName === binding.chapterRoomName &&
    segment.chapter.roomSid === binding.roomSid &&
    segment.chapter.remoteParticipantId === binding.remoteParticipantId &&
    segment.chapter.childParticipantId === binding.childParticipantId &&
    segment.chapter.supervisorParticipantId === binding.supervisorParticipantId
  );
}

function sameBinding(segment: Segment, recording: Recording) {
  return (
    sameRecordingBinding(segment, recording) &&
    segment.participantSid === currentParticipant(recording, segment.role)
  );
}

function running(recording: Recording) {
  return (
    recording.phase === "starting" ||
    recording.phase === "recording" ||
    recording.phase === "degraded" ||
    recording.phase === "recovering"
  );
}

function latest(
  db: DatabaseReader,
  recordingId: RecordingId,
  role: Segment["role"],
  source: Segment["source"],
) {
  return db
    .query("chapterSegments")
    .withIndex("by_stream", (q) =>
      q.eq("recordingId", recordingId).eq("role", role).eq("source", source),
    )
    .order("desc")
    .first();
}

function schedule(ctx: MutationCtx, segmentId: SegmentId, dueAt: number, now: number) {
  return ctx.scheduler.runAfter(Math.max(0, dueAt - now), processSegment, { segmentId });
}

async function requestStop(ctx: MutationCtx, segment: Segment, now: number) {
  if (!segment.open || segment.stopRequested) return;
  if (!segment.startDispatched) {
    await ctx.db.patch(segment._id, {
      open: false,
      stopRequested: true,
      confirmedAt: undefined,
      dueAt: undefined,
      leaseUntil: undefined,
      heartbeatAt: undefined,
    });
    return;
  }
  const dueAt = Math.max(now, segment.leaseUntil ?? now);
  await ctx.db.patch(segment._id, {
    stopRequested: true,
    confirmedAt: undefined,
    dueAt,
    failures: 0,
    deadline: now + retryWindowMs,
    deadLetterAt: undefined,
  });
  await schedule(ctx, segment._id, dueAt, now);
}

export async function stopSegments(
  ctx: MutationCtx,
  recordingId: RecordingId,
  now: number,
): Promise<void> {
  const open = await ctx.db
    .query("chapterSegments")
    .withIndex("by_open", (q) => q.eq("recordingId", recordingId).eq("open", true))
    .collect();
  for (const segment of open) await requestStop(ctx, segment, now);
}

export async function segmentSummary(
  ctx: { db: DatabaseReader },
  recordingId: RecordingId,
  now = Date.now(),
): Promise<{
  activeStreams: number;
  allStopped: boolean;
}> {
  const recording = await ctx.db.get(recordingId);
  if (!recording) return { activeStreams: 0, allStopped: false };
  const current = await Promise.all(
    roles.flatMap((role) => sources.map((source) => latest(ctx.db, recordingId, role, source))),
  );
  const open = await ctx.db
    .query("chapterSegments")
    .withIndex("by_open", (q) => q.eq("recordingId", recordingId).eq("open", true))
    .first();
  const activeStreams = running(recording)
    ? current.filter(
        (segment) =>
          segment?.open &&
          !segment.stopRequested &&
          segment.confirmedAt !== undefined &&
          now - segment.confirmedAt <= 2 * leaseMs &&
          segment.observation?.phase === "active" &&
          sameBinding(segment, recording),
      ).length
    : 0;
  return { activeStreams, allStopped: open === null };
}

function namedRole(recording: Recording, identity: string): Segment["role"] | null {
  if (identity === recording.binding.remoteParticipantId) return "remote";
  if (identity === recording.binding.childParticipantId) return "child";
  return null;
}

function validEvent(event: Event, now: number) {
  return (
    Number.isSafeInteger(event.occurredAt) &&
    event.occurredAt > 0 &&
    event.occurredAt <= now + 5_000 &&
    opaque.test(event.eventId) &&
    opaque.test(event.roomName) &&
    opaque.test(event.roomSid) &&
    trackSid.test(event.trackSid) &&
    (event.kind === "egress"
      ? egressId.test(event.egressId) && validEgressRuntime(event)
      : participantSid.test(event.participantSid))
  );
}

export async function ingestSegmentEvent(
  ctx: MutationCtx,
  event: Event,
  now = Date.now(),
): Promise<boolean> {
  if (!validEvent(event, now)) return false;
  const recordings = await ctx.db
    .query("chapterRecordings")
    .withIndex("by_room", (q) =>
      q.eq("binding.chapterRoomName", event.roomName).eq("binding.roomSid", event.roomSid),
    )
    .take(2);
  const [recording] = recordings;
  if (recordings.length !== 1 || !sandbox(recording.binding.environment)) return false;
  // LiveKit may supply second-resolution timestamps for events transmitted after the intent.
  if (event.occurredAt < Math.floor(recording.startedAt / 1000) * 1000) return false;
  const existing = await ctx.db
    .query("chapterSegmentEvents")
    .withIndex("by_event", (q) => q.eq("event.eventId", event.eventId))
    .first();
  if (existing) {
    return (
      existing.recordingId === recording._id &&
      JSON.stringify(Object.entries(existing.event).sort()) ===
        JSON.stringify(Object.entries(event).sort())
    );
  }

  const tracked = await ctx.db
    .query("chapterSegments")
    .withIndex("by_track", (q) => q.eq("recordingId", recording._id).eq("trackSid", event.trackSid))
    .first();
  if (event.kind === "egress") {
    if (
      !tracked?.startDispatched ||
      (tracked.observation && tracked.observation.egressId !== event.egressId)
    ) {
      return false;
    }
    await ctx.db.insert("chapterSegmentEvents", {
      schemaVersion: 1,
      recordingId: recording._id,
      event,
    });
    if (!tracked.open && !missingFileEvidence(tracked.observation)) return true;
    if (tracked.deadLetterAt !== undefined && tracked.lateRecoveryUsed) return true;
    const dueAt = Math.max(now, tracked.leaseUntil ?? now);
    const recovery =
      tracked.deadLetterAt === undefined
        ? {}
        : {
            lateRecoveryUsed: true,
            deadLetterAt: undefined,
            failures: 0,
            deadline: now + retryWindowMs,
          };
    await ctx.db.patch(tracked._id, { dueAt, ...recovery });
    await schedule(ctx, tracked._id, dueAt, now);
    return true;
  }

  const role = namedRole(recording, event.identity);
  if (
    !role ||
    (tracked &&
      (tracked.role !== role ||
        tracked.source !== event.source ||
        tracked.participantSid !== event.participantSid))
  )
    return false;
  if (
    event.participantSid !== currentParticipant(recording, role) &&
    !(tracked && event.kind === "unpublished")
  ) {
    return false;
  }
  await ctx.db.insert("chapterSegmentEvents", {
    schemaVersion: 1,
    recordingId: recording._id,
    event,
  });
  if (event.kind === "unpublished") {
    if (tracked && event.occurredAt >= tracked.publishedAt) await requestStop(ctx, tracked, now);
    if (tracked) await refreshRecording(ctx, recording._id, now);
    return true;
  }
  if (tracked || !running(recording)) return true;
  const tombstone = await ctx.db
    .query("chapterSegmentEvents")
    .withIndex("by_track_kind", (q) =>
      q
        .eq("recordingId", recording._id)
        .eq("event.trackSid", event.trackSid)
        .eq("event.kind", "unpublished")
        .eq("event.participantSid", event.participantSid)
        .eq("event.source", event.source),
    )
    .order("desc")
    .first();
  if (tombstone && tombstone.event.occurredAt >= event.occurredAt) return true;

  const previous = await latest(ctx.db, recording._id, role, event.source);
  if (previous && sameBinding(previous, recording) && event.occurredAt < previous.publishedAt)
    return true;
  const segmentIndex = (previous?.segmentIndex ?? -1) + 1;
  if (segmentIndex > 999) return false;
  if (previous) await requestStop(ctx, previous, now);
  const segmentId = await ctx.db.insert("chapterSegments", {
    schemaVersion: 1,
    recordingId: recording._id,
    chapter: recording.binding,
    role,
    source: event.source,
    participantSid: event.participantSid,
    trackSid: event.trackSid,
    segmentIndex,
    publishedAt: event.occurredAt,
    stopRequested: false,
    open: true,
    startDispatched: false,
    attempt: 0,
    failures: 0,
    deadline: now + retryWindowMs,
    dueAt: now,
    lateRecoveryUsed: false,
  });
  await schedule(ctx, segmentId, now, now);
  await refreshRecording(ctx, recording._id, now);
  return true;
}

export async function claimSegment(
  ctx: MutationCtx,
  { segmentId }: SegmentArgs,
  now = Date.now(),
): Promise<SegmentLease | null> {
  const segment = await ctx.db.get(segmentId);
  if (
    !segment ||
    !sandbox(segment.chapter.environment) ||
    segment.dueAt === undefined ||
    segment.dueAt > now ||
    (segment.leaseUntil ?? 0) > now
  )
    return null;
  const attempt = segment.attempt + 1;
  await ctx.db.patch(segmentId, {
    attempt,
    leaseUntil: now + leaseMs,
    dueAt: now + leaseMs,
    heartbeatAt: undefined,
  });
  return { segmentId, attempt };
}

function ownsLease(segment: Segment | null, attempt: number, now: number): segment is Segment {
  return segment !== null && segment.attempt === attempt && (segment.leaseUntil ?? 0) > now;
}

function workFor(segment: Segment): SegmentWork {
  const { chapter, participantSid, role, source, trackSid, segmentIndex } = segment;
  const input = { chapter, participantSid, role, source, trackSid, segmentIndex };
  if (!segment.startDispatched) return { input, operation: "start" };
  if (!segment.observation) return { input, operation: "reconcile" };
  const operation =
    segment.open && segment.stopRequested && segment.observation.phase !== "stopping"
      ? "stop"
      : "observe";
  return { input, operation, egressId: segment.observation.egressId };
}

async function hasAuthority(ctx: MutationCtx, segment: Segment, now: number) {
  const recording = await ctx.db.get(segment.recordingId);
  return (
    !!recording &&
    running(recording) &&
    sameBinding(segment, recording) &&
    (await checkRecordingAuthority(ctx, recording._id, now))
  );
}

export async function heartbeatSegment(
  ctx: MutationCtx,
  lease: SegmentLease,
  now = Date.now(),
): Promise<SegmentWork | null> {
  let segment = await ctx.db.get(lease.segmentId);
  if (!ownsLease(segment, lease.attempt, now) || segment.heartbeatAt !== undefined) return null;
  if (segment.startDispatched && segment.deadline !== undefined && now >= segment.deadline) {
    if (!segment.open || segment.stopRequested) {
      await ctx.db.patch(segment._id, {
        confirmedAt: undefined,
        dueAt: undefined,
        leaseUntil: undefined,
        deadLetterAt: now,
      });
    } else {
      await ctx.db.patch(segment._id, { leaseUntil: undefined });
      await requestStop(ctx, { ...segment, leaseUntil: undefined }, now);
    }
    await refreshRecording(ctx, segment.recordingId, now);
    return null;
  }
  if (segment.open && !segment.stopRequested && !(await hasAuthority(ctx, segment, now))) {
    const recording = await ctx.db.get(segment.recordingId);
    // A signed publication can arrive during the permission response commit.
    if (
      !segment.startDispatched &&
      recording &&
      running(recording) &&
      sameBinding(segment, recording) &&
      (recording.activation.status === "pending" || recording.activation.status === "running") &&
      now < (segment.deadline ?? 0)
    ) {
      await reschedule(ctx, segment, now, pollMs);
      return null;
    }
    const { recordingId } = segment;
    await requestStop(ctx, segment, now);
    segment = await ctx.db.get(lease.segmentId);
    if (!ownsLease(segment, lease.attempt, now)) {
      await refreshRecording(ctx, recordingId, now);
      return null;
    }
  }
  if (!segment.startDispatched) {
    const prior = await ctx.db
      .query("chapterSegments")
      .withIndex("by_open", (q) =>
        q
          .eq("recordingId", segment.recordingId)
          .eq("open", true)
          .eq("role", segment.role)
          .eq("source", segment.source)
          .lt("segmentIndex", segment.segmentIndex),
      )
      .first();
    if (prior) {
      if (now >= (segment.deadline ?? 0)) {
        await requestStop(ctx, segment, now);
        await refreshRecording(ctx, segment.recordingId, now);
      } else {
        await reschedule(ctx, segment, now, pollMs);
      }
      return null;
    }
    if (now >= (segment.deadline ?? 0)) {
      await requestStop(ctx, segment, now);
      await refreshRecording(ctx, segment.recordingId, now);
      return null;
    }
  }
  const work = workFor(segment);
  await ctx.db.patch(segment._id, {
    heartbeatAt: now,
    leaseUntil: now + leaseMs,
    dueAt: now + leaseMs,
    startDispatched: true,
    deadline: segment.deadline ?? now + retryWindowMs,
  });
  return work;
}

async function reschedule(ctx: MutationCtx, segment: Segment, now: number, delay: number) {
  const dueAt = now + delay;
  await ctx.db.patch(segment._id, { leaseUntil: undefined, heartbeatAt: undefined, dueAt });
  await schedule(ctx, segment._id, dueAt, now);
}

function consistent(previous: Observation | undefined, next: Observation) {
  if (!previous) return true;
  if (
    previous.egressId !== next.egressId ||
    previous.outputPath !== next.outputPath ||
    previous.objectKeyPrefix !== next.objectKeyPrefix ||
    (previous.objectKey && next.objectKey && previous.objectKey !== next.objectKey)
  )
    return false;
  if (previous.phase === "stopped") {
    for (const field of ["sizeBytes", "durationMs"] as const) {
      const earlier = positiveFileFact(previous.file?.[field]);
      const later = positiveFileFact(next.file?.[field]);
      if (earlier !== null && later !== null && earlier !== later) return false;
    }
  }
  if (transportEnded(previous)) return next.phase === previous.phase;
  if (next.phase === "requested" && previous.phase !== "requested") return false;
  return !(previous.phase === "stopping" && next.phase === "active");
}

function transportEnded(observation: Observation | undefined) {
  return observation?.phase === "stopped" || observation?.phase === "failed";
}

function positiveFileFact(value: number | null | undefined) {
  return typeof value === "number" && value > 0 ? value : null;
}

function missingFileEvidence(observation: Observation | undefined) {
  return (
    !!observation &&
    (observation.objectKey === null ||
      observation.file === null ||
      positiveFileFact(observation.file.sizeBytes) === null ||
      positiveFileFact(observation.file.durationMs) === null)
  );
}

function mergeObservation(previous: Observation | undefined, next: Observation): Observation {
  const previousFile =
    next.phase === "stopped" && previous?.phase !== "stopped" ? null : previous?.file;
  const objectKey = next.objectKey ?? previous?.objectKey ?? null;
  const file =
    objectKey === null
      ? null
      : {
          sizeBytes:
            positiveFileFact(next.file?.sizeBytes) ?? positiveFileFact(previousFile?.sizeBytes),
          durationMs:
            positiveFileFact(next.file?.durationMs) ?? positiveFileFact(previousFile?.durationMs),
        };
  return { ...next, objectKey, file };
}

export async function settleSegment(
  ctx: MutationCtx,
  lease: SegmentLease,
  result: SegmentResult,
  now = Date.now(),
): Promise<null> {
  let segment = await ctx.db.get(lease.segmentId);
  if (!ownsLease(segment, lease.attempt, now) || segment.heartbeatAt === undefined) return null;
  if (segment.open && !segment.stopRequested && !(await hasAuthority(ctx, segment, now))) {
    await requestStop(ctx, segment, now);
    segment = await ctx.db.get(lease.segmentId);
    if (!ownsLease(segment, lease.attempt, now)) return null;
  }
  const next =
    result.kind === "present" && consistent(segment.observation, result.observation)
      ? result.observation
      : undefined;
  const observation = next ? mergeObservation(segment.observation, next) : segment.observation;
  const terminal = transportEnded(observation);
  const active = next?.phase === "active" && !segment.stopRequested;
  const newEvidence = next && next.phase !== segment.observation?.phase;
  const stillNeedsWork = !terminal || missingFileEvidence(observation);
  const deadline =
    active || !stillNeedsWork
      ? undefined
      : terminal && segment.open
        ? now + retryWindowMs
        : (segment.deadline ?? now + retryWindowMs);
  const failures = active || !stillNeedsWork || newEvidence ? 0 : segment.failures + 1;
  const exhausted = deadline !== undefined && (failures >= maxFailures || now >= deadline);
  await ctx.db.patch(segment._id, {
    ...(observation ? { observation } : {}),
    confirmedAt: active ? now : undefined,
    open: !terminal,
    failures,
    deadline,
    deadLetterAt: exhausted ? now : undefined,
    leaseUntil: undefined,
    heartbeatAt: undefined,
    dueAt: undefined,
  });
  const updated = await ctx.db.get(segment._id);
  if (updated && stillNeedsWork) {
    if (exhausted && updated.open && !updated.stopRequested) {
      await requestStop(ctx, updated, now);
    } else if (!exhausted) {
      const delay =
        newEvidence && updated.stopRequested && next?.phase !== "stopping"
          ? 0
          : active
            ? pollMs
            : Math.min(pollMs, 1_000 * 2 ** failures);
      await reschedule(ctx, updated, now, delay);
    }
  }
  await refreshRecording(ctx, segment.recordingId, now);
  if (
    segment.observation?.phase === "stopped" &&
    missingFileEvidence(segment.observation) &&
    observation?.phase === "stopped" &&
    !missingFileEvidence(observation)
  )
    await wakeChapterFinalization(ctx, segment.recordingId, now);
  return null;
}

export async function recoverSegments(ctx: MutationCtx, now = Date.now()): Promise<number> {
  const due = await ctx.db
    .query("chapterSegments")
    .withIndex("by_due", (q) => q.gt("dueAt", undefined).lte("dueAt", now))
    .take(batchSize);
  for (const segment of due) await schedule(ctx, segment._id, now, now);
  return due.length;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function privatePath(value: unknown, prefix: string): value is string {
  return (
    typeof value === "string" &&
    value.length <= 1024 &&
    value.startsWith(prefix + "-") &&
    /^[A-Za-z0-9_{}./-]+$/.test(value) &&
    !value.split("/").some((part) => part === "." || part === ".." || part === "")
  );
}

function count(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}

async function canonicalPrefix(input: Target) {
  const { chapter, role, source, participantSid, trackSid, segmentIndex } = input;
  const seed = JSON.stringify([
    "storytime-chapter-track-egress-v1",
    chapter.environment,
    chapter.callId,
    chapter.chapterId,
    chapter.authorityRevision,
    chapter.chapterRoomName,
    chapter.roomSid,
    role,
    source,
    participantSid,
    trackSid,
    segmentIndex,
  ]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(seed));
  const hash = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return ["chapter-egress/v1", chapter.environment, role + "-" + source, hash].join("/");
}

/** A stopped transport can locate the producer's exact output for deletion. */
export async function stoppedSegmentFile(segment: Segment, recording: Recording, now: number) {
  const observation = segment.observation;
  if (
    recording.phase !== "stopped" ||
    !sameRecordingBinding(segment, recording) ||
    !segment.startDispatched ||
    segment.open ||
    (segment.leaseUntil ?? 0) > now ||
    observation?.phase !== "stopped" ||
    !participantSid.test(segment.participantSid) ||
    !trackSid.test(segment.trackSid) ||
    !egressId.test(observation.egressId) ||
    !observation.objectKey ||
    /[{}]/.test(observation.objectKey)
  )
    return null;
  const byteLength = positiveFileFact(observation.file?.sizeBytes);
  if (byteLength === null) return null;
  const prefix = await canonicalPrefix(segment);
  if (
    observation.objectKeyPrefix !== prefix ||
    !privatePath(observation.outputPath, prefix) ||
    !privatePath(observation.objectKey, prefix)
  )
    return null;
  return { egressId: observation.egressId, key: observation.objectKey, byteLength };
}

export async function parseSegmentResponse(
  work: SegmentWork,
  body: unknown,
): Promise<SegmentResult> {
  const envelope = record(body);
  const result = record(envelope?.result);
  if (envelope?.operation !== work.operation || !result) return unavailable;
  const { input, operation } = work;
  const data = operation === "reconcile" ? record(result.observation) : result;
  const matches = (candidate: Record<string, unknown>) =>
    candidate.chapterRoomName === input.chapter.chapterRoomName &&
    candidate.role === input.role &&
    candidate.source === input.source &&
    candidate.trackSid === input.trackSid &&
    candidate.segmentIndex === input.segmentIndex;
  if (operation === "reconcile" && result.state === "absent") {
    return result.evidence === "provider-listing" && matches(result) && !("observation" in result)
      ? { kind: "absent" }
      : unavailable;
  }
  if (
    !data ||
    (operation === "reconcile" && result.state !== "present") ||
    !matches(data) ||
    data.roomSid !== input.chapter.roomSid ||
    data.participantSid !== input.participantSid ||
    typeof data.egressId !== "string" ||
    !egressId.test(data.egressId) ||
    (work.egressId !== undefined && data.egressId !== work.egressId) ||
    data.media !== "unverified"
  ) {
    return unavailable;
  }
  const { phase, objectKey, outputPath, objectKeyPrefix } = data;
  if (
    phase !== "requested" &&
    phase !== "active" &&
    phase !== "stopping" &&
    phase !== "stopped" &&
    phase !== "failed"
  )
    return unavailable;
  const prefix = await canonicalPrefix(input);
  if (
    objectKeyPrefix !== prefix ||
    !privatePath(outputPath, prefix) ||
    (objectKey !== null && (!privatePath(objectKey, prefix) || /[{}]/.test(objectKey)))
  )
    return unavailable;
  const file = record(data.file);
  if (objectKey === null ? data.file !== null : !file) return unavailable;
  if (file && (!count(file.sizeBytes) || !count(file.durationMs))) return unavailable;
  return {
    kind: "present",
    observation: {
      egressId: data.egressId,
      phase,
      outputPath,
      objectKeyPrefix,
      objectKey,
      file: file
        ? {
            sizeBytes: file.sizeBytes as number | null,
            durationMs: file.durationMs as number | null,
          }
        : null,
    },
  };
}

async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let body = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxResponseBytes) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      body += decoder.decode(value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}

export async function requestSegment(work: SegmentWork): Promise<SegmentResult> {
  if (!sandbox(work.input.chapter.environment)) return unavailable;
  const origin = process.env.STORYTIME_WEB_ORIGIN;
  const secret = process.env.STORYTIME_CHAPTER_MEDIA_SECRET;
  if (!origin || !secret || !/^[!-~]{32,256}$/.test(secret)) return unavailable;
  let endpoint: URL;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "https:" || parsed.origin !== origin.replace(/\/$/, ""))
      return unavailable;
    endpoint = new URL("/api/internal/chapter-media", parsed);
  } catch {
    return unavailable;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
      body: JSON.stringify(work),
      redirect: "error",
      signal: controller.signal,
    });
    if (response.status !== 200 || response.redirected) {
      void response.body?.cancel().catch(() => undefined);
      return unavailable;
    }
    return await parseSegmentResponse(work, await boundedJson(response));
  } catch {
    return unavailable;
  } finally {
    clearTimeout(timer);
  }
}
