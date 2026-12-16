import { z } from "zod";

const opaqueId = z.string().regex(/^[A-Za-z0-9_.~-]{1,256}$/);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const objectKey = z
  .string()
  .regex(/^[A-Za-z0-9_.~/-]{1,1024}$/)
  .refine((key) => key.split("/").every((part) => part && part !== "." && part !== ".."));
const objectVersion = z
  .string()
  .regex(/^[A-Za-z0-9_.~+/=-]{1,1024}$/)
  .refine((value) => value !== "null");
const stageId = z.string().uuid();
const maxObjectBytes = 768 * 1024 * 1024;
export const maxCompositionThumbnailBytes = 262144;

export function compositionSceneCaption({
  interval,
  caption,
}: {
  interval: { startMs: number; endMs: number };
  caption: string;
}): string {
  const timestamp = (ms: number) => new Date(ms).toISOString().slice(11, 23);
  return `WEBVTT\n\n${timestamp(interval.startMs)} --> ${timestamp(interval.endMs)}\n${caption}\n`;
}

export const compositionDraftSchema = z
  .object({
    objectKey,
    sha256,
    sizeBytes: z.number().int().min(1).max(maxObjectBytes),
  })
  .strict();

export const compositionObjectSchema = compositionDraftSchema.extend({ objectVersion });
const replayObjectsSchema = z
  .object({
    video: compositionObjectSchema,
    captions: compositionObjectSchema,
    thumbnail: compositionObjectSchema.extend({
      sizeBytes: z.number().int().min(1).max(maxCompositionThumbnailBytes),
    }),
  })
  .strict();

export const compositionLeaseSchema = z
  .object({
    jobId: opaqueId,
    attemptId: opaqueId,
    leaseId: opaqueId,
  })
  .strict();

const binding = z
  .object({
    environment: z.enum(["dev", "test"]),
    familyId: opaqueId,
    callId: opaqueId,
    chapterId: opaqueId,
    recordingId: opaqueId,
  })
  .strict();

export const compositionReceiptSchema = replayObjectsSchema.extend({
  schemaVersion: z.literal(1),
  binding,
  manifestSha256: sha256,
  manifestVersion: z.literal(1),
  attemptId: opaqueId,
  leaseId: opaqueId,
  stageId,
});

const timing = z
  .object({
    videoStartMs: z.number().finite(),
    videoEndMs: z.number().finite(),
    audioStartMs: z.number().finite(),
    audioEndMs: z.number().finite(),
    startSkewMs: z.number().finite(),
    endSkewMs: z.number().finite(),
    driftMs: z.number().finite(),
  })
  .strict();

export const compositionVerificationSchema = z
  .object({
    status: z.literal("verified"),
    schemaVersion: z.literal(1),
    receipt: compositionReceiptSchema,
    render: z
      .object({
        templateVersion: z.literal(1),
        layout: z.literal("story_canvas_with_participants"),
        width: z.literal(1280),
        height: z.literal(720),
        framesPerSecond: z.literal(30),
        container: z.literal("mp4"),
        videoCodec: z.literal("h264"),
        audioCodec: z.literal("aac"),
        audioSampleRateHz: z.literal(48000),
        captions: z.literal("visible_and_webvtt_sidecar"),
      })
      .strict(),
    durationMs: z.number().finite().positive(),
    timing,
    captionCueCount: z.number().int().min(0).max(48),
    decoded: z.literal(true),
    privateImmutable: z.literal(true),
    scratchRemoved: z.literal(true),
  })
  .strict();

export const compositionFinalVerificationSchema = compositionVerificationSchema.extend({
  finalObjects: replayObjectsSchema,
});

const intentFields = {
  stageId: stageId.optional(),
  manifestSha256: sha256.optional(),
  objects: z.array(compositionDraftSchema).min(1).max(96),
};
const assetSchema = compositionObjectSchema.extend({
  sceneVersion: z.number().int().min(1).max(48),
  kind: z.enum(["scene", "captions"]),
});
const orphanFields = {
  orphanId: opaqueId,
  cleanupLeaseId: opaqueId,
  objectVersion: objectVersion.nullable(),
};
const lease = compositionLeaseSchema;

export const compositionObservationSchema = z
  .object({
    stage: z.enum(["render", "thumbnail", "replayProbe", "replayDecode", "thumbnailVerify"]),
    cpuMicros: z.number().int().min(0).max(86_400_000_000).nullable(),
  })
  .strict();

export type CompositionObservation = z.infer<typeof compositionObservationSchema>;

export const chapterCompositionCommandSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("claim") }).strict(),
  z.object({ op: z.literal("load"), lease }).strict(),
  z.object({ op: z.literal("heartbeat"), lease }).strict(),
  z
    .object({
      op: z.literal("compute"),
      lease,
      observations: z.array(compositionObservationSchema).min(1).max(128),
      sealed: z.boolean(),
    })
    .strict(),
  z
    .object({
      op: z.literal("intent"),
      lease,
      kind: z.enum(["asset", "stage", "final"]),
      ...intentFields,
    })
    .strict(),
  z.object({ op: z.literal("object"), lease, object: compositionObjectSchema }).strict(),
  z.object({ op: z.literal("assets"), lease, assets: z.array(assetSchema).max(96) }).strict(),
  z.object({ op: z.literal("receipt"), lease, receipt: compositionReceiptSchema }).strict(),
  z
    .object({ op: z.literal("stageVerified"), lease, verification: compositionVerificationSchema })
    .strict(),
  z
    .object({ op: z.literal("commit"), lease, verification: compositionFinalVerificationSchema })
    .strict(),
  z
    .object({
      op: z.literal("fail"),
      lease,
      code: z.enum(["transient", "invalid_input", "verification_failed", "cancelled"]),
      retryable: z.boolean(),
    })
    .strict(),
  z.object({ op: z.literal("claimOrphan") }).strict(),
  z.object({ op: z.literal("authorizeOrphan"), ...orphanFields }).strict(),
  z.object({ op: z.literal("completeOrphan"), ...orphanFields }).strict(),
]);

export type ChapterCompositionCommand = z.infer<typeof chapterCompositionCommandSchema>;
export type ChapterCompositionLease = z.infer<typeof compositionLeaseSchema>;
export type ChapterCompositionDraft = z.infer<typeof compositionDraftSchema>;
export type ChapterCompositionObject = z.infer<typeof compositionObjectSchema>;
export type ChapterCompositionReceipt = z.infer<typeof compositionReceiptSchema>;
export type ChapterCompositionVerification = z.infer<typeof compositionVerificationSchema>;
export type ChapterCompositionFinalVerification = z.infer<
  typeof compositionFinalVerificationSchema
>;
