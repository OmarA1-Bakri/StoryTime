import { z } from "zod";
import {
  chapterIllustrationKeySchema,
  chapterIllustrationLocalStoreIdSchema,
} from "./chapterIllustration";

const opaqueId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$(?![\s\S])/);
const nativeGeneration = z
  .string()
  .regex(/^[A-Za-z0-9_.~+/=-]{1,1024}$(?![\s\S])/)
  .refine((value) => value !== "null");
export const chapterPurgeIllustrationVersionSchema = z
  .string()
  .length(36)
  .regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
  .nullable();
const sha256 = z
  .string()
  .length(64)
  .regex(/^[a-f0-9]{64}$/);
const byteLength = z.number().int().positive().safe();
const key = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[A-Za-z0-9_./-]+$(?![\s\S])/)
  .refine(
    (value) => !value.split("/").some((part) => part === "" || part === "." || part === ".."),
  );

export const chapterPurgeFenceSchema = z
  .object({ deletionId: opaqueId, targetId: opaqueId, attempt: z.number().int().positive().safe() })
  .strict();

const objectTarget = z
  .object({
    kind: z.literal("object"),
    key,
    versionId: nativeGeneration.nullable(),
    sha256,
    byteLength,
    localStoreId: chapterIllustrationLocalStoreIdSchema.optional(),
  })
  .strict();

function validateObjectTarget(target: z.infer<typeof objectTarget>, ctx: z.RefinementCtx) {
  const illustration = chapterIllustrationKeySchema.safeParse(target.key).success;
  if (target.localStoreId !== undefined && !illustration) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["localStoreId"],
      message: "Local store IDs require an illustration key",
    });
  }
  if (illustration && !chapterPurgeIllustrationVersionSchema.safeParse(target.versionId).success) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["versionId"],
      message: "Illustration versions require a local UUID",
    });
  }
}

export const chapterPurgeObjectSchema = objectTarget.superRefine(validateObjectTarget);

export const chapterPurgeCaptureSchema = z
  .object({
    kind: z.literal("capture"),
    environment: z.enum(["dev", "test"]),
    familyId: opaqueId,
    chapterId: opaqueId,
    recordingId: opaqueId,
    segmentId: opaqueId,
    egressId: opaqueId,
    key,
    sha256,
    byteLength,
  })
  .strict();

export const chapterPurgeCaptureProbeSchema = chapterPurgeCaptureSchema.extend({
  kind: z.literal("capture_probe"),
  sha256: sha256.nullable(),
});

export const chapterPurgeOutcomeSchema = z.enum([
  "deleted",
  "absent",
  "retryable",
  "conflict",
  "provider_pending",
  "provider_final",
]);

export const chapterPurgeClaimSchema = z
  .object({
    fence: chapterPurgeFenceSchema,
    target: z
      .discriminatedUnion("kind", [
        objectTarget,
        chapterPurgeCaptureSchema,
        chapterPurgeCaptureProbeSchema,
      ])
      .superRefine((target, ctx) => {
        if (target.kind === "object") validateObjectTarget(target, ctx);
      }),
  })
  .strict();

export const chapterPurgeCommandSchemas = {
  listReady: z
    .object({
      limit: z.number().int().positive().max(16).optional(),
      cursor: z.string().min(1).max(4096).nullable().optional(),
    })
    .strict(),
  claim: z.object({ deletionId: opaqueId, captureEnabled: z.boolean().optional() }).strict(),
  heartbeat: z.object({ fence: chapterPurgeFenceSchema }).strict(),
  authorize: z
    .object({ fence: chapterPurgeFenceSchema, versionId: nativeGeneration.nullable() })
    .strict(),
  commit: z
    .object({
      fence: chapterPurgeFenceSchema,
      outcome: chapterPurgeOutcomeSchema,
      sha256: sha256.optional(),
    })
    .strict()
    .refine((value) => (value.outcome === "provider_final") === (value.sha256 !== undefined)),
  reconcile: z.object({ deletionId: opaqueId }).strict(),
} as const;

export type ChapterPurgeOutcome = z.infer<typeof chapterPurgeOutcomeSchema>;
