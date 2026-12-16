import { createHash, randomUUID, verify, type KeyObject } from "node:crypto";
import { z } from "zod";
import { chapterCaptureManifestSchema } from "../../packages/validators/src/chapterCapture";
import {
  authenticCaptureSignature,
  captureEnvelope,
  captureEnvelopeHeader,
  captureKey,
  captureManifest,
  captureMaxEnvelope,
  captureGatewayPath,
  capturePutResult,
  captureResultHeader,
  captureSecretPattern,
  captureSignatureHeader,
  captureVersion,
  decodeCaptureEnvelope,
  encodeCaptureEnvelope,
  signCaptureRequest,
  signCaptureResponse,
} from "../capture-gateway/protocol";

const manifestSchema = chapterCaptureManifestSchema;
const trackOutput = manifestSchema.omit({ firstSampleAt: true, expectation: true });
const millis = manifestSchema.shape.firstSampleAt;
const nanoseconds = z
  .string()
  .refine(
    (value) =>
      /^[1-9][0-9]{0,18}$(?![\s\S])/.test(value) && BigInt(value) <= 9_223_372_036_854_775_807n,
  );
const clockAnchor = z.object({ recorderNs: nanoseconds, chapterEpochNs: nanoseconds }).strict();
const stoppedOutput = trackOutput
  .extend({
    environment: z.literal("test"),
    roomSid: z.string().regex(/^RM_[A-Za-z0-9_-]{1,120}$(?![\s\S])/),
    objectKey: captureKey,
    outputPath: z
      .string()
      .max(1024)
      .regex(
        /^chapter-egress\/v1\/test\/(?:remote|child)-(?:camera|microphone)\/[a-f0-9]{64}-[A-Za-z0-9_.{}-]+$(?![\s\S])/,
      ),
    sourceVersion: captureVersion,
    recordingStartedAt: millis,
    recordingStoppedAt: millis,
    sizeBytes: manifestSchema.shape.expectation.shape.sizeBytes,
    durationMs: manifestSchema.shape.expectation.shape.durationMs,
    sha256: manifestSchema.shape.expectation.shape.sha256,
  })
  .strict();

const muxerMeasurement = stoppedOutput
  .omit({ sizeBytes: true, durationMs: true, sha256: true })
  .extend({
    measurement: z.literal("first-retained-mux-sample"),
    sourceFinality: z.literal("sealed-local-spool"),
    firstSampleRecorderNs: nanoseconds,
    before: clockAnchor,
    after: clockAnchor,
    maxClockErrorNs: z.number().int().nonnegative().max(5_000_000),
    expectation: manifestSchema.shape.expectation,
  })
  .strict();

export type StoppedCaptureOutput = z.input<typeof stoppedOutput>;
export type MuxerMeasurement = z.input<typeof muxerMeasurement>;
export type SignedMuxerMeasurement = { payload: Uint8Array; signature: Uint8Array };

const nsPerMs = 1_000_000n;
const maxAnchorSpanNs = 10_000_000_000n;
const maxClockDriftPpm = 100n;
const ppmScale = 1_000_000n;
const signatureDomain = "storytime:retained-mux-sample:v1\n";

function magnitude(value: bigint) {
  return value < 0n ? -value : value;
}

function firstSampleOnChapterClock(measurement: MuxerMeasurement): number | null {
  const beforeRecorder = BigInt(measurement.before.recorderNs);
  const afterRecorder = BigInt(measurement.after.recorderNs);
  const beforeChapter = BigInt(measurement.before.chapterEpochNs);
  const afterChapter = BigInt(measurement.after.chapterEpochNs);
  const recorderSpan = afterRecorder - beforeRecorder;
  const chapterSpan = afterChapter - beforeChapter;
  const sampleOffset = BigInt(measurement.firstSampleRecorderNs) - beforeRecorder;
  if (
    recorderSpan <= 0n ||
    recorderSpan > maxAnchorSpanNs ||
    chapterSpan <= 0n ||
    sampleOffset < 0n ||
    sampleOffset > recorderSpan ||
    magnitude(chapterSpan - recorderSpan) * ppmScale > recorderSpan * maxClockDriftPpm
  ) {
    return null;
  }

  const chapterSampleNs = beforeChapter + (sampleOffset * chapterSpan) / recorderSpan;
  const error = BigInt(measurement.maxClockErrorNs);
  const startedAtNs = BigInt(measurement.recordingStartedAt) * nsPerMs;
  const stoppedAtNs = BigInt(measurement.recordingStoppedAt) * nsPerMs;
  if (chapterSampleNs - error < startedAtNs || chapterSampleNs + error > stoppedAtNs) {
    return null;
  }
  return Number(chapterSampleNs / nsPerMs);
}

/**
 * An instrumented recorder signs the first retained sample's clock reading and the digest of its
 * own sealed local spool generation. The caller checks stopped control-plane identity and reads
 * the same immutable spool generation. This contract excludes stock direct-S3 recording and its
 * sidecars. No provider lifecycle timestamp is a measurement input.
 */
export function bindMeasuredCapture(
  output: unknown,
  receipt: SignedMuxerMeasurement,
  recorderPublicKey: KeyObject,
) {
  const stopped = stoppedOutput.safeParse(output);
  if (
    !stopped.success ||
    recorderPublicKey.type !== "public" ||
    recorderPublicKey.asymmetricKeyType !== "ed25519" ||
    receipt.payload.byteLength === 0 ||
    receipt.payload.byteLength > 12_288 ||
    receipt.signature.byteLength !== 64
  ) {
    return null;
  }

  // Verify and parse the same copied bytes. The caller may own mutable input buffers.
  const payload = Buffer.from(receipt.payload);
  const signed = Buffer.concat([Buffer.from(signatureDomain), payload]);
  if (!verify(null, signed, recorderPublicKey, receipt.signature)) return null;

  let decoded: unknown;
  try {
    decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload));
  } catch {
    return null;
  }
  const parsed = muxerMeasurement.safeParse(decoded);
  if (!parsed.success) return null;

  const { sizeBytes, durationMs, sha256, ...binding } = stopped.data;
  const measurement = parsed.data;
  const expectation = measurement.expectation;
  const firstSampleAt = firstSampleOnChapterClock(measurement);
  if (
    (Object.keys(binding) as (keyof typeof binding)[]).some(
      (field) => binding[field] !== measurement[field],
    ) ||
    expectation.sizeBytes !== sizeBytes ||
    expectation.sha256 !== sha256 ||
    expectation.kind !== (binding.source === "microphone" ? "audio" : "video") ||
    Math.abs(expectation.durationMs - durationMs) > expectation.durationToleranceMs ||
    firstSampleAt === null ||
    expectation.durationMs - expectation.durationToleranceMs >
      binding.recordingStoppedAt - firstSampleAt
  ) {
    return null;
  }

  const {
    roomSid,
    sourceVersion,
    outputPath,
    recordingStartedAt,
    recordingStoppedAt,
    ...manifestIdentity
  } = binding;
  const manifest = captureManifest.safeParse({ ...manifestIdentity, firstSampleAt, expectation });
  return manifest.success ? { sourceVersion, manifest: manifest.data } : null;
}

type PublishOptions = {
  origin: string;
  secret: string;
  recorderPublicKey: KeyObject;
  send?: typeof fetch;
  now?: () => number;
};

type PublishInput = {
  attemptId: string;
  output: StoppedCaptureOutput;
  receipt: SignedMuxerMeasurement;
  bytes: Uint8Array;
  signal: AbortSignal;
};

type PublishResult =
  z.infer<typeof capturePutResult> | { status: "invalid_evidence" | "unavailable" };

/** Uses one caller-owned attempt ID across reconciliations. The gateway owns durable admission. */
export async function publishMeasuredCapture(
  input: PublishInput,
  { origin, secret, recorderPublicKey, send = fetch, now = Date.now }: PublishOptions,
): Promise<PublishResult> {
  if (
    process.env.APP_ENV !== "test" ||
    process.env.NODE_ENV !== "test" ||
    secret.length !== 64 ||
    !captureSecretPattern.test(secret) ||
    input.signal.aborted
  ) {
    return { status: "unavailable" };
  }

  try {
    const endpoint = new URL(origin);
    if (
      endpoint.protocol !== "https:" ||
      endpoint.username ||
      endpoint.password ||
      endpoint.pathname !== "/" ||
      endpoint.search ||
      endpoint.hash
    ) {
      return { status: "unavailable" };
    }
    endpoint.pathname = captureGatewayPath;

    const bound = bindMeasuredCapture(input.output, input.receipt, recorderPublicKey);
    if (!bound || input.bytes.byteLength !== bound.manifest.expectation.sizeBytes) {
      return { status: "invalid_evidence" };
    }
    const envelope = captureEnvelope.safeParse({
      requestId: randomUUID(),
      timestamp: now(),
      operation: { kind: "put", attemptId: input.attemptId, manifest: bound.manifest },
    });
    if (!envelope.success) return { status: "invalid_evidence" };
    // Hash and send the same bytes even if the recorder still owns its source buffer.
    const bytes = new Uint8Array(input.bytes);
    if (createHash("sha256").update(bytes).digest("hex") !== bound.manifest.expectation.sha256) {
      return { status: "invalid_evidence" };
    }
    const encoded = encodeCaptureEnvelope(envelope.data);
    if (encoded.length > captureMaxEnvelope) return { status: "invalid_evidence" };
    const signature = signCaptureRequest(secret, encoded);
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(30_000)]);
    signal.throwIfAborted();
    const response = await send(endpoint, {
      method: "POST",
      headers: {
        [captureEnvelopeHeader]: encoded,
        [captureSignatureHeader]: signature,
        "content-type": "application/octet-stream",
        "content-length": String(bytes.byteLength),
      },
      body: bytes,
      redirect: "error",
      cache: "no-store",
      signal,
    });
    signal.throwIfAborted();
    const result = response.headers.get(captureResultHeader);
    if (response.body) void response.body.cancel().catch(() => undefined);
    if (response.status !== 204 || !result || result.length > captureMaxEnvelope) {
      return { status: "unavailable" };
    }
    if (
      !authenticCaptureSignature(
        signCaptureResponse(secret, signature, response.status, result),
        response.headers.get(captureSignatureHeader),
      )
    ) {
      return { status: "unavailable" };
    }
    const receipt = capturePutResult.safeParse(decodeCaptureEnvelope(result));
    return receipt.success ? receipt.data : { status: "unavailable" };
  } catch {
    // A lost response can leave a durable pending attempt. Never retry with a different ID here.
    return { status: "unavailable" };
  }
}
