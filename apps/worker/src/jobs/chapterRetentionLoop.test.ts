import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bootWorker } from "../index";
import { createChapterRetentionClient } from "../providers/chapterRetentionClient";
import {
  chapterCaptureBasename,
  LocalChapterCaptureSource,
} from "../providers/storage/ChapterCaptureSource";
import { LocalPrivateReplayStorage } from "../providers/storage/PrivateReplayStorage";
import type {
  ChapterCaptureAdmission,
  ChapterCaptureCandidate,
  ChapterCaptureManifest,
} from "./chapterCaptureImport";
import type {
  ChapterRetentionFence,
  ChapterRetentionJob,
  ChapterRetentionLease,
  VerifiedChapterInput,
} from "./chapterRetention";
import { runChapterCaptureBatch, runChapterRetentionBatch } from "./chapterRetentionLoop";

const controlled = vi.hoisted(() => ({
  heartbeatWait: undefined as ((signal: AbortSignal) => Promise<void>) | undefined,
}));
vi.mock("node:timers/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:timers/promises")>();
  return {
    ...actual,
    setTimeout<T>(ms: number, value: T, options?: { signal?: AbortSignal }) {
      if (ms === 15_000 && controlled.heartbeatWait && options?.signal) {
        return controlled.heartbeatWait(options.signal).then(() => value);
      }
      return actual.setTimeout(ms, value, options);
    },
  };
});

const site = "http://127.0.0.1:3211";
const secret = "synthetic-retention-credential-example";
const now = 70_000;
const jobId = "retention-job-1";
let root: string;
let scratchRoot: string;
let sourceRoot: string;
let replayRoot: string;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("NODE_ENV", "test");
  root = await mkdtemp(join(tmpdir(), "storytime-retention-loop-"));
  scratchRoot = join(root, "scratch");
  sourceRoot = join(root, "source");
  replayRoot = join(root, "private");
  await Promise.all([mkdir(sourceRoot), mkdir(scratchRoot)]);
});

afterEach(async () => {
  controlled.heartbeatWait = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

function barrier() {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { reached, release };
}

function syntheticAudio(): Buffer {
  const sampleRate = 8_000;
  const sampleBytes = 2;
  const length = sampleRate * sampleBytes;
  const wav = Buffer.alloc(44 + length);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.byteLength - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(length, 28);
  wav.writeUInt16LE(sampleBytes, 32);
  wav.writeUInt16LE(sampleBytes * 8, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(length, 40);
  return wav;
}

async function fixture() {
  const bytes = syntheticAudio();
  const identity = {
    environment: "test",
    familyId: "family-1",
    chapterId: "chapter-1",
    callId: "call-1",
    recordingId: "recording-1",
    segmentId: "segment-1",
    participantSid: "PA_synthetic",
    trackSid: "TR_synthetic",
    egressId: "EG_synthetic",
    role: "remote",
    source: "microphone",
    generation: 1,
    transportAttempt: 1,
    authorityVersion: 1,
    objectKey: "private/chapter-1/segment-1-synthetic.wav",
  } as const;
  const manifest: ChapterCaptureManifest = {
    ...identity,
    schemaVersion: 1,
    firstSampleAt: 10_500,
    expectation: {
      kind: "audio",
      codec: "pcm_s16le",
      container: "wav",
      timebase: "1/8000",
      durationMs: 1_000,
      durationToleranceMs: 0,
      sizeBytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
  };
  const candidate: ChapterCaptureCandidate = {
    ...identity,
    objectKeyPrefix: "private/chapter-1/segment-1",
    recordingStartedAt: 10_000,
    recordingStoppedAt: 12_000,
    file: { sizeBytes: bytes.byteLength, durationMs: 1_000 },
  };
  const basename = chapterCaptureBasename(candidate);
  await Promise.all([
    writeFile(join(sourceRoot, basename + ".json"), JSON.stringify(manifest)),
    writeFile(join(sourceRoot, basename + ".body"), bytes),
  ]);
  const storage = new LocalPrivateReplayStorage({ rootDirectory: replayRoot });
  const source = new LocalChapterCaptureSource({ rootDirectory: sourceRoot, environment: "test" });
  let admission: ChapterCaptureAdmission | null = null;
  let state: "unadmitted" | "queued" | "leased" | "verified" | "cancelled" = "unadmitted";
  let currentJob: ChapterRetentionJob | null = null;
  let receipt: VerifiedChapterInput | null = null;
  let leaseUntil = 0;
  let expiresAt = 0;
  const commits: Array<{ fence: ChapterRetentionFence; receipt: VerifiedChapterInput }> = [];
  const operations: string[] = [];
  const captureCursors: unknown[] = [];
  const controls = {
    loseAdmissionRequest: false,
    loseClaimResponse: false,
    loseCommitResponse: false,
    revoked: false,
    receiptWrites: 0,
    heartbeatGate: undefined as (() => Promise<void>) | undefined,
  };
  const matches = (job: unknown) =>
    JSON.stringify(job) === JSON.stringify(currentJob) &&
    Date.now() < leaseUntil &&
    Date.now() < expiresAt &&
    !controls.revoked;
  const unavailable = () => new Response("synthetic private diagnostic", { status: 503 });
  const queue = createChapterRetentionClient(site, secret, async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe(site);
    expect(init).toMatchObject({ method: "POST", cache: "no-store", redirect: "error" });
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + secret);
    init?.signal?.throwIfAborted();
    const operation = url.pathname.replace("/internal/chapter-retention/", "");
    operations.push(operation);
    const request = JSON.parse(String(init?.body)) as Record<string, unknown>;
    switch (operation) {
      case "capture-list":
        captureCursors.push(request.cursor);
        return Response.json(
          request.cursor === "next-page"
            ? { candidates: [candidate], cursor: null }
            : { candidates: [], cursor: "next-page" },
        );
      case "capture-reserve":
        expect(request.manifest).toEqual(manifest);
        return Response.json(controls.revoked ? null : "capture-intent-1");
      case "capture-admit": {
        expect(request.intentId).toBe("capture-intent-1");
        if (controls.loseAdmissionRequest) {
          controls.loseAdmissionRequest = false;
          return unavailable();
        }
        const metadata = request.metadata as ChapterCaptureAdmission;
        expect(metadata).toMatchObject({
          objectKey: manifest.objectKey,
          expectation: manifest.expectation,
        });
        expect(metadata.objectVersion).toBe((await storage.head(metadata.objectKey))?.version);
        if (admission) {
          expect(metadata).toEqual(admission);
          return Response.json("duplicate");
        }
        admission = metadata;
        state = "queued";
        return Response.json("admitted");
      }
      case "list":
        return Response.json(state === "queued" ? [jobId] : []);
      case "claim": {
        expect(request.jobId).toBe(jobId);
        if (state !== "queued" || controls.revoked) return Response.json(null);
        const attempt = (currentJob?.attempt ?? 0) + 1;
        currentJob = { environment: "test", jobId, leaseId: "attempt-" + attempt, attempt };
        state = "leased";
        leaseUntil = Date.now() + 60_000;
        expiresAt = Date.now() + 660_000;
        if (controls.loseClaimResponse) {
          controls.loseClaimResponse = false;
          return unavailable();
        }
        return Response.json(currentJob);
      }
      case "heartbeat":
        await controls.heartbeatGate?.();
        if (!matches(request.job) || state !== "leased") return Response.json(false);
        leaseUntil = Math.min(expiresAt, Date.now() + 60_000);
        return Response.json(true);
      case "load": {
        if (!matches(request.job) || !currentJob || !admission) return Response.json(null);
        const lease: ChapterRetentionLease = {
          job: currentJob,
          authority: "allowed",
          authorityVersion: 1,
          expiresAt,
          binding: {
            environment: identity.environment,
            familyId: identity.familyId,
            chapterId: identity.chapterId,
            callId: identity.callId,
            recordingId: identity.recordingId,
            segmentId: identity.segmentId,
            role: identity.role,
            source: identity.source,
            trackSid: identity.trackSid,
            egressId: identity.egressId,
            objectKey: identity.objectKey,
            objectVersion: admission.objectVersion,
            generation: identity.generation,
            offsetMs: manifest.firstSampleAt - candidate.recordingStartedAt,
          },
          expectation: manifest.expectation,
          receipt,
        };
        return Response.json(lease);
      }
      case "commit": {
        const command = request as (typeof commits)[number];
        commits.push(command);
        if (!matches(command.fence.job) || command.fence.expiresAt !== expiresAt)
          return Response.json("stale");
        if (receipt) {
          expect(command.receipt).toEqual(receipt);
          return Response.json("duplicate");
        }
        receipt = command.receipt;
        controls.receiptWrites++;
        state = "verified";
        if (controls.loseCommitResponse) {
          controls.loseCommitResponse = false;
          return unavailable();
        }
        return Response.json("committed");
      }
      case "fail":
        return Response.json(false);
      default:
        throw new Error("unexpected fixture operation");
    }
  });
  const stop = new AbortController();
  const dependencies = { queue, storage, scratchRoot, environment: "test" as const };
  return {
    queue,
    storage,
    source,
    controls,
    operations,
    commits,
    manifest,
    captureCursors,
    stop,
    dependencies,
    readState: () => ({ state, receipt, currentJob, leaseUntil, expiresAt }),
    expireCrashedLease() {
      expect(state).toBe("leased");
      expect(Date.now()).toBeGreaterThan(leaseUntil);
      state = controls.revoked ? "cancelled" : "queued";
    },
    import: () => runChapterCaptureBatch({ queue, source, storage }, stop.signal, "next-page"),
    verify: () => runChapterRetentionBatch(dependencies, stop.signal),
  };
}

describe("chapter retention service lanes", () => {
  it("imports exact synthetic bytes, recovers a seal, verifies and retries the same commit", async () => {
    const f = await fixture();
    const capture = { queue: f.queue, source: f.source, storage: f.storage };
    const open = vi.spyOn(f.source, "openBody");
    const next = await runChapterCaptureBatch(capture, f.stop.signal);
    expect(next).toBe("next-page");
    f.controls.loseAdmissionRequest = true;
    expect(await runChapterCaptureBatch(capture, f.stop.signal, next)).toBeNull();
    expect(f.readState().state).toBe("unadmitted");
    const installed = await f.storage.head(f.manifest.objectKey);
    expect(installed).toMatchObject({ sha256: f.manifest.expectation.sha256 });
    expect(await f.import()).toBeNull();
    expect(f.captureCursors).toEqual([undefined, "next-page", "next-page"]);
    expect(open).toHaveBeenCalledTimes(1);
    expect(await f.storage.head(f.manifest.objectKey)).toEqual(installed);

    f.controls.loseCommitResponse = true;
    await f.verify();
    await f.verify();
    expect(f.operations.slice(-9)).toEqual([
      "list",
      "claim",
      "heartbeat",
      "load",
      "load",
      "load",
      "commit",
      "commit",
      "list",
    ]);
    expect(f.readState().receipt).toMatchObject({
      binding: { objectVersion: installed?.version, offsetMs: 500 },
      evidence: { decoded: true, scratchRemoved: true, sha256: f.manifest.expectation.sha256 },
    });
    expect(f.controls.receiptWrites).toBe(1);
    expect(f.commits[1]).toEqual(f.commits[0]);
    expect(await readdir(scratchRoot)).toEqual([]);
  }, 25_000);

  it("restarts after a lost claim and only commits under the recovered attempt", async () => {
    const f = await fixture();
    await f.import();
    f.controls.loseClaimResponse = true;
    await expect(f.verify()).rejects.toThrow("chapter_retention_service_request_failed");
    const crashed = f.readState();
    expect(crashed.currentJob?.attempt).toBe(1);
    const restarted = new AbortController();
    await runChapterRetentionBatch(f.dependencies, restarted.signal);
    expect(f.commits).toEqual([]);
    vi.setSystemTime(crashed.leaseUntil + 1);
    f.expireCrashedLease();
    await runChapterRetentionBatch(f.dependencies, restarted.signal);
    expect(f.commits).toHaveLength(1);
    expect(f.commits[0]?.fence.job.attempt).toBe(2);
    expect(f.controls.receiptWrites).toBe(1);
    expect(await readdir(scratchRoot)).toEqual([]);
  }, 25_000);

  it.each(["revoked", "expired"] as const)(
    "stops before opening bytes when the lease is %s",
    async (loss) => {
      const f = await fixture();
      await f.import();
      const entered = barrier();
      const release = barrier();
      const head = f.storage.head.bind(f.storage);
      vi.spyOn(f.storage, "head").mockImplementation(async (key, version) => {
        entered.release();
        await release.reached;
        return head(key, version);
      });
      const opened = vi.spyOn(f.storage, "readPinned");
      const work = f.verify();
      try {
        await entered.reached;
        if (loss === "revoked") f.controls.revoked = true;
        else vi.setSystemTime(f.readState().expiresAt);
      } finally {
        release.release();
        await work;
      }
      expect(opened).not.toHaveBeenCalled();
      expect(f.commits).toEqual([]);
      expect(await readdir(scratchRoot)).toEqual([]);
    },
  );

  it("keeps the deadline stable and drains a delayed heartbeat that loses authority", async () => {
    const f = await fixture();
    await f.import();
    const headStarted = barrier();
    const headRelease = barrier();
    const firstRenewal = barrier();
    const secondRenewal = barrier();
    const firstRenewed = barrier();
    const heartbeatEntered = barrier();
    const heartbeatRelease = barrier();
    const head = f.storage.head.bind(f.storage);
    vi.spyOn(f.storage, "head").mockImplementation(async (key, version) => {
      headStarted.release();
      await headRelease.reached;
      return head(key, version);
    });
    let waits = 0;
    controlled.heartbeatWait = (signal) => {
      if (signal.aborted) return Promise.reject(signal.reason);
      if (waits++ === 0) return firstRenewal.reached;
      firstRenewed.release();
      return secondRenewal.reached;
    };
    const work = f.verify();
    try {
      await headStarted.reached;
      const initial = f.readState();
      vi.setSystemTime(now + 15_000);
      firstRenewal.release();
      await firstRenewed.reached;
      const renewed = f.readState();
      expect(renewed.leaseUntil).toBe(initial.leaseUntil + 15_000);
      expect(renewed.expiresAt).toBe(initial.expiresAt);
      vi.setSystemTime(now + 30_000);
      f.controls.heartbeatGate = async () => {
        heartbeatEntered.release();
        await heartbeatRelease.reached;
      };
      secondRenewal.release();
      await heartbeatEntered.reached;
      f.controls.revoked = true;
      expect(f.readState().expiresAt).toEqual(initial.expiresAt);
      heartbeatRelease.release();
      headRelease.release();
      await work;
      expect(f.readState().leaseUntil).toEqual(renewed.leaseUntil);
    } finally {
      firstRenewal.release();
      secondRenewal.release();
      heartbeatRelease.release();
      headRelease.release();
      await work;
    }
    expect(f.operations.filter((operation) => operation === "heartbeat")).toEqual([
      "heartbeat",
      "heartbeat",
      "heartbeat",
    ]);
    expect(f.commits).toEqual([]);
  });
});

describe("chapter worker startup", () => {
  function configure() {
    vi.stubEnv("R2_BUCKET_PRIVATE", undefined);
    vi.stubEnv("CONVEX_SITE_URL", site);
    vi.stubEnv("STORYTIME_REPLAY_ROOT", replayRoot);
    vi.stubEnv("STORYTIME_CHAPTER_CAPTURE_IMPORT", "1");
    vi.stubEnv("STORYTIME_CHAPTER_RETENTION", "1");
    vi.stubEnv("STORYTIME_CHAPTER_PURGE", "1");
    vi.stubEnv("STORYTIME_CHAPTER_COMPOSITION", "1");
    vi.stubEnv("CHAPTER_CAPTURE_SOURCE_ROOT", sourceRoot);
    vi.stubEnv("CHAPTER_CAPTURE_PRODUCER_STATE_ROOT", join(root, "producer-state"));
    vi.stubEnv("CHAPTER_RETENTION_SCRATCH_ROOT", scratchRoot);
    vi.stubEnv("CHAPTER_RETENTION_WORKER_SECRET", secret);
    vi.stubEnv("CHAPTER_PURGE_WORKER_SECRET", "synthetic-purge-credential-example");
    vi.stubEnv("CHAPTER_COMPOSITION_WORKER_SECRET", "synthetic-composition-credential-example");
    vi.stubEnv("CHAPTER_COMPOSITION_SCRATCH_ROOT", scratchRoot);
    vi.stubEnv("CHAPTER_COMPOSITION_FONT_PATH", join(root, "font.ttf"));
  }

  it.each([true, false])(
    "launches and drains all configured lanes with source closure set to %s",
    async (captureEnabled) => {
      configure();
      if (!captureEnabled) vi.stubEnv("CHAPTER_CAPTURE_PRODUCER_STATE_ROOT", undefined);
      const started = barrier();
      const paths: string[] = [];
      const aborted: string[] = [];
      let purgeClaim: unknown;
      const before = process.listeners("SIGTERM");
      vi.stubGlobal("fetch", (url: URL, init: RequestInit) => {
        const path = url.pathname;
        if (path === "/internal/chapter-purge/list-ready") {
          return Promise.resolve(Response.json(["deletion-1"]));
        }
        if (path === "/internal/chapter-purge/claim") {
          purgeClaim = JSON.parse(String(init.body));
        }
        paths.push(path);
        if (paths.length === 5) started.release();
        return new Promise((resolve) =>
          init.signal?.addEventListener(
            "abort",
            () => {
              aborted.push(path);
              resolve(new Response(null, { status: 503 }));
            },
            { once: true },
          ),
        );
      });
      const exit = bootWorker();
      const shutdown = process.listeners("SIGTERM").find((listener) => !before.includes(listener));
      try {
        await started.reached;
        expect(paths.sort()).toEqual([
          "/internal/chapter-composition",
          "/internal/chapter-composition",
          "/internal/chapter-purge/claim",
          "/internal/chapter-retention/capture-list",
          "/internal/chapter-retention/list",
        ]);
        expect(purgeClaim).toEqual({ deletionId: "deletion-1", captureEnabled });
      } finally {
        shutdown?.("SIGTERM");
        await exit;
      }
      expect(aborted.sort()).toEqual(paths);
      expect(process.listeners("SIGTERM")).toEqual(before);
    },
  );

  it("rejects a production opt-in before making a worker request", () => {
    configure();
    vi.stubEnv("APP_ENV", "production");
    vi.stubEnv("AI_MODE", "live");
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    expect(() => bootWorker()).toThrow("chapter_worker_sandbox_configuration_invalid");
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects incomplete source closure configuration before launching any lane", () => {
    configure();
    vi.stubEnv("STORYTIME_CHAPTER_CAPTURE_IMPORT", undefined);
    vi.stubEnv("CHAPTER_CAPTURE_SOURCE_ROOT", undefined);
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    expect(() => bootWorker()).toThrow("chapter_capture_closure_sandbox_configuration_invalid");
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects malformed claims and leases and bounds chunked responses", async () => {
    const { signal } = new AbortController();
    const job = { environment: "test", jobId, leaseId: "attempt-1", attempt: 1 } as const;
    const queue = createChapterRetentionClient(site, secret, async (url) => {
      if (String(url).endsWith("/claim")) return Response.json({ ...job, jobId: "other" });
      return Response.json({
        authority: "allowed",
        job,
        expiresAt: now + 1,
        authorityVersion: 1,
        binding: { objectKey: "https://example.invalid" },
        expectation: {},
        receipt: null,
      });
    });
    await expect(queue.claim(jobId, signal)).rejects.toThrow("chapter_retention_invalid_response");
    await expect(queue.loadLease(job, signal)).rejects.toThrow(
      "chapter_retention_invalid_response",
    );
    const cancelled = vi.fn();
    const oversized = createChapterRetentionClient(
      site,
      secret,
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(256 * 1024 + 1));
            },
            cancel: cancelled,
          }),
        ),
    );
    await expect(oversized.list(signal)).rejects.toThrow(
      "chapter_retention_service_request_failed",
    );
    expect(cancelled).toHaveBeenCalledOnce();
  });
});
