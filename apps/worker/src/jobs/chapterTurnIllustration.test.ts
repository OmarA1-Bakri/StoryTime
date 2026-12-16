import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chapterIllustrationRequests } from "../../../../packages/validators/src/chapterIllustration";
import {
  chapterTurnProcessingRequests,
  type ChapterTurnLease,
} from "../../../../packages/validators/src/chapterTurnProcessing";
import {
  createLocalIllustrationStorage,
  provisionLocalIllustrationStore,
} from "../providers/storage/LocalIllustrationIdentity";
import { privateIllustrationKey } from "../providers/storage/PrivateIllustrationStore";
import { LocalPrivateReplayStorage } from "../providers/storage/PrivateReplayStorage";
import {
  runChapterTurnBatch,
  type ChapterTurnProcessingDependencies,
} from "./chapterTurnProcessing";

const imagePrompt = "A paper star above a cloud garden.";
const transcript = "A paper star waits on a path.";
const summary = "The rabbit carries a paper star to the cloud garden.";
const version = "synthetic-version";
const bytes = Buffer.from("UklGRhwAAABXRUJQVlA4TA8AAAAvD8ACAAcQ9Y/+ByKi/wEA", "base64");
const sha256 = createHash("sha256").update(bytes).digest("hex");

function barrier() {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { reached, release };
}

function fixture() {
  const events: string[] = [];
  const stop = new AbortController();
  const lease: ChapterTurnLease = {
    jobId: "job_1",
    workerId: "worker_1",
    leaseToken: "55d9f68f-84ab-46a3-a173-28d4c5393102",
    attempt: 1,
    leaseUntil: Date.now() + 10_000,
    fallbackAt: Date.now() + 12_000,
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
      character: "rabbit",
      setting: "cloud-garden",
      problem: "lost-stars",
      tone: "gentle",
      visualFormat: "storybook",
    },
  };
  const { jobId, workerId, leaseToken } = lease;
  const scope = {
    status: lease.seal.status,
    environment: lease.seal.track.environment,
    chapterId: lease.seal.track.chapterId,
    turnId: lease.seal.turnId,
  };
  const metadata = {
    key: privateIllustrationKey(scope),
    sha256,
    byteLength: bytes.length,
    width: 16,
    height: 12,
    contentType: "image/webp",
  } as const;
  type PrivateDependencies = NonNullable<ChapterTurnProcessingDependencies["privateIllustration"]>;
  const clean: { flagged: boolean; categories: string[] } = { flagged: false, categories: [] };
  const wav = Buffer.alloc(1644);
  wav.write("RIFF");
  wav.write("WAVE", 8);
  const fetchRequest = vi.fn<typeof fetch>(async (url, init) => {
    const action = new URL(String(url)).pathname.split("/").at(-1);
    events.push(String(action));
    expect(action === "reserve-illustration" || action === "confirm-illustration").toBe(true);
    expect(JSON.parse(String(init?.body))).toEqual({
      jobId,
      workerId,
      leaseToken,
      image: action === "confirm-illustration" ? { ...metadata, version } : metadata,
    });
    return Response.json({ accepted: true });
  });
  const privateIllustration = {
    siteUrl: "http://127.0.0.1:3211",
    secret: "synthetic-fixture-secret-local-only",
    fetchRequest,
    image: {
      generate: vi.fn<PrivateDependencies["image"]["generate"]>(async () => {
        events.push("generate");
        return { bytes, width: 16, height: 12, contentType: "image/webp" };
      }),
    },
    safety: {
      moderateImage: vi.fn<PrivateDependencies["safety"]["moderateImage"]>(async () => {
        events.push("review");
        return { sha256, ...clean };
      }),
    },
    storage: {
      store: vi.fn<NonNullable<PrivateDependencies["storage"]>["store"]>(async (input) => {
        expect(input.scope).toEqual(scope);
        expect(await input.authorize(input.scope, input.signal)).toBe(true);
        expect(input.image.bytes).toEqual(bytes);
        events.push("readback");
        return { ...metadata, version };
      }),
    },
  } satisfies PrivateDependencies;
  const deps = {
    workerId,
    environment: "test",
    queue: {
      listReady: vi.fn(async () => ({ jobIds: [jobId] })),
      claim: vi.fn(async () => ({ job: lease })),
      heartbeat: vi.fn<ChapterTurnProcessingDependencies["queue"]["heartbeat"]>(async () => ({
        job: lease,
      })),
      finish: vi.fn<ChapterTurnProcessingDependencies["queue"]["finish"]>(async (request) => {
        chapterTurnProcessingRequests.finish.parse(request);
        events.push("finish");
        return { accepted: true };
      }),
      fail: vi.fn<ChapterTurnProcessingDependencies["queue"]["fail"]>(async (request) => {
        chapterTurnProcessingRequests.fail.parse(request);
        return { accepted: true };
      }),
    },
    getSource: vi.fn(async () => ({
      read: async () => ({
        status: "ready" as const,
        wav,
        sha256: createHash("sha256").update(wav).digest("hex"),
        sizeBytes: wav.length,
        sampleCount: 800,
        sampleRate: 8000,
        durationMs: 100,
        dispose() {},
      }),
      dispose() {},
    })),
    providers: {
      transcribe: vi.fn(async () => ({
        text: transcript,
        confidence: 1,
        language: "en",
        durationMs: 100,
        provider: "fixture",
        model: "submitted-wav-v1",
      })),
      moderate: vi.fn(async (_text: string) => clean),
      generateStory: vi.fn(),
      generateCandidate: vi.fn(async () => ({
        storyBeat: "The rabbit lights the path with a paper star.",
        childSafeCaption: "A star lights the path.",
        imagePrompt,
        nextTurnPrompt: "Who follows the light?",
        continuitySummary: summary,
        safetyDisposition: "allowed",
      })),
      generateImage: vi.fn(async (): Promise<unknown> => ({ art: "stars" })),
      reviewImage: vi.fn(async () => clean),
    },
  } satisfies ChapterTurnProcessingDependencies;
  const run = (enablePrivate = true) =>
    runChapterTurnBatch(enablePrivate ? { ...deps, privateIllustration } : deps, stop.signal);
  return { deps, privateIllustration, events, lease, metadata, stop, run };
}

beforeEach(() => {
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("NODE_ENV", "test");
});
afterEach(() => vi.unstubAllEnvs());

describe("submitted turn private illustration", () => {
  it("keeps the injected private path disabled in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const { deps, privateIllustration, events, run } = fixture();
    await run();
    expect(events).toEqual([]);
    expect(privateIllustration.image.generate).not.toHaveBeenCalled();
    expect(deps.providers.generateImage).not.toHaveBeenCalled();
    expect(deps.queue.finish).not.toHaveBeenCalled();
  });

  it("keeps the catalogue provider from supplying a private reference", async () => {
    const { deps, run } = fixture();
    deps.providers.generateImage.mockResolvedValueOnce({
      art: "stars",
      illustration: { sha256, version },
    });
    await run(false);
    expect(deps.providers.reviewImage).not.toHaveBeenCalled();
    expect(deps.queue.finish).not.toHaveBeenCalled();
    expect(deps.queue.fail).toHaveBeenCalledWith(
      expect.objectContaining({ code: "invalid_output" }),
      expect.any(AbortSignal),
    );
  });

  it("blocks a flagged story prompt before calling either image provider", async () => {
    const { deps, events, run } = fixture();
    deps.providers.moderate.mockResolvedValueOnce({ flagged: false, categories: [] });
    deps.providers.moderate.mockResolvedValueOnce({ flagged: true, categories: ["violence"] });
    await run();
    expect(events).toEqual([]);
    expect(deps.providers.generateImage).not.toHaveBeenCalled();
    expect(deps.queue.finish).not.toHaveBeenCalled();
    expect(deps.queue.fail).toHaveBeenCalledWith(
      expect.objectContaining({ code: "blocked" }),
      expect.any(AbortSignal),
    );
  });

  it("settles unsafe bytes as blocked and records both actual provider outcomes", async () => {
    const { deps, privateIllustration, events, run } = fixture();
    privateIllustration.safety.moderateImage.mockResolvedValueOnce({
      sha256,
      flagged: true,
      categories: ["violence"],
    });
    await run();
    expect(events).toEqual(["generate"]);
    expect(deps.providers.generateImage).not.toHaveBeenCalled();
    expect(deps.queue.finish).not.toHaveBeenCalled();
    const failure = deps.queue.fail.mock.calls[0]?.[0];
    expect(failure?.code).toBe("blocked");
    expect(failure?.usage.slice(-2)).toMatchObject([
      { stage: "image", status: "succeeded", units: 1 },
      { stage: "image_safety", status: "blocked", units: 1 },
    ]);
  });

  it.each(["reserve-illustration", "confirm-illustration"])(
    "never finishes or retries an explicit %s denial",
    async (denial) => {
      const { deps, privateIllustration, run } = fixture();
      const reply = privateIllustration.fetchRequest.getMockImplementation()!;
      privateIllustration.fetchRequest.mockImplementation(async (url, init) => {
        const accepted = await reply(url, init);
        return String(url).endsWith(denial) ? Response.json({ accepted: false }) : accepted;
      });
      await run();
      expect(privateIllustration.fetchRequest).toHaveBeenCalledTimes(
        denial === "reserve-illustration" ? 1 : 2,
      );
      expect(privateIllustration.storage.store).toHaveBeenCalledTimes(
        denial === "reserve-illustration" ? 0 : 1,
      );
      expect(deps.queue.finish).not.toHaveBeenCalled();
      expect(deps.queue.fail.mock.calls[0]?.[0]).toMatchObject({ code: "interrupted" });
    },
  );

  it("abandons the turn when the authority revision changes during independent review", async () => {
    const { deps, privateIllustration, lease, run } = fixture();
    const reviewing = barrier();
    const verdict = barrier();
    privateIllustration.safety.moderateImage.mockImplementationOnce(async () => {
      reviewing.release();
      await verdict.reached;
      return { sha256, flagged: false, categories: [] };
    });
    const processing = run();
    await reviewing.reached;
    deps.queue.heartbeat.mockResolvedValue({
      job: { ...lease, seal: { ...lease.seal, authorityRevision: 2 } },
    });
    verdict.release();
    await processing;
    expect(privateIllustration.fetchRequest).not.toHaveBeenCalled();
    expect(privateIllustration.storage.store).not.toHaveBeenCalled();
    expect(deps.queue.finish).not.toHaveBeenCalled();
    expect(deps.queue.fail).not.toHaveBeenCalled();
  });

  it("stops at cancellation even when storage is still waiting on readback", async () => {
    const { deps, privateIllustration, events, stop, run } = fixture();
    const reading = barrier();
    const releaseRead = barrier();
    const readEnded = barrier();
    const store = privateIllustration.storage.store.getMockImplementation()!;
    privateIllustration.storage.store.mockImplementationOnce(async (input) => {
      const receipt = await store(input);
      reading.release();
      await releaseRead.reached;
      readEnded.release();
      return receipt;
    });
    const processing = run();
    await reading.reached;
    stop.abort();
    await processing;
    releaseRead.release();
    await readEnded.reached;
    expect(events).toEqual(["generate", "review", "reserve-illustration", "readback"]);
    expect(deps.queue.finish).not.toHaveBeenCalled();
    expect(deps.queue.fail).not.toHaveBeenCalled();
  });

  it("rechecks authority before retrying a lost confirmation reply", async () => {
    const { deps, privateIllustration, events, run } = fixture();
    const reply = privateIllustration.fetchRequest.getMockImplementation()!;
    privateIllustration.fetchRequest.mockImplementation(async (url, init) => {
      const accepted = await reply(url, init);
      if (!String(url).endsWith("confirm-illustration")) return accepted;
      deps.queue.heartbeat.mockResolvedValue({ job: null });
      return new Response(null, { status: 503 });
    });
    await run();
    expect(events).toEqual([
      "generate",
      "review",
      "reserve-illustration",
      "readback",
      "confirm-illustration",
    ]);
    expect(deps.queue.finish).not.toHaveBeenCalled();
    expect(deps.queue.fail).not.toHaveBeenCalled();
  });

  it("retries lost reserve, confirm and finish receipts without regenerating or rereading", async () => {
    const { deps, privateIllustration, events, lease, run } = fixture();
    const sent = new Set<string>();
    const reply = privateIllustration.fetchRequest.getMockImplementation()!;
    privateIllustration.fetchRequest.mockImplementation(async (url, init) => {
      const accepted = await reply(url, init);
      const body = String(init?.body);
      if (sent.has(body)) return accepted;
      sent.add(body);
      return new Response(null, { status: 503 });
    });
    const finish = deps.queue.finish.getMockImplementation()!;
    deps.queue.finish.mockImplementationOnce(async (...args) => {
      await finish(...args);
      throw new Error("lost settlement reply");
    });
    await run();
    expect(events).toEqual([
      "generate",
      "review",
      "reserve-illustration",
      "reserve-illustration",
      "readback",
      "confirm-illustration",
      "confirm-illustration",
      "finish",
      "finish",
    ]);
    expect(deps.providers.generateImage).not.toHaveBeenCalled();
    expect(deps.providers.reviewImage).not.toHaveBeenCalled();
    expect(deps.queue.fail).not.toHaveBeenCalled();
    expect(deps.providers.moderate.mock.calls[1]?.[0]).toContain(imagePrompt);
    expect(privateIllustration.image.generate).toHaveBeenCalledWith(
      { prompt: imagePrompt, sessionId: lease.seal.track.chapterId, turnId: lease.seal.turnId },
      expect.any(AbortSignal),
    );
    const output = deps.queue.finish.mock.calls[0]?.[0].output;
    expect(output?.image).toEqual({ art: "stars", illustration: { sha256, version } });
    expect(output?.usage.slice(-2)).toMatchObject([
      { stage: "image", status: "succeeded", units: 1 },
      { stage: "image_safety", status: "succeeded", units: 1 },
    ]);
    expect(deps.queue.finish.mock.calls[1]?.[0]).toEqual(deps.queue.finish.mock.calls[0]?.[0]);
  });
});

describe("submitted turn with a marked local illustration store", () => {
  let scratch: string;
  let rootDirectory: string;
  let expectedId: string;

  beforeEach(async () => {
    scratch = await mkdtemp(join(tmpdir(), "storytime-turn-illustration-"));
    rootDirectory = join(scratch, "bound");
    expectedId = await provisionLocalIllustrationStore(rootDirectory);
  });

  afterEach(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  function markedFixture(directory = rootDirectory) {
    const base = fixture();
    const { siteUrl, secret, image, safety } = base.privateIllustration;
    const binding = { rootDirectory: directory, expectedId };
    const fetchRequest = vi.fn<typeof fetch>(async () => Response.json({ accepted: true }));
    return {
      ...base,
      binding,
      fetchRequest,
      run: () =>
        runChapterTurnBatch(
          {
            ...base.deps,
            privateIllustration: {
              siteUrl,
              secret,
              image,
              safety,
              fetchRequest,
              localIllustrationStore: binding,
            },
          },
          base.stop.signal,
        ),
    };
  }

  it("writes and reads the verified store and retries lost callbacks with the same ID", async () => {
    const { binding, deps, fetchRequest, lease, metadata, privateIllustration, run } =
      markedFixture();
    const accepted = new Set<string>();
    fetchRequest.mockImplementation(async (_url, init) => {
      const body = String(init?.body);
      if (accepted.has(body)) return Response.json({ accepted: true });
      accepted.add(body);
      return new Response(null, { status: 503 });
    });

    await run();

    const { jobId, workerId, leaseToken } = lease;
    const bindingFields = { jobId, workerId, leaseToken, localStoreId: expectedId };
    const callbacks = fetchRequest.mock.calls.map(([url, init]) => ({
      path: new URL(String(url)).pathname,
      body: JSON.parse(String(init?.body)) as unknown,
    }));
    const confirmation = chapterIllustrationRequests.confirm.parse(callbacks[2]?.body);
    const { version } = confirmation.image;
    expect(callbacks).toEqual([
      {
        path: "/internal/chapter-turn/reserve-illustration",
        body: { ...bindingFields, image: metadata },
      },
      {
        path: "/internal/chapter-turn/reserve-illustration",
        body: { ...bindingFields, image: metadata },
      },
      {
        path: "/internal/chapter-turn/confirm-illustration",
        body: { ...bindingFields, image: { ...metadata, version } },
      },
      {
        path: "/internal/chapter-turn/confirm-illustration",
        body: { ...bindingFields, image: { ...metadata, version } },
      },
    ]);
    const reopened = createLocalIllustrationStorage(binding);
    await expect(buffer(await reopened.readPinned(confirmation.image))).resolves.toEqual(bytes);
    expect(privateIllustration.image.generate).toHaveBeenCalledTimes(1);
    expect(privateIllustration.storage.store).not.toHaveBeenCalled();
    expect(deps.providers.generateImage).not.toHaveBeenCalled();
    expect(deps.queue.fail).not.toHaveBeenCalled();
    expect(deps.queue.finish).toHaveBeenCalledTimes(1);
    const output = deps.queue.finish.mock.calls[0]?.[0].output;
    expect(output?.image).toEqual({ art: "stars", illustration: { sha256, version } });
    expect(output?.usage.slice(-2)).toMatchObject([
      { stage: "image", status: "succeeded", units: 1 },
      { stage: "image_safety", status: "succeeded", units: 1 },
    ]);
  });

  it.each(["empty", "different"])(
    "refuses a %s directory before reserving or writing",
    async (state) => {
      const wrongDirectory = join(scratch, "wrong");
      if (state === "empty") await mkdir(wrongDirectory);
      else await provisionLocalIllustrationStore(wrongDirectory);
      const priorEntries = await readdir(wrongDirectory);
      const { deps, fetchRequest, privateIllustration, run } = markedFixture(wrongDirectory);

      await run();

      expect(fetchRequest).not.toHaveBeenCalled();
      expect(privateIllustration.storage.store).not.toHaveBeenCalled();
      expect(deps.providers.generateImage).not.toHaveBeenCalled();
      expect(deps.queue.finish).not.toHaveBeenCalled();
      expect(deps.queue.fail.mock.calls[0]?.[0].code).toBe("interrupted");
      await expect(readdir(wrongDirectory)).resolves.toEqual(priorEntries);
    },
  );

  it("refuses to write if the root is replaced after reservation", async () => {
    const { deps, fetchRequest, metadata, run } = markedFixture();
    const original = join(scratch, "original");
    fetchRequest.mockImplementationOnce(async () => {
      await rename(rootDirectory, original);
      await mkdir(rootDirectory);
      return Response.json({ accepted: true });
    });

    await run();

    expect(fetchRequest).toHaveBeenCalledTimes(1);
    expect(deps.queue.finish).not.toHaveBeenCalled();
    expect(deps.queue.fail.mock.calls[0]?.[0].code).toBe("interrupted");
    await expect(readdir(rootDirectory)).resolves.toEqual([]);
    await expect(
      new LocalPrivateReplayStorage({ rootDirectory: original }).head(metadata.key),
    ).resolves.toBeNull();
  });

  it("cannot publish a late write after a verified absence fence", async () => {
    const { binding, deps, fetchRequest, metadata, run } = markedFixture();
    const authorize = vi.fn(() => true);
    const purge = createLocalIllustrationStorage(binding);
    fetchRequest.mockImplementationOnce(async () => {
      await expect(purge.purgeKey({ ...metadata, version: null }, authorize)).resolves.toBe(
        "absent",
      );
      return Response.json({ accepted: true });
    });

    await run();

    expect(authorize).toHaveBeenCalledWith(null);
    expect(fetchRequest).toHaveBeenCalledTimes(1);
    expect(deps.queue.finish).not.toHaveBeenCalled();
    expect(deps.queue.fail.mock.calls[0]?.[0].code).toBe("interrupted");
    await expect(new LocalPrivateReplayStorage(binding).head(metadata.key)).resolves.toBeNull();
  });
});
