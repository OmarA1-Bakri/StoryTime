import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";

import { verifyChapterSegment } from "../../jobs/chapterSegment";
import {
  extractChapterTurnClip,
  type ChapterTurnClipResult,
  type SealedChapterTurn,
} from "../../jobs/chapterTurnClip";

const MAX_CAPTURE_MS = 60_000;
const SOURCE_LIFETIME_MS = 90_000;
const HEADER_BYTES = 44;
const CHUNK_BYTES = 64 * 1024;
const ID = /^[a-zA-Z0-9_-]{1,128}$/;

type Track = SealedChapterTurn["track"];
type ReadInput = {
  seal: SealedChapterTurn;
  authorize: (signal: AbortSignal) => Promise<SealedChapterTurn | null>;
  signal: AbortSignal;
};

export type SubmittedTurnSourceResult =
  | (Extract<ChapterTurnClipResult, { status: "ready" }> & { dispose(): void })
  | Extract<ChapterTurnClipResult, { status: "failed" }>
  | { status: "failed"; code: "source_unavailable" | "source_verification_failed" };

export type SubmittedTurnSource = {
  read(input: ReadInput): Promise<SubmittedTurnSourceResult>;
};

type ProducerOptions = {
  track: Track;
  /** Independent producer sample-zero observation on the recording-relative timeline. */
  clock: { firstSampleAtMs: number; sampleRate: number };
  scratchRoot: string;
  signal: AbortSignal;
};

function allowedEnvironment(environment: string | undefined) {
  return environment === "development" || environment === "test";
}

function sameTrack(left: Track, right: Track) {
  return (
    left.environment === right.environment &&
    left.callId === right.callId &&
    left.chapterId === right.chapterId &&
    left.recordingId === right.recordingId &&
    left.segmentId === right.segmentId &&
    left.speaker === right.speaker &&
    left.participantSid === right.participantSid &&
    left.trackSid === right.trackSid
  );
}

function sameSeal(expected: SealedChapterTurn, current: SealedChapterTurn | null) {
  return (
    current?.status === expected.status &&
    current.turnId === expected.turnId &&
    current.sealedBatonVersion === expected.sealedBatonVersion &&
    current.authorityRevision === expected.authorityRevision &&
    current.startMs === expected.startMs &&
    current.endMs === expected.endMs &&
    sameTrack(current.track, expected.track)
  );
}

function integerIn(value: number, minimum: number, maximum: number) {
  return Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

function writeWavHeader(wav: Buffer, sampleRate: number) {
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(wav.length - HEADER_BYTES, 40);
}

async function* chunks(wav: Buffer, signal: AbortSignal) {
  for (let offset = 0; offset < wav.length; offset += CHUNK_BYTES) {
    signal.throwIfAborted();
    yield wav.subarray(offset, offset + CHUNK_BYTES);
  }
}

async function authorizeCurrent(
  authorize: ReadInput["authorize"],
  seal: SealedChapterTurn,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const current = await new Promise<SealedChapterTurn | null>((resolve, reject) => {
      signal.throwIfAborted();
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      void Promise.resolve()
        .then(() => {
          signal.throwIfAborted();
          return authorize(signal);
        })
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", abort));
    });
    return !signal.aborted && sameSeal(seal, current);
  } catch {
    return false;
  }
}

/** One explicitly started, synthetic chapter microphone capture. Accepts frame counters only. */
export function createSyntheticSubmittedTurnSource(options: ProducerOptions) {
  const { clock, scratchRoot, signal: lifecycle } = options;
  const { firstSampleAtMs, sampleRate } = clock;
  const track = { ...options.track };
  const runtime = process.env.NODE_ENV;
  if (!allowedEnvironment(runtime) || !allowedEnvironment(track.environment)) {
    throw new Error("environment_unavailable");
  }
  if (
    runtime !== track.environment ||
    !integerIn(firstSampleAtMs, 0, Number.MAX_SAFE_INTEGER - MAX_CAPTURE_MS - 1) ||
    !integerIn(sampleRate, 8_000, 48_000) ||
    !isAbsolute(scratchRoot) ||
    (track.speaker !== "remote" && track.speaker !== "child") ||
    ![
      track.callId,
      track.chapterId,
      track.recordingId,
      track.segmentId,
      track.participantSid,
      track.trackSid,
    ].every((value) => typeof value === "string" && ID.test(value))
  ) {
    throw new Error("invalid_input");
  }

  const maxSamples = (sampleRate * MAX_CAPTURE_MS) / 1000;
  const controller = new AbortController();
  let state: "capturing" | "reading" | "delivered" | "disposed" = "capturing";
  let sampleCount = 0;
  let capture: Buffer | undefined;
  let delivered: Buffer | undefined;
  let readSignal: AbortSignal | undefined;
  const expiry = setTimeout(dispose, SOURCE_LIFETIME_MS);
  expiry.unref();
  lifecycle.addEventListener("abort", dispose, { once: true });
  if (lifecycle.aborted) dispose();

  function releaseCapture() {
    capture?.fill(0);
    capture = undefined;
  }

  function dispose() {
    if (state === "disposed") return;
    state = "disposed";
    controller.abort();
    releaseCapture();
    delivered?.fill(0);
    delivered = undefined;
    clearTimeout(expiry);
    lifecycle.removeEventListener("abort", dispose);
    readSignal?.removeEventListener("abort", dispose);
    readSignal = undefined;
  }

  function append(frame: { startSample: number; sampleCount: number }): boolean {
    if (state !== "capturing") return false;
    if (
      process.env.NODE_ENV !== runtime ||
      frame.startSample !== sampleCount ||
      !integerIn(frame.sampleCount, 1, maxSamples - sampleCount)
    ) {
      dispose();
      return false;
    }
    capture ??= Buffer.alloc(HEADER_BYTES + 2 * maxSamples);
    const end = sampleCount + frame.sampleCount;
    for (; sampleCount < end; sampleCount += 1) {
      capture.writeInt16LE((sampleCount % 2048) - 1024, HEADER_BYTES + 2 * sampleCount);
    }
    return true;
  }

  async function read(input: ReadInput): Promise<SubmittedTurnSourceResult> {
    if (state !== "capturing") return { status: "failed", code: "source_unavailable" };
    if (process.env.NODE_ENV !== runtime) {
      dispose();
      return { status: "failed", code: "environment_unavailable" };
    }

    const seal = { ...input.seal, track: { ...input.seal.track } };
    if (!sameTrack(track, seal.track)) return { status: "failed", code: "track_mismatch" };
    state = "reading";
    readSignal = input.signal;
    readSignal.addEventListener("abort", dispose, { once: true });
    if (readSignal.aborted) dispose();

    const { signal } = controller;
    let keepResult = false;
    try {
      if (signal.aborted) return { status: "failed", code: "cancelled" };
      if (
        seal.status !== "submitted" ||
        typeof seal.turnId !== "string" ||
        !ID.test(seal.turnId) ||
        !integerIn(seal.sealedBatonVersion, 1, Number.MAX_SAFE_INTEGER) ||
        !integerIn(seal.authorityRevision, 1, Number.MAX_SAFE_INTEGER)
      ) {
        return { status: "failed", code: "invalid_input" };
      }
      if (
        !capture ||
        !integerIn(seal.startMs, firstSampleAtMs, firstSampleAtMs + MAX_CAPTURE_MS) ||
        !integerIn(seal.endMs, seal.startMs + 1, firstSampleAtMs + MAX_CAPTURE_MS) ||
        (seal.endMs - firstSampleAtMs) * sampleRate > sampleCount * 1000
      ) {
        return { status: "failed", code: "invalid_timing" };
      }

      const wav = capture.subarray(0, HEADER_BYTES + 2 * sampleCount);
      if (!(await authorizeCurrent(input.authorize, seal, signal))) {
        return { status: "failed", code: signal.aborted ? "cancelled" : "authority_denied" };
      }

      writeWavHeader(wav, sampleRate);
      const sha256 = createHash("sha256").update(wav).digest("hex");
      const evidence = await verifyChapterSegment({
        source: chunks(wav, signal),
        expectation: {
          kind: "audio",
          codec: "pcm_s16le",
          container: "wav",
          timebase: `1/${sampleRate}`,
          durationMs: Math.round((sampleCount * 1000) / sampleRate),
          durationToleranceMs: 0,
        },
        maxBytes: wav.length,
        expectedSha256: sha256,
        scratchRoot,
        signal,
      });
      if (evidence.status === "failed") {
        if (evidence.cleanup === "failed") return { status: "failed", code: "cleanup_failed" };
        return {
          status: "failed",
          code: signal.aborted ? "cancelled" : "source_verification_failed",
        };
      }

      // The clip helper takes a positive origin. Translate both sides equally so zero remains exact.
      const clipSeal = { ...seal, startMs: seal.startMs + 1, endMs: seal.endMs + 1 };
      const clip = await extractChapterTurnClip({
        seal: clipSeal,
        segment: {
          track: { ...track, source: "microphone" },
          evidence,
          clock: {
            status: "exact_contiguous",
            sha256,
            firstSampleAtMs: firstSampleAtMs + 1,
            sampleRate,
            sampleCount,
          },
        },
        authorize: async (checkSignal) =>
          (await authorizeCurrent(input.authorize, seal, checkSignal))
            ? {
                seal: clipSeal,
                currentAuthorityRevision: seal.authorityRevision,
                segmentSha256: sha256,
              }
            : null,
        readSource: (checkSignal) => chunks(wav, checkSignal),
        scratchRoot,
        signal,
      });
      if (clip.status === "failed") return clip;
      delivered = clip.wav;
      if (signal.aborted) {
        delivered.fill(0);
        delivered = undefined;
        return { status: "failed", code: "cancelled" };
      }
      state = "delivered";
      keepResult = true;
      return { ...clip, dispose };
    } finally {
      releaseCapture();
      if (!keepResult) dispose();
    }
  }

  return { append, read, dispose };
}
