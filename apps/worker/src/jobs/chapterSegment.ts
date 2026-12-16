/**
 * Bounded verification of one private raw chapter segment before composition.
 *
 * The caller owns authorization and private-object access and passes only the segment byte stream,
 * its server-derived expected media facts, a bounded byte/time budget and an isolated scratch root.
 * This module never receives an object key, URL or provider credential, never performs network I/O,
 * and never composes, publishes, activates a queue or marks a replay ready.
 *
 * The segment is streamed with backpressure into a fresh mode-0700 scratch directory while a
 * SHA-256 digest and byte count are accumulated. Exactly one stream is required, then ffprobe must
 * report the expected kind, codec, container, timebase and duration, and FFmpeg must decode the
 * mapped stream with `-xerror`. FFmpeg/ffprobe run with a `file`-only protocol whitelist, fixed
 * arguments, no shell, bounded stdout and the caller's deadline. The scratch directory is removed on
 * every path. Failures are normalized codes only: provider/tool diagnostics, paths, object keys and
 * media content never leave this module.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, type Hash } from "node:crypto";
import { mkdir, mkdtemp, open, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

/** Absolute per-segment ceiling. Larger declared segments are rejected before any I/O. */
export const CHAPTER_SEGMENT_MAX_BYTES = 256 * 1024 * 1024;
export const CHAPTER_SEGMENT_DEFAULT_TIMEOUT_MS = 120_000;
export const CHAPTER_SEGMENT_MAX_TIMEOUT_MS = 600_000;

const DEFAULT_DURATION_TOLERANCE_MS = 250;
const MAX_DURATION_TOLERANCE_MS = 2_000;
const MAX_PROBE_OUTPUT_BYTES = 1024 * 1024;
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;
const CODEC_PATTERN = /^[a-z0-9_]{1,32}$/;
const CONTAINER_PATTERN = /^[a-z0-9][a-z0-9_,.()+/-]{0,127}$/;
const TIMEBASE_PATTERN = /^[1-9][0-9]{0,8}\/[1-9][0-9]{0,8}$/;

export type ChapterSegmentKind = "audio" | "video";

export type ChapterSegmentStage = "input" | "lifecycle" | "source" | "probe" | "decode" | "cleanup";

/** Server-derived manifest facts for the single expected private raw stream. */
export type ChapterSegmentExpectation = {
  kind: ChapterSegmentKind;
  /** ffprobe `codec_name`, for example `aac` or `h264`. */
  codec: string;
  /** ffprobe `format_name`, for example `mov,mp4,m4a,3gp,3g2,mj2`. */
  container: string;
  /** ffprobe stream `time_base`, for example `1/48000`. */
  timebase: string;
  durationMs: number;
  /** Absolute duration tolerance; defaults to 250 ms and is capped at 2,000 ms. */
  durationToleranceMs?: number;
};

export type ChapterSegmentInput = {
  /** Private raw segment bytes. The iterator is consumed once and destroyed on every exit path. */
  source: AsyncIterable<Uint8Array>;
  expectation: ChapterSegmentExpectation;
  /** Declared upper bound for the stream; the segment is rejected as soon as it is exceeded. */
  maxBytes: number;
  /** Existing or creatable absolute directory under which a unique scratch directory is created. */
  scratchRoot: string;
  /** Overall deadline for streaming, probing and decoding. Defaults to 120s, capped at 10m. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Optional manifest checksum; when present the streamed bytes must match it exactly. */
  expectedSha256?: string;
};

export type ChapterSegmentFailureCode =
  | "invalid_input"
  | "scratch_unavailable"
  | "source_unreadable"
  | "source_too_large"
  | "source_empty"
  | "checksum_mismatch"
  | "probe_failed"
  | "probe_malformed"
  | "unexpected_stream"
  | "stream_kind_mismatch"
  | "codec_mismatch"
  | "container_mismatch"
  | "timebase_mismatch"
  | "duration_mismatch"
  | "decode_failed"
  | "tool_unavailable"
  | "timeout"
  | "cancelled"
  | "cleanup_failed";

export type ChapterSegmentVerificationFailure = {
  status: "failed";
  code: ChapterSegmentFailureCode;
  stage: ChapterSegmentStage;
  retryable: boolean;
  cleanup: "complete" | "failed";
  /** Present only when cleanup failed after another normalized failure. */
  cause?: ChapterSegmentFailureCode;
};

/** Normalized evidence only. It contains no path, object key, provider data or raw tool output. */
export type VerifiedChapterSegmentEvidence = {
  schemaVersion: 1;
  status: "verified";
  kind: ChapterSegmentKind;
  streamCount: 1;
  codec: string;
  container: string;
  timebase: string;
  durationMs: number;
  expectedDurationMs: number;
  durationToleranceMs: number;
  sizeBytes: number;
  sha256: string;
  decoded: true;
  scratchRemoved: true;
};

export type ChapterSegmentVerification =
  VerifiedChapterSegmentEvidence | ChapterSegmentVerificationFailure;

export type ChapterSegmentCommand = {
  executable: string;
  args: string[];
  timeoutMs: number;
  signal: AbortSignal;
  captureStdout: boolean;
};

export type ChapterSegmentCommandResult = {
  exitCode: number | null;
  stdout: string;
  timedOut: boolean;
  cancelled: boolean;
  spawnFailed: boolean;
  stdoutTruncated: boolean;
};

export type ChapterSegmentProcessRunner = (
  command: ChapterSegmentCommand,
) => Promise<ChapterSegmentCommandResult>;

/** Test seams: subprocess, scratch lifecycle and pinned tool paths. */
export type ChapterSegmentDependencies = {
  runCommand?: ChapterSegmentProcessRunner;
  createScratchDirectory?: (scratchRoot: string) => Promise<string>;
  removeScratchDirectory?: (scratchDirectory: string) => Promise<void>;
  ffprobePath?: string;
  ffmpegPath?: string;
};

type NormalizedExpectation = {
  kind: ChapterSegmentKind;
  codec: string;
  container: string;
  timebase: string;
  durationMs: number;
  durationToleranceMs: number;
};

type NormalizedInput = {
  source: AsyncIterable<Uint8Array>;
  expectation: NormalizedExpectation;
  maxBytes: number;
  scratchRoot: string;
  timeoutMs: number;
  signal: AbortSignal | null;
  expectedSha256: string | null;
};

type ProbeFacts = {
  kind: ChapterSegmentKind;
  codec: string;
  container: string;
  timebase: string;
  durationMs: number;
};

class ChapterSegmentFailureSignal extends Error {
  constructor(
    readonly code: ChapterSegmentFailureCode,
    readonly stage: ChapterSegmentStage,
  ) {
    super(code);
    this.name = "ChapterSegmentFailureSignal";
  }
}

const RETRYABLE_CODES: ReadonlySet<ChapterSegmentFailureCode> = new Set([
  "scratch_unavailable",
  "source_unreadable",
  "tool_unavailable",
  "timeout",
  "cleanup_failed",
]);

/**
 * Verify one private raw chapter segment. Returns typed, redacted evidence or a normalized failure;
 * it does not throw for expected media, tool, deadline, cancellation or cleanup failures.
 */
export async function verifyChapterSegment(
  input: ChapterSegmentInput,
  dependencies: ChapterSegmentDependencies = {},
): Promise<ChapterSegmentVerification> {
  const runCommand = dependencies.runCommand ?? runChapterSegmentCommand;
  const createScratchDirectory =
    dependencies.createScratchDirectory ??
    ((scratchRoot: string) => mkdtemp(join(scratchRoot, "chapter-segment-")));
  const removeScratchDirectory =
    dependencies.removeScratchDirectory ??
    ((scratchDirectory: string) =>
      rm(scratchDirectory, { recursive: true, force: true, maxRetries: 3 }));
  const ffprobePath = dependencies.ffprobePath ?? process.env.FFPROBE_PATH ?? "ffprobe";
  const ffmpegPath = dependencies.ffmpegPath ?? process.env.FFMPEG_PATH ?? "ffmpeg";

  let normalized: NormalizedInput;
  try {
    normalized = normalizeInput(input);
  } catch (error) {
    if (error instanceof ChapterSegmentFailureSignal) {
      return buildFailure(error.code, error.stage, "complete");
    }
    return buildFailure("invalid_input", "input", "complete");
  }

  const startedAt = Date.now();
  const controller = new AbortController();
  let timedOut = false;
  const isTimedOut = () => timedOut;
  let stage: ChapterSegmentStage = "lifecycle";
  let scratchDirectory: string | null = null;
  let primaryFailure: ChapterSegmentFailureSignal | null = null;
  let facts: ProbeFacts | null = null;
  let sizeBytes = 0;
  let sha256: string | null = null;
  let cleanup: "complete" | "failed" = "complete";

  const remainingTimeoutMs = () => Math.max(1, normalized.timeoutMs - (Date.now() - startedAt));
  const deadlineTimer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, normalized.timeoutMs);
  const onExternalAbort = () => controller.abort();
  normalized.signal?.addEventListener("abort", onExternalAbort, { once: true });
  if (normalized.signal?.aborted) controller.abort();

  try {
    if (controller.signal.aborted) abortFailure(controller.signal, isTimedOut, stage);

    stage = "source";
    try {
      await mkdir(normalized.scratchRoot, { recursive: true, mode: 0o700 });
      scratchDirectory = await createScratchDirectory(normalized.scratchRoot);
    } catch {
      if (controller.signal.aborted) abortFailure(controller.signal, isTimedOut, stage);
      fail("scratch_unavailable", "source");
    }
    if (scratchDirectory === null) fail("scratch_unavailable", "source");

    const segmentPath = join(scratchDirectory, "segment.media");
    const hash = createHash("sha256");
    sizeBytes = await streamSourceToScratch({
      source: normalized.source,
      filePath: segmentPath,
      maxBytes: normalized.maxBytes,
      signal: controller.signal,
      isTimedOut,
      hash,
    });
    if (sizeBytes === 0) fail("source_empty", "source");
    sha256 = hash.digest("hex");
    if (normalized.expectedSha256 !== null && sha256 !== normalized.expectedSha256) {
      fail("checksum_mismatch", "source");
    }

    stage = "probe";
    const probeResult = await runCommand({
      executable: ffprobePath,
      args: probeArguments(segmentPath),
      timeoutMs: remainingTimeoutMs(),
      signal: controller.signal,
      captureStdout: true,
    });
    if (controller.signal.aborted) abortFailure(controller.signal, isTimedOut, "probe");
    if (probeResult.timedOut) fail("timeout", "probe");
    if (probeResult.cancelled) fail("cancelled", "probe");
    if (probeResult.spawnFailed) fail("tool_unavailable", "probe");
    if (probeResult.stdoutTruncated) fail("probe_malformed", "probe");
    if (probeResult.exitCode !== 0) fail("probe_failed", "probe");
    facts = parseProbeOutput(probeResult.stdout, normalized.expectation);

    stage = "decode";
    const decodeResult = await runCommand({
      executable: ffmpegPath,
      args: decodeArguments(normalized.expectation.kind, segmentPath),
      timeoutMs: remainingTimeoutMs(),
      signal: controller.signal,
      captureStdout: false,
    });
    if (controller.signal.aborted) abortFailure(controller.signal, isTimedOut, "decode");
    if (decodeResult.timedOut) fail("timeout", "decode");
    if (decodeResult.cancelled) fail("cancelled", "decode");
    if (decodeResult.spawnFailed) fail("tool_unavailable", "decode");
    if (decodeResult.exitCode !== 0) fail("decode_failed", "decode");
  } catch (error) {
    primaryFailure = normalizeThrown(error, stage, controller.signal, isTimedOut());
  } finally {
    clearTimeout(deadlineTimer);
    normalized.signal?.removeEventListener("abort", onExternalAbort);
    if (scratchDirectory !== null) {
      try {
        await removeScratchDirectory(scratchDirectory);
      } catch {
        cleanup = "failed";
      }
    }
  }

  if (cleanup === "failed") {
    return buildFailure("cleanup_failed", "cleanup", "failed", primaryFailure?.code);
  }
  if (primaryFailure !== null) {
    return buildFailure(primaryFailure.code, primaryFailure.stage, "complete");
  }
  if (facts === null || sha256 === null) {
    return buildFailure("source_unreadable", "source", "complete");
  }

  return {
    schemaVersion: 1,
    status: "verified",
    kind: facts.kind,
    streamCount: 1,
    codec: facts.codec,
    container: facts.container,
    timebase: facts.timebase,
    durationMs: facts.durationMs,
    expectedDurationMs: normalized.expectation.durationMs,
    durationToleranceMs: normalized.expectation.durationToleranceMs,
    sizeBytes,
    sha256,
    decoded: true,
    scratchRemoved: true,
  };
}

function fail(code: ChapterSegmentFailureCode, stage: ChapterSegmentStage): never {
  throw new ChapterSegmentFailureSignal(code, stage);
}

function abortFailure(
  signal: AbortSignal,
  isTimedOut: () => boolean,
  stage: ChapterSegmentStage,
): never {
  if (!signal.aborted) fail("cancelled", stage);
  throw new ChapterSegmentFailureSignal(isTimedOut() ? "timeout" : "cancelled", stage);
}

function normalizeThrown(
  error: unknown,
  stage: ChapterSegmentStage,
  signal: AbortSignal,
  timedOut: boolean,
): ChapterSegmentFailureSignal {
  if (error instanceof ChapterSegmentFailureSignal) return error;
  if (timedOut) return new ChapterSegmentFailureSignal("timeout", stage);
  if (signal.aborted) return new ChapterSegmentFailureSignal("cancelled", stage);
  return new ChapterSegmentFailureSignal(defaultFailureForStage(stage), stage);
}

function defaultFailureForStage(stage: ChapterSegmentStage): ChapterSegmentFailureCode {
  switch (stage) {
    case "input":
    case "lifecycle":
      return "invalid_input";
    case "source":
      return "source_unreadable";
    case "probe":
      return "probe_failed";
    case "decode":
      return "decode_failed";
    case "cleanup":
      return "cleanup_failed";
  }
}

function buildFailure(
  code: ChapterSegmentFailureCode,
  stage: ChapterSegmentStage,
  cleanup: "complete" | "failed",
  cause?: ChapterSegmentFailureCode,
): ChapterSegmentVerificationFailure {
  const failure: ChapterSegmentVerificationFailure = {
    status: "failed",
    code,
    stage,
    retryable: RETRYABLE_CODES.has(code),
    cleanup,
  };
  if (cause !== undefined) failure.cause = cause;
  return failure;
}

function normalizeInput(input: ChapterSegmentInput): NormalizedInput {
  if (!isRecord(input)) fail("invalid_input", "input");

  const source = input.source;
  if (!isAsyncIterable(source)) fail("invalid_input", "input");

  const rawExpectation: unknown = input.expectation;
  if (!isRecord(rawExpectation)) fail("invalid_input", "input");

  const kind = rawExpectation.kind;
  if (kind !== "audio" && kind !== "video") fail("invalid_input", "input");

  const codec = rawExpectation.codec;
  if (typeof codec !== "string" || !CODEC_PATTERN.test(codec)) fail("invalid_input", "input");

  const container = rawExpectation.container;
  if (typeof container !== "string" || !CONTAINER_PATTERN.test(container)) {
    fail("invalid_input", "input");
  }

  const timebase = rawExpectation.timebase;
  if (typeof timebase !== "string" || !TIMEBASE_PATTERN.test(timebase)) {
    fail("invalid_input", "input");
  }

  const durationMs = rawExpectation.durationMs;
  if (typeof durationMs !== "number" || !Number.isSafeInteger(durationMs) || durationMs <= 0) {
    fail("invalid_input", "input");
  }

  let durationToleranceMs = DEFAULT_DURATION_TOLERANCE_MS;
  const rawTolerance = rawExpectation.durationToleranceMs;
  if (rawTolerance !== undefined) {
    if (
      typeof rawTolerance !== "number" ||
      !Number.isSafeInteger(rawTolerance) ||
      rawTolerance < 0 ||
      rawTolerance > MAX_DURATION_TOLERANCE_MS
    ) {
      fail("invalid_input", "input");
    }
    durationToleranceMs = rawTolerance;
  }

  const maxBytes = input.maxBytes;
  if (
    typeof maxBytes !== "number" ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > CHAPTER_SEGMENT_MAX_BYTES
  ) {
    fail("invalid_input", "input");
  }

  const scratchRoot = input.scratchRoot;
  if (typeof scratchRoot !== "string" || scratchRoot.length === 0 || !isAbsolute(scratchRoot)) {
    fail("invalid_input", "input");
  }

  let timeoutMs = CHAPTER_SEGMENT_DEFAULT_TIMEOUT_MS;
  const rawTimeout = input.timeoutMs;
  if (rawTimeout !== undefined) {
    if (
      typeof rawTimeout !== "number" ||
      !Number.isSafeInteger(rawTimeout) ||
      rawTimeout < 1 ||
      rawTimeout > CHAPTER_SEGMENT_MAX_TIMEOUT_MS
    ) {
      fail("invalid_input", "input");
    }
    timeoutMs = rawTimeout;
  }

  let expectedSha256: string | null = null;
  const rawSha256 = input.expectedSha256;
  if (rawSha256 !== undefined) {
    if (typeof rawSha256 !== "string" || !SHA256_PATTERN.test(rawSha256)) {
      fail("invalid_input", "input");
    }
    expectedSha256 = rawSha256.toLowerCase();
  }

  let signal: AbortSignal | null = null;
  const rawSignal = input.signal;
  if (rawSignal !== undefined) {
    if (!isAbortSignal(rawSignal)) fail("invalid_input", "input");
    signal = rawSignal;
  }

  return {
    source,
    expectation: {
      kind,
      codec,
      container,
      timebase,
      durationMs,
      durationToleranceMs,
    },
    maxBytes,
    scratchRoot,
    timeoutMs,
    signal,
    expectedSha256,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAsyncIterable(value: unknown): value is AsyncIterable<Uint8Array> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] === "function"
  );
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AbortSignal).aborted === "boolean" &&
    typeof (value as AbortSignal).addEventListener === "function" &&
    typeof (value as AbortSignal).removeEventListener === "function"
  );
}

async function streamSourceToScratch(params: {
  source: AsyncIterable<Uint8Array>;
  filePath: string;
  maxBytes: number;
  signal: AbortSignal;
  isTimedOut: () => boolean;
  hash: Hash;
}): Promise<number> {
  const iterator = params.source[Symbol.asyncIterator]();
  const handle = await open(params.filePath, "wx", 0o600).catch(() =>
    fail("scratch_unavailable", "source"),
  );
  let failure: unknown = null;
  let sizeBytes = 0;

  try {
    for (;;) {
      if (params.signal.aborted) abortFailure(params.signal, params.isTimedOut, "source");
      const next = await nextIteratorResult(iterator, params.signal, params.isTimedOut, "source");
      if (next.done) break;

      const chunk = next.value;
      if (!(chunk instanceof Uint8Array)) fail("source_unreadable", "source");
      if (chunk.byteLength === 0) continue;
      if (sizeBytes + chunk.byteLength > params.maxBytes) fail("source_too_large", "source");

      params.hash.update(chunk);
      let offset = 0;
      while (offset < chunk.byteLength) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
        if (bytesWritten <= 0) fail("source_unreadable", "source");
        offset += bytesWritten;
      }
      sizeBytes += chunk.byteLength;
      if (params.signal.aborted) abortFailure(params.signal, params.isTimedOut, "source");
    }
  } catch (error) {
    failure = error;
  }

  // Never await a stalled iterator's return: a timeout must not hang on source teardown.
  try {
    const returned = iterator.return?.();
    if (returned !== undefined) void Promise.resolve(returned).catch(() => undefined);
  } catch {
    // Best-effort teardown; the normalized failure below is what callers observe.
  }
  try {
    await handle.close();
  } catch (error) {
    if (failure === null) failure = error;
  }
  if (failure !== null) throw failure;
  return sizeBytes;
}

async function nextIteratorResult<T>(
  iterator: AsyncIterator<T>,
  signal: AbortSignal,
  isTimedOut: () => boolean,
  stage: ChapterSegmentStage,
): Promise<IteratorResult<T>> {
  if (signal.aborted) abortFailure(signal, isTimedOut, stage);
  return await new Promise<IteratorResult<T>>((resolve, reject) => {
    const onAbort = () =>
      reject(new ChapterSegmentFailureSignal(isTimedOut() ? "timeout" : "cancelled", stage));
    signal.addEventListener("abort", onAbort, { once: true });

    let next: Promise<IteratorResult<T>>;
    try {
      next = Promise.resolve(iterator.next());
    } catch (error) {
      signal.removeEventListener("abort", onAbort);
      reject(error);
      return;
    }
    next.then(
      (result) => {
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function probeArguments(filePath: string): string[] {
  return [
    "-hide_banner",
    "-v",
    "error",
    "-protocol_whitelist",
    "file",
    "-show_entries",
    "format=format_name,duration:stream=index,codec_type,codec_name,time_base",
    "-of",
    "json",
    "-i",
    filePath,
  ];
}

function decodeArguments(kind: ChapterSegmentKind, filePath: string): string[] {
  return [
    "-nostdin",
    "-hide_banner",
    "-v",
    "error",
    "-xerror",
    "-protocol_whitelist",
    "file",
    "-i",
    filePath,
    "-map",
    kind === "audio" ? "0:a:0" : "0:v:0",
    "-threads",
    "1",
    "-f",
    "null",
    "-",
  ];
}

function parseProbeOutput(stdout: string, expectation: NormalizedExpectation): ProbeFacts {
  let document: unknown;
  try {
    document = JSON.parse(stdout);
  } catch {
    fail("probe_malformed", "probe");
  }
  if (!isRecord(document)) fail("probe_malformed", "probe");

  const streams = document.streams;
  if (!Array.isArray(streams)) fail("probe_malformed", "probe");
  if (streams.length !== 1) fail("unexpected_stream", "probe");

  const stream = streams[0];
  if (!isRecord(stream)) fail("probe_malformed", "probe");
  if (typeof stream.codec_type !== "string") fail("probe_malformed", "probe");
  if (stream.codec_type !== expectation.kind) fail("stream_kind_mismatch", "probe");
  if (typeof stream.codec_name !== "string") fail("probe_malformed", "probe");
  if (stream.codec_name !== expectation.codec) fail("codec_mismatch", "probe");
  if (typeof stream.time_base !== "string") fail("probe_malformed", "probe");
  if (stream.time_base !== expectation.timebase) fail("timebase_mismatch", "probe");

  const format = document.format;
  if (!isRecord(format)) fail("probe_malformed", "probe");
  if (typeof format.format_name !== "string") fail("probe_malformed", "probe");
  if (format.format_name !== expectation.container) fail("container_mismatch", "probe");

  const rawDuration = format.duration;
  const durationSeconds =
    typeof rawDuration === "number"
      ? rawDuration
      : typeof rawDuration === "string"
        ? Number(rawDuration)
        : Number.NaN;
  if (!Number.isFinite(durationSeconds) || durationSeconds < 0) {
    fail("probe_malformed", "probe");
  }
  const durationMs = Math.round(durationSeconds * 1000);
  if (Math.abs(durationMs - expectation.durationMs) > expectation.durationToleranceMs) {
    fail("duration_mismatch", "probe");
  }

  return {
    kind: expectation.kind,
    codec: stream.codec_name,
    container: format.format_name,
    timebase: stream.time_base,
    durationMs,
  };
}

async function runChapterSegmentCommand(
  command: ChapterSegmentCommand,
): Promise<ChapterSegmentCommandResult> {
  if (command.signal.aborted) {
    return {
      exitCode: null,
      stdout: "",
      timedOut: false,
      cancelled: true,
      spawnFailed: false,
      stdoutTruncated: false,
    };
  }

  return await new Promise<ChapterSegmentCommandResult>((resolve) => {
    let child: ChildProcess | null = null;
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let stdoutTruncated = false;
    let stdoutBytes = 0;
    const stdoutChunks: Buffer[] = [];
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (result: { exitCode: number | null; spawnFailed: boolean }): void => {
      if (settled) return;
      settled = true;
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      command.signal.removeEventListener("abort", onAbort);
      resolve({
        exitCode: result.exitCode,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        timedOut,
        cancelled,
        spawnFailed: result.spawnFailed,
        stdoutTruncated,
      });
    };
    const onAbort = () => {
      cancelled = true;
      child?.kill("SIGKILL");
    };

    const stdio: ["ignore", "ignore" | "pipe", "ignore"] = [
      "ignore",
      command.captureStdout ? "pipe" : "ignore",
      "ignore",
    ];
    try {
      child = spawn(command.executable, command.args, {
        shell: false,
        windowsHide: true,
        stdio,
      });
    } catch {
      finish({ exitCode: null, spawnFailed: true });
      return;
    }

    deadlineTimer = setTimeout(
      () => {
        timedOut = true;
        child?.kill("SIGKILL");
      },
      Math.max(1, command.timeoutMs),
    );
    command.signal.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutTruncated) return;
      if (stdoutBytes + chunk.byteLength > MAX_PROBE_OUTPUT_BYTES) {
        stdoutTruncated = true;
        child?.kill("SIGKILL");
        return;
      }
      stdoutBytes += chunk.byteLength;
      stdoutChunks.push(chunk);
    });
    child.once("error", () => finish({ exitCode: null, spawnFailed: true }));
    child.once("close", (code) => finish({ exitCode: code, spawnFailed: false }));
  });
}
