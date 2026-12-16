import { isAbsolute } from "node:path";
import {
  CHAPTER_SEGMENT_DEFAULT_TIMEOUT_MS,
  CHAPTER_SEGMENT_MAX_BYTES,
  CHAPTER_SEGMENT_MAX_TIMEOUT_MS,
  verifyChapterSegment,
  type ChapterSegmentExpectation,
  type ChapterSegmentVerificationFailure,
  type VerifiedChapterSegmentEvidence,
} from "./chapterSegment";

export type ChapterRetentionBinding = Readonly<{
  environment: "dev" | "test";
  familyId: string;
  chapterId: string;
  callId: string;
  recordingId: string;
  segmentId: string;
  role: "remote" | "child";
  source: "microphone" | "camera";
  trackSid: string;
  egressId: string;
  objectKey: string;
  objectVersion: string;
  generation: number;
  offsetMs: number;
}>;

export type VerifiedChapterInput = Readonly<{
  schemaVersion: 1;
  binding: ChapterRetentionBinding;
  evidence: Readonly<VerifiedChapterSegmentEvidence>;
}>;

const CODEC = /^[a-z0-9_]{1,32}$/;
const CONTAINER = /^[a-z0-9][a-z0-9_,.()+/-]{0,127}$/;
const TIMEBASE = /^[1-9][0-9]{0,8}\/[1-9][0-9]{0,8}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const MAX_DURATION_TOLERANCE_MS = 2_000;

const BINDING_FIELDS = [
  "environment",
  "familyId",
  "chapterId",
  "callId",
  "recordingId",
  "segmentId",
  "role",
  "source",
  "trackSid",
  "egressId",
  "objectKey",
  "objectVersion",
  "generation",
  "offsetMs",
] as const;

const EVIDENCE_FIELDS = [
  "schemaVersion",
  "status",
  "kind",
  "streamCount",
  "codec",
  "container",
  "timebase",
  "durationMs",
  "expectedDurationMs",
  "durationToleranceMs",
  "sizeBytes",
  "sha256",
  "decoded",
  "scratchRemoved",
] as const;

/** Reads a serialized worker receipt. Valid shape alone does not establish its provenance. */
export function parseVerifiedChapterInput(value: unknown): VerifiedChapterInput | null {
  if (!hasFields(value, ["schemaVersion", "binding", "evidence"]) || value.schemaVersion !== 1) {
    return null;
  }
  const binding = parseBinding(value.binding);
  if (!binding || !hasFields(value.evidence, EVIDENCE_FIELDS)) return null;

  const evidence = value.evidence;
  const kind = segmentKind(binding.source);
  if (
    evidence.schemaVersion !== 1 ||
    evidence.status !== "verified" ||
    evidence.kind !== kind ||
    evidence.streamCount !== 1 ||
    evidence.decoded !== true ||
    evidence.scratchRemoved !== true ||
    !matches(evidence.codec, CODEC) ||
    !matches(evidence.container, CONTAINER) ||
    !matches(evidence.timebase, TIMEBASE) ||
    !integer(evidence.durationMs, 1) ||
    !integer(evidence.expectedDurationMs, 1) ||
    !integer(evidence.durationToleranceMs, 0, MAX_DURATION_TOLERANCE_MS) ||
    Math.abs(evidence.durationMs - evidence.expectedDurationMs) > evidence.durationToleranceMs ||
    !Number.isSafeInteger(binding.offsetMs + evidence.durationMs) ||
    !integer(evidence.sizeBytes, 1, CHAPTER_SEGMENT_MAX_BYTES) ||
    !matches(evidence.sha256, SHA256)
  ) {
    return null;
  }
  return Object.freeze({
    schemaVersion: 1,
    binding,
    evidence: Object.freeze<VerifiedChapterSegmentEvidence>({
      schemaVersion: evidence.schemaVersion,
      status: evidence.status,
      kind,
      streamCount: evidence.streamCount,
      codec: evidence.codec,
      container: evidence.container,
      timebase: evidence.timebase,
      durationMs: evidence.durationMs,
      expectedDurationMs: evidence.expectedDurationMs,
      durationToleranceMs: evidence.durationToleranceMs,
      sizeBytes: evidence.sizeBytes,
      sha256: evidence.sha256,
      decoded: evidence.decoded,
      scratchRemoved: evidence.scratchRemoved,
    }),
  });
}

function parseBinding(value: unknown): ChapterRetentionBinding | null {
  if (!hasFields(value, BINDING_FIELDS)) return null;
  const {
    environment,
    familyId,
    chapterId,
    callId,
    recordingId,
    segmentId,
    role,
    source,
    trackSid,
    egressId,
    objectKey,
    objectVersion,
    generation,
    offsetMs,
  } = value;
  if (
    (environment !== "dev" && environment !== "test") ||
    !opaqueId(familyId) ||
    !opaqueId(chapterId) ||
    !opaqueId(callId) ||
    !opaqueId(recordingId) ||
    !opaqueId(segmentId) ||
    !opaqueId(trackSid) ||
    !opaqueId(egressId) ||
    (role !== "remote" && role !== "child") ||
    (source !== "microphone" && source !== "camera") ||
    !matches(objectKey, /^[a-zA-Z0-9_.~/-]{1,1024}$/) ||
    objectKey.split("/").some((part) => part === "" || part === "." || part === "..") ||
    !matches(objectVersion, /^[a-zA-Z0-9_.~+/=-]{1,1024}$/) ||
    objectVersion === "null" ||
    !integer(generation, 1) ||
    !integer(offsetMs, 0)
  ) {
    return null;
  }
  return Object.freeze({
    environment,
    familyId,
    chapterId,
    callId,
    recordingId,
    segmentId,
    role,
    source,
    trackSid,
    egressId,
    objectKey,
    objectVersion,
    generation,
    offsetMs,
  });
}

function hasFields<K extends string>(
  value: unknown,
  fields: readonly K[],
): value is Record<K, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return (
    Reflect.ownKeys(value).length === fields.length &&
    fields.every((field) => {
      const property = Object.getOwnPropertyDescriptor(value, field);
      return property !== undefined && Object.hasOwn(property, "value");
    })
  );
}

function opaqueId(value: unknown): value is string {
  return matches(value, /^[a-zA-Z0-9_.~-]{1,256}$/);
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

function integer(
  value: unknown,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= maximum
  );
}

function segmentKind(source: ChapterRetentionBinding["source"]): "audio" | "video" {
  return source === "microphone" ? "audio" : "video";
}

export type ChapterRetentionJob = Readonly<{
  environment: ChapterRetentionBinding["environment"];
  jobId: string;
  leaseId: string;
  attempt: number;
}>;

type TrustedSegmentExpectation = Readonly<
  Required<ChapterSegmentExpectation> & { sizeBytes: number; sha256: string }
>;

export type ChapterRetentionFence = Readonly<{
  job: ChapterRetentionJob;
  expiresAt: number;
  authorityVersion: number;
  binding: ChapterRetentionBinding;
  expectation: TrustedSegmentExpectation;
}>;

export type ChapterRetentionLease = ChapterRetentionFence &
  Readonly<{ authority: "allowed"; receipt: VerifiedChapterInput | null }>;

type PrivateObjectVersion = Pick<
  ChapterRetentionBinding,
  "environment" | "objectKey" | "objectVersion"
>;

export type ChapterRetentionDependencies = {
  now: () => number;
  /** Trusted, uncached lease and retention authority. Denied/revoked/deleting jobs return null. */
  loadLease: (
    job: ChapterRetentionJob,
    signal: AbortSignal,
  ) => Promise<ChapterRetentionLease | null>;
  /** Both operations address the exact immutable version in a private namespace, with no fallback. */
  headPrivateObject: (version: PrivateObjectVersion, signal: AbortSignal) => Promise<unknown>;
  /** Returns { metadata, body }; abort releases any opened body even if it was never iterated. */
  readPrivateObject: (version: PrivateObjectVersion, signal: AbortSignal) => Promise<unknown>;
  /**
   * Atomic server-side compare-and-set. Match the entire fence and live authority, require an
   * unexpired lease using server time, and let deletion/cancellation win if already committed.
   * Duplicate means the exact receipt was already committed under this fence.
   */
  commit: (
    fence: ChapterRetentionFence,
    receipt: VerifiedChapterInput,
    signal: AbortSignal,
  ) => Promise<"committed" | "duplicate" | "stale">;
};

const RETENTION_FAILURES = {
  invalid_job: false,
  lease_unavailable: true,
  private_object_mismatch: false,
  size_mismatch: false,
  dependency_unavailable: true,
  timeout: true,
  cancelled: false,
} as const;

type RetentionFailureCode = keyof typeof RETENTION_FAILURES;

export type ChapterRetentionResult =
  | { status: "verified"; receipt: VerifiedChapterInput; disposition: "committed" | "duplicate" }
  | ChapterSegmentVerificationFailure
  | { status: "held"; code: RetentionFailureCode; retryable: boolean };

/** Verify and record worker evidence in the leased dev/test boundary. */
export async function runChapterRetentionJob(
  job: unknown,
  options: { scratchRoot: string; timeoutMs?: number; signal?: AbortSignal },
  dependencies: ChapterRetentionDependencies,
): Promise<ChapterRetentionResult> {
  const request = parseJob(job);
  const timeoutMs = options.timeoutMs ?? CHAPTER_SEGMENT_DEFAULT_TIMEOUT_MS;
  if (
    !request ||
    typeof options.scratchRoot !== "string" ||
    !isAbsolute(options.scratchRoot) ||
    !integer(timeoutMs, 1, CHAPTER_SEGMENT_MAX_TIMEOUT_MS)
  ) {
    return held("invalid_job");
  }

  const controller = new AbortController();
  const { signal } = controller;
  let timedOut = false;
  const abort = () => controller.abort();
  const timer = setTimeout(() => {
    timedOut = true;
    abort();
  }, timeoutMs);
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) abort();

  const load = async () => {
    const value = await withAbort(signal, () => dependencies.loadLease(request, signal));
    signal.throwIfAborted();
    return parseLease(value, request, dependencies.now());
  };

  try {
    const lease = await load();
    if (!lease) return held("lease_unavailable");
    if (lease.receipt) return verifiedDuplicate(lease.receipt);

    const { authorityVersion, binding, expectation, expiresAt } = lease;
    const fence = Object.freeze({
      job: request,
      authorityVersion,
      binding,
      expectation,
      expiresAt,
    });
    const version = Object.freeze({
      environment: binding.environment,
      objectKey: binding.objectKey,
      objectVersion: binding.objectVersion,
    });
    const head = await withAbort(signal, () => dependencies.headPrivateObject(version, signal));
    if (!matchesPrivateObject(head, version, expectation.sizeBytes)) {
      return held("private_object_mismatch");
    }

    const beforeRead = await load();
    if (!sameFence(beforeRead, fence)) return held("lease_unavailable");
    if (beforeRead.receipt) return verifiedDuplicate(beforeRead.receipt);

    const read = await withAbort(signal, () => dependencies.readPrivateObject(version, signal));
    if (
      !hasFields(read, ["metadata", "body"]) ||
      !matchesPrivateObject(read.metadata, version, expectation.sizeBytes) ||
      !isByteSource(read.body)
    ) {
      return held("private_object_mismatch");
    }

    const evidence = await verifyChapterSegment({
      source: read.body,
      expectation,
      maxBytes: expectation.sizeBytes,
      expectedSha256: expectation.sha256,
      scratchRoot: options.scratchRoot,
      timeoutMs,
      signal,
    });
    if (evidence.status === "failed" && evidence.cleanup === "failed") return evidence;
    signal.throwIfAborted();
    if (evidence.status === "failed") return evidence;
    if (evidence.sizeBytes !== expectation.sizeBytes) return held("size_mismatch");
    const receipt = parseVerifiedChapterInput({ schemaVersion: 1, binding, evidence });
    if (!receipt) return held("private_object_mismatch");

    const beforeCommit = await load();
    if (!sameFence(beforeCommit, fence)) return held("lease_unavailable");
    if (beforeCommit.receipt) return verifiedDuplicate(beforeCommit.receipt);
    const result = await withAbort(signal, () => dependencies.commit(fence, receipt, signal));
    signal.throwIfAborted();
    if (result === "committed" || result === "duplicate") {
      return { status: "verified", receipt, disposition: result };
    }
    return held(result === "stale" ? "lease_unavailable" : "dependency_unavailable");
  } catch {
    if (timedOut) return held("timeout");
    if (signal.aborted) return held("cancelled");
    return held("dependency_unavailable");
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
    abort();
  }
}

function parseJob(value: unknown): ChapterRetentionJob | null {
  if (!hasFields(value, ["environment", "jobId", "leaseId", "attempt"])) return null;
  const { environment, jobId, leaseId, attempt } = value;
  if (
    (environment !== "dev" && environment !== "test") ||
    !opaqueId(jobId) ||
    !opaqueId(leaseId) ||
    !integer(attempt, 1)
  ) {
    return null;
  }
  return Object.freeze({ environment, jobId, leaseId, attempt });
}

function parseLease(
  value: unknown,
  request: ChapterRetentionJob,
  now: number,
): ChapterRetentionLease | null {
  if (
    !hasFields(value, [
      "job",
      "expiresAt",
      "authorityVersion",
      "binding",
      "expectation",
      "authority",
      "receipt",
    ])
  ) {
    return null;
  }
  const { expiresAt, authorityVersion, authority } = value;
  const job = parseJob(value.job);
  const binding = parseBinding(value.binding);
  if (
    !job ||
    !sameSnapshot(job, request) ||
    !binding ||
    binding.environment !== request.environment ||
    !integer(now, 0) ||
    !integer(expiresAt, now + 1) ||
    !integer(authorityVersion, 1) ||
    authority !== "allowed"
  ) {
    return null;
  }

  const expectation = parseExpectation(value.expectation, binding);
  if (!expectation) return null;
  const receipt = value.receipt === null ? null : parseVerifiedChapterInput(value.receipt);
  if (
    value.receipt !== null &&
    (!receipt ||
      !sameSnapshot(receipt.binding, binding) ||
      !matchesExpectation(receipt.evidence, expectation))
  ) {
    return null;
  }
  return { job, expiresAt, authorityVersion, binding, expectation, authority, receipt };
}

function parseExpectation(
  value: unknown,
  binding: ChapterRetentionBinding,
): TrustedSegmentExpectation | null {
  if (
    !hasFields(value, [
      "kind",
      "codec",
      "container",
      "timebase",
      "durationMs",
      "durationToleranceMs",
      "sizeBytes",
      "sha256",
    ])
  ) {
    return null;
  }
  const { codec, container, timebase, durationMs, durationToleranceMs, sizeBytes, sha256 } = value;
  const kind = segmentKind(binding.source);
  if (
    value.kind !== kind ||
    !matches(codec, CODEC) ||
    !matches(container, CONTAINER) ||
    !matches(timebase, TIMEBASE) ||
    !integer(durationMs, 1) ||
    !integer(durationToleranceMs, 0, MAX_DURATION_TOLERANCE_MS) ||
    !integer(sizeBytes, 1, CHAPTER_SEGMENT_MAX_BYTES) ||
    !matches(sha256, SHA256)
  ) {
    return null;
  }
  return Object.freeze({
    kind,
    codec,
    container,
    timebase,
    durationMs,
    durationToleranceMs,
    sizeBytes,
    sha256,
  });
}

function matchesExpectation(
  evidence: VerifiedChapterSegmentEvidence,
  expectation: TrustedSegmentExpectation,
): boolean {
  return (
    evidence.kind === expectation.kind &&
    evidence.codec === expectation.codec &&
    evidence.container === expectation.container &&
    evidence.timebase === expectation.timebase &&
    evidence.expectedDurationMs === expectation.durationMs &&
    evidence.durationToleranceMs === expectation.durationToleranceMs &&
    evidence.sizeBytes === expectation.sizeBytes &&
    evidence.sha256 === expectation.sha256
  );
}

function matchesPrivateObject(
  value: unknown,
  version: PrivateObjectVersion,
  sizeBytes: number,
): boolean {
  return (
    hasFields(value, [
      "environment",
      "objectKey",
      "objectVersion",
      "sizeBytes",
      "visibility",
      "immutable",
    ]) &&
    value.environment === version.environment &&
    value.objectKey === version.objectKey &&
    value.objectVersion === version.objectVersion &&
    value.sizeBytes === sizeBytes &&
    value.visibility === "private" &&
    value.immutable === true
  );
}

function isByteSource(value: unknown): value is AsyncIterable<Uint8Array> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Partial<AsyncIterable<Uint8Array>>)[Symbol.asyncIterator] === "function"
  );
}

function sameFence(
  lease: ChapterRetentionLease | null,
  fence: ChapterRetentionFence,
): lease is ChapterRetentionLease {
  return (
    lease !== null &&
    lease.authorityVersion === fence.authorityVersion &&
    lease.expiresAt === fence.expiresAt &&
    sameSnapshot(lease.binding, fence.binding) &&
    sameSnapshot(lease.expectation, fence.expectation)
  );
}

/** Both inputs contain only parsed primitive fields in canonical field order. */
function sameSnapshot(left: object, right: object): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function verifiedDuplicate(receipt: VerifiedChapterInput): ChapterRetentionResult {
  return { status: "verified", receipt, disposition: "duplicate" };
}

function held(code: RetentionFailureCode): ChapterRetentionResult {
  return { status: "held", code, retryable: RETENTION_FAILURES[code] };
}

async function withAbort<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    void Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return operation();
      })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}
