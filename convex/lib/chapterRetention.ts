import { makeFunctionReference } from "convex/server";
import type { Infer } from "convex/values";
import { z } from "zod";
import type { ChapterCaptureCandidate } from "../../apps/worker/src/jobs/chapterCaptureImport";
import type {
  ChapterRetentionBinding,
  ChapterRetentionFence,
  ChapterRetentionJob,
  ChapterRetentionLease,
  VerifiedChapterInput,
} from "../../apps/worker/src/jobs/chapterRetention";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { requireFamilyCapability } from "../guards";
import { hasChapterDeletion } from "./chapterCredits";
import type { chapterCaptureAdmission, chapterCaptureManifest } from "./chapterRetentionTables";
import type { chapterRetentionFailure, chapterRetentionMetadata } from "./chapterSegmentTables";
import { wakeChapterFinalization } from "./chapterShutdown";
import { readProfileConsentAuthority } from "./consentGrants";

type Context = MutationCtx | QueryCtx;
type Segment = Doc<"chapterSegments">;
type Job = Doc<"chapterRetentionJobs">;
type JobId = Id<"chapterRetentionJobs">;
type RecordingId = Id<"chapterRecordings">;
type Metadata = Infer<typeof chapterRetentionMetadata>;
type Failure = Infer<typeof chapterRetentionFailure>;
type Expectation = ChapterRetentionFence["expectation"];
type CaptureManifest = Infer<typeof chapterCaptureManifest>;
type CaptureAdmission = Infer<typeof chapterCaptureAdmission>;
type CaptureIntentId = Id<"chapterCaptureIntents">;

const HEARTBEAT_WINDOW_MS = 60_000;
const ATTEMPT_WINDOW_MS = 660_000;
const MAX_ATTEMPTS = 3;
const MAX_SEGMENTS = 4_000; // Four streams, each with historical segmentIndex 0 through 999.
const MAX_BYTES = 256 * 1024 * 1024;
const MAX_TOLERANCE_MS = 2_000;
const CAPTURE_PAGE_SIZE = 16;
const CAPTURE_WRITE_WINDOW_MS = 120_000;
const opaqueId = /^[a-zA-Z0-9_.~-]{1,256}$/;
const recheckRef = makeFunctionReference<"mutation", { jobId: JobId; attempt: number }>(
  "chapterRetention:recoverLease",
);
const captureCursorSchema = z
  .object({
    recordingCursor: z.string().max(3_900).nullable(),
    offset: z.number().int().min(0).max(MAX_SEGMENTS),
  })
  .strict();
const retainableChapterStatuses = new Set<Doc<"chapters">["status"]>([
  "FINALIZING",
  "RECOVERING",
  "STOPPED",
  "COMPOSING",
  "READY",
  "COMPOSITION_FAILED",
]);

function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function sameFields<T extends object>(actual: T, expected: T) {
  return (
    Object.keys(actual).length === Object.keys(expected).length &&
    (Object.keys(expected) as (keyof T)[]).every((key) => actual[key] === expected[key])
  );
}

function environment(): ChapterRetentionBinding["environment"] | null {
  if (process.env.APP_ENV === "development") return "dev";
  if (process.env.APP_ENV === "test") return "test";
  return null;
}

async function loadRetentionAuthority(ctx: Context, recordingId: RecordingId, now: number) {
  const env = environment();
  if (!env) return null;
  const recording = await ctx.db.get(recordingId);
  if (
    !recording ||
    recording.schemaVersion !== 1 ||
    recording.phase !== "stopped" ||
    recording.activation.status !== "confirmed" ||
    !integer(recording.startedAt, 0, now) ||
    !integer(recording.stopRequestedAt, recording.startedAt, now) ||
    !integer(recording.stoppedAt, recording.stopRequestedAt, now) ||
    !integer(recording.startAuthorityRevision, 1) ||
    recording.binding.authorityRevision + 1 !== recording.startAuthorityRevision ||
    recording.binding.callId !== recording.callId ||
    recording.binding.chapterId !== recording.chapterId
  )
    return null;
  const [call, chapter] = await Promise.all([
    ctx.db.get(recording.callId),
    ctx.db.get(recording.chapterId),
  ]);
  if (
    !call ||
    !chapter ||
    call.schemaVersion !== 1 ||
    chapter.schemaVersion !== 1 ||
    call.environment !== recording.binding.environment ||
    (call.environment === "development" ? "dev" : call.environment) !== env ||
    call.chapterId !== chapter._id ||
    call.familyId !== chapter.familyId ||
    call.profileId !== chapter.profileId ||
    (call.status !== "ENDING" && call.status !== "ENDED") ||
    !retainableChapterStatuses.has(chapter.status) ||
    !call.recipientDeviceId ||
    call.authorityRevision !== recording.startAuthorityRevision + 1
  )
    return null;

  const [profile, caller, recipient, callerDevice, recipientDevice] = await Promise.all([
    ctx.db.get(call.profileId),
    ctx.db.get(call.callerAdultId),
    ctx.db.get(call.recipientAdultId),
    ctx.db.get(call.callerDeviceId),
    ctx.db.get(call.recipientDeviceId),
  ]);
  if (
    profile?.status !== "active" ||
    profile.familyId !== call.familyId ||
    !caller ||
    !recipient ||
    [caller, recipient].some(
      (adult) =>
        adult.authProvider !== "clerk" ||
        adult.status !== "active" ||
        adult.identityStatus === "disabled" ||
        adult.identityStatus === "deleted",
    ) ||
    callerDevice?.status !== "active" ||
    callerDevice.adultUserId !== caller._id ||
    callerDevice.environment !== call.environment ||
    recipientDevice?.status !== "active" ||
    recipientDevice.adultUserId !== recipient._id ||
    recipientDevice.environment !== call.environment ||
    (await hasChapterDeletion(ctx, call, profile.ownerUserId))
  )
    return null;
  try {
    await Promise.all(
      [caller, recipient].map((adult) =>
        requireFamilyCapability(ctx, call.familyId, "profiles:view", {
          authenticatedUser: adult,
          profileId: profile._id,
          profileOwnerUserId: profile.ownerUserId,
        }),
      ),
    );
  } catch {
    return null;
  }

  // Live publication permissions are revoked at a normal stop. Retention uses the original,
  // still-current consent instead of reopening the adult/child room or reserving another credit.
  const consent = await readProfileConsentAuthority(
    ctx,
    { familyId: call.familyId, profileId: call.profileId },
    ["child_session", "chapter_capture", "private_replay"],
    now,
  );
  if (
    !consent.allowed ||
    consent.grantId !== call.consentGrantId ||
    consent.grantVersion !== call.consentGrantVersion
  )
    return null;
  return { recording, call, chapter, environment: env, stoppedAt: recording.stoppedAt };
}

type Authority = NonNullable<Awaited<ReturnType<typeof loadRetentionAuthority>>>;

function privateKey(value: string) {
  return (
    /^[a-zA-Z0-9_.~/-]{1,1024}$/.test(value) &&
    value.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function validExpectation(expectation: Expectation, source: Segment["source"]) {
  return (
    expectation.kind === (source === "microphone" ? "audio" : "video") &&
    /^[a-z0-9_]{1,32}$/.test(expectation.codec) &&
    /^[a-z0-9][a-z0-9_,.()+/-]{0,127}$/.test(expectation.container) &&
    /^[1-9][0-9]{0,8}\/[1-9][0-9]{0,8}$/.test(expectation.timebase) &&
    integer(expectation.durationMs, 1) &&
    integer(expectation.durationToleranceMs, 0, MAX_TOLERANCE_MS) &&
    integer(expectation.sizeBytes, 1, MAX_BYTES) &&
    /^[a-f0-9]{64}$/.test(expectation.sha256)
  );
}

function shapeBinding(
  authority: Authority,
  segment: Segment,
  {
    objectKey,
    objectVersion,
    offsetMs,
  }: Pick<ChapterRetentionBinding, "objectKey" | "objectVersion" | "offsetMs">,
): ChapterRetentionBinding | null {
  const observation = segment.observation;
  if (
    observation?.phase !== "stopped" ||
    observation.objectKey !== objectKey ||
    !objectKey.startsWith(observation.objectKeyPrefix + "-") ||
    !privateKey(objectKey) ||
    !/^[a-zA-Z0-9_.~+/=-]{1,1024}$/.test(objectVersion) ||
    objectVersion === "null" ||
    !integer(offsetMs, 0, authority.stoppedAt - authority.recording.startedAt) ||
    ![
      authority.call.familyId,
      authority.call.chapterId,
      authority.call._id,
      authority.recording._id,
      segment._id,
      segment.participantSid,
      segment.trackSid,
      observation.egressId,
    ].every((id) => opaqueId.test(id))
  )
    return null;
  return {
    environment: authority.environment,
    familyId: authority.call.familyId,
    chapterId: authority.call.chapterId,
    callId: authority.call._id,
    recordingId: authority.recording._id,
    segmentId: segment._id,
    role: segment.role,
    source: segment.source,
    trackSid: segment.trackSid,
    egressId: observation.egressId,
    objectKey,
    objectVersion,
    generation: segment.segmentIndex + 1,
    offsetMs,
  };
}

function matchesMedia(
  authority: Authority,
  segment: Segment,
  offsetMs: number,
  expected: Expectation,
) {
  const facts = segment.observation?.file;
  const endOffset = offsetMs + expected.durationMs;
  const maxOffset =
    authority.stoppedAt - authority.recording.startedAt + expected.durationToleranceMs;
  return (
    facts !== null &&
    facts !== undefined &&
    facts.sizeBytes === expected.sizeBytes &&
    integer(facts.durationMs, 1) &&
    Math.abs(facts.durationMs - expected.durationMs) <= expected.durationToleranceMs &&
    validExpectation(expected, segment.source) &&
    integer(endOffset, 1, maxOffset)
  );
}

async function historicalInventory(ctx: Context, authority: Authority) {
  const { recording, call } = authority;
  const recordings = await ctx.db
    .query("chapterRecordings")
    .withIndex("by_call", (q) => q.eq("callId", call._id))
    .take(2);
  if (recordings.length !== 1 || recordings[0]._id !== recording._id) return null;

  const segments = await ctx.db
    .query("chapterSegments")
    .withIndex("by_stream", (q) => q.eq("recordingId", recording._id))
    .take(MAX_SEGMENTS + 1);
  if (segments.length === 0 || segments.length > MAX_SEGMENTS) return null;
  segments.sort(
    (a, b) =>
      a.role.localeCompare(b.role) ||
      a.source.localeCompare(b.source) ||
      a.segmentIndex - b.segmentIndex,
  );
  const streams = new Map<string, number>();
  const tracks = new Set<string>();
  const egresses = new Set<string>();
  const keys = new Set<string>();
  const snapshot = [];
  for (const segment of segments) {
    const stream = segment.role + "/" + segment.source;
    const nextIndex = streams.get(stream) ?? 0;
    const observation = segment.observation;
    if (
      segment.schemaVersion !== 1 ||
      segment.open ||
      segment.segmentIndex !== nextIndex ||
      !sameFields(segment.chapter, recording.binding) ||
      tracks.has(segment.trackSid) ||
      (observation && egresses.has(observation.egressId)) ||
      (observation?.objectKey && keys.has(observation.objectKey))
    )
      return null;
    streams.set(stream, nextIndex + 1);
    tracks.add(segment.trackSid);
    if (observation) egresses.add(observation.egressId);
    if (observation?.objectKey) keys.add(observation.objectKey);
    snapshot.push([
      segment._id,
      segment.role,
      segment.source,
      segment.segmentIndex,
      segment.participantSid,
      segment.trackSid,
      segment.publishedAt,
      segment.startDispatched,
      segment.attempt,
      observation?.phase,
      observation?.egressId,
      observation?.objectKeyPrefix,
      observation?.outputPath,
      observation?.objectKey,
      observation?.file?.sizeBytes,
      observation?.file?.durationMs,
    ]);
  }
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      JSON.stringify([
        recording._id,
        recording.binding.environment,
        recording.binding.chapterRoomName,
        recording.binding.roomSid,
        recording.binding.remoteParticipantId,
        recording.binding.childParticipantId,
        recording.binding.supervisorParticipantId,
        recording.startedAt,
        recording.stopRequestedAt,
        recording.stoppedAt,
        recording.startAuthorityRevision,
        call.familyId,
        call.authorityRevision,
        call.consentGrantId,
        call.consentGrantVersion,
        snapshot,
      ]),
    ),
  );
  return {
    segments,
    streamCount: streams.size,
    digest: Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
      "",
    ),
  };
}

function jobMatchesSegment(job: Job, segment: Segment, authority: Authority) {
  const binding = shapeBinding(authority, segment, job.binding);
  return (
    job.schemaVersion === 1 &&
    binding !== null &&
    sameFields(binding, job.binding) &&
    job.recordingId === segment.recordingId &&
    job.segmentId === segment._id &&
    job.authorityVersion === authority.call.authorityRevision &&
    segment.participantSid === job.participantSid &&
    segment.attempt === job.transportAttempt &&
    segment.startDispatched &&
    integer(segment.attempt, 1) &&
    matchesMedia(authority, segment, binding.offsetMs, job.expectation)
  );
}

async function currentAuthority(ctx: Context, job: Job, now: number) {
  const authority = await loadRetentionAuthority(ctx, job.recordingId, now);
  if (!authority) return null;
  const inventory = await historicalInventory(ctx, authority);
  if (inventory?.digest !== job.inventoryDigest) return null;
  const segment = inventory.segments.find((entry) => entry._id === job.segmentId);
  return segment && jobMatchesSegment(job, segment, authority) ? authority : null;
}

function captureCandidate(authority: Authority, segment: Segment) {
  const observation = segment.observation;
  if (
    observation?.phase !== "stopped" ||
    !segment.startDispatched ||
    !integer(segment.attempt, 1) ||
    segment.leaseUntil !== undefined
  )
    return null;
  const { call, recording } = authority;
  return {
    environment: authority.environment,
    familyId: call.familyId,
    chapterId: call.chapterId,
    callId: call._id,
    recordingId: recording._id,
    segmentId: segment._id,
    participantSid: segment.participantSid,
    trackSid: segment.trackSid,
    egressId: observation.egressId,
    role: segment.role,
    source: segment.source,
    generation: segment.segmentIndex + 1,
    transportAttempt: segment.attempt,
    authorityVersion: call.authorityRevision,
    objectKey: observation.objectKey,
    objectKeyPrefix: observation.objectKeyPrefix,
    recordingStartedAt: recording.startedAt,
    recordingStoppedAt: authority.stoppedAt,
    file: observation.file,
  } satisfies ChapterCaptureCandidate;
}

export async function listCaptureCandidates(ctx: QueryCtx, cursor?: string, now = Date.now()) {
  const empty = { candidates: [] as ChapterCaptureCandidate[], cursor: null as string | null };
  if (!environment()) return empty;
  const position = cursor
    ? captureCursorSchema.parse(JSON.parse(cursor))
    : { recordingCursor: null, offset: 0 };
  const page = await ctx.db
    .query("chapterRecordings")
    .withIndex("by_phase", (q) => q.eq("phase", "stopped"))
    .paginate({ cursor: position.recordingCursor, numItems: 1 });
  const next = page.isDone
    ? null
    : JSON.stringify({ recordingCursor: page.continueCursor, offset: 0 });
  const [recording] = page.page;
  if (!recording || recording.finalizationDueAt === null) return { ...empty, cursor: next };
  const authority = await loadRetentionAuthority(ctx, recording._id, now);
  if (
    !authority ||
    (authority.chapter.status !== "FINALIZING" && authority.chapter.status !== "RECOVERING")
  ) {
    return { ...empty, cursor: next };
  }
  const inventory = await historicalInventory(ctx, authority);
  if (!inventory) return { ...empty, cursor: next };
  const end = position.offset + CAPTURE_PAGE_SIZE;
  const candidates = await Promise.all(
    inventory.segments.slice(position.offset, end).map(async (segment) => {
      const candidate = captureCandidate(authority, segment);
      if (!candidate) return null;
      const job = await ctx.db
        .query("chapterRetentionJobs")
        .withIndex("by_segment_inventory", (q) =>
          q.eq("segmentId", segment._id).eq("inventoryDigest", inventory.digest),
        )
        .first();
      return job ? null : candidate;
    }),
  );
  return {
    candidates: candidates.filter((candidate) => candidate !== null),
    cursor:
      end < inventory.segments.length
        ? JSON.stringify({ recordingCursor: position.recordingCursor, offset: end })
        : next,
  };
}

function sameManifest(first: CaptureManifest, second: CaptureManifest) {
  const { expectation, ...identity } = first;
  const { expectation: otherExpectation, ...otherIdentity } = second;
  return sameFields(identity, otherIdentity) && sameFields(expectation, otherExpectation);
}

async function captureScope(ctx: Context, manifest: CaptureManifest, now: number) {
  const authority = await loadRetentionAuthority(ctx, manifest.recordingId, now);
  if (!authority) return null;
  const inventory = await historicalInventory(ctx, authority);
  const segment = inventory?.segments.find((entry) => entry._id === manifest.segmentId);
  if (!inventory || !segment) return null;
  const candidate = captureCandidate(authority, segment);
  if (!candidate?.objectKey) return null;
  const { file, objectKeyPrefix, recordingStartedAt, recordingStoppedAt, ...identity } = candidate;
  const { expectation, firstSampleAt, schemaVersion, ...supplied } = manifest;
  const offsetMs = firstSampleAt - recordingStartedAt;
  if (
    !sameFields(identity, supplied) ||
    !privateKey(candidate.objectKey) ||
    !candidate.objectKey.startsWith(objectKeyPrefix + "-") ||
    !integer(
      firstSampleAt,
      Math.max(recordingStartedAt, segment.publishedAt),
      recordingStoppedAt,
    ) ||
    !matchesMedia(authority, segment, offsetMs, expectation)
  )
    return null;
  return { authority, segment, digest: inventory.digest };
}

export async function reserveCapture(
  ctx: MutationCtx,
  manifest: CaptureManifest,
  now = Date.now(),
) {
  const scope = await captureScope(ctx, manifest, now);
  if (!scope) return null;
  const existing = await ctx.db
    .query("chapterCaptureIntents")
    .withIndex("by_target", (q) =>
      q
        .eq("manifest.environment", manifest.environment)
        .eq("manifest.objectKey", manifest.objectKey),
    )
    .take(2);
  const [intent] = existing;
  if (intent && (existing.length !== 1 || !sameManifest(manifest, intent.manifest))) return null;
  if (intent?.jobId && intent.inventoryDigest === scope.digest) return intent._id;
  const status = scope.authority.chapter.status;
  if (status !== "FINALIZING" && status !== "RECOVERING") return null;
  if (intent) {
    await ctx.db.patch(intent._id, {
      inventoryDigest: scope.digest,
      writeUntil: now + CAPTURE_WRITE_WINDOW_MS,
      jobId: undefined,
    });
    return intent._id;
  }
  const { chapterId, recordingId, segmentId } = manifest;
  return ctx.db.insert("chapterCaptureIntents", {
    chapterId,
    recordingId,
    segmentId,
    inventoryDigest: scope.digest,
    manifest,
    reservedAt: now,
    writeUntil: now + CAPTURE_WRITE_WINDOW_MS,
  });
}

export async function admitCapture(
  ctx: MutationCtx,
  intentId: CaptureIntentId,
  metadata: CaptureAdmission,
  now = Date.now(),
): Promise<"admitted" | "duplicate" | "stale"> {
  const intent = await ctx.db.get(intentId);
  if (
    !intent ||
    (intent.objectVersion !== undefined && intent.objectVersion !== metadata.objectVersion)
  )
    return "stale";
  const { chapterId, callId, familyId, role, source, ...expected } = intent.manifest;
  const { objectVersion, expectation, ...actual } = metadata;
  const { expectation: expectedFacts, ...expectedIdentity } = expected;
  if (!sameFields(actual, expectedIdentity) || !sameFields(expectation, expectedFacts))
    return "stale";
  const scope = await captureScope(ctx, intent.manifest, now);
  if (!scope || scope.digest !== intent.inventoryDigest) return "stale";
  if (intent.jobId && intent.objectVersion) {
    const existing = await ctx.db.get(intent.jobId);
    if (existing?.inventoryDigest === scope.digest) return "duplicate";
  }
  if (now >= intent.writeUntil) return "stale";
  const jobId = await queueRetention(ctx, scope, metadata, now);
  if (!jobId) return "stale";
  await ctx.db.patch(intentId, { objectVersion, jobId });
  return "admitted";
}

/** The independent private-object/timing attestation is accepted only by an internal mutation. */
export async function admitRetention(ctx: MutationCtx, meta: Metadata, now = Date.now()) {
  const authority = await loadRetentionAuthority(ctx, meta.recordingId, now);
  if (
    !authority ||
    meta.environment !== authority.environment ||
    meta.authorityVersion !== authority.call.authorityRevision
  )
    return null;
  const inventory = await historicalInventory(ctx, authority);
  const segment = inventory?.segments.find((entry) => entry._id === meta.segmentId);
  if (
    !inventory ||
    !segment ||
    !segment.startDispatched ||
    !integer(segment.attempt, 1) ||
    segment.attempt !== meta.transportAttempt ||
    segment.participantSid !== meta.participantSid ||
    segment.trackSid !== meta.trackSid ||
    segment.observation?.egressId !== meta.egressId ||
    segment.segmentIndex + 1 !== meta.generation ||
    !integer(meta.firstSampleAt, authority.recording.startedAt, authority.stoppedAt)
  )
    return null;
  return queueRetention(ctx, { authority, segment, digest: inventory.digest }, meta, now);
}

async function queueRetention(
  ctx: MutationCtx,
  { authority, segment, digest }: { authority: Authority; segment: Segment; digest: string },
  meta: CaptureAdmission,
  now: number,
) {
  const binding = shapeBinding(authority, segment, {
    objectKey: meta.objectKey,
    objectVersion: meta.objectVersion,
    offsetMs: meta.firstSampleAt - authority.recording.startedAt,
  });
  if (!binding || !matchesMedia(authority, segment, binding.offsetMs, meta.expectation))
    return null;
  const jobs = await ctx.db
    .query("chapterRetentionJobs")
    .withIndex("by_segment_inventory", (q) =>
      q.eq("segmentId", segment._id).eq("inventoryDigest", digest),
    )
    .take(2);
  if (jobs.length > 0) {
    const [job] = jobs;
    return jobs.length === 1 &&
      jobMatchesSegment(job, segment, authority) &&
      sameFields(binding, job.binding) &&
      sameFields(meta.expectation, job.expectation)
      ? job._id
      : null;
  }
  return ctx.db.insert("chapterRetentionJobs", {
    schemaVersion: 1,
    recordingId: authority.recording._id,
    segmentId: segment._id,
    inventoryDigest: digest,
    authorityVersion: meta.authorityVersion,
    transportAttempt: meta.transportAttempt,
    participantSid: meta.participantSid,
    binding,
    expectation: meta.expectation,
    attempt: 0,
    state: { status: "queued", notBefore: now },
  });
}

export async function listReadyRetention(ctx: QueryCtx, now = Date.now()) {
  const env = environment();
  if (!env) return [];
  const queued = await Promise.all(
    (["queued", "retry_wait"] as const).map((status) =>
      ctx.db
        .query("chapterRetentionJobs")
        .withIndex("by_ready", (q) =>
          q.eq("binding.environment", env).eq("state.status", status).lte("state.notBefore", now),
        )
        .take(32),
    ),
  );
  return queued.flatMap((jobs) => jobs.map((job) => job._id));
}

async function cancel(ctx: MutationCtx, job: Job, now: number) {
  await ctx.db.patch(job._id, { state: { status: "cancelled", cancelledAt: now } });
}

export async function claimRetention(ctx: MutationCtx, jobId: JobId, now = Date.now()) {
  const env = environment();
  if (!env) return null;
  const job = await ctx.db.get(jobId);
  if (
    !job ||
    job.binding.environment !== env ||
    (job.state.status !== "queued" && job.state.status !== "retry_wait") ||
    job.state.notBefore > now
  )
    return null;
  if (!(await currentAuthority(ctx, job, now))) {
    await cancel(ctx, job, now);
    return null;
  }
  const attempt = job.attempt + 1;
  const leaseId = `attempt-${attempt}`; // Scoped by the opaque job ID; the worker port is internal.
  const leaseUntil = now + HEARTBEAT_WINDOW_MS;
  await ctx.db.patch(jobId, {
    attempt,
    state: {
      status: "leased",
      leaseId,
      expiresAt: now + ATTEMPT_WINDOW_MS,
      leaseUntil,
      heartbeatAt: now,
      recheckAt: leaseUntil,
    },
  });
  await ctx.scheduler.runAt(leaseUntil, recheckRef, { jobId, attempt });
  return {
    jobId,
    environment: job.binding.environment,
    leaseId,
    attempt,
  } satisfies ChapterRetentionJob;
}

async function readJob(ctx: Context, request: ChapterRetentionJob) {
  if (environment() !== request.environment) return null;
  const id = ctx.db.normalizeId("chapterRetentionJobs", request.jobId);
  const job = id === null ? null : await ctx.db.get(id);
  if (
    job?.binding.environment !== request.environment ||
    job.attempt !== request.attempt ||
    (job.state.status !== "leased" && job.state.status !== "verified") ||
    job.state.leaseId !== request.leaseId
  )
    return null;
  return { job, state: job.state };
}

function ownsLiveLease(
  state: Extract<Job["state"], { status: "leased" | "verified" }>,
  now: number,
) {
  return now < state.leaseUntil && now < state.expiresAt;
}

function validatedReceipt(job: Job, receipt: VerifiedChapterInput, authority: Authority) {
  const { evidence } = receipt;
  const { expectation } = job;
  const endOffset = receipt.binding.offsetMs + evidence.durationMs;
  const maxEndOffset =
    authority.stoppedAt - authority.recording.startedAt + expectation.durationToleranceMs;
  return (
    receipt.schemaVersion === 1 &&
    sameFields(receipt.binding, job.binding) &&
    evidence.schemaVersion === 1 &&
    evidence.status === "verified" &&
    evidence.streamCount === 1 &&
    evidence.decoded === true &&
    evidence.scratchRemoved === true &&
    evidence.kind === expectation.kind &&
    evidence.codec === expectation.codec &&
    evidence.container === expectation.container &&
    evidence.timebase === expectation.timebase &&
    evidence.expectedDurationMs === expectation.durationMs &&
    evidence.durationToleranceMs === expectation.durationToleranceMs &&
    evidence.sizeBytes === expectation.sizeBytes &&
    evidence.sha256 === expectation.sha256 &&
    integer(endOffset, 1, maxEndOffset) &&
    integer(evidence.durationMs, 1) &&
    Math.abs(evidence.durationMs - expectation.durationMs) <= expectation.durationToleranceMs
  );
}

export async function loadRetentionLease(
  ctx: QueryCtx,
  request: ChapterRetentionJob,
  now = Date.now(),
): Promise<ChapterRetentionLease | null> {
  const current = await readJob(ctx, request);
  if (!current || !ownsLiveLease(current.state, now)) return null;
  const { job, state } = current;
  const authority = await currentAuthority(ctx, job, now);
  if (!authority) return null;
  const receipt = state.status === "verified" ? state.receipt : null;
  return receipt && !validatedReceipt(job, receipt, authority)
    ? null
    : {
        job: request,
        expiresAt: state.expiresAt,
        authorityVersion: job.authorityVersion,
        binding: job.binding,
        expectation: job.expectation,
        authority: "allowed",
        receipt,
      };
}

export async function heartbeatRetention(
  ctx: MutationCtx,
  request: ChapterRetentionJob,
  now = Date.now(),
) {
  const current = await readJob(ctx, request);
  if (!current || current.state.status !== "leased" || !ownsLiveLease(current.state, now))
    return false;
  if (!(await currentAuthority(ctx, current.job, now))) {
    await cancel(ctx, current.job, now);
    return false;
  }
  await ctx.db.patch(current.job._id, {
    state: {
      ...current.state,
      heartbeatAt: now,
      leaseUntil: Math.min(current.state.expiresAt, now + HEARTBEAT_WINDOW_MS),
    },
  });
  return true;
}

async function failAttempt(ctx: MutationCtx, job: Job, code: Failure, now: number) {
  await ctx.db.patch(job._id, {
    state:
      code === "verification_failed" || job.attempt >= MAX_ATTEMPTS
        ? { status: "dead_letter", failedAt: now, code }
        : { status: "retry_wait", notBefore: now + 1_000 * 2 ** (job.attempt - 1), code },
  });
}

export async function failRetention(
  ctx: MutationCtx,
  request: ChapterRetentionJob,
  code: Failure,
  now = Date.now(),
) {
  const current = await readJob(ctx, request);
  if (!current || current.state.status !== "leased" || !ownsLiveLease(current.state, now))
    return false;
  if (await currentAuthority(ctx, current.job, now)) await failAttempt(ctx, current.job, code, now);
  else await cancel(ctx, current.job, now);
  return true;
}

export async function recoverRetentionLease(
  ctx: MutationCtx,
  jobId: JobId,
  attempt: number,
  now = Date.now(),
) {
  const env = environment();
  if (!env) return false;
  const job = await ctx.db.get(jobId);
  if (
    !job ||
    job.binding.environment !== env ||
    job.attempt !== attempt ||
    job.state.status !== "leased" ||
    now < job.state.recheckAt
  ) {
    return false;
  }
  if (!(await currentAuthority(ctx, job, now))) {
    await cancel(ctx, job, now);
    return true;
  }
  if (ownsLiveLease(job.state, now)) {
    await ctx.db.patch(jobId, { state: { ...job.state, recheckAt: job.state.leaseUntil } });
    await ctx.scheduler.runAt(job.state.leaseUntil, recheckRef, { jobId, attempt });
    return false;
  }
  await failAttempt(ctx, job, "timeout", now);
  return true;
}

export async function commitRetention(
  ctx: MutationCtx,
  fence: ChapterRetentionFence,
  receipt: VerifiedChapterInput,
  now = Date.now(),
): Promise<"committed" | "duplicate" | "stale"> {
  const current = await readJob(ctx, fence.job);
  if (!current) return "stale";
  const { job, state } = current;
  if (
    (state.status === "leased" && !ownsLiveLease(state, now)) ||
    fence.expiresAt !== state.expiresAt ||
    fence.authorityVersion !== job.authorityVersion ||
    !sameFields(fence.binding, job.binding) ||
    !sameFields(fence.expectation, job.expectation)
  )
    return "stale";
  const authority = await currentAuthority(ctx, job, now);
  if (!authority || !validatedReceipt(job, receipt, authority)) return "stale";
  if (state.status === "verified") {
    return sameFields(state.receipt.evidence, receipt.evidence) ? "duplicate" : "stale";
  }
  await ctx.db.patch(job._id, {
    state: { ...state, status: "verified", committedAt: now, receipt },
  });
  await wakeChapterFinalization(ctx, job.recordingId, now);
  return "committed";
}

/** A complete, current snapshot, or null. A verified latest track cannot replace its predecessors. */
export async function readVerifiedChapterInputs(
  ctx: Context,
  recordingId: RecordingId,
  now = Date.now(),
): Promise<VerifiedChapterInput[] | null> {
  const authority = await loadRetentionAuthority(ctx, recordingId, now);
  if (!authority) return null;
  const inventory = await historicalInventory(ctx, authority);
  if (!inventory || inventory.streamCount !== 4) return null;
  const jobs = await ctx.db
    .query("chapterRetentionJobs")
    .withIndex("by_recording_inventory", (q) =>
      q.eq("recordingId", recordingId).eq("inventoryDigest", inventory.digest),
    )
    .take(inventory.segments.length + 1);
  if (jobs.length !== inventory.segments.length) return null;
  const bySegment = new Map(jobs.map((job) => [job.segmentId, job]));
  const receipts: VerifiedChapterInput[] = [];
  for (const segment of inventory.segments) {
    const job = bySegment.get(segment._id);
    if (
      !job ||
      job.state.status !== "verified" ||
      !jobMatchesSegment(job, segment, authority) ||
      !validatedReceipt(job, job.state.receipt, authority)
    )
      return null;
    receipts.push(job.state.receipt);
  }
  return receipts;
}
