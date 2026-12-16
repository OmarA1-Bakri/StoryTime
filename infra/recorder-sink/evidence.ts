import { createHash, verify, type KeyObject } from "node:crypto";
import { z } from "zod";
import { chapterCaptureManifestSchema } from "../../packages/validators/src/chapterCapture";
import { captureKey } from "../capture-gateway/protocol";

const opaque = z.string().regex(/^[A-Za-z0-9_-]{1,120}$/);
const ns = z
  .string()
  .regex(/^[1-9][0-9]{0,18}$/)
  .refine((value) => BigInt(value) <= 9_223_372_036_854_775_807n);
const timestamp = chapterCaptureManifestSchema.shape.firstSampleAt;
const anchor = z.object({ recorderNs: ns, chapterEpochNs: ns }).strict();
const identity = chapterCaptureManifestSchema
  .omit({
    expectation: true,
    firstSampleAt: true,
  })
  .extend({
    environment: z.literal("test"),
    objectKey: captureKey,
    roomSid: opaque.regex(/^RM_/),
    participantSid: opaque.regex(/^PA_/),
    trackSid: opaque.regex(/^TR_/),
    egressId: opaque.regex(/^EG_/),
    outputPath: z
      .string()
      .max(1024)
      .regex(
        /^chapter-egress\/v1\/test\/(?:remote|child)-(?:camera|microphone)\/[a-f0-9]{64}-[A-Za-z0-9_.{}-]+$/,
      ),
    recordingStartedAt: timestamp,
  })
  .strict();

export const admission = z
  .object({
    kind: z.literal("track-admission"),
    identity,
    attemptId: z.string().uuid(),
    clockId: opaque,
    retainFromRecorderNs: ns,
    format: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("audio") }).strict(),
      z
        .object({
          kind: z.literal("video"),
          width: z.number().int().min(16).max(1920).multipleOf(2),
          height: z.number().int().min(16).max(1080).multipleOf(2),
        })
        .strict(),
    ]),
  })
  .strict();

const sourceBinding = {
  admissionDigest: z.string().regex(/^[a-f0-9]{64}$/),
  clockId: opaque,
};

export const block = z
  .object({
    ...sourceBinding,
    kind: z.literal("source-clock-block"),
    roomSid: identity.shape.roomSid,
    participantSid: identity.shape.participantSid,
    trackSid: identity.shape.trackSid,
    firstUnit: z.number().int().safe().nonnegative(),
    recorderNs: ns,
    sha256: sourceBinding.admissionDigest,
  })
  .strict();

export const stopped = z
  .object({
    ...sourceBinding,
    kind: z.literal("calibrated-track-stop"),
    recordingStoppedAt: timestamp,
    unitCount: z.number().int().safe().positive(),
    before: anchor,
    after: anchor,
    maxClockErrorNs: z.number().int().nonnegative().max(5_000_000),
  })
  .strict();

export type SignedEvidence = { payload: Uint8Array; signature: Uint8Array };
export type Format = z.infer<typeof admission>["format"];
export const evidenceDomain = "storytime:recorder-ingress:v1\n";
export const measurementDomain = "storytime:retained-mux-sample:v1\n";
export const nsPerSecond = 1_000_000_000n;

export function digest(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function readEvidence<T>(schema: z.ZodType<T>, envelope: SignedEvidence, key: KeyObject) {
  if (
    key.type !== "public" ||
    key.asymmetricKeyType !== "ed25519" ||
    envelope.payload.byteLength > 8192 ||
    envelope.signature.byteLength !== 64
  ) {
    throw new Error("invalid_recorder_evidence");
  }

  try {
    const payload = Buffer.from(envelope.payload);
    if (
      !verify(null, Buffer.concat([Buffer.from(evidenceDomain), payload]), key, envelope.signature)
    ) {
      throw new Error();
    }
    const decoded: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload));
    return { data: schema.parse(decoded), digest: digest(payload) };
  } catch {
    throw new Error("invalid_recorder_evidence");
  }
}

export function verifyClock(
  calibration: z.infer<typeof stopped>,
  first: bigint,
  recordingStartedAt: number,
  nativeUnits: number,
  rate: number,
) {
  const before = BigInt(calibration.before.recorderNs);
  const beforeChapter = BigInt(calibration.before.chapterEpochNs);
  const span = BigInt(calibration.after.recorderNs) - before;
  const chapterSpan = BigInt(calibration.after.chapterEpochNs) - beforeChapter;
  const offset = first - before;
  const drift = chapterSpan >= span ? chapterSpan - span : span - chapterSpan;
  if (
    span <= 0n ||
    span > 10n * nsPerSecond ||
    chapterSpan <= 0n ||
    offset < 0n ||
    offset > span ||
    drift * 10_000n > span
  ) {
    throw new Error("invalid_recorder_clock");
  }

  const firstChapter = beforeChapter + (offset * chapterSpan) / span;
  const error = BigInt(calibration.maxClockErrorNs);
  const endChapter =
    firstChapter + (BigInt(nativeUnits) * nsPerSecond * chapterSpan) / (BigInt(rate) * span);
  if (
    firstChapter - error < BigInt(recordingStartedAt) * 1_000_000n ||
    endChapter + error > BigInt(calibration.recordingStoppedAt) * 1_000_000n
  ) {
    throw new Error("invalid_recorder_clock");
  }
}
