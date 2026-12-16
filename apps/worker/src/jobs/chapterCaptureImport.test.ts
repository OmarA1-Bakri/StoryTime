import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chapterCaptureBasename,
  LocalChapterCaptureSource,
} from "../providers/storage/ChapterCaptureSource";
import { LocalPrivateReplayStorage } from "../providers/storage/PrivateReplayStorage";
import {
  runChapterCaptureImport,
  type ChapterCaptureAdmission,
  type ChapterCaptureCandidate,
  type ChapterCaptureManifest,
} from "./chapterCaptureImport";

const bytes = Buffer.from("synthetic finalized capture bytes");
const digest = createHash("sha256").update(bytes).digest("hex");
const identity = {
  environment: "test",
  familyId: "family-x",
  chapterId: "chapter-x",
  callId: "call-x",
  recordingId: "recording-x",
  segmentId: "segment-x",
  participantSid: "PA_x",
  trackSid: "TR_x",
  egressId: "EG_x",
  role: "child",
  source: "microphone",
  generation: 2,
  transportAttempt: 3,
  authorityVersion: 4,
} as const;
const objectKey = "raw/test/segment-x-EG_x.ogg";
const candidate: ChapterCaptureCandidate = {
  ...identity,
  objectKey,
  objectKeyPrefix: "raw/test/segment-x",
  recordingStartedAt: 4500,
  recordingStoppedAt: 7000,
  file: { sizeBytes: bytes.length, durationMs: 1000 },
};
const manifest: ChapterCaptureManifest = {
  ...identity,
  schemaVersion: 1,
  objectKey,
  firstSampleAt: 5000,
  expectation: {
    kind: "audio",
    codec: "opus",
    container: "ogg",
    timebase: "1/48000",
    durationMs: 1000,
    durationToleranceMs: 0,
    sizeBytes: bytes.length,
    sha256: digest,
  },
};

let folder: string;
let origin: LocalChapterCaptureSource;
let storage: LocalPrivateReplayStorage;
let staging: string;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "storytime-capture-import-"));
  const spool = join(folder, "spool");
  await mkdir(spool);
  staging = join(spool, chapterCaptureBasename(identity));
  origin = new LocalChapterCaptureSource({ rootDirectory: spool, environment: "test" });
  storage = new LocalPrivateReplayStorage({ rootDirectory: join(folder, "private") });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(folder, { recursive: true, force: true });
});

function ports() {
  const reserve = vi.fn(async (_manifest: ChapterCaptureManifest) => "intent-x" as string | null);
  const admit = vi.fn(
    async (_intent: string, _metadata: ChapterCaptureAdmission) => "admitted" as const,
  );
  return {
    source: {
      loadManifest: vi.fn(origin.loadManifest.bind(origin)),
      openBody: vi.fn(origin.openBody.bind(origin)),
    },
    storage: {
      head: vi.fn(storage.head.bind(storage)),
      readPinned: vi.fn(storage.readPinned.bind(storage)),
      createImmutable: vi.fn(storage.createImmutable.bind(storage)),
    },
    reserve,
    admit,
  };
}

async function register(attestation: unknown = manifest, body: Uint8Array = bytes) {
  await writeFile(staging + ".json", JSON.stringify(attestation));
  await writeFile(staging + ".body", body);
}

describe("private synthetic capture import", () => {
  it("reserves before storage I/O and admits the exact installed version and independent first sample", async () => {
    await register();
    const dependencies = ports();
    expect(await runChapterCaptureImport(candidate, dependencies)).toEqual({
      status: "sealed",
      disposition: "admitted",
    });
    const installed = await storage.head(objectKey);
    expect(installed).toMatchObject({ key: objectKey, byteLength: bytes.length, sha256: digest });
    expect(dependencies.reserve).toHaveBeenCalledTimes(2);
    const reserveOrder = dependencies.reserve.mock.invocationCallOrder;
    expect(reserveOrder[0]).toBeLessThan(dependencies.storage.head.mock.invocationCallOrder[0]!);
    expect(reserveOrder[1]).toBeLessThan(dependencies.source.openBody.mock.invocationCallOrder[0]!);
    expect(dependencies.admit).toHaveBeenCalledWith(
      "intent-x",
      {
        schemaVersion: 1,
        environment: "test",
        recordingId: "recording-x",
        segmentId: "segment-x",
        participantSid: "PA_x",
        trackSid: "TR_x",
        egressId: "EG_x",
        generation: 2,
        transportAttempt: 3,
        authorityVersion: 4,
        objectKey,
        firstSampleAt: 5000,
        expectation: manifest.expectation,
        objectVersion: installed?.version,
      },
      expect.any(AbortSignal),
    );
  });

  it("recovers installation after a lost admit acknowledgement without a second origin read or write", async () => {
    await register();
    const dependencies = ports();
    dependencies.admit.mockRejectedValueOnce(new Error("synthetic acknowledgement loss"));
    expect(await runChapterCaptureImport(candidate, dependencies)).toMatchObject({
      status: "held",
      code: "dependency_unavailable",
    });
    const installed = await storage.head(objectKey);
    await rm(staging + ".body");
    const admit = vi.fn(async () => "duplicate" as const);
    expect(await runChapterCaptureImport(candidate, { ...dependencies, admit })).toEqual({
      status: "sealed",
      disposition: "duplicate",
    });
    expect(installed?.version).toBeDefined();
    expect(admit).toHaveBeenCalledWith(
      "intent-x",
      expect.objectContaining({ objectVersion: installed?.version }),
      expect.any(AbortSignal),
    );
    expect(dependencies.source.openBody).toHaveBeenCalledTimes(1);
    expect(dependencies.storage.createImmutable).toHaveBeenCalledTimes(1);
    expect(dependencies.storage.readPinned).toHaveBeenCalledTimes(1);
  });

  it("holds until late transport facts arrive through the authoritative candidate", async () => {
    await register();
    const dependencies = ports();
    const missing = { ...candidate, objectKey: null, file: null };
    expect(await runChapterCaptureImport(missing, dependencies)).toEqual({
      status: "held",
      code: "transport_evidence_missing",
    });
    expect(dependencies.source.loadManifest).not.toHaveBeenCalled();
    expect(await runChapterCaptureImport(candidate, dependencies)).toMatchObject({
      status: "sealed",
    });
  });

  it("holds a missing manifest and a missing body without admission", async () => {
    const dependencies = ports();
    expect(await runChapterCaptureImport(candidate, dependencies)).toEqual({
      status: "held",
      code: "manifest_missing",
    });
    expect(dependencies.reserve).not.toHaveBeenCalled();
    await writeFile(staging + ".json", JSON.stringify(manifest));
    expect(await runChapterCaptureImport(candidate, dependencies)).toEqual({
      status: "held",
      code: "body_missing",
    });
    expect(dependencies.storage.createImmutable).not.toHaveBeenCalled();
    expect(dependencies.admit).not.toHaveBeenCalled();
  });

  it.each([
    { participantSid: "PA_other" },
    { trackSid: "TR_other" },
    { authorityVersion: 3 },
    { generation: 1 },
    { transportAttempt: 2 },
    { objectKey: "raw/test/segment-x-other.ogg" },
    { firstSampleAt: undefined },
    { firstSampleAt: 6500 },
    { expectation: { ...manifest.expectation, kind: "video" } },
    { expectation: { ...manifest.expectation, sha256: undefined } },
    { expectation: { ...manifest.expectation, sizeBytes: bytes.length + 1 } },
  ])("holds inconsistent independent evidence %# before reserve", async (override) => {
    await register({ ...manifest, ...override });
    const dependencies = ports();
    expect(await runChapterCaptureImport(candidate, dependencies)).toEqual({
      status: "held",
      code: "manifest_mismatch",
    });
    expect(dependencies.reserve).not.toHaveBeenCalled();
    expect(dependencies.source.openBody).not.toHaveBeenCalled();
  });

  it.each([
    Buffer.concat([bytes, Buffer.from("extra")]),
    bytes.subarray(0, -1),
    Buffer.alloc(bytes.length, 9),
  ])(
    "holds oversize, truncated or wrong-digest bytes without installing or admitting",
    async (body) => {
      await register(manifest, body);
      const dependencies = ports();
      expect(await runChapterCaptureImport(candidate, dependencies)).toEqual({
        status: "held",
        code: "body_mismatch",
      });
      expect(await storage.head(objectKey)).toBeNull();
      expect(dependencies.admit).not.toHaveBeenCalled();
    },
  );

  it("does not admit a matching write receipt before the source has been verified", async () => {
    await register();
    const dependencies = ports();
    dependencies.storage.createImmutable.mockResolvedValueOnce({
      key: objectKey,
      version: "unverified",
      byteLength: bytes.length,
      sha256: digest,
    });
    expect(await runChapterCaptureImport(candidate, dependencies)).toEqual({
      status: "held",
      code: "body_mismatch",
    });
    expect(dependencies.admit).not.toHaveBeenCalled();
  });

  it("stops before any private storage access without a fence", async () => {
    await register();
    const dependencies = ports();
    dependencies.reserve.mockResolvedValueOnce(null);
    expect(await runChapterCaptureImport(candidate, dependencies)).toEqual({
      status: "held",
      code: "authority_unavailable",
    });
    expect(dependencies.storage.head).not.toHaveBeenCalled();
    expect(dependencies.source.openBody).not.toHaveBeenCalled();
  });

  it("stops before opening a body when quarantine wins during HEAD", async () => {
    await register();
    const dependencies = ports();
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const proceed = new Promise<void>((resolve) => {
      release = resolve;
    });
    dependencies.storage.head.mockImplementationOnce(async () => {
      entered();
      await proceed;
      return null;
    });
    const pending = runChapterCaptureImport(candidate, dependencies);
    await started;
    dependencies.reserve.mockResolvedValue(null);
    release();
    expect(await pending).toEqual({ status: "held", code: "authority_unavailable" });
    expect(dependencies.source.openBody).not.toHaveBeenCalled();
    expect(dependencies.admit).not.toHaveBeenCalled();
  });

  it("preserves an installed version for purge when quarantine wins before admission", async () => {
    await register();
    const dependencies = ports();
    const admit = vi.fn(async () => "stale" as const);
    expect(await runChapterCaptureImport(candidate, { ...dependencies, admit })).toEqual({
      status: "held",
      code: "authority_unavailable",
    });
    const installed = await storage.head(objectKey);
    expect(admit).toHaveBeenCalledWith(
      "intent-x",
      expect.objectContaining({ objectVersion: installed?.version }),
      expect.any(AbortSignal),
    );
    expect(installed?.version).toBeDefined();
  });

  it("cannot recreate a missing key fenced by purge after reserve and before install", async () => {
    await register();
    const dependencies = ports();
    let started!: () => void;
    let release!: () => void;
    const beforeCreate = new Promise<void>((resolve) => {
      started = resolve;
    });
    const proceed = new Promise<void>((resolve) => {
      release = resolve;
    });
    dependencies.storage.createImmutable.mockImplementationOnce(async (...args) => {
      started();
      await proceed;
      return storage.createImmutable(...args);
    });
    const pending = runChapterCaptureImport(candidate, dependencies);
    await beforeCreate;
    try {
      expect(dependencies.reserve).toHaveBeenCalledWith(manifest, expect.any(AbortSignal));
      expect(await storage.fenceMissing(objectKey, () => true)).toBe(true);
    } finally {
      release();
    }
    expect(await pending).toEqual({ status: "held", code: "body_mismatch" });
    expect(await storage.head(objectKey)).toBeNull();
    expect(dependencies.admit).not.toHaveBeenCalled();
  });

  it("waits for the opened source to close when stopped before storage consumes it", async () => {
    await register();
    const dependencies = ports();
    const stop = new AbortController();
    let closing!: () => void;
    const destroyed = new Promise<void>((resolve) => {
      closing = resolve;
    });
    let release!: () => void;
    const allowClose = new Promise<void>((resolve) => {
      release = resolve;
    });
    const body = new Readable({
      destroy(error, callback) {
        closing();
        void allowClose.then(() => callback(error));
      },
    });
    dependencies.source.openBody.mockImplementationOnce(async () => {
      stop.abort();
      return body;
    });
    const pending = runChapterCaptureImport(candidate, dependencies, stop.signal);
    await destroyed;
    expect(body.closed).toBe(false);
    release();
    expect(await pending).toEqual({ status: "held", code: "cancelled" });
    expect(body.closed).toBe(true);
    expect(dependencies.storage.createImmutable).not.toHaveBeenCalled();
  });

  it("rejects oversized or malformed manifests and never opens their bytes", async () => {
    const dependencies = ports();
    for (const contents of ["{ invalid", " ".repeat(8193)]) {
      await writeFile(staging + ".json", contents);
      expect(await runChapterCaptureImport(candidate, dependencies)).toEqual({
        status: "held",
        code: "manifest_mismatch",
      });
    }
    expect(dependencies.reserve).not.toHaveBeenCalled();
    expect(dependencies.source.openBody).not.toHaveBeenCalled();
  });

  it("disables production and rejects path-shaped egress locators", async () => {
    const dependencies = ports();
    expect(
      await runChapterCaptureImport({ ...candidate, egressId: "../outside" }, dependencies),
    ).toEqual({
      status: "held",
      code: "candidate_invalid",
    });
    vi.stubEnv("APP_ENV", "production");
    expect(
      () => new LocalChapterCaptureSource({ rootDirectory: folder, environment: "test" }),
    ).toThrow("chapter_capture_sandbox_disabled");
    expect(await runChapterCaptureImport(candidate, dependencies)).toEqual({
      status: "held",
      code: "candidate_invalid",
    });
    expect(dependencies.source.loadManifest).not.toHaveBeenCalled();
  });
});
