import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bootWorker } from "./index";
import type { ChapterPurgeClaim } from "./providers/chapterPurgeClient";
import type { ChapterTurnSeal } from "./providers/chapterTurnClient";
import {
  createLocalIllustrationStorage,
  provisionLocalIllustrationStore,
} from "./providers/storage/LocalIllustrationIdentity";
import { LocalPrivateReplayStorage } from "./providers/storage/PrivateReplayStorage";
import { seedSyntheticTurnSource } from "./providers/storage/SyntheticTurnHost";

const fixtureSecret = "synthetic-illustration-worker-fixture";
const fixtureStoreId = "77fb35f9-a384-4bea-8096-8aac8a3c5220";
const illustrationKey = `private/illustrations/v1/${"a".repeat(64)}.webp`;
const replayKey = "test/family-a/chapter-a/replay.mp4";
const fixtureBytes = Buffer.from("synthetic object fixture");
const metadata = {
  byteLength: fixtureBytes.length,
  sha256: createHash("sha256").update(fixtureBytes).digest("hex"),
};

async function* fixtureBody() {
  yield fixtureBytes;
}

let root: string;
let replayRoot: string;
let sourceRoot: string;
let stop: AbortController;
let rejectFetch: ReturnType<typeof vi.fn<typeof fetch>>;

async function seedTurn() {
  const seal = {
    status: "submitted",
    turnId: "turn-fixture",
    sealedBatonVersion: 2,
    authorityRevision: 1,
    track: {
      environment: "test",
      callId: "call-fixture",
      chapterId: "chapter-fixture",
      recordingId: "recording-fixture",
      segmentId: "segment-fixture",
      speaker: "child",
      participantSid: "PA_fixture",
      trackSid: "TR_fixture",
    },
    startMs: 100,
    endMs: 200,
  } satisfies ChapterTurnSeal;
  const sampleRate = 16_000;
  await mkdir(sourceRoot);
  await seedSyntheticTurnSource(sourceRoot, seal, {
    firstSampleAtMs: seal.startMs,
    sampleRate,
    pcm: Buffer.alloc(((seal.endMs - seal.startMs) * sampleRate * 2) / 1_000),
  });
}

beforeEach(async () => {
  for (const setting of [
    "STORYTIME_WORKER_AUTOSTART",
    "STORYTIME_CALL_NOTIFICATIONS",
    "STORYTIME_PROCESSOR_DELETION",
    "STORYTIME_CHAPTER_COMPOSITION",
    "STORYTIME_CHAPTER_CAPTURE_IMPORT",
    "STORYTIME_CHAPTER_RETENTION",
    "STORYTIME_CHAPTER_PURGE",
    "STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE",
    "STORYTIME_SYNTHETIC_TURN_SOURCE_ROOT",
    "CHAPTER_CAPTURE_PRODUCER_STATE_ROOT",
    "CHAPTER_TURN_PROCESSING",
    "R2_BUCKET_PRIVATE",
  ]) {
    vi.stubEnv(setting, undefined);
  }
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("AI_MODE", "mock");
  vi.stubEnv("CONVEX_SITE_URL", "http://127.0.0.1:3211");
  vi.stubEnv("CHAPTER_PURGE_WORKER_SECRET", fixtureSecret);
  vi.stubEnv("CHAPTER_TURN_WORKER_SECRET", fixtureSecret);
  vi.stubEnv("CHAPTER_COMPOSITION_WORKER_SECRET", fixtureSecret);
  vi.stubEnv("COMPOSITION_CONCURRENCY", "1");
  root = await mkdtemp(join(tmpdir(), "storytime-illustration-boot-"));
  replayRoot = join(root, "replay");
  sourceRoot = join(root, "turn-source");
  vi.stubEnv("STORYTIME_REPLAY_ROOT", replayRoot);
  vi.stubEnv("CHAPTER_COMPOSITION_SCRATCH_ROOT", join(root, "scratch"));
  vi.stubEnv("CHAPTER_COMPOSITION_FONT_PATH", join(root, "font.ttf"));
  stop = new AbortController();
  rejectFetch = vi.fn<typeof fetch>(async () => {
    stop.abort();
    throw new Error("Unexpected worker poll");
  });
});

afterEach(async () => {
  stop.abort();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe("synthetic illustration worker startup", () => {
  it("remains idle without a worker opt-in", () => {
    expect(bootWorker({ fetchRequest: rejectFetch })).toBeUndefined();
    expect(rejectFetch).not.toHaveBeenCalled();
  });

  it.each([
    ["APP_ENV", "preview"],
    ["NODE_ENV", "production"],
    ["NODE_ENV", "development"],
    ["AI_MODE", "live"],
    ["R2_BUCKET_PRIVATE", "fixture-bucket"],
    ["CONVEX_SITE_URL", "https://example.convex.site"],
    ["CONVEX_SITE_URL", "http://localhost:3211/prefix"],
  ])("rejects unsafe %s=%s before polling", (name, value) => {
    vi.stubEnv("STORYTIME_CHAPTER_PURGE", "1");
    vi.stubEnv("STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE", fixtureStoreId);
    vi.stubEnv(name, value);
    expect(() => bootWorker({ fetchRequest: rejectFetch })).toThrow(
      "synthetic_worker_sandbox_configuration_invalid",
    );
    expect(rejectFetch).not.toHaveBeenCalled();
  });

  it("rejects a blank store generation before polling", () => {
    vi.stubEnv("STORYTIME_CHAPTER_PURGE", "1");
    vi.stubEnv("STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE", "");
    expect(() => bootWorker({ fetchRequest: rejectFetch })).toThrow(
      "synthetic_illustration_store_configuration_invalid",
    );
    expect(rejectFetch).not.toHaveBeenCalled();
  });

  it.each(["composition only", "composition and purge"] as const)(
    "verifies the store before %s can poll",
    async (mode) => {
      vi.stubEnv("STORYTIME_CHAPTER_COMPOSITION", "1");
      const mixed = mode === "composition and purge";
      if (mixed) vi.stubEnv("STORYTIME_CHAPTER_PURGE", "1");
      vi.stubEnv("STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE", fixtureStoreId);
      await expect(bootWorker({ signal: stop.signal, fetchRequest: rejectFetch })).rejects.toThrow(
        "PRIVATE_ILLUSTRATION_STORE_IDENTITY_UNAVAILABLE",
      );
      expect(rejectFetch).not.toHaveBeenCalled();

      const expectedId = await provisionLocalIllustrationStore(replayRoot);
      vi.stubEnv("STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE", expectedId);
      const polls: string[] = [];
      const fetchRequest = vi.fn<typeof fetch>(async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === "/internal/chapter-composition") {
          const { op } = JSON.parse(String(init?.body)) as { op: string };
          polls.push(op);
        } else {
          polls.push(path);
        }
        if (polls.length === (mixed ? 3 : 2)) stop.abort();
        return Response.json(path === "/internal/chapter-purge/list-ready" ? [] : null);
      });
      await bootWorker({ signal: stop.signal, fetchRequest });
      expect(polls.sort()).toEqual([
        ...(mixed ? ["/internal/chapter-purge/list-ready"] : []),
        "claim",
        "claimOrphan",
      ]);
    },
  );

  it.each(["", "relative/replay", undefined])("requires an absolute replay root (%s)", (path) => {
    vi.stubEnv("STORYTIME_CHAPTER_PURGE", "1");
    vi.stubEnv("STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE", fixtureStoreId);
    vi.stubEnv("STORYTIME_REPLAY_ROOT", path);
    expect(() => bootWorker({ fetchRequest: rejectFetch })).toThrow(
      "synthetic_illustration_store_configuration_invalid",
    );
    expect(rejectFetch).not.toHaveBeenCalled();
  });

  it.each(["missing root", "missing marker", "wrong generation", "malformed generation"])(
    "rejects a store with %s before polling and leaves its directory contents intact",
    async (variant) => {
      vi.stubEnv("STORYTIME_CHAPTER_PURGE", "1");
      vi.stubEnv(
        "STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE",
        variant === "malformed generation" ? "invalid-generation" : fixtureStoreId,
      );
      if (variant === "missing marker") await mkdir(replayRoot);
      if (variant === "wrong generation" || variant === "malformed generation") {
        await provisionLocalIllustrationStore(replayRoot);
      }
      const directory = variant === "missing root" ? root : replayRoot;
      const contents = await readdir(directory);
      await expect(bootWorker({ signal: stop.signal, fetchRequest: rejectFetch })).rejects.toThrow(
        "PRIVATE_ILLUSTRATION_STORE_IDENTITY_UNAVAILABLE",
      );
      expect(rejectFetch).not.toHaveBeenCalled();
      expect(await readdir(directory)).toEqual(contents);
    },
  );

  it("rejects two sources instead of choosing one", () => {
    vi.stubEnv("CHAPTER_TURN_PROCESSING", "synthetic");
    vi.stubEnv("STORYTIME_SYNTHETIC_TURN_SOURCE_ROOT", sourceRoot);
    const submittedTurnSource = vi.fn(async () => null);
    expect(() => bootWorker({ submittedTurnSource, fetchRequest: rejectFetch })).toThrow(
      "chapter_turn_sandbox_configuration_invalid",
    );
    expect(submittedTurnSource).not.toHaveBeenCalled();
    expect(rejectFetch).not.toHaveBeenCalled();
  });

  it("rejects an explicit source root without synthetic turn processing", () => {
    vi.stubEnv("STORYTIME_SYNTHETIC_TURN_SOURCE_ROOT", sourceRoot);
    expect(() => bootWorker({ fetchRequest: rejectFetch })).toThrow(
      "chapter_turn_sandbox_configuration_invalid",
    );
    expect(rejectFetch).not.toHaveBeenCalled();
  });

  it.each(["", "relative/source"])("rejects a nonabsolute source root (%s)", (path) => {
    vi.stubEnv("CHAPTER_TURN_PROCESSING", "synthetic");
    vi.stubEnv("STORYTIME_SYNTHETIC_TURN_SOURCE_ROOT", path);
    expect(() => bootWorker({ fetchRequest: rejectFetch })).toThrow(
      "chapter_turn_sandbox_configuration_invalid",
    );
    expect(rejectFetch).not.toHaveBeenCalled();
  });

  it("rejects a missing source root before polling or creating it", async () => {
    vi.stubEnv("CHAPTER_TURN_PROCESSING", "synthetic");
    vi.stubEnv("STORYTIME_SYNTHETIC_TURN_SOURCE_ROOT", sourceRoot);
    await expect(bootWorker({ signal: stop.signal, fetchRequest: rejectFetch })).rejects.toThrow(
      "synthetic_turn_unavailable",
    );
    expect(rejectFetch).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual([]);
  });

  it("rejects a regular file used as the source root before polling", async () => {
    await writeFile(sourceRoot, "synthetic fixture");
    vi.stubEnv("CHAPTER_TURN_PROCESSING", "synthetic");
    vi.stubEnv("STORYTIME_SYNTHETIC_TURN_SOURCE_ROOT", sourceRoot);
    await expect(bootWorker({ signal: stop.signal, fetchRequest: rejectFetch })).rejects.toThrow(
      "synthetic_turn_unavailable",
    );
    expect(rejectFetch).not.toHaveBeenCalled();
  });

  it("rejects an unseeded source root before polling", async () => {
    await mkdir(sourceRoot);
    vi.stubEnv("CHAPTER_TURN_PROCESSING", "synthetic");
    vi.stubEnv("STORYTIME_SYNTHETIC_TURN_SOURCE_ROOT", sourceRoot);
    await expect(bootWorker({ signal: stop.signal, fetchRequest: rejectFetch })).rejects.toThrow(
      "synthetic_turn_unavailable",
    );
    expect(rejectFetch).not.toHaveBeenCalled();
    expect(await readdir(sourceRoot)).toEqual([]);
  });

  it("polls with an independently seeded source root and shuts down on abort", async () => {
    await seedTurn();
    vi.stubEnv("CHAPTER_TURN_PROCESSING", "synthetic");
    vi.stubEnv("STORYTIME_SYNTHETIC_TURN_SOURCE_ROOT", sourceRoot);
    const entries = await readdir(sourceRoot);
    const polls: string[] = [];
    const fetchRequest = vi.fn<typeof fetch>(async (input) => {
      polls.push(new URL(String(input)).pathname);
      stop.abort();
      return Response.json({ jobIds: [] });
    });
    await bootWorker({ signal: stop.signal, fetchRequest });
    expect(polls).toEqual(["/internal/chapter-turn/list-ready"]);
    expect(await readdir(sourceRoot)).toEqual(entries);
  });

  it("keeps both loops idle when the host has already aborted", async () => {
    await seedTurn();
    const expectedId = await provisionLocalIllustrationStore(replayRoot);
    vi.stubEnv("CHAPTER_TURN_PROCESSING", "synthetic");
    vi.stubEnv("STORYTIME_CHAPTER_PURGE", "1");
    vi.stubEnv("STORYTIME_SYNTHETIC_TURN_SOURCE_ROOT", sourceRoot);
    vi.stubEnv("STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE", expectedId);
    stop.abort();
    await bootWorker({ signal: stop.signal, fetchRequest: rejectFetch });
    expect(rejectFetch).not.toHaveBeenCalled();
  });

  it.each(["matching", "different"])(
    "handles a marked purge with a %s store generation",
    async (generation) => {
      const expectedId = await provisionLocalIllustrationStore(replayRoot);
      vi.stubEnv("STORYTIME_CHAPTER_PURGE", "1");
      vi.stubEnv("STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE", expectedId);
      const illustrationStorage = createLocalIllustrationStorage({
        rootDirectory: replayRoot,
        expectedId,
      });
      const illustration = await illustrationStorage.createImmutable(
        illustrationKey,
        fixtureBody(),
        metadata,
      );
      const replayStorage = new LocalPrivateReplayStorage({ rootDirectory: replayRoot });
      const replay = await replayStorage.createImmutable(replayKey, fixtureBody(), metadata);
      const fence = { deletionId: "deletion-a", targetId: "target-a", attempt: 1 };
      const matching = generation === "matching";
      const claim = {
        fence,
        target: {
          kind: "object",
          key: illustrationKey,
          versionId: illustration.version,
          localStoreId: matching ? expectedId : fixtureStoreId,
          ...metadata,
        },
      } satisfies ChapterPurgeClaim;
      const requests: Array<[string, unknown]> = [];
      const fetchRequest = vi.fn<typeof fetch>(async (input, init) => {
        const path = new URL(String(input)).pathname;
        requests.push([path, JSON.parse(String(init?.body)) as unknown]);
        switch (path) {
          case "/internal/chapter-purge/list-ready":
            return Response.json([fence.deletionId]);
          case "/internal/chapter-purge/claim":
            return Response.json(claim);
          case "/internal/chapter-purge/heartbeat":
          case "/internal/chapter-purge/authorize":
            return Response.json(true);
          case "/internal/chapter-purge/commit":
            return Response.json("committed");
          case "/internal/chapter-purge/reconcile":
            stop.abort();
            return Response.json(matching ? "completed" : "partial");
          default:
            return rejectFetch(input, init);
        }
      });

      await bootWorker({ signal: stop.signal, fetchRequest });

      expect(requests).toEqual([
        ["/internal/chapter-purge/list-ready", { limit: 16, cursor: null }],
        ["/internal/chapter-purge/claim", { deletionId: fence.deletionId, captureEnabled: false }],
        ["/internal/chapter-purge/heartbeat", { fence }],
        ...(matching
          ? [["/internal/chapter-purge/authorize", { fence, versionId: illustration.version }]]
          : []),
        ["/internal/chapter-purge/commit", { fence, outcome: matching ? "deleted" : "retryable" }],
        ["/internal/chapter-purge/reconcile", { deletionId: fence.deletionId }],
      ]);
      expect(await replayStorage.head(illustrationKey, illustration.version)).toEqual(
        matching ? null : illustration,
      );
      expect(await replayStorage.head(replayKey, replay.version)).toEqual(replay);
    },
  );
});
