import { ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chapterTurnProcessingRequests,
  chapterTurnStages,
} from "../../../../packages/validators/src/chapterTurnProcessing";
import { bootWorker } from "../index";
import { createChapterTurnClient, type ChapterTurnLease } from "../providers/chapterTurnClient";
import { createSyntheticSubmittedTurnSource } from "../providers/storage/SubmittedTurnSource";
import {
  runChapterTurnBatch,
  type ChapterTurnProcessingDependencies,
} from "./chapterTurnProcessing";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

vi.mock("node:timers/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:timers/promises")>();
  return { ...actual, setTimeout: vi.fn(actual.setTimeout) };
});

const now = 1_800_000_000_000;
const transcription = {
  text: "A paper star waits on a path.",
  confidence: 1,
  language: "en",
  durationMs: 100,
  provider: "fixture",
  model: "submitted-wav-v1",
};
const storyCandidate = {
  storyBeat: "The rabbit lights the path with a paper star.",
  childSafeCaption: "A star lights the path.",
  imagePrompt: "A paper star above a cloud garden.",
  nextTurnPrompt: "Who follows the light?",
  continuitySummary: "The rabbit carries a paper star to the cloud garden.",
  safetyDisposition: "allowed",
};
const lease = {
  jobId: "job_1",
  workerId: "worker_1",
  leaseToken: "55d9f68f-84ab-46a3-a173-28d4c5393102",
  attempt: 1,
  leaseUntil: now + 10_000,
  fallbackAt: now + 12_000,
  seal: {
    status: "submitted",
    turnId: "turn_1",
    sealedBatonVersion: 2,
    authorityRevision: 1,
    track: {
      environment: "test",
      callId: "call_1",
      chapterId: "chapter_1",
      recordingId: "recording_1",
      segmentId: "segment_1",
      speaker: "child",
      participantSid: "PA_participant_1",
      trackSid: "TR_track_1",
    },
    startMs: 30,
    endMs: 130,
  },
  ageBand: "6-8",
  seed: {
    character: "character-moon-rabbit",
    setting: "setting-cloud-garden",
    problem: "problem-lost-stars",
    tone: "tone-gentle",
    visualFormat: "visual-storybook",
  },
} satisfies ChapterTurnLease;

function clip() {
  const sampleCount = 800;
  const sampleRate = 8000;
  const wav = Buffer.alloc(44 + sampleCount * 2);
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
  wav.writeUInt32LE(sampleCount * 2, 40);
  wav.fill(7, 44);
  return {
    status: "ready" as const,
    wav,
    sha256: createHash("sha256").update(wav).digest("hex"),
    sizeBytes: wav.length,
    sampleCount,
    sampleRate,
    durationMs: 100,
    dispose: vi.fn(() => wav.fill(0)),
  };
}

function harness() {
  const stop = new AbortController();
  const audio = clip();
  const read = vi.fn<ChapterTurnSource["read"]>(async ({ authorize, signal }) => {
    if (!(await authorize(signal))) return { status: "failed" as const, code: "authority_denied" };
    return audio;
  });
  const dispose = vi.fn();
  const deps = {
    workerId: lease.workerId,
    environment: "test",
    queue: {
      listReady: vi.fn(async () => ({ jobIds: [lease.jobId, lease.jobId] })),
      claim: vi.fn(async () => ({ job: lease as ChapterTurnLease | null })),
      heartbeat: vi.fn(async () => ({ job: lease as ChapterTurnLease | null })),
      finish: vi.fn<ChapterTurnProcessingDependencies["queue"]["finish"]>(async () => ({
        accepted: true,
      })),
      fail: vi.fn<ChapterTurnProcessingDependencies["queue"]["fail"]>(async () => ({
        accepted: true,
      })),
    },
    getSource: vi.fn(async () => ({ read, dispose }) as ChapterTurnSource | null),
    providers: {
      transcribe: vi.fn<ChapterTurnProcessingDependencies["providers"]["transcribe"]>(async () => ({
        ...transcription,
      })),
      moderate: vi.fn<ChapterTurnProcessingDependencies["providers"]["moderate"]>(async () => ({
        flagged: false,
        categories: [],
      })),
      generateStory: vi.fn(async () => ({
        storyBeat: "A paper star lights the path.",
        caption: "The stars are gone, but one little sparkle is waiting by the path.",
        imagePrompt: "A paper star over a path.",
        nextTurnPrompt: "Who follows the path?",
      })),
      generateImage: vi.fn(async () => ({ art: "stars" })),
      reviewImage: vi.fn<ChapterTurnProcessingDependencies["providers"]["reviewImage"]>(
        async () => ({ flagged: false, categories: [] }),
      ),
    },
  } satisfies ChapterTurnProcessingDependencies;
  const run = () => runChapterTurnBatch(deps, stop.signal);
  return { deps, stop, audio, read, dispose, run };
}

type ChapterTurnSource = NonNullable<
  Awaited<ReturnType<ChapterTurnProcessingDependencies["getSource"]>>
>;

async function withHeldClip(
  check: (fixture: {
    deps: ReturnType<typeof harness>["deps"];
    scratchRoot: string;
    clipPath: string;
    kill: ReturnType<typeof vi.fn<ChildProcess["kill"]>>;
    advanceToDeadline(): Promise<void>;
    closeWithClip(): void;
    active: Promise<void>;
    read: ChapterTurnSource["read"];
    expectedWav: Buffer;
  }) => Promise<void>,
) {
  vi.useFakeTimers({ now, toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.stubEnv("NODE_ENV", "test");
  const scratchRoot = await mkdtemp(join(tmpdir(), "storytime-turn-deadline-"));
  const { deps, stop, run } = harness();
  const producer = createSyntheticSubmittedTurnSource({
    track: lease.seal.track,
    clock: { firstSampleAtMs: 0, sampleRate: 8_000 },
    scratchRoot,
    signal: stop.signal,
  });
  const read = vi.fn(producer.read);
  const attempt = { ...lease, fallbackAt: now + 500 };
  deps.queue.claim.mockResolvedValueOnce({ job: attempt });
  deps.queue.heartbeat.mockResolvedValue({ job: attempt });
  deps.getSource.mockResolvedValueOnce({ ...producer, read });

  const expectedWav = clip().wav;
  // At 8 kHz, the sealed interval [30, 130) ms contains samples [240, 1040).
  for (let index = 0; index < 800; index += 1) {
    expectedWav.writeInt16LE(240 + index - 1024, 44 + 2 * index);
  }
  const sha256 = createHash("sha256").update(expectedWav.subarray(44)).digest("hex");
  const started = deferred<string>();
  const extractor = new ChildProcess();
  const kill = vi.fn<ChildProcess["kill"]>(() => true);
  extractor.kill = kill;

  try {
    expect(producer.append({ startSample: 0, sampleCount: 1280 })).toBe(true);
    // Keep the periodic heartbeat waiting until abort, even if filesystem I/O is slow in CI.
    vi.mocked(delay).mockImplementationOnce(waitForAbort);
    vi.mocked(spawn).mockImplementation((_, args) => {
      if (!Array.isArray(args)) throw new Error("missing media command arguments");
      const output = args.at(-1);
      if (!output) throw new Error("missing media command output");
      if (args.includes("-af")) {
        expect(args).toContain("atrim=start_sample=240:end_sample=1040,asetpts=N/SR/TB");
        started.resolve(output);
        return extractor;
      }

      const child = new ChildProcess();
      if (args.includes("-show_entries")) child.stdout = new PassThrough();
      if (args.includes("-hash")) writeFileSync(output, `SHA256=${sha256}\n`);
      queueMicrotask(() => {
        child.stdout?.emit(
          "data",
          Buffer.from(
            JSON.stringify({
              streams: [{ codec_type: "audio", codec_name: "pcm_s16le", time_base: "1/8000" }],
              format: { format_name: "wav", duration: "0.160" },
            }),
          ),
        );
        child.emit("close", 0);
      });
      return child;
    });

    const active = run();
    try {
      const clipPath = await Promise.race([
        started.promise,
        active.then(() => {
          throw new Error("turn settled before spawning the clip extractor");
        }),
      ]);
      expect(deps.queue.heartbeat).toHaveBeenCalledTimes(3);
      expect(deps.providers.transcribe).not.toHaveBeenCalled();
      await check({
        deps,
        scratchRoot,
        clipPath,
        kill,
        advanceToDeadline: async () => {
          await vi.advanceTimersByTimeAsync(attempt.fallbackAt - Date.now());
        },
        closeWithClip: () => {
          writeFileSync(clipPath, expectedWav);
          extractor.emit("close", 0);
        },
        active,
        read,
        expectedWav,
      });
    } finally {
      stop.abort();
      extractor.emit("close", null, "SIGKILL");
      await active;
    }
  } finally {
    vi.mocked(delay).mockRestore();
    vi.mocked(spawn).mockRestore();
    producer.dispose();
    await rm(scratchRoot, { recursive: true, force: true });
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("submitted chapter turn worker", () => {
  describe("Story Director candidates", () => {
    function candidateHarness(value: unknown = storyCandidate) {
      const { deps, stop } = harness();
      const generateCandidate = vi.fn(
        async (_input: { prompt: string; context?: string; signal?: AbortSignal }) => value,
      );
      const run = () =>
        runChapterTurnBatch(
          { ...deps, providers: { ...deps.providers, generateCandidate } },
          stop.signal,
        );
      return { deps, stop, generateCandidate, run };
    }

    it("reviews all five candidate texts before generating from the image prompt alone", async () => {
      vi.useFakeTimers({ now });
      const { deps, generateCandidate, run } = candidateHarness();
      const { storyBeat, childSafeCaption, nextTurnPrompt, imagePrompt, continuitySummary } =
        storyCandidate;
      deps.providers.generateImage.mockImplementationOnce(async () => {
        expect(deps.providers.moderate.mock.calls.map(([input]) => input)).toEqual([
          transcription.text,
          [storyBeat, childSafeCaption, nextTurnPrompt, imagePrompt, continuitySummary].join("\n"),
        ]);
        return { art: "stars" };
      });

      await run();

      expect(generateCandidate).toHaveBeenCalledTimes(1);
      expect(generateCandidate).toHaveBeenCalledWith({
        prompt: transcription.text,
        context: JSON.stringify({ ageBand: lease.ageBand, seed: lease.seed }),
        signal: expect.any(AbortSignal),
      });
      expect(deps.providers.generateStory).not.toHaveBeenCalled();
      expect(deps.providers.generateImage.mock.calls).toEqual([
        [imagePrompt, expect.any(AbortSignal)],
      ]);
      expect(deps.queue.fail).not.toHaveBeenCalled();
      expect(deps.queue.finish).toHaveBeenCalledTimes(1);
      const receipt = deps.queue.finish.mock.calls[0]?.[0];
      expect(chapterTurnProcessingRequests.finish.safeParse(receipt).success).toBe(true);
      expect(receipt?.output).toEqual({
        kind: "approved",
        storyBeat,
        caption: childSafeCaption,
        nextTurnPrompt,
        image: { art: "stars" },
        usage: chapterTurnStages.map((stage) =>
          expect.objectContaining({
            stage,
            status: "succeeded",
            units: stage === "stt" ? 100 : 1,
          }),
        ),
      });
    });

    it.each([
      ["missing summary", { continuitySummary: undefined }],
      ["blank summary", { continuitySummary: "  " }],
      ["oversized summary", { continuitySummary: "x".repeat(601) }],
      ["non-string summary", { continuitySummary: 1 }],
      ["invalid disposition", { safetyDisposition: "unknown" }],
      ["extra field", { caption: "Legacy alias" }],
      ["missing caption", { childSafeCaption: undefined }],
      ["blank beat", { storyBeat: " " }],
      ["oversized image prompt", { imagePrompt: "x".repeat(601) }],
      ["invalid next prompt", { nextTurnPrompt: null }],
    ])("rejects malformed candidates with %s", async (_, fields) => {
      vi.useFakeTimers({ now });
      const { deps, generateCandidate, run } = candidateHarness({ ...storyCandidate, ...fields });

      await run();

      expect(generateCandidate).toHaveBeenCalledTimes(1);
      expect(deps.providers.generateStory).not.toHaveBeenCalled();
      expect(deps.providers.moderate).toHaveBeenCalledTimes(1);
      expect(deps.providers.generateImage).not.toHaveBeenCalled();
      expect(deps.queue.finish).not.toHaveBeenCalled();
      expect(deps.queue.fail.mock.calls[0]?.[0]).toMatchObject({
        code: "invalid_output",
        usage: expect.arrayContaining([
          expect.objectContaining({ stage: "story", status: "failed" }),
        ]),
      });
    });

    it("settles a replacement through a single failure receipt retried after a lost reply", async () => {
      vi.useFakeTimers({ now });
      const { deps, generateCandidate, run } = candidateHarness({
        ...storyCandidate,
        safetyDisposition: "replaced",
      });
      deps.queue.fail.mockRejectedValueOnce(new Error("Synthetic acknowledgement lost"));

      await run();

      expect(generateCandidate).toHaveBeenCalledTimes(1);
      expect(deps.providers.generateStory).not.toHaveBeenCalled();
      expect(deps.providers.moderate).toHaveBeenCalledTimes(1);
      expect(deps.providers.generateImage).not.toHaveBeenCalled();
      expect(deps.queue.finish).not.toHaveBeenCalled();
      expect(deps.queue.fail).toHaveBeenCalledTimes(2);
      const [[first], [retry]] = deps.queue.fail.mock.calls;
      expect(retry).toStrictEqual(first);
      expect(chapterTurnProcessingRequests.fail.safeParse(first).success).toBe(true);
      expect(first).toMatchObject({
        code: "blocked",
        usage: expect.arrayContaining([
          expect.objectContaining({ stage: "story", status: "blocked" }),
        ]),
      });
      expect(JSON.stringify(first)).not.toContain(storyCandidate.continuitySummary);
    });

    it.each([true, false])(
      "rejects a summary-only category hit with flagged=%s",
      async (flagged) => {
        vi.useFakeTimers({ now });
        const { deps, generateCandidate, run } = candidateHarness();
        deps.providers.moderate.mockImplementation(async (input) => {
          const hit = input.includes(storyCandidate.continuitySummary);
          return { flagged: hit && flagged, categories: hit ? ["synthetic-summary-hit"] : [] };
        });

        await run();

        expect(generateCandidate).toHaveBeenCalledTimes(1);
        expect(deps.providers.generateStory).not.toHaveBeenCalled();
        expect(deps.providers.generateImage).not.toHaveBeenCalled();
        expect(deps.queue.finish).not.toHaveBeenCalled();
        expect(deps.queue.fail.mock.calls[0]?.[0]).toMatchObject({
          code: flagged ? "blocked" : "invalid_output",
          usage: expect.arrayContaining([
            expect.objectContaining({
              stage: "story_safety",
              status: flagged ? "blocked" : "failed",
            }),
          ]),
        });
      },
    );

    it("never invokes the candidate provider when transcript moderation denies the turn", async () => {
      vi.useFakeTimers({ now });
      const { deps, generateCandidate, run } = candidateHarness();
      deps.providers.moderate.mockResolvedValueOnce({
        flagged: true,
        categories: ["synthetic-hit"],
      });

      await run();

      expect(generateCandidate).not.toHaveBeenCalled();
      expect(deps.providers.generateStory).not.toHaveBeenCalled();
      expect(deps.providers.generateImage).not.toHaveBeenCalled();
      expect(deps.queue.finish).not.toHaveBeenCalled();
      expect(deps.queue.fail.mock.calls[0]?.[0]).toMatchObject({ code: "blocked" });
    });

    it("forwards cancellation to a held candidate request and ignores its late reply", async () => {
      vi.useFakeTimers({ now });
      const { deps, stop, generateCandidate, run } = candidateHarness();
      const started = deferred<AbortSignal | undefined>();
      const reply = deferred<unknown>();
      generateCandidate.mockImplementationOnce(({ signal }) => {
        started.resolve(signal);
        return reply.promise;
      });

      const active = run();
      const signal = await Promise.race([started.promise, active.then(() => undefined)]);
      stop.abort();
      await active;
      reply.resolve(storyCandidate);
      await reply.promise;

      expect(signal?.aborted).toBe(true);
      expect(deps.providers.generateStory).not.toHaveBeenCalled();
      expect(deps.providers.moderate).toHaveBeenCalledTimes(1);
      expect(deps.providers.generateImage).not.toHaveBeenCalled();
      expect(deps.queue.finish).not.toHaveBeenCalled();
      expect(deps.queue.fail).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("runs one bounded clip through every safety stage and commits versioned usage once", async () => {
    vi.useFakeTimers({ now });
    const { deps, audio, dispose, run } = harness();
    const bounded = Buffer.from(audio.wav);
    deps.providers.transcribe.mockImplementationOnce(async (input) => {
      expect(input.wav.equals(bounded)).toBe(true);
      expect(input.durationMs).toBe(100);
      const { confidence, ...withoutScore } = transcription;
      expect(confidence).toBe(1);
      return withoutScore;
    });
    await run();
    expect(deps.queue.claim).toHaveBeenCalledTimes(1);
    expect(deps.providers.moderate).toHaveBeenCalledTimes(2);
    expect(deps.providers.generateImage).toHaveBeenCalledTimes(1);
    expect(deps.providers.reviewImage).toHaveBeenCalledTimes(1);
    expect(deps.queue.finish).toHaveBeenCalledTimes(1);
    expect(deps.queue.finish).toHaveBeenCalledWith(
      expect.objectContaining({
        leaseToken: lease.leaseToken,
        output: expect.objectContaining({
          kind: "approved",
          usage: [
            expect.objectContaining({ stage: "stt", units: 100, costMicros: 0 }),
            expect.objectContaining({ stage: "transcript_safety" }),
            expect.objectContaining({ stage: "story" }),
            expect.objectContaining({ stage: "story_safety" }),
            expect.objectContaining({ stage: "image" }),
            expect.objectContaining({ stage: "image_safety" }),
          ],
        }),
      }),
      expect.any(AbortSignal),
    );
    expect(deps.queue.fail).not.toHaveBeenCalled();
    expect(audio.wav.every((byte) => byte === 0)).toBe(true);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([{ confidence: null }, { confidence: 1.1 }, { durationMs: 101 }])(
    "rejects invalid STT output before moderation (%j)",
    async (fields) => {
      vi.useFakeTimers({ now });
      const { deps, run } = harness();
      deps.providers.transcribe.mockResolvedValueOnce({ ...transcription, ...fields });
      await run();
      expect(deps.providers.moderate).not.toHaveBeenCalled();
      expect(deps.queue.finish).not.toHaveBeenCalled();
      expect(deps.queue.fail).toHaveBeenCalledWith(
        expect.objectContaining({
          code: "invalid_output",
          usage: [expect.objectContaining({ stage: "stt", status: "failed" })],
        }),
        expect.any(AbortSignal),
      );
    },
  );

  it("replays the same finish receipt when the acknowledgement is lost", async () => {
    vi.useFakeTimers({ now });
    const { deps, run } = harness();
    deps.queue.finish.mockRejectedValueOnce(new Error("private provider error"));
    await run();
    expect(deps.queue.finish).toHaveBeenCalledTimes(2);
    expect(deps.queue.finish.mock.calls[0]).toEqual(deps.queue.finish.mock.calls[1]);
    expect(deps.providers.transcribe).toHaveBeenCalledTimes(1);
    expect(deps.queue.fail).not.toHaveBeenCalled();
  });

  describe("terminal receipt delivery", () => {
    it.each(["finish", "fail"] as const)(
      "replays a committed %s receipt after its reply is lost across a heartbeat interval",
      async (operation) => {
        vi.useFakeTimers({ now });
        vi.mocked(delay).mockImplementation(fakeClockDelay);
        const { deps, run } = harness();
        if (operation === "fail") deps.getSource.mockResolvedValueOnce(null);
        const send = deps.queue[operation];
        const committed = deferred<void>();
        const reply = deferred<never>();
        send.mockImplementationOnce(() => {
          deps.queue.heartbeat.mockResolvedValue({ job: null });
          committed.resolve();
          return reply.promise;
        });

        const active = run();
        await committed.promise;
        const heartbeatCount = deps.queue.heartbeat.mock.calls.length;
        await vi.advanceTimersByTimeAsync(1_000);
        reply.reject(new Error("Synthetic acknowledgement lost"));
        await active;

        expect(send).toHaveBeenCalledTimes(2);
        expect(send.mock.calls[1]).toStrictEqual(send.mock.calls[0]);
        expect(deps.queue.heartbeat).toHaveBeenCalledTimes(heartbeatCount);
        expect(deps.queue[operation === "finish" ? "fail" : "finish"]).not.toHaveBeenCalled();
        expect(deps.getSource).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
      },
    );

    it("waits for an in-flight heartbeat and honors its authority denial before settlement", async () => {
      vi.useFakeTimers({ now });
      vi.mocked(delay).mockImplementation(fakeClockDelay);
      const { deps, run } = harness();
      const reviewing = deferred<void>();
      const review = deferred<unknown>();
      deps.providers.reviewImage.mockImplementationOnce(() => {
        reviewing.resolve();
        return review.promise;
      });
      const active = run();
      await reviewing.promise;
      const heartbeat = deferred<{ job: null }>();
      deps.queue.heartbeat.mockReturnValueOnce(heartbeat.promise);
      await vi.advanceTimersByTimeAsync(1_000);
      const heartbeatCount = deps.queue.heartbeat.mock.calls.length;
      review.resolve({ flagged: false, categories: [] });
      await vi.advanceTimersByTimeAsync(0);
      const checksBeforeDenial = deps.queue.heartbeat.mock.calls.length;
      heartbeat.resolve({ job: null });
      await active;

      expect(checksBeforeDenial).toBe(heartbeatCount);
      expect(deps.queue.heartbeat).toHaveBeenCalledTimes(heartbeatCount);
      expect(deps.queue.finish).not.toHaveBeenCalled();
      expect(deps.queue.fail).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each(["shutdown", "deadline"] as const)(
      "cancels terminal transport at %s and does not retry",
      async (cancellation) => {
        vi.useFakeTimers({ now });
        vi.mocked(delay).mockImplementation(fakeClockDelay);
        const { deps, run, stop } = harness();
        const sent = deferred<AbortSignal>();
        deps.queue.finish.mockImplementationOnce((_, signal) => {
          sent.resolve(signal);
          return waitForAbort<never>(0, undefined, { signal });
        });

        const active = run();
        const signal = await sent.promise;
        if (cancellation === "shutdown") {
          stop.abort();
        } else {
          await vi.advanceTimersByTimeAsync(lease.fallbackAt - now - 1);
          expect(signal.aborted).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
        }
        await active;

        expect(signal.aborted).toBe(true);
        expect(deps.queue.finish).toHaveBeenCalledTimes(1);
        expect(deps.queue.fail).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      },
    );
  });

  it("retries source unavailability under a new claim without fabricating audio", async () => {
    vi.useFakeTimers({ now });
    const { deps, run } = harness();
    deps.getSource.mockResolvedValueOnce(null);
    await run();
    expect(deps.queue.fail).toHaveBeenCalledWith(
      expect.objectContaining({ code: "source_unavailable", usage: [] }),
      expect.any(AbortSignal),
    );
    expect(deps.providers.transcribe).not.toHaveBeenCalled();
    const next = { ...lease, attempt: 2, leaseToken: "b88ebcdb-4f9d-49d2-86f4-2a4525358187" };
    deps.queue.claim.mockResolvedValueOnce({ job: next });
    deps.queue.heartbeat.mockResolvedValue({ job: next });
    await run();
    expect(deps.providers.transcribe).toHaveBeenCalledTimes(1);
  });

  it("does not recreate a consumed clip when a restarted worker recovers an expired attempt", async () => {
    vi.useFakeTimers({ now });
    const { deps, audio, dispose, run } = harness();
    deps.queue.finish.mockRejectedValue(new Error("fixture response lost"));
    await expect(run()).rejects.toThrow("fixture response lost");
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(audio.wav.equals(Buffer.alloc(audio.sizeBytes))).toBe(true);

    const next = { ...lease, attempt: 2, leaseToken: "b88ebcdb-4f9d-49d2-86f4-2a4525358187" };
    deps.queue.claim.mockResolvedValueOnce({ job: next });
    deps.queue.heartbeat.mockResolvedValue({ job: next });
    deps.getSource.mockResolvedValueOnce(null);
    await run();
    expect(deps.providers.transcribe).toHaveBeenCalledTimes(1);
    expect(deps.queue.fail).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "source_unavailable",
        usage: [],
        leaseToken: next.leaseToken,
      }),
      expect.any(AbortSignal),
    );
  });

  it("rejects mismatched authority between transcription and transcript review", async () => {
    vi.useFakeTimers({ now });
    const { deps, audio, run } = harness();
    deps.providers.transcribe.mockImplementationOnce(async () => {
      deps.queue.heartbeat.mockResolvedValue({
        job: { ...lease, seal: { ...lease.seal, authorityRevision: 2 } },
      });
      return { ...transcription, text: "A synthetic private transcript" };
    });
    await run();
    expect(deps.providers.moderate).not.toHaveBeenCalled();
    expect(deps.queue.finish).not.toHaveBeenCalled();
    expect(deps.queue.fail).not.toHaveBeenCalled();
    expect(audio.dispose).toHaveBeenCalledTimes(1);
  });

  it.each([{ caption: "x".repeat(161) }, { unexpected: "private unexpected field" }])(
    "settles malformed story output without sending it to image generation or logging it (%j)",
    async (fields) => {
      vi.useFakeTimers({ now });
      const { deps, run } = harness();
      deps.providers.generateStory.mockResolvedValueOnce({
        storyBeat: "private malformed content",
        caption: "A paper star.",
        imagePrompt: "do not send",
        nextTurnPrompt: "unused",
        ...fields,
      });
      await run();
      expect(deps.providers.generateImage).not.toHaveBeenCalled();
      expect(deps.queue.finish).not.toHaveBeenCalled();
      expect(deps.queue.fail).toHaveBeenCalledWith(
        expect.objectContaining({
          code: "invalid_output",
          usage: expect.arrayContaining([
            expect.objectContaining({ stage: "story", status: "failed" }),
          ]),
        }),
        expect.any(AbortSignal),
      );
      expect(JSON.stringify(deps.queue.fail.mock.calls)).not.toContain("private malformed content");
    },
  );

  it.each([
    { stage: "transcript_safety", reviews: 1, stories: 0, images: 0 },
    { stage: "story_safety", reviews: 2, stories: 1, images: 0 },
    { stage: "image_safety", reviews: 2, stories: 1, images: 1 },
  ] as const)(
    "rejects a contradictory $stage result and retries only its failure receipt",
    async ({ stage, reviews, stories, images }) => {
      vi.useFakeTimers({ now });
      const { deps, run } = harness();
      const hit = "synthetic-category-hit";
      const contradictory = { flagged: false, categories: [hit] };
      if (stage === "transcript_safety") {
        deps.providers.moderate.mockResolvedValueOnce(contradictory);
      } else if (stage === "story_safety") {
        deps.providers.moderate
          .mockResolvedValueOnce({ flagged: false, categories: [] })
          .mockResolvedValueOnce(contradictory);
      } else {
        deps.providers.reviewImage.mockResolvedValueOnce(contradictory);
      }
      deps.queue.fail.mockRejectedValueOnce(new Error("synthetic failure acknowledgement lost"));

      await run();

      expect(deps.queue.finish).not.toHaveBeenCalled();
      expect(deps.queue.claim).toHaveBeenCalledTimes(1);
      expect(deps.providers.transcribe).toHaveBeenCalledTimes(1);
      expect(deps.providers.moderate).toHaveBeenCalledTimes(reviews);
      expect(deps.providers.generateStory).toHaveBeenCalledTimes(stories);
      expect(deps.providers.generateImage).toHaveBeenCalledTimes(images);
      expect(deps.providers.reviewImage).toHaveBeenCalledTimes(images);
      expect(deps.queue.fail).toHaveBeenCalledTimes(2);
      const [[first], [retry]] = deps.queue.fail.mock.calls;
      const completedStages = chapterTurnStages.slice(0, chapterTurnStages.indexOf(stage) + 1);
      expect(first).toEqual({
        jobId: lease.jobId,
        workerId: lease.workerId,
        leaseToken: lease.leaseToken,
        code: "invalid_output",
        usage: completedStages.map((name) =>
          expect.objectContaining({
            stage: name,
            status: name === stage ? "failed" : "succeeded",
            unit: name === "stt" ? "audio_ms" : "request",
            units: name === "stt" ? 100 : 1,
            provider: "fixture",
            costMicros: 0,
          }),
        ),
      });
      expect(retry).toEqual(first);
      expect(JSON.stringify(first)).not.toContain(hit);
    },
  );

  it.each([{ categories: ["fixture"] }, { categories: [] }])(
    "records an explicit image safety block and leaves fallback to the server (%j)",
    async ({ categories }) => {
      vi.useFakeTimers({ now });
      const { deps, run } = harness();
      deps.providers.reviewImage.mockResolvedValueOnce({ flagged: true, categories });
      await run();
      expect(deps.queue.finish).not.toHaveBeenCalled();
      expect(deps.queue.fail).toHaveBeenCalledWith(
        expect.objectContaining({
          code: "blocked",
          usage: expect.arrayContaining([
            expect.objectContaining({ stage: "image_safety", status: "blocked" }),
          ]),
        }),
        expect.any(AbortSignal),
      );
    },
  );

  it("rejects a stale claim and a revocation immediately before publication", async () => {
    vi.useFakeTimers({ now });
    const { deps, run } = harness();
    deps.queue.claim.mockResolvedValueOnce({ job: { ...lease, leaseUntil: now } });
    await run();
    expect(deps.getSource).not.toHaveBeenCalled();
    deps.providers.reviewImage.mockImplementationOnce(async () => {
      deps.queue.heartbeat.mockResolvedValue({ job: null });
      return { flagged: false, categories: [] };
    });
    await run();
    expect(deps.providers.reviewImage).toHaveBeenCalledTimes(1);
    expect(deps.queue.finish).not.toHaveBeenCalled();
    expect(deps.queue.fail).not.toHaveBeenCalled();
  });

  it("settles a provider timeout once without running downstream stages", async () => {
    vi.useFakeTimers({ now });
    const { deps, run } = harness();
    const started = deferred<AbortSignal>();
    deps.providers.transcribe.mockImplementationOnce((_, signal) => {
      started.resolve(signal);
      return new Promise(() => {});
    });
    const active = run();
    const signal = await started.promise;
    await vi.advanceTimersByTimeAsync(1500);
    await active;
    expect(signal.aborted).toBe(true);
    expect(deps.providers.moderate).not.toHaveBeenCalled();
    expect(deps.queue.fail).toHaveBeenCalledTimes(1);
    expect(deps.queue.fail.mock.calls[0]?.[0]).toMatchObject({
      code: "timeout",
      usage: [expect.objectContaining({ stage: "stt", status: "failed" })],
    });
  });

  it("cancels extraction at the attempt deadline and keeps scratch until the child closes", async () => {
    await withHeldClip(
      async ({
        deps,
        scratchRoot,
        clipPath,
        kill,
        advanceToDeadline,
        closeWithClip,
        active,
        read,
      }) => {
        await advanceToDeadline();
        expect(kill).toHaveBeenCalledTimes(1);
        expect(kill).toHaveBeenCalledWith("SIGKILL");
        expect(await readdir(dirname(clipPath))).toEqual(["source.wav"]);
        expect(deps.queue.heartbeat).toHaveBeenCalledTimes(3);
        expect(deps.providers.transcribe).not.toHaveBeenCalled();

        closeWithClip();
        await active;
        await expect(vi.mocked(read).mock.results[0]?.value).resolves.toEqual({
          status: "failed",
          code: "cancelled",
        });
        expect(await readdir(scratchRoot)).toEqual([]);
        expect(deps.queue.heartbeat).toHaveBeenCalledTimes(3);
        expect(deps.providers.transcribe).not.toHaveBeenCalled();
        expect(deps.queue.finish).not.toHaveBeenCalled();
        expect(deps.queue.fail).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      },
    );
  });

  it("transcribes the exact sealed PCM when extraction closes before the attempt deadline", async () => {
    await withHeldClip(async ({ deps, scratchRoot, kill, closeWithClip, active, expectedWav }) => {
      const sent = vi.fn();
      deps.providers.transcribe.mockImplementationOnce(async ({ wav, durationMs }) => {
        sent(Buffer.from(wav), durationMs);
        return { ...transcription, durationMs };
      });

      closeWithClip();
      await active;
      expect(kill).not.toHaveBeenCalled();
      expect(sent).toHaveBeenCalledTimes(1);
      expect(sent).toHaveBeenCalledWith(expectedWav, 100);
      expect(deps.queue.finish).toHaveBeenCalledTimes(1);
      expect(deps.queue.finish.mock.calls[0]?.[0].output.kind).toBe("approved");
      expect(deps.queue.fail).not.toHaveBeenCalled();
      expect(await readdir(scratchRoot)).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("cancels an in-flight provider on shutdown and disposes its clip", async () => {
    vi.useFakeTimers({ now });
    const { deps, audio, stop, run } = harness();
    const started = deferred<AbortSignal>();
    deps.providers.transcribe.mockImplementationOnce((_, signal) => {
      started.resolve(signal);
      return new Promise(() => {});
    });
    const active = run();
    const signal = await started.promise;
    stop.abort();
    await active;
    expect(signal.aborted).toBe(true);
    expect(audio.dispose).toHaveBeenCalledTimes(1);
    expect(deps.queue.finish).not.toHaveBeenCalled();
    expect(deps.queue.fail).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the startup lane disabled unless explicitly opted in and prewired", () => {
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("AI_MODE", "mock");
    vi.stubEnv("CHAPTER_TURN_PROCESSING", "");
    vi.stubEnv("CONVEX_SITE_URL", "http://127.0.0.1:3211");
    expect(bootWorker()).toBeUndefined();
    vi.stubEnv("CHAPTER_TURN_PROCESSING", "synthetic");
    expect(() => bootWorker()).toThrow("chapter_turn_sandbox_configuration_invalid");
  });

  it("blocks a provider-live worker even in the synthetic environment", () => {
    configureBoot();
    vi.stubEnv("AI_MODE", "live");
    const submittedTurnSource = vi.fn(async () => null);
    expect(() => bootWorker({ submittedTurnSource })).toThrow(
      "chapter_turn_sandbox_configuration_invalid",
    );
    expect(submittedTurnSource).not.toHaveBeenCalled();
  });

  it("boots the HTTP lane with independently captured PCM from recording-relative zero", async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers({ now, toFake: ["Date", "setTimeout", "clearTimeout"] });
    configureBoot();
    expect(process.env.STORYTIME_REPLAY_ROOT).toBeUndefined();
    const stop = new AbortController();
    onTestFinished(() => stop.abort());
    const scratchRoot = await mkdtemp(join(tmpdir(), "storytime-turn-worker-"));
    const producer = createSyntheticSubmittedTurnSource({
      track: lease.seal.track,
      clock: { firstSampleAtMs: 0, sampleRate: 8000 },
      scratchRoot,
      signal: stop.signal,
    });
    const finished = vi.fn();
    const failed = vi.fn();
    const fixtureErrors: unknown[] = [];
    const routes: string[] = [];
    expect(producer.append({ startSample: 0, sampleCount: 640 })).toBe(true);
    expect(producer.append({ startSample: 640, sampleCount: 640 })).toBe(true);
    try {
      const localLease = {
        ...lease,
        seal: { ...lease.seal, startMs: 0, endMs: 100 },
      };
      vi.stubGlobal("fetch", async (input: URL, init: RequestInit) => {
        try {
          expect(input.origin).toBe("http://127.0.0.1:3211");
          expect(init.redirect).toBe("error");
          expect(init.method).toBe("POST");
          expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + fixtureSecret);
          const route = input.pathname.split("/").at(-1) ?? "";
          routes.push(input.pathname);
          const body = JSON.parse(String(init.body)) as unknown;
          switch (route) {
            case "list-ready":
              chapterTurnProcessingRequests.listReady.parse(body);
              return Response.json({ jobIds: [localLease.jobId] });
            case "claim":
              localLease.workerId = chapterTurnProcessingRequests.claim.parse(body).workerId;
              return Response.json({ job: localLease });
            case "heartbeat":
              expect(chapterTurnProcessingRequests.heartbeat.parse(body)).toEqual({
                jobId: localLease.jobId,
                workerId: localLease.workerId,
                leaseToken: localLease.leaseToken,
              });
              return Response.json({ job: localLease });
            case "finish":
              finished(chapterTurnProcessingRequests.finish.parse(body));
              return Response.json({ accepted: true });
            case "fail":
              failed(chapterTurnProcessingRequests.fail.parse(body));
              return Response.json({ accepted: true });
            default:
              throw new Error("unexpected fixture route");
          }
        } catch (error) {
          fixtureErrors.push(error);
          throw error;
        }
      });
      let capturedClip: Buffer | undefined;
      const read = async (input: Parameters<typeof producer.read>[0]) => {
        const result = await producer.read(input);
        if (result.status === "ready") capturedClip = Buffer.from(result.wav);
        return result;
      };
      const submittedTurnSource = vi.fn(async () => ({ ...producer, read }));
      // Park the periodic heartbeat and stop when the worker reaches its next poll.
      // Real media subprocesses and filesystem operations can finish with the fixture clock held.
      vi.mocked(delay).mockImplementation(async (milliseconds, value, options) => {
        if (milliseconds === 1_000) return waitForAbort(milliseconds, value, options);
        stop.abort();
        return value;
      });
      await bootWorker({ submittedTurnSource, signal: stop.signal });

      expect(fixtureErrors).toEqual([]);
      expect(failed).not.toHaveBeenCalled();
      expect(finished).toHaveBeenCalledTimes(1);
      expect(finished).toHaveBeenCalledWith(
        expect.objectContaining({
          jobId: lease.jobId,
          output: expect.objectContaining({
            kind: "approved",
            image: { art: "stars" },
            usage: [expect.objectContaining({ units: 100 }), ...Array(5).fill(expect.anything())],
          }),
        }),
      );
      const expectedWav = clip().wav;
      for (let index = 0; index < 800; index += 1) {
        expectedWav.writeInt16LE(index - 1024, 44 + 2 * index);
      }
      expect(capturedClip?.equals(expectedWav)).toBe(true);
      expect(submittedTurnSource).toHaveBeenCalledTimes(1);
      expect(routes[0]).toBe("/internal/chapter-turn/list-ready");
      expect(routes.at(-1)).toBe("/internal/chapter-turn/finish");
      expect(await readdir(scratchRoot)).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      stop.abort();
      vi.mocked(delay).mockRestore();
      producer.dispose();
      await rm(scratchRoot, { recursive: true, force: true });
    }
  }, 10_000);

  it("rejects an invalid lease DTO without exposing response details", async () => {
    const fetcher = vi.fn<typeof fetch>(async () =>
      Response.json({ job: { ...lease, private: "synthetic hidden content" } }),
    );
    const queue = createChapterTurnClient("http://127.0.0.1:3211", fixtureSecret, fetcher);
    await expect(
      queue.claim({ workerId: lease.workerId, jobId: lease.jobId }, new AbortController().signal),
    ).rejects.toThrow(/^chapter_turn_service_request_failed$/);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

const fixtureSecret = "synthetic-fixture-secret-local-only";

function configureBoot(): void {
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("AI_MODE", "mock");
  vi.stubEnv("CONVEX_SITE_URL", "http://127.0.0.1:3211");
  vi.stubEnv("CHAPTER_TURN_WORKER_SECRET", fixtureSecret);
  vi.stubEnv("CHAPTER_TURN_PROCESSING", "synthetic");
  vi.stubEnv("STORYTIME_REPLAY_ROOT", undefined);
  vi.stubEnv("R2_BUCKET_PRIVATE", undefined);
  for (const name of [
    "STORYTIME_CHAPTER_COMPOSITION",
    "STORYTIME_CHAPTER_CAPTURE_IMPORT",
    "STORYTIME_CHAPTER_RETENTION",
    "STORYTIME_CHAPTER_PURGE",
  ]) {
    vi.stubEnv(name, undefined);
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const waitForAbort: typeof delay = (_, __, options) =>
  new Promise<never>((_, reject) => {
    const signal = options?.signal;
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

const fakeClockDelay = (...[ms, value, options]: Parameters<typeof delay>) =>
  new Promise((resolve, reject) => {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve(value);
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
