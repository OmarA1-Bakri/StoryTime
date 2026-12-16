import { z } from "zod";
import { chapterCaptureManifestSchema } from "../../packages/validators/src/chapterCapture";
import {
  chapterPurgeCaptureProbeSchema,
  chapterPurgeCaptureSchema,
  chapterPurgeFenceSchema,
} from "../../packages/validators/src/chapterPurge";
import { authentic, secretPattern, sign, uuid } from "../replay-mutations/protocol";

export const captureGatewayPath = "/v1/capture-gateway";
export const captureGatewayNamespace = "raw-capture:test:v1";
export const captureEnvelopeHeader = "x-capture-request";
export const captureResultHeader = "x-capture-result";
export const captureSignatureHeader = "x-capture-signature";
export const captureMaxEnvelope = 8192;
export const captureMaxBytes = 256 * 1024 * 1024;

export const captureVersion = z
  .string()
  .max(1024)
  .regex(/^[A-Za-z0-9_.~+/=-]+$(?![\s\S])/)
  .refine((value) => value !== "null");

export const captureKey = z
  .string()
  .max(1024)
  .regex(
    /^chapter-egress\/v1\/test\/(?:remote|child)-(?:camera|microphone)\/[a-f0-9]{64}-[A-Za-z0-9_.-]+$(?![\s\S])/,
  );

export const captureManifest = chapterCaptureManifestSchema.refine(
  (manifest) =>
    manifest.environment === "test" &&
    captureKey.safeParse(manifest.objectKey).success &&
    manifest.objectKey.startsWith(`chapter-egress/v1/test/${manifest.role}-${manifest.source}/`) &&
    chapterPurgeCaptureSchema.safeParse({
      kind: "capture",
      environment: manifest.environment,
      familyId: manifest.familyId,
      chapterId: manifest.chapterId,
      recordingId: manifest.recordingId,
      segmentId: manifest.segmentId,
      egressId: manifest.egressId,
      key: manifest.objectKey,
      sha256: manifest.expectation.sha256,
      byteLength: manifest.expectation.sizeBytes,
    }).success,
);

const locator = z
  .object({
    environment: z.literal("test"),
    egressId: chapterPurgeCaptureSchema.shape.egressId,
  })
  .strict();
const attemptId = z.string().length(36).regex(uuid);
const byteLength = z.number().int().positive().max(captureMaxBytes);

export const captureWriteEvidence = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("committed"), version: captureVersion }).strict(),
  z.object({ outcome: z.literal("not_committed") }).strict(),
]);

export const captureOperation = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("put"), attemptId, manifest: captureManifest }).strict(),
  z
    .object({
      kind: z.literal("settle"),
      attemptId,
      key: captureKey,
      evidence: captureWriteEvidence,
    })
    .strict(),
  z.object({ kind: z.literal("manifest"), locator }).strict(),
  z.object({ kind: z.literal("body"), locator, version: captureVersion, byteLength }).strict(),
  z
    .object({
      kind: z.literal("probe"),
      target: chapterPurgeCaptureProbeSchema.extend({
        environment: z.literal("test"),
        key: captureKey,
        byteLength,
      }),
    })
    .strict(),
  z
    .object({
      kind: z.literal("purge"),
      target: chapterPurgeCaptureSchema.extend({
        environment: z.literal("test"),
        key: captureKey,
        byteLength,
      }),
      fence: chapterPurgeFenceSchema,
    })
    .strict(),
]);

export type CaptureOperation = z.infer<typeof captureOperation>;
export type CaptureWriteEvidence = z.infer<typeof captureWriteEvidence>;
export const captureEnvelope = z
  .object({
    requestId: attemptId,
    timestamp: z.number().int().positive().safe(),
    operation: captureOperation,
  })
  .strict();
export type CaptureEnvelope = z.infer<typeof captureEnvelope>;
export type CaptureRole = "producer" | "evidence" | "worker";

const sha256 = chapterPurgeCaptureSchema.shape.sha256;
const readUnavailable = z
  .object({ status: z.enum(["missing", "conflict", "lease_lost"]) })
  .strict();
const finalProof = { version: captureVersion, fenced: z.literal(true), settled: z.literal(true) };

export const captureManifestResult = z.union([
  z
    .object({ status: z.literal("stored"), manifest: captureManifest, version: captureVersion })
    .strict(),
  readUnavailable,
]);
export const captureBodyResult = z.union([
  z.object({ status: z.literal("stored"), version: captureVersion, sha256, byteLength }).strict(),
  readUnavailable,
]);
export const captureProbeResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("provider_final"), sha256, ...finalProof }).strict(),
  z.object({ status: z.literal("provider_pending") }).strict(),
]);
export const capturePurgeResult = z.union([
  z
    .object({ status: z.enum(["deleted", "absent"]), ...finalProof, absent: z.literal(true) })
    .strict(),
  z.object({ status: z.enum(["retryable", "conflict", "lease_lost"]) }).strict(),
]);
export const capturePutResult = z.union([
  z.object({ status: z.literal("stored"), version: captureVersion }).strict(),
  z
    .object({ status: z.enum(["duplicate", "conflict", "rejected", "lease_lost", "retryable"]) })
    .strict(),
]);
export const captureSettleResult = z
  .object({
    status: z.enum(["settled", "duplicate", "conflict", "lease_lost", "retryable"]),
  })
  .strict();

export function captureRole(kind: CaptureOperation["kind"]): CaptureRole {
  if (kind === "put") return "producer";
  if (kind === "settle") return "evidence";
  return "worker";
}

export function encodeCaptureEnvelope(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export function decodeCaptureEnvelope(value: string): unknown {
  if (!value || value.length > captureMaxEnvelope || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error("CAPTURE_INVALID_ENVELOPE");
  }
  const bytes = Buffer.from(value, "base64url");
  if (bytes.toString("base64url") !== value) throw new Error("CAPTURE_INVALID_ENVELOPE");
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

export function signCaptureRequest(secret: string, envelope: string): string {
  return sign(secret, [captureGatewayNamespace, "request", envelope]);
}

export function signCaptureResponse(
  secret: string,
  requestSignature: string,
  status: number,
  result: string,
): string {
  return sign(secret, [captureGatewayNamespace, "response", requestSignature, status, result]);
}

export { authentic as authenticCaptureSignature, secretPattern as captureSecretPattern };
