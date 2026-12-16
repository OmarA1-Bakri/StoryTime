import { z } from "zod";

const opaque = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const token = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const timestamp = z.number().int().safe().nonnegative();
export const chapterTurnMaxAttempts = 3;
export const chapterTurnReadyLimit = 16;
export const chapterTurnStages = [
  "stt",
  "transcript_safety",
  "story",
  "story_safety",
  "image",
  "image_safety",
] as const;
export const chapterTurnFailureCodes = [
  "source_unavailable",
  "invalid_output",
  "provider_unavailable",
  "blocked",
  "timeout",
  "interrupted",
] as const;

const track = z
  .object({
    environment: z.enum(["development", "test"]),
    callId: opaque,
    chapterId: opaque,
    recordingId: opaque,
    segmentId: opaque,
    speaker: z.enum(["remote", "child"]),
    participantSid: z.string().regex(/^PA_[A-Za-z0-9_-]{1,125}$/),
    trackSid: z.string().regex(/^TR_[A-Za-z0-9_-]{1,125}$/),
  })
  .strict();

const seal = z
  .object({
    status: z.literal("submitted"),
    turnId: opaque,
    sealedBatonVersion: timestamp.positive(),
    authorityRevision: timestamp.positive(),
    track,
    startMs: timestamp,
    endMs: timestamp,
  })
  .strict()
  .refine(({ startMs, endMs }) => endMs > startMs && endMs - startMs < 60_000);

const claim = z.object({ jobId: opaque, workerId: opaque }).strict();
const fence = claim.extend({ leaseToken: token });
const lease = fence
  .extend({
    attempt: z.number().int().min(1).max(chapterTurnMaxAttempts),
    leaseUntil: timestamp,
    fallbackAt: timestamp,
    seal,
    ageBand: z.enum(["6-8", "9-10", "11-12"]),
    seed: z
      .object({
        character: opaque,
        setting: opaque,
        problem: opaque,
        tone: opaque,
        visualFormat: opaque,
      })
      .strict(),
  })
  .refine(({ leaseUntil, fallbackAt }) => leaseUntil <= fallbackAt);

const usageEntry = z
  .object({
    stage: z.enum(chapterTurnStages),
    status: z.enum(["succeeded", "failed", "blocked"]),
    provider: z.literal("fixture"),
    model: opaque,
    units: z.number().int().min(0).max(60_000),
    unit: z.enum(["audio_ms", "request"]),
    costMicros: z.literal(0),
  })
  .strict();

const usage = z
  .array(usageEntry)
  .max(chapterTurnStages.length)
  .refine((entries) => {
    return entries.every(
      (entry, index) =>
        entry.stage === chapterTurnStages[index] &&
        (index === 0 ? entry.unit === "audio_ms" : entry.unit === "request" && entry.units <= 1) &&
        (index === entries.length - 1 || entry.status === "succeeded"),
    );
  });

export const chapterIllustrationReference = z
  .object({
    sha256: z
      .string()
      .length(64)
      .regex(/^[a-f0-9]+$/),
    version: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/)
      .refine((value) => value !== "null"),
  })
  .strict();

const output = z
  .object({
    kind: z.literal("approved"),
    storyBeat: z.string().trim().min(1).max(600),
    caption: z.string().trim().min(1).max(160),
    nextTurnPrompt: z.string().trim().min(1).max(240),
    image: z
      .object({
        art: z.enum(["garden", "ocean", "stars"]),
        illustration: chapterIllustrationReference.optional(),
      })
      .strict(),
    usage: usage.refine(
      (entries) =>
        entries.length === chapterTurnStages.length &&
        entries.every(({ status }) => status === "succeeded"),
    ),
  })
  .strict();

export const chapterTurnProcessingRequests = {
  listReady: z
    .object({ limit: z.number().int().min(1).max(chapterTurnReadyLimit).optional() })
    .strict(),
  claim,
  heartbeat: fence,
  finish: fence.extend({ output }),
  fail: fence.extend({ code: z.enum(chapterTurnFailureCodes), usage }),
};

const leaseResponse = z.object({ job: lease.nullable() }).strict();
const settlementResponse = z.object({ accepted: z.boolean() }).strict();
export const chapterTurnProcessingResponses = {
  listReady: z.object({ jobIds: z.array(opaque).max(chapterTurnReadyLimit) }).strict(),
  claim: leaseResponse,
  heartbeat: leaseResponse,
  finish: settlementResponse,
  fail: settlementResponse,
};

export type ChapterTurnSeal = z.infer<typeof seal>;
export type ChapterTurnLease = z.infer<typeof lease>;
export type ChapterTurnUsage = z.infer<typeof usageEntry>;

export function syntheticChapterTurnEnvironment(env: Record<string, string | undefined>) {
  return env.CHAPTER_TURN_PROCESSING === "synthetic" &&
    env.NODE_ENV !== "production" &&
    (env.APP_ENV === "development" || env.APP_ENV === "test")
    ? env.APP_ENV
    : null;
}
