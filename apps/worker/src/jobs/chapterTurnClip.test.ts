import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { verifyChapterSegment, type VerifiedChapterSegmentEvidence } from "./chapterSegment";
import {
  extractChapterTurnClip,
  type ChapterTurnClipInput,
  type SealedChapterTurn,
} from "./chapterTurnClip";

const SAMPLE_ZERO_MS = 1_796_000_000_000;
const TRACK: SealedChapterTurn["track"] = {
  environment: "test",
  callId: "call",
  chapterId: "chapter",
  recordingId: "recording",
  segmentId: "segment",
  speaker: "remote",
  participantSid: "PA_remote",
  trackSid: "TR_remote",
};

let scratchRoot: string;

beforeEach(async () => {
  scratchRoot = await mkdtemp(join(tmpdir(), "storytime-turn-clip-test-"));
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  try {
    expect(await readdir(scratchRoot)).toEqual([]);
  } finally {
    await rm(scratchRoot, { recursive: true, force: true });
  }
});

function sha(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function syntheticWav(rate: number, samples: number, sampleAt: (index: number) => number): Buffer {
  const wav = Buffer.alloc(44 + 2 * samples);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let index = 0; index < samples; index += 1) {
    wav.writeInt16LE(sampleAt(index), 44 + 2 * index);
  }
  return wav;
}

async function* chunks(wav: Buffer) {
  // Split the RIFF header and one PCM sample across chunk boundaries.
  yield wav.subarray(0, 45);
  yield wav.subarray(45);
}

function fixture(wav = syntheticWav(8000, 800, () => 123)): ChapterTurnClipInput {
  const sampleRate = wav.readUInt32LE(24);
  const sampleCount = (wav.length - 44) / 2;
  const durationMs = Math.round((sampleCount * 1000) / sampleRate);
  const segmentSha256 = sha(wav);
  const seal: SealedChapterTurn = {
    status: "submitted",
    track: TRACK,
    turnId: "turn",
    sealedBatonVersion: 7,
    authorityRevision: 9,
    startMs: SAMPLE_ZERO_MS + 1,
    endMs: SAMPLE_ZERO_MS + 53,
  };
  return {
    seal,
    segment: {
      track: { ...TRACK, source: "microphone" },
      evidence: {
        schemaVersion: 1,
        status: "verified",
        kind: "audio",
        streamCount: 1,
        codec: "pcm_s16le",
        container: "wav",
        timebase: `1/${sampleRate}`,
        durationMs,
        expectedDurationMs: durationMs,
        durationToleranceMs: 0,
        sizeBytes: wav.length,
        sha256: segmentSha256,
        decoded: true,
        scratchRemoved: true,
      },
      clock: {
        status: "exact_contiguous",
        firstSampleAtMs: SAMPLE_ZERO_MS,
        sampleRate,
        sampleCount,
        sha256: segmentSha256,
      },
    },
    authorize: async () => ({
      seal,
      currentAuthorityRevision: seal.authorityRevision,
      segmentSha256,
    }),
    readSource: () => chunks(wav),
    scratchRoot,
  };
}

async function verifySource(
  wav: Buffer,
  input: ChapterTurnClipInput,
): Promise<VerifiedChapterSegmentEvidence> {
  const { evidence } = input.segment;
  const result = await verifyChapterSegment({
    source: chunks(wav),
    expectation: {
      kind: "audio",
      codec: evidence.codec,
      container: evidence.container,
      timebase: evidence.timebase,
      durationMs: evidence.durationMs,
      durationToleranceMs: 0,
    },
    expectedSha256: evidence.sha256,
    maxBytes: evidence.sizeBytes,
    scratchRoot,
  });
  if (result.status !== "verified")
    throw new Error(`Synthetic fixture verification failed: ${result.code}`);
  return result;
}

describe("extractChapterTurnClip", () => {
  it("uses real FFmpeg to retain exactly the sealed samples and exclude both sentinels and another speaker", async () => {
    const sampleRate = 44_100;
    // Inward whole-sample bounds for [1ms, 53ms) on a 44.1 kHz source.
    const start = 45;
    const end = 2337;
    const wav = syntheticWav(sampleRate, 4410, (index) =>
      index < start ? 30_001 : index >= end ? -30_002 : (index % 1000) - 500,
    );
    const otherSpeaker = syntheticWav(sampleRate, 4410, () => -30_003);
    const remote = fixture(wav);
    remote.segment.evidence = await verifySource(wav, remote);
    const child = fixture(otherSpeaker);
    child.segment.evidence = await verifySource(otherSpeaker, child);
    child.segment.track = {
      ...child.segment.track,
      speaker: "child",
      participantSid: "PA_child",
      trackSid: "TR_child",
      segmentId: "childSegment",
    };

    const clip = await extractChapterTurnClip(remote);
    expect(clip).toMatchObject({
      status: "ready",
      sampleCount: end - start,
      sampleRate,
      sizeBytes: 44 + 2 * (end - start),
      durationMs: ((end - start) * 1000) / sampleRate,
    });
    if (clip.status !== "ready") throw new Error(clip.code);
    expect(clip.sha256).toBe(sha(clip.wav));
    expect(clip.wav.subarray(44)).toEqual(wav.subarray(44 + 2 * start, 44 + 2 * end));

    const readSource = vi.fn(child.readSource);
    await expect(
      extractChapterTurnClip({ ...remote, segment: child.segment, readSource }),
    ).resolves.toEqual({
      status: "failed",
      code: "track_mismatch",
    });
    expect(readSource).not.toHaveBeenCalled();
    await expect(extractChapterTurnClip({ ...remote, readSource })).resolves.toEqual({
      status: "failed",
      code: "checksum_mismatch",
    });
    readSource.mockClear();
    await expect(
      extractChapterTurnClip({
        ...remote,
        segment: { ...child.segment, track: remote.segment.track },
        readSource,
      }),
    ).resolves.toEqual({ status: "failed", code: "authority_denied" });
    expect(readSource).not.toHaveBeenCalled();
  }, 30_000);

  it.each([
    ["another participant", { participantSid: "PA_rejoined" }],
    ["another track", { trackSid: "TR_republished" }],
    ["another segment", { segmentId: "switchedSegment" }],
    ["another recording", { recordingId: "switchedRecording" }],
    ["another chapter", { chapterId: "switchedChapter" }],
    ["another call", { callId: "switchedCall" }],
    ["another environment", { environment: "development" as const }],
  ])("denies %s before authorization or source access", async (_label, change) => {
    const input = fixture();
    const authorize = vi.fn(input.authorize);
    const readSource = vi.fn(input.readSource);
    await expect(
      extractChapterTurnClip({
        ...input,
        segment: { ...input.segment, track: { ...input.segment.track, ...change } },
        authorize,
        readSource,
      }),
    ).resolves.toEqual({ status: "failed", code: "track_mismatch" });
    expect(authorize).not.toHaveBeenCalled();
    expect(readSource).not.toHaveBeenCalled();
  });

  it.each<[string, { currentAuthorityRevision?: number; seal?: Partial<SealedChapterTurn> }]>([
    ["stale authority", { currentAuthorityRevision: 10 }],
    ["replaced baton", { seal: { sealedBatonVersion: 8 } }],
    ["altered bounds", { seal: { endMs: SAMPLE_ZERO_MS + 54 } }],
  ])("rejects %s before opening the source", async (_label, change) => {
    const input = fixture();
    const readSource = vi.fn(input.readSource);
    await expect(
      extractChapterTurnClip({
        ...input,
        authorize: async () => ({
          seal: { ...input.seal, ...change.seal },
          currentAuthorityRevision: change.currentAuthorityRevision ?? input.seal.authorityRevision,
          segmentSha256: input.segment.evidence.sha256,
        }),
        readSource,
      }),
    ).resolves.toEqual({ status: "failed", code: "authority_denied" });
    expect(readSource).not.toHaveBeenCalled();
  });

  it("checks authority again after cleanup and withholds a clip revoked during work", async () => {
    const input = fixture();
    let scratchAtRecheck: string[] | undefined;
    const authorize = vi
      .fn(input.authorize)
      .mockImplementationOnce(input.authorize)
      .mockImplementationOnce(async () => {
        scratchAtRecheck = await readdir(scratchRoot);
        return null;
      });
    await expect(extractChapterTurnClip({ ...input, authorize })).resolves.toEqual({
      status: "failed",
      code: "authority_denied",
    });
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(scratchAtRecheck).toEqual([]);
    await expect(extractChapterTurnClip(input)).resolves.toMatchObject({ status: "ready" });
  }, 30_000);

  it.each([
    ["fractional time", 0.1, 53],
    ["empty interval", 53, 53],
    ["before sample zero", -1, 53],
    ["beyond verified segment", 1, 101],
  ])("rejects %s", async (_label, start, end) => {
    const input = fixture();
    input.seal.startMs = SAMPLE_ZERO_MS + start;
    input.seal.endMs = SAMPLE_ZERO_MS + end;
    await expect(extractChapterTurnClip(input)).resolves.toEqual({
      status: "failed",
      code: "invalid_timing",
    });
  });

  it("accepts exactly 60 seconds and rejects an otherwise covered longer interval", async () => {
    const input = fixture(syntheticWav(8000, 480_016, () => 45));
    input.seal.endMs = input.seal.startMs + 60_000;
    await expect(extractChapterTurnClip(input)).resolves.toMatchObject({
      status: "ready",
      durationMs: 60_000,
      sizeBytes: 960_044,
    });
    input.seal.endMs += 1;
    await expect(extractChapterTurnClip(input)).resolves.toEqual({
      status: "failed",
      code: "invalid_timing",
    });
  }, 30_000);

  it.each([
    ["unproven or discontinuous clock", { status: "discontinuous" }],
    ["clock from different media", { sha256: "a".repeat(64) }],
    ["inconsistent sample count", { sampleCount: 799 }],
    ["inconsistent sample rate", { sampleRate: 8001 }],
  ])("rejects %s", async (_label, change) => {
    const input = fixture();
    const clock = { ...input.segment.clock, ...change } as ChapterTurnClipInput["segment"]["clock"];
    await expect(
      extractChapterTurnClip({
        ...input,
        segment: { ...input.segment, clock },
      }),
    ).resolves.toEqual({ status: "failed", code: "invalid_timing" });
  });

  it("requires verified single decoded audio evidence", async () => {
    const input = fixture();
    const evidence = {
      ...input.segment.evidence,
      streamCount: 2,
    } as unknown as VerifiedChapterSegmentEvidence;
    await expect(
      extractChapterTurnClip({ ...input, segment: { ...input.segment, evidence } }),
    ).resolves.toEqual({ status: "failed", code: "unverified_segment" });
  });

  it("rejects stereo or noncanonical bytes even if their declared length and digest match", async () => {
    const wav = syntheticWav(8000, 800, () => 123);
    wav.writeUInt16LE(2, 22);
    await expect(extractChapterTurnClip(fixture(wav))).resolves.toEqual({
      status: "failed",
      code: "unsupported_audio",
    });
  });

  it.each([-1, 1])("rejects a source length mismatch (%i bytes)", async (change) => {
    const input = fixture();
    const wrongSize = Buffer.alloc(input.segment.evidence.sizeBytes + change);
    await expect(
      extractChapterTurnClip({ ...input, readSource: () => chunks(wrongSize) }),
    ).resolves.toEqual({ status: "failed", code: "size_mismatch" });
  });

  it("fails closed in production even with synthetic inputs", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const input = fixture();
    const authorize = vi.fn(input.authorize);
    await expect(extractChapterTurnClip({ ...input, authorize })).resolves.toEqual({
      status: "failed",
      code: "environment_unavailable",
    });
    expect(authorize).not.toHaveBeenCalled();
  });

  it("redacts source and tool failures and supports a clean retry", async () => {
    const input = fixture();
    await expect(
      extractChapterTurnClip({
        ...input,
        readSource: () => {
          throw new Error("sensitive source error");
        },
      }),
    ).resolves.toEqual({ status: "failed", code: "source_unreadable" });
    vi.stubEnv("FFMPEG_PATH", join(scratchRoot, "missing-tool"));
    await expect(extractChapterTurnClip(input)).resolves.toEqual({
      status: "failed",
      code: "tool_unavailable",
    });
    vi.unstubAllEnvs();
    await expect(extractChapterTurnClip(input)).resolves.toMatchObject({ status: "ready" });
  }, 30_000);

  it.each(["cancelled", "timeout"])(
    "closes stalled source and scratch on %s without a sleep",
    async (reason) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const input = fixture();
      const controller = new AbortController();
      const pending = deferred<IteratorResult<Uint8Array>>();
      const entered = deferred<AbortSignal>();
      const close = vi.fn(async () => ({ done: true as const, value: undefined }));
      const result = extractChapterTurnClip({
        ...input,
        signal: controller.signal,
        timeoutMs: 50,
        readSource: (signal) => ({
          [Symbol.asyncIterator]: () => ({
            next: () => {
              entered.resolve(signal);
              return pending.promise;
            },
            return: close,
          }),
        }),
      });
      const sourceSignal = await entered.promise;
      if (reason === "timeout") await vi.advanceTimersByTimeAsync(50);
      else controller.abort(new Error("sensitive cancellation reason"));
      await expect(result).resolves.toEqual({ status: "failed", code: reason });
      expect(sourceSignal.aborted).toBe(true);
      expect(close).toHaveBeenCalledOnce();
      pending.resolve({ done: true, value: undefined });
    },
  );
});
