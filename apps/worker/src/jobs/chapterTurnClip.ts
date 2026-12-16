import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, open, readFile, rm, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import { CHAPTER_SEGMENT_MAX_BYTES, type VerifiedChapterSegmentEvidence } from "./chapterSegment";

const WAV_HEADER_BYTES = 44;
const MAX_TURN_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const OPAQUE_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const SHA256 = /^[a-f0-9]{64}$/;

type TurnTrack = {
  environment: "development" | "test";
  callId: string;
  chapterId: string;
  recordingId: string;
  segmentId: string;
  speaker: "remote" | "child";
  participantSid: string;
  trackSid: string;
};

export type SealedChapterTurn = {
  status: "submitted";
  turnId: string;
  sealedBatonVersion: number;
  authorityRevision: number;
  track: TurnTrack;
  startMs: number;
  endMs: number;
};

export type ChapterTurnClipInput = {
  seal: SealedChapterTurn;
  segment: {
    track: TurnTrack & { source: "microphone" };
    evidence: VerifiedChapterSegmentEvidence;
    clock: {
      status: "exact_contiguous";
      sha256: string;
      firstSampleAtMs: number;
      sampleRate: number;
      sampleCount: number;
    };
  };
  /** Trusted server decision covering current consent, handoff, recording acceptance and deletion. */
  authorize: (signal: AbortSignal) => Promise<{
    seal: SealedChapterTurn;
    currentAuthorityRevision: number;
    segmentSha256: string;
  } | null>;
  /** Obtain private bytes from the bound verified object. Honor the supplied abort signal. */
  readSource: (signal: AbortSignal) => AsyncIterable<Uint8Array>;
  /** Existing, service-private local directory. */
  scratchRoot: string;
  timeoutMs?: number;
  signal?: AbortSignal;
};

type FailureCode =
  | "environment_unavailable"
  | "invalid_input"
  | "authority_denied"
  | "track_mismatch"
  | "invalid_timing"
  | "unverified_segment"
  | "scratch_unavailable"
  | "source_unreadable"
  | "size_mismatch"
  | "checksum_mismatch"
  | "unsupported_audio"
  | "tool_unavailable"
  | "clip_failed"
  | "invalid_clip"
  | "cancelled"
  | "timeout"
  | "cleanup_failed";

export type ChapterTurnClipResult =
  | {
      status: "ready";
      wav: Buffer;
      sha256: string;
      sizeBytes: number;
      sampleRate: number;
      sampleCount: number;
      durationMs: number;
    }
  | { status: "failed"; code: FailureCode };

class ClipFailure extends Error {
  constructor(readonly code: FailureCode) {
    super(code);
  }
}

function fail(code: FailureCode): never {
  throw new ClipFailure(code);
}

function sameTrack(a: TurnTrack, b: TurnTrack): boolean {
  return (
    a.environment === b.environment &&
    a.callId === b.callId &&
    a.chapterId === b.chapterId &&
    a.recordingId === b.recordingId &&
    a.segmentId === b.segmentId &&
    a.speaker === b.speaker &&
    a.participantSid === b.participantSid &&
    a.trackSid === b.trackSid
  );
}

function isCount(value: number, minimum: number, maximum = Number.MAX_SAFE_INTEGER): boolean {
  return Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

function validateBinding(
  seal: SealedChapterTurn,
  segment: ChapterTurnClipInput["segment"],
  runtime: string | undefined,
) {
  const { track, evidence, clock } = segment;
  if (
    (runtime !== "development" && runtime !== "test") ||
    (seal.track.environment !== "development" && seal.track.environment !== "test")
  ) {
    fail("environment_unavailable");
  }
  if (
    seal.status !== "submitted" ||
    !isCount(seal.authorityRevision, 1) ||
    !isCount(seal.sealedBatonVersion, 1) ||
    ![
      seal.turnId,
      track.callId,
      track.chapterId,
      track.recordingId,
      track.segmentId,
      track.participantSid,
      track.trackSid,
    ].every((id) => typeof id === "string" && OPAQUE_ID.test(id))
  ) {
    fail("invalid_input");
  }
  if (
    !sameTrack(seal.track, track) ||
    (track.speaker !== "remote" && track.speaker !== "child") ||
    track.source !== "microphone"
  ) {
    fail("track_mismatch");
  }
  if (
    evidence.schemaVersion !== 1 ||
    evidence.status !== "verified" ||
    evidence.kind !== "audio" ||
    evidence.streamCount !== 1 ||
    evidence.decoded !== true ||
    evidence.scratchRemoved !== true ||
    typeof evidence.sha256 !== "string" ||
    !SHA256.test(evidence.sha256) ||
    !isCount(evidence.sizeBytes, WAV_HEADER_BYTES + 2, CHAPTER_SEGMENT_MAX_BYTES)
  ) {
    fail("unverified_segment");
  }
  if (evidence.codec !== "pcm_s16le" || evidence.container !== "wav") {
    fail("unsupported_audio");
  }
  if (
    clock.status !== "exact_contiguous" ||
    clock.sha256 !== evidence.sha256 ||
    !isCount(clock.firstSampleAtMs, 1) ||
    !isCount(clock.sampleRate, 8_000, 48_000) ||
    !isCount(clock.sampleCount, 1, (evidence.sizeBytes - WAV_HEADER_BYTES) / 2) ||
    evidence.sizeBytes !== WAV_HEADER_BYTES + 2 * clock.sampleCount ||
    evidence.timebase !== `1/${clock.sampleRate}` ||
    evidence.durationMs !== Math.round((clock.sampleCount * 1000) / clock.sampleRate) ||
    !isCount(seal.startMs, clock.firstSampleAtMs) ||
    !isCount(seal.endMs, seal.startMs + 1) ||
    seal.endMs - seal.startMs > MAX_TURN_MS
  ) {
    fail("invalid_timing");
  }

  const startMs = seal.startMs - clock.firstSampleAtMs;
  const endMs = seal.endMs - clock.firstSampleAtMs;
  // Confirm coverage before rounding inward to include only whole samples.
  if (endMs * clock.sampleRate > clock.sampleCount * 1000) fail("invalid_timing");
  const start = Math.ceil((startMs * clock.sampleRate) / 1000);
  const end = Math.floor((endMs * clock.sampleRate) / 1000);
  if (end <= start) fail("invalid_timing");
  return { start, end, sampleRate: clock.sampleRate, segmentSampleCount: clock.sampleCount };
}

async function checkAuthority(
  authorize: ChapterTurnClipInput["authorize"],
  seal: SealedChapterTurn,
  segmentSha256: string,
  signal: AbortSignal,
): Promise<void> {
  const approval = await abortable(() => authorize(signal), signal);
  if (
    !approval ||
    approval.segmentSha256 !== segmentSha256 ||
    approval.currentAuthorityRevision !== seal.authorityRevision ||
    approval.seal.authorityRevision !== seal.authorityRevision ||
    approval.seal.status !== "submitted" ||
    approval.seal.turnId !== seal.turnId ||
    approval.seal.sealedBatonVersion !== seal.sealedBatonVersion ||
    approval.seal.startMs !== seal.startMs ||
    approval.seal.endMs !== seal.endMs ||
    !sameTrack(approval.seal.track, seal.track)
  ) {
    fail("authority_denied");
  }
}

/** Isolate one synthetic, server-approved interval. Returns in-memory bytes after scratch cleanup. */
export async function extractChapterTurnClip(
  input: ChapterTurnClipInput,
): Promise<ChapterTurnClipResult> {
  let code: FailureCode = "invalid_input";
  let scratch: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new AbortController();
  let signal = deadline.signal;

  try {
    const { authorize, readSource, scratchRoot, timeoutMs = DEFAULT_TIMEOUT_MS } = input;
    if (input.signal) signal = AbortSignal.any([deadline.signal, input.signal]);
    if (!isCount(timeoutMs, 1, MAX_TIMEOUT_MS) || !isAbsolute(scratchRoot)) fail("invalid_input");
    const seal = { ...input.seal, track: { ...input.seal.track } };
    const { start, end, sampleRate, segmentSampleCount } = validateBinding(
      seal,
      input.segment,
      process.env.NODE_ENV,
    );
    const { sizeBytes: sourceSize, sha256: sourceSha } = input.segment.evidence;
    timer = setTimeout(() => deadline.abort(), timeoutMs);

    code = "authority_denied";
    await checkAuthority(authorize, seal, sourceSha, signal);

    let wav: Buffer;
    const sampleCount = end - start;
    const sizeBytes = WAV_HEADER_BYTES + 2 * sampleCount;
    try {
      code = "scratch_unavailable";
      scratch = await mkdtemp(join(scratchRoot, "chapter-turn-clip-"));
      const source = join(scratch, "source.wav");
      const output = join(scratch, "clip.wav");
      const decodedHash = join(scratch, "decoded.sha256");

      code = "source_unreadable";
      await stageSource(readSource, source, sourceSize, sourceSha, signal);
      const expectedPcmSha = await readExpectedPcm(
        source,
        sampleRate,
        segmentSampleCount,
        start,
        sampleCount,
      );
      const ffmpeg = process.env.FFMPEG_PATH ?? "ffmpeg";
      code = "clip_failed";
      await runFfmpeg(
        ffmpeg,
        source,
        [
          "-af",
          `atrim=start_sample=${start}:end_sample=${end},asetpts=N/SR/TB`,
          "-c:a",
          "pcm_s16le",
          "-map_metadata",
          "-1",
          "-map_chapters",
          "-1",
          "-fflags",
          "+bitexact",
          "-f",
          "wav",
          output,
        ],
        signal,
      );

      code = "invalid_clip";
      if ((await stat(output)).size !== sizeBytes) fail("invalid_clip");
      wav = await readFile(output, { signal });
      if (wav.length !== sizeBytes || !validWavHeader(wav, sampleRate, sampleCount)) {
        fail("invalid_clip");
      }
      await runFfmpeg(
        ffmpeg,
        output,
        ["-c:a", "pcm_s16le", "-f", "hash", "-hash", "sha256", decodedHash],
        signal,
      );
      const expectedHash = `SHA256=${expectedPcmSha}\n`;
      if (
        (await stat(decodedHash)).size !== expectedHash.length ||
        (await readFile(decodedHash, { encoding: "ascii", signal })) !== expectedHash
      ) {
        fail("invalid_clip");
      }
    } finally {
      if (scratch !== undefined) {
        try {
          await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
        } catch {
          fail("cleanup_failed");
        }
      }
    }

    code = "authority_denied";
    await checkAuthority(authorize, seal, sourceSha, signal);
    signal.throwIfAborted();
    return {
      status: "ready",
      wav,
      sha256: digest(wav),
      sizeBytes,
      sampleRate,
      sampleCount,
      durationMs: (sampleCount * 1000) / sampleRate,
    };
  } catch (error) {
    if (error instanceof ClipFailure && error.code === "cleanup_failed") {
      return { status: "failed", code: "cleanup_failed" };
    }
    if (deadline.signal.aborted) return { status: "failed", code: "timeout" };
    if (signal.aborted) return { status: "failed", code: "cancelled" };
    return { status: "failed", code: error instanceof ClipFailure ? error.code : code };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function stageSource(
  readSource: ChapterTurnClipInput["readSource"],
  path: string,
  expectedBytes: number,
  expectedSha: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const hash = createHash("sha256");
  const handle = await open(path, "wx", 0o600);
  let iterator: AsyncIterator<Uint8Array> | undefined;
  let size = 0;
  try {
    signal.throwIfAborted();
    const source = readSource(signal)[Symbol.asyncIterator]();
    iterator = source;
    for (;;) {
      const next = await abortable(() => source.next(), signal);
      if (next.done) break;
      if (!(next.value instanceof Uint8Array) || next.value.byteLength === 0) {
        fail("source_unreadable");
      }
      if (next.value.byteLength > expectedBytes - size) fail("size_mismatch");
      const bytes = Buffer.from(next.value);
      size += bytes.length;
      hash.update(bytes);
      await handle.writeFile(bytes);
    }
    if (size !== expectedBytes) fail("size_mismatch");
    if (hash.digest("hex") !== expectedSha) fail("checksum_mismatch");
  } finally {
    try {
      // A stalled producer may queue return behind next. Cleanup remains independent.
      void Promise.resolve(iterator?.return?.()).catch(() => undefined);
    } catch {
      // Source errors are redacted.
    }
    await handle.close();
  }
}

function abortable<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return operation();
      })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

// Accept the exact RIFF layout needed for a byte-for-sample proof, including one data chunk.
function validWavHeader(wav: Buffer, sampleRate: number, sampleCount: number): boolean {
  return (
    wav.length >= WAV_HEADER_BYTES &&
    wav.toString("latin1", 0, 4) === "RIFF" &&
    wav.readUInt32LE(4) === 36 + 2 * sampleCount &&
    wav.toString("latin1", 8, 16) === "WAVEfmt " &&
    wav.readUInt32LE(16) === 16 &&
    wav.readUInt16LE(20) === 1 &&
    wav.readUInt16LE(22) === 1 &&
    wav.readUInt32LE(24) === sampleRate &&
    wav.readUInt32LE(28) === 2 * sampleRate &&
    wav.readUInt16LE(32) === 2 &&
    wav.readUInt16LE(34) === 16 &&
    wav.toString("latin1", 36, 40) === "data" &&
    wav.readUInt32LE(40) === 2 * sampleCount
  );
}

async function readExpectedPcm(
  path: string,
  rate: number,
  segmentSamples: number,
  start: number,
  sampleCount: number,
): Promise<string> {
  const handle = await open(path, "r");
  try {
    const header = Buffer.alloc(WAV_HEADER_BYTES);
    const received = await handle.read(header, 0, header.length, 0);
    if (received.bytesRead !== header.length || !validWavHeader(header, rate, segmentSamples)) {
      fail("unsupported_audio");
    }
    const pcm = Buffer.alloc(2 * sampleCount);
    const interval = await handle.read(pcm, 0, pcm.length, WAV_HEADER_BYTES + 2 * start);
    if (interval.bytesRead !== pcm.length) fail("source_unreadable");
    return digest(pcm);
  } finally {
    await handle.close();
  }
}

async function runFfmpeg(
  executable: string,
  input: string,
  outputArgs: string[],
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const args = [
    "-nostdin",
    "-hide_banner",
    "-v",
    "error",
    "-xerror",
    "-n",
    "-protocol_whitelist",
    "file",
    "-threads",
    "1",
    "-filter_threads",
    "1",
    "-f",
    "wav",
    "-i",
    input,
    "-map",
    "0:a:0",
    ...outputArgs,
  ];
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, args, { shell: false, windowsHide: true, stdio: "ignore" });
    const abort = () => child.kill("SIGKILL");
    let spawnFailed = false;
    signal.addEventListener("abort", abort, { once: true });
    child.once("error", () => {
      spawnFailed = true;
    });
    child.once("close", (exitCode) => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) reject(signal.reason);
      else if (spawnFailed) reject(new ClipFailure("tool_unavailable"));
      else if (exitCode !== 0) reject(new ClipFailure("clip_failed"));
      else resolve();
    });
  });
}
