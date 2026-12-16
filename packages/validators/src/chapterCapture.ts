import { z } from "zod";

const opaque = z.string().regex(/^[A-Za-z0-9_.~-]{1,256}$/);
const captureEnvironment = z.enum(["dev", "test"]);
const positive = z.number().int().safe().positive();
const timestamp = z.number().int().safe().nonnegative();
const role = z.enum(["remote", "child"]);
const source = z.enum(["camera", "microphone"]);
const objectKey = z
  .string()
  .regex(/^[A-Za-z0-9_./-]{1,1024}$/)
  .refine((key) => key.split("/").every((part) => part !== "" && part !== "." && part !== ".."));
const objectVersion = z
  .string()
  .regex(/^[A-Za-z0-9_.~+/=-]{1,1024}$/)
  .refine((s) => s !== "null");

const expectation = z
  .object({
    kind: z.enum(["audio", "video"]),
    codec: z.string().regex(/^[a-z0-9_]{1,32}$/),
    container: z.string().regex(/^[a-z0-9][a-z0-9_,.()+/-]{0,127}$/),
    timebase: z.string().regex(/^[1-9][0-9]{0,8}\/[1-9][0-9]{0,8}$/),
    durationMs: positive,
    durationToleranceMs: timestamp.max(2_000),
    sizeBytes: positive.max(256 * 1024 * 1024),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

const captureIdentity = {
  environment: captureEnvironment,
  recordingId: opaque,
  segmentId: opaque,
  participantSid: opaque,
  trackSid: opaque,
  egressId: opaque,
  generation: positive,
  transportAttempt: positive,
  authorityVersion: positive,
};

const captureEvidence = {
  ...captureIdentity,
  schemaVersion: z.literal(1),
  objectKey,
  firstSampleAt: timestamp,
  expectation,
};

export const chapterCaptureManifestSchema = z
  .object({
    ...captureEvidence,
    familyId: opaque,
    chapterId: opaque,
    callId: opaque,
    role,
    source,
  })
  .strict();

const binding = z
  .object({
    environment: captureEnvironment,
    familyId: opaque,
    chapterId: opaque,
    callId: opaque,
    recordingId: opaque,
    segmentId: opaque,
    role,
    source,
    trackSid: opaque,
    egressId: opaque,
    objectKey,
    objectVersion,
    generation: positive,
    offsetMs: timestamp,
  })
  .strict();

const job = z
  .object({
    environment: captureEnvironment,
    jobId: opaque,
    leaseId: opaque,
    attempt: positive,
  })
  .strict();

export const chapterRetentionRequests = {
  "capture-list": z.object({ cursor: z.string().min(1).max(4096).optional() }).strict(),
  "capture-reserve": z.object({ manifest: chapterCaptureManifestSchema }).strict(),
  "capture-admit": z
    .object({
      intentId: opaque,
      metadata: z.object({ ...captureEvidence, objectVersion }).strict(),
    })
    .strict(),
  list: z.object({}).strict(),
  claim: z.object({ jobId: opaque }).strict(),
  load: z.object({ job }).strict(),
  heartbeat: z.object({ job }).strict(),
  fail: z
    .object({ job, code: z.enum(["timeout", "worker_unavailable", "verification_failed"]) })
    .strict(),
  commit: z
    .object({
      fence: z
        .object({ job, expiresAt: timestamp, authorityVersion: positive, binding, expectation })
        .strict(),
      receipt: z
        .object({
          schemaVersion: z.literal(1),
          binding,
          evidence: expectation.extend({
            schemaVersion: z.literal(1),
            status: z.literal("verified"),
            streamCount: z.literal(1),
            expectedDurationMs: positive,
            decoded: z.literal(true),
            scratchRemoved: z.literal(true),
          }),
        })
        .strict(),
    })
    .strict(),
};

export type ChapterCaptureManifest = z.infer<typeof chapterCaptureManifestSchema>;
