import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SealedChapterTurn } from "../../jobs/chapterTurnClip";
import { createSyntheticSubmittedTurnSource } from "./SubmittedTurnSource";

const firstSampleAtMs = 0;
const sampleRate = 44_100;
// These cases launch real FFmpeg and ffprobe under shared workspace load.
const mediaTestTimeoutMs = 30_000;
const track: SealedChapterTurn["track"] = {
  environment: "test",
  callId: "call",
  chapterId: "chapter",
  recordingId: "recording",
  segmentId: "segment",
  speaker: "child",
  participantSid: "PA_child",
  trackSid: "TR_child",
};
const seal: SealedChapterTurn = {
  status: "submitted",
  turnId: "turn",
  sealedBatonVersion: 7,
  authorityRevision: 9,
  track,
  startMs: firstSampleAtMs + 1,
  endMs: firstSampleAtMs + 13,
};

let scratchRoot: string;
let lifecycle: AbortController;

beforeEach(async () => {
  lifecycle = new AbortController();
  scratchRoot = await mkdtemp(join(tmpdir(), "storytime-submitted-turn-"));
});

afterEach(async () => {
  lifecycle.abort();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  try {
    expect(await readdir(scratchRoot)).toEqual([]);
  } finally {
    await rm(scratchRoot, { recursive: true, force: true });
  }
});

function producer(binding = track, clock = { firstSampleAtMs, sampleRate }) {
  return createSyntheticSubmittedTurnSource({
    track: binding,
    clock,
    scratchRoot,
    signal: lifecycle.signal,
  });
}

function captured() {
  const source = producer();
  expect(source.append({ startSample: 0, sampleCount: 300 })).toBe(true);
  expect(source.append({ startSample: 300, sampleCount: 582 })).toBe(true);
  return source;
}

function request() {
  return { seal, authorize: vi.fn(async () => seal), signal: new AbortController().signal };
}

describe("synthetic submitted-turn source", () => {
  it(
    "returns only whole samples in the authorized interval and disposes the clip on completion",
    async () => {
      const source = captured();
      const input = request();
      const result = await source.read(input);
      expect(result.status).toBe("ready");
      if (result.status !== "ready") return;

      // At 44.1 kHz, the interval [1 ms, 13 ms) includes samples [45, 573).
      const expected = Buffer.alloc((573 - 45) * 2);
      for (let index = 45; index < 573; index += 1) {
        expected.writeInt16LE((index % 2048) - 1024, (index - 45) * 2);
      }
      expect(result.wav.subarray(44)).toEqual(expected);
      expect(result.sampleCount).toBe(528);
      expect(result.sampleRate).toBe(sampleRate);
      expect(result.sizeBytes).toBe(1100);
      expect(result.sha256).toBe(createHash("sha256").update(result.wav).digest("hex"));
      expect(input.authorize).toHaveBeenCalledTimes(3);
      expect(await readdir(scratchRoot)).toEqual([]);
      expect(source.append({ startSample: 882, sampleCount: 1 })).toBe(false);
      expect(await source.read(input)).toEqual({ status: "failed", code: "source_unavailable" });

      result.dispose();
      result.dispose();
      expect(result.wav.equals(Buffer.alloc(result.sizeBytes))).toBe(true);
    },
    mediaTestTimeoutMs,
  );

  it.each([299, 301])(
    "invalidates the producer after a gap or overlap at sample %i",
    async (startSample) => {
      const source = producer();
      expect(source.append({ startSample: 0, sampleCount: 300 })).toBe(true);
      expect(source.append({ startSample, sampleCount: 582 })).toBe(false);
      expect(source.append({ startSample: 300, sampleCount: 582 })).toBe(false);
      const input = request();
      expect(await source.read(input)).toEqual({ status: "failed", code: "source_unavailable" });
      expect(input.authorize).not.toHaveBeenCalled();
    },
  );

  it.each(["recordingId", "segmentId", "participantSid", "trackSid"] as const)(
    "rejects an alternate %s before calling authority",
    async (key) => {
      const source = captured();
      const input = request();
      expect(
        await source.read({ ...input, seal: { ...seal, track: { ...track, [key]: "other" } } }),
      ).toEqual({ status: "failed", code: "track_mismatch" });
      expect(input.authorize).not.toHaveBeenCalled();
    },
  );

  it("rejects lobby role, invalid clock, and production runtime before capture", () => {
    expect(() => producer({ ...track, speaker: "lobby" as "child" })).toThrow("invalid_input");
    expect(() => producer(track, { firstSampleAtMs: -1, sampleRate })).toThrow("invalid_input");
    vi.stubEnv("NODE_ENV", "production");
    expect(() => producer()).toThrow("environment_unavailable");
  });

  it("requires actual captured coverage of both interval endpoints", async () => {
    const source = captured();
    const input = request();
    expect(await source.read({ ...input, seal: { ...seal, endMs: firstSampleAtMs + 21 } })).toEqual(
      { status: "failed", code: "invalid_timing" },
    );
    const later = producer(track, { firstSampleAtMs: 2, sampleRate });
    expect(later.append({ startSample: 0, sampleCount: 882 })).toBe(true);
    expect(await later.read(input)).toEqual({ status: "failed", code: "invalid_timing" });
    expect(input.authorize).not.toHaveBeenCalled();
  });

  it("rejects stale authority before staging and redacts authorization errors", async () => {
    const input = request();
    input.authorize.mockResolvedValue({ ...seal, authorityRevision: seal.authorityRevision + 1 });
    expect(await captured().read(input)).toEqual({ status: "failed", code: "authority_denied" });
    expect(input.authorize).toHaveBeenCalledTimes(1);
    input.authorize.mockRejectedValue(new Error("private error detail"));
    expect(await captured().read(input)).toEqual({ status: "failed", code: "authority_denied" });
  });

  it(
    "discards verified audio if authority is revoked during clipping",
    async () => {
      const authorize = vi.fn<() => Promise<SealedChapterTurn | null>>();
      authorize.mockResolvedValueOnce(seal).mockResolvedValueOnce(seal).mockResolvedValueOnce(null);
      expect(await captured().read({ ...request(), authorize })).toEqual({
        status: "failed",
        code: "authority_denied",
      });
      expect(authorize).toHaveBeenCalledTimes(3);
    },
    mediaTestTimeoutMs,
  );

  it("cancels a stalled authority request and disallows concurrent reads", async () => {
    const source = captured();
    const abort = new AbortController();
    let entered!: () => void;
    const authorizationEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const reading = source.read({
      ...request(),
      signal: abort.signal,
      authorize: () => {
        entered();
        return new Promise(() => {});
      },
    });
    await authorizationEntered;
    expect(await source.read(request())).toEqual({ status: "failed", code: "source_unavailable" });
    abort.abort();
    expect(await reading).toEqual({ status: "failed", code: "cancelled" });
    expect(source.append({ startSample: 882, sampleCount: 1 })).toBe(false);
  });

  it(
    "wipes a delivered clip immediately when the read is cancelled",
    async () => {
      const abort = new AbortController();
      const result = await captured().read({ ...request(), signal: abort.signal });
      expect(result.status).toBe("ready");
      if (result.status !== "ready") return;
      abort.abort();
      expect(result.wav.equals(Buffer.alloc(result.sizeBytes))).toBe(true);
    },
    mediaTestTimeoutMs,
  );

  it("bounds capture size and expires abandoned producers without a new read", async () => {
    vi.useFakeTimers();
    const tooLarge = producer();
    expect(tooLarge.append({ startSample: 0, sampleCount: 60 * sampleRate + 1 })).toBe(false);
    const idle = captured();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(idle.append({ startSample: 882, sampleCount: 1 })).toBe(false);
    expect(await idle.read(request())).toEqual({ status: "failed", code: "source_unavailable" });
  });
});
