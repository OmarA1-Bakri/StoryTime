import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import {
  chapterCaptureManifestSchema,
  type ChapterCaptureManifest as RegisteredManifest,
} from "../../../../packages/validators/src/chapterCapture";
import {
  captureSandboxAllowed,
  type ChapterCaptureLocator,
  type ChapterCaptureSource,
} from "../providers/storage/ChapterCaptureSource";
import type {
  PrivateReplayObject,
  PrivateReplayStorage,
} from "../providers/storage/PrivateReplayStorage";
import { CHAPTER_SEGMENT_DEFAULT_TIMEOUT_MS, CHAPTER_SEGMENT_MAX_BYTES } from "./chapterSegment";

const identityFields = [
  "familyId",
  "chapterId",
  "callId",
  "recordingId",
  "segmentId",
  "participantSid",
  "trackSid",
] as const;
const revisionFields = ["generation", "transportAttempt", "authorityVersion"] as const;
const manifestIdentityFields = [
  "environment",
  "egressId",
  "role",
  "source",
  ...identityFields,
  ...revisionFields,
] as const;
type CaptureIdentity = ChapterCaptureLocator &
  Readonly<
    Record<(typeof identityFields)[number], string> &
      Record<(typeof revisionFields)[number], number> & {
        role: "remote" | "child";
        source: "microphone" | "camera";
      }
  >;

export type ChapterCaptureCandidate = CaptureIdentity &
  Readonly<{
    objectKey: string | null;
    objectKeyPrefix: string;
    recordingStartedAt: number;
    recordingStoppedAt: number;
    file: { sizeBytes: number | null; durationMs: number | null } | null;
  }>;

type CaptureExpectation = Readonly<RegisteredManifest["expectation"]>;
export type ChapterCaptureManifest = Readonly<
  RegisteredManifest & { expectation: CaptureExpectation }
>;

export type ChapterCaptureAdmission = Readonly<
  Pick<
    ChapterCaptureManifest,
    | "schemaVersion"
    | "environment"
    | "recordingId"
    | "segmentId"
    | "participantSid"
    | "trackSid"
    | "egressId"
    | "generation"
    | "transportAttempt"
    | "authorityVersion"
    | "objectKey"
    | "firstSampleAt"
    | "expectation"
  > & { objectVersion: string }
>;

export type ChapterCaptureImportDependencies = {
  source: ChapterCaptureSource;
  storage: Pick<PrivateReplayStorage, "head" | "readPinned" | "createImmutable">;
  /** Atomically check current authority and persist/recover an exact target intent visible to purge. */
  reserve: (manifest: ChapterCaptureManifest, signal: AbortSignal) => Promise<string | null>;
  /** Atomically compare the entire intent and installed version under current authority. */
  admit: (
    intentId: string,
    metadata: ChapterCaptureAdmission,
    signal: AbortSignal,
  ) => Promise<"admitted" | "duplicate" | "stale">;
};

type HoldCode =
  | "candidate_invalid"
  | "transport_evidence_missing"
  | "manifest_missing"
  | "manifest_mismatch"
  | "authority_unavailable"
  | "body_missing"
  | "body_mismatch"
  | "dependency_unavailable"
  | "timeout"
  | "cancelled";

export type ChapterCaptureImportResult =
  { status: "sealed"; disposition: "admitted" | "duplicate" } | { status: "held"; code: HoldCode };

const held = (code: HoldCode): ChapterCaptureImportResult => ({ status: "held", code });
const matches = (value: unknown, pattern: RegExp): value is string =>
  typeof value === "string" && pattern.test(value);
const opaqueId = (value: unknown) => matches(value, /^[A-Za-z0-9_.~-]{1,256}$/);
const privateKey = (value: unknown): value is string =>
  matches(value, /^[A-Za-z0-9_./-]{1,1024}$/) &&
  value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
const integer = (
  value: unknown,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= maximum;

function record(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).every((key) =>
      Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, "value"),
    )
  );
}

function validCandidate(candidate: unknown): candidate is ChapterCaptureCandidate {
  return (
    record(candidate) &&
    Reflect.ownKeys(candidate).length === manifestIdentityFields.length + 5 &&
    captureSandboxAllowed(candidate.environment) &&
    opaqueId(candidate.egressId) &&
    identityFields.every((field) => opaqueId(candidate[field])) &&
    revisionFields.every((field) => integer(candidate[field], 1)) &&
    (candidate.role === "remote" || candidate.role === "child") &&
    (candidate.source === "microphone" || candidate.source === "camera") &&
    privateKey(candidate.objectKeyPrefix) &&
    (candidate.objectKey === null ||
      (privateKey(candidate.objectKey) &&
        candidate.objectKey.startsWith(candidate.objectKeyPrefix + "-"))) &&
    integer(candidate.recordingStartedAt, 0) &&
    integer(candidate.recordingStoppedAt, candidate.recordingStartedAt) &&
    (candidate.file === null ||
      (record(candidate.file) &&
        Reflect.ownKeys(candidate.file).length === 2 &&
        (candidate.file.sizeBytes === null ||
          integer(candidate.file.sizeBytes, 1, CHAPTER_SEGMENT_MAX_BYTES)) &&
        (candidate.file.durationMs === null || integer(candidate.file.durationMs, 1))))
  );
}

function parseManifest(
  value: unknown,
  candidate: ChapterCaptureCandidate,
): ChapterCaptureManifest | null {
  if (
    !record(value) ||
    Reflect.ownKeys(value).length !== manifestIdentityFields.length + 4 ||
    !record(value.expectation) ||
    Reflect.ownKeys(value.expectation).length !== 8
  )
    return null;

  const parsed = chapterCaptureManifestSchema.safeParse(value);
  if (!parsed.success) return null;
  const manifest = parsed.data;
  const { kind, durationMs, durationToleranceMs, sizeBytes } = manifest.expectation;
  if (
    manifestIdentityFields.some((field) => manifest[field] !== candidate[field]) ||
    manifest.objectKey !== candidate.objectKey ||
    !integer(manifest.firstSampleAt, candidate.recordingStartedAt, candidate.recordingStoppedAt) ||
    kind !== (candidate.source === "microphone" ? "audio" : "video") ||
    sizeBytes !== candidate.file?.sizeBytes ||
    !integer(candidate.file.durationMs, 1) ||
    Math.abs(candidate.file.durationMs - durationMs) > durationToleranceMs ||
    durationMs - durationToleranceMs > candidate.recordingStoppedAt - manifest.firstSampleAt
  )
    return null;

  Object.freeze(manifest.expectation);
  return Object.freeze(manifest);
}

class CaptureBodyMismatch extends Error {}

async function* verifiedBytes(
  body: Readable,
  expectation: CaptureExpectation,
  signal: AbortSignal,
  onVerified?: () => void,
): AsyncGenerator<Uint8Array> {
  const hash = createHash("sha256");
  let remaining = expectation.sizeBytes;
  for await (const chunk of body) {
    signal.throwIfAborted();
    if (!(chunk instanceof Uint8Array) || chunk.byteLength > remaining) {
      throw new CaptureBodyMismatch();
    }
    hash.update(chunk);
    remaining -= chunk.byteLength;
    yield chunk;
  }
  if (remaining !== 0 || hash.digest("hex") !== expectation.sha256) {
    throw new CaptureBodyMismatch();
  }
  onVerified?.();
}

async function closeBody(body: Readable): Promise<void> {
  if (body.closed) return;
  await new Promise<void>((resolve) => {
    body.once("error", () => {});
    body.once("close", resolve);
    body.destroy();
  });
}

function matchesObject(object: PrivateReplayObject, manifest: ChapterCaptureManifest): boolean {
  return (
    object.key === manifest.objectKey &&
    object.byteLength === manifest.expectation.sizeBytes &&
    object.sha256 === manifest.expectation.sha256 &&
    matches(object.version, /^[A-Za-z0-9_.~+/=-]{1,1024}$/) &&
    object.version !== "null"
  );
}

/** Seal synthetic raw bytes for retention verification. An admitted seal is not a replay receipt. */
export async function runChapterCaptureImport(
  candidate: unknown,
  { source, storage, reserve, admit }: ChapterCaptureImportDependencies,
  stop?: AbortSignal,
): Promise<ChapterCaptureImportResult> {
  if (!validCandidate(candidate)) return held("candidate_invalid");
  if (!candidate.objectKey || !candidate.file?.sizeBytes || !candidate.file.durationMs) {
    return held("transport_evidence_missing");
  }
  const timeout = AbortSignal.timeout(CHAPTER_SEGMENT_DEFAULT_TIMEOUT_MS);
  const signal = stop ? AbortSignal.any([timeout, stop]) : timeout;
  // A distinct, immutable locator binds a hosted generation to this import only.
  const locator = Object.freeze({
    environment: candidate.environment,
    egressId: candidate.egressId,
  });
  const snapshot = { ...candidate, file: { ...candidate.file } };
  let body: Readable | null = null;
  try {
    signal.throwIfAborted();
    const value = await source.loadManifest(locator, signal);
    signal.throwIfAborted();
    if (value === null) return held("manifest_missing");
    const manifest = parseManifest(value, snapshot);
    if (!manifest) return held("manifest_mismatch");

    const intentId = await reserve(manifest, signal);
    signal.throwIfAborted();
    if (!opaqueId(intentId) || intentId === null) return held("authority_unavailable");
    const { objectKey, expectation } = manifest;
    let object = await storage.head(objectKey);
    signal.throwIfAborted();
    if ((await reserve(manifest, signal)) !== intentId) return held("authority_unavailable");
    signal.throwIfAborted();
    if (object) {
      if (!matchesObject(object, manifest)) return held("body_mismatch");
      body = await storage.readPinned(object, { signal });
      for await (const chunk of verifiedBytes(body, expectation, signal)) {
        // Drain the exact installed version to verify it independently of storage metadata.
        void chunk;
      }
    } else {
      body = await source.openBody(locator, expectation.sizeBytes, signal);
      // Storage may perform asynchronous setup before it starts iterating the input.
      body?.on("error", () => {});
      signal.throwIfAborted();
      if (!body) return held("body_missing");
      let verified = false;
      const stream = verifiedBytes(body, expectation, signal, () => {
        verified = true;
      });
      object = await storage.createImmutable(objectKey, stream, {
        byteLength: expectation.sizeBytes,
        sha256: expectation.sha256,
        signal,
      });
      if (!verified) return held("body_mismatch");
    }
    if (!matchesObject(object, manifest)) return held("body_mismatch");
    signal.throwIfAborted();
    const { familyId, chapterId, callId, role, source: trackSource, ...metadata } = manifest;
    const disposition = await admit(
      intentId,
      { ...metadata, objectVersion: object.version },
      signal,
    );
    signal.throwIfAborted();
    if (disposition === "admitted" || disposition === "duplicate") {
      return { status: "sealed", disposition };
    }
    return held("authority_unavailable");
  } catch (error) {
    if (stop?.aborted) return held("cancelled");
    if (timeout.aborted) return held("timeout");
    if (
      error instanceof CaptureBodyMismatch ||
      (error instanceof Error &&
        [
          "chapter_capture_size_mismatch",
          "PRIVATE_REPLAY_KEY_CONFLICT",
          "PRIVATE_REPLAY_CONTENT_MISMATCH",
        ].includes(error.message))
    )
      return held("body_mismatch");
    if (error instanceof Error && error.message === "chapter_capture_manifest_invalid") {
      return held("manifest_mismatch");
    }
    return held("dependency_unavailable");
  } finally {
    if (body) await closeBody(body);
  }
}
