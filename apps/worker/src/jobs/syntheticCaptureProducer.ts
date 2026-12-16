import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { z } from "zod";
import {
  chapterCaptureManifestSchema,
  type ChapterCaptureManifest,
} from "../../../../packages/validators/src/chapterCapture";
import { LocalChapterCaptureProducer } from "../providers/storage/ChapterCaptureClosure";
import type { ChapterCaptureCandidate } from "./chapterCaptureImport";
import { CHAPTER_SEGMENT_MAX_BYTES } from "./chapterSegment";

const positive = z.number().int().safe().positive();
const timestamp = z.number().int().safe().nonnegative();
const captureIdentity = chapterCaptureManifestSchema.omit({
  schemaVersion: true,
  objectKey: true,
  firstSampleAt: true,
  expectation: true,
});
const objectKey = chapterCaptureManifestSchema.shape.objectKey;
const stoppedCandidateSchema = captureIdentity.extend({
  objectKey,
  objectKeyPrefix: objectKey,
  recordingStartedAt: timestamp,
  recordingStoppedAt: timestamp,
  file: z
    .object({ sizeBytes: positive.max(CHAPTER_SEGMENT_MAX_BYTES), durationMs: positive })
    .strict(),
});

export const syntheticStoppedCaptureSchema = z
  .object({ candidate: stoppedCandidateSchema, evidence: chapterCaptureManifestSchema })
  .strict();

export function syntheticCaptureProducerOptions() {
  const {
    APP_ENV,
    NODE_ENV,
    STORYTIME_SYNTHETIC_CAPTURE_PRODUCER,
    CHAPTER_CAPTURE_SOURCE_ROOT: rootDirectory,
    CHAPTER_CAPTURE_PRODUCER_STATE_ROOT: producerStateDirectory,
  } = process.env;
  if (
    STORYTIME_SYNTHETIC_CAPTURE_PRODUCER !== "1" ||
    (NODE_ENV !== "development" && NODE_ENV !== "test") ||
    (APP_ENV !== "development" && APP_ENV !== "test")
  ) {
    throw new Error("synthetic_capture_producer_disabled");
  }
  if (
    !rootDirectory ||
    !producerStateDirectory ||
    !isAbsolute(rootDirectory) ||
    !isAbsolute(producerStateDirectory)
  ) {
    throw new Error("synthetic_capture_roots_invalid");
  }
  return {
    environment: APP_ENV === "development" ? ("dev" as const) : ("test" as const),
    rootDirectory,
    producerStateDirectory,
  };
}

/** Publish evidence collected by the synthetic recorder against a registered stopped candidate. */
export async function publishSyntheticStoppedCapture(
  candidate: ChapterCaptureCandidate,
  evidence: ChapterCaptureManifest,
  bytes: Uint8Array,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const options = syntheticCaptureProducerOptions();
  const input = syntheticStoppedCaptureSchema.safeParse({ candidate, evidence });
  if (!input.success) throw new Error("synthetic_capture_input_invalid");
  const stopped = input.data.candidate;
  const manifest = input.data.evidence;
  const { durationMs, durationToleranceMs, kind, sizeBytes, sha256 } = manifest.expectation;
  if (
    manifest.environment !== options.environment ||
    captureIdentity.keyof().options.some((field) => manifest[field] !== stopped[field]) ||
    manifest.objectKey !== stopped.objectKey ||
    !stopped.objectKey.startsWith(stopped.objectKeyPrefix + "-") ||
    manifest.firstSampleAt < stopped.recordingStartedAt ||
    manifest.firstSampleAt > stopped.recordingStoppedAt ||
    durationMs - durationToleranceMs > stopped.recordingStoppedAt - manifest.firstSampleAt ||
    Math.abs(stopped.file.durationMs - durationMs) > durationToleranceMs ||
    kind !== (stopped.source === "microphone" ? "audio" : "video") ||
    sizeBytes !== stopped.file.sizeBytes
  ) {
    throw new Error("synthetic_capture_evidence_mismatch");
  }
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== sizeBytes) {
    throw new Error("synthetic_capture_body_mismatch");
  }
  // The caller may mutate its buffer while the producer awaits filesystem operations.
  const body = Buffer.from(bytes);
  if (createHash("sha256").update(body).digest("hex") !== sha256) {
    throw new Error("synthetic_capture_body_mismatch");
  }
  signal.throwIfAborted();
  try {
    await new LocalChapterCaptureProducer(options).publish(manifest, async () => body, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      throw new Error("synthetic_capture_already_claimed");
    }
    throw new Error("synthetic_capture_publish_failed");
  }
}
