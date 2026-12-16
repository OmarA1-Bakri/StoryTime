import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChapterCaptureManifest } from "../../../../packages/validators/src/chapterCapture";
import {
  LocalChapterCaptureClosure,
  type ChapterCaptureClosureTarget,
} from "../providers/storage/ChapterCaptureClosure";
import { chapterCaptureBasename } from "../providers/storage/ChapterCaptureSource";
import type { ChapterCaptureCandidate } from "./chapterCaptureImport";
import { publishSyntheticStoppedCapture } from "./syntheticCaptureProducer";

const body = Buffer.from("independently supplied synthetic track bytes");
const evidence = {
  schemaVersion: 1,
  environment: "test",
  familyId: "family",
  chapterId: "chapter",
  callId: "call",
  recordingId: "recording",
  segmentId: "segment",
  participantSid: "PA_1",
  trackSid: "TR_1",
  egressId: "EG_1",
  generation: 2,
  transportAttempt: 3,
  authorityVersion: 4,
  role: "remote",
  source: "microphone",
  objectKey: "raw/test/segment-EG_1.ogg",
  firstSampleAt: 1_275,
  expectation: {
    kind: "audio",
    codec: "opus",
    container: "ogg",
    timebase: "1/48000",
    durationMs: 800,
    durationToleranceMs: 10,
    sizeBytes: body.length,
    sha256: createHash("sha256").update(body).digest("hex"),
  },
} satisfies ChapterCaptureManifest;

const candidate = {
  environment: "test",
  familyId: "family",
  chapterId: "chapter",
  callId: "call",
  recordingId: "recording",
  segmentId: "segment",
  participantSid: "PA_1",
  trackSid: "TR_1",
  egressId: "EG_1",
  generation: 2,
  transportAttempt: 3,
  authorityVersion: 4,
  role: "remote",
  source: "microphone",
  objectKey: "raw/test/segment-EG_1.ogg",
  objectKeyPrefix: "raw/test/segment",
  recordingStartedAt: 1_000,
  recordingStoppedAt: 2_100,
  file: { sizeBytes: body.length, durationMs: 805 },
} satisfies ChapterCaptureCandidate;

const target: ChapterCaptureClosureTarget = {
  kind: "capture",
  environment: evidence.environment,
  familyId: evidence.familyId,
  chapterId: evidence.chapterId,
  recordingId: evidence.recordingId,
  segmentId: evidence.segmentId,
  egressId: evidence.egressId,
  key: evidence.objectKey,
  sha256: evidence.expectation.sha256,
  byteLength: body.length,
};

const entrypoint = fileURLToPath(new URL("../syntheticCapture.ts", import.meta.url));
const freshSignal = () => new AbortController().signal;

describe("synthetic stopped capture producer", () => {
  let root: string;
  let spool: string;
  let state: string;

  beforeEach(async () => {
    root = await mkdtemp(join(await realpath(tmpdir()), "storytime-synthetic-capture-"));
    spool = join(root, "spool");
    state = join(root, "state");
    await Promise.all([mkdir(spool), mkdir(state)]);
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("STORYTIME_SYNTHETIC_CAPTURE_PRODUCER", "1");
    vi.stubEnv("CHAPTER_CAPTURE_SOURCE_ROOT", spool);
    vi.stubEnv("CHAPTER_CAPTURE_PRODUCER_STATE_ROOT", state);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  const publish = (
    stopped: ChapterCaptureCandidate = candidate,
    manifest: ChapterCaptureManifest = evidence,
    bytes: Uint8Array = body,
    signal = freshSignal(),
  ) => publishSyntheticStoppedCapture(stopped, manifest, bytes, signal);

  function closure() {
    return new LocalChapterCaptureClosure({
      environment: "test",
      rootDirectory: spool,
      producerStateDirectory: state,
    });
  }

  async function expectEmptyRoots() {
    expect(await readdir(state)).toEqual([]);
    expect(await readdir(spool)).toEqual([]);
  }

  async function expectOnlyWriterFence() {
    expect(await readdir(spool)).toEqual([`.${chapterCaptureBasename(evidence)}.producer`]);
  }

  it("publishes the independent first-sample timestamp and exact bytes under a producer seal", async () => {
    const mutable = Buffer.from(body);
    const publication = publish(candidate, evidence, mutable);
    mutable.fill(0);
    await publication;
    const basename = chapterCaptureBasename(evidence);
    expect(JSON.parse(await readFile(join(spool, basename + ".json"), "utf8"))).toEqual(evidence);
    expect(await readFile(join(spool, basename + ".body"))).toEqual(body);
    expect(
      await closure().inspectExact(
        { ...target, kind: "capture_probe", sha256: null },
        freshSignal(),
      ),
    ).toEqual({ status: "provider_final", sha256: evidence.expectation.sha256 });
  });

  it.each([
    { trackSid: "TR_other" },
    { participantSid: "PA_other" },
    { authorityVersion: 5 },
    { transportAttempt: 4 },
    { objectKey: "raw/test/segment-EG_other.ogg" },
    { firstSampleAt: 999 },
    { firstSampleAt: 1_311 },
    { firstSampleAt: 2_101 },
    { expectation: { ...evidence.expectation, durationMs: 780 } },
    { expectation: { ...evidence.expectation, kind: "video" as const } },
    { expectation: { ...evidence.expectation, sizeBytes: body.length + 1 } },
  ])("rejects mismatched evidence before claiming (%#)", async (change) => {
    await expect(publish(candidate, { ...evidence, ...change })).rejects.toThrow(
      "synthetic_capture_evidence_mismatch",
    );
    await expectEmptyRoots();
  });

  it("rejects malformed metadata and mismatched bytes without burning the claim", async () => {
    for (const malformed of [
      { ...evidence, firstSampleAt: Number.NaN },
      { ...evidence, unexpected: true },
      { ...evidence, expectation: { ...evidence.expectation, sha256: "invalid" } },
    ]) {
      await expect(publish(candidate, malformed)).rejects.toThrow(
        "synthetic_capture_input_invalid",
      );
    }
    await expect(publish({ ...candidate, file: null })).rejects.toThrow(
      "synthetic_capture_input_invalid",
    );
    for (const bytes of [Buffer.alloc(body.length), body.subarray(1)]) {
      await expect(publish(candidate, evidence, bytes)).rejects.toThrow(
        "synthetic_capture_body_mismatch",
      );
    }
    await expectEmptyRoots();
    await expect(publish()).resolves.toBeUndefined();
  });

  it("honors cancellation before claiming", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    controller.abort(reason);
    await expect(publish(candidate, evidence, body, controller.signal)).rejects.toBe(reason);
    await expectEmptyRoots();
  });

  it("does not seal on cancellation during filesystem work", async () => {
    const controller = new AbortController();
    const publication = publish(candidate, evidence, body, controller.signal);
    controller.abort();
    await expect(publication).rejects.toHaveProperty("name", "AbortError");
    expect(
      await closure().inspectExact(
        { ...target, kind: "capture_probe", sha256: null },
        freshSignal(),
      ),
    ).toEqual({ status: "provider_pending" });
    await expectOnlyWriterFence();
    await expect(publish()).rejects.toThrow("synthetic_capture_already_claimed");
  });

  it("rejects concurrent duplicate writers", async () => {
    expect(await Promise.allSettled([publish(), publish()])).toEqual(
      expect.arrayContaining([
        { status: "fulfilled", value: undefined },
        { status: "rejected", reason: new Error("synthetic_capture_already_claimed") },
      ]),
    );
  });

  it("requires explicit opt-in and rejects production", async () => {
    vi.stubEnv("STORYTIME_SYNTHETIC_CAPTURE_PRODUCER", undefined);
    await expect(publish()).rejects.toThrow("synthetic_capture_producer_disabled");
    vi.stubEnv("STORYTIME_SYNTHETIC_CAPTURE_PRODUCER", "1");
    vi.stubEnv("NODE_ENV", "production");
    await expect(publish()).rejects.toThrow("synthetic_capture_producer_disabled");
    await expectEmptyRoots();
  });

  async function invokeCLI() {
    const metadataPath = join(root, "input.json");
    const bodyPath = join(root, "input.body");
    await Promise.all([
      writeFile(metadataPath, JSON.stringify({ candidate, evidence })),
      writeFile(bodyPath, body),
    ]);
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", entrypoint, metadataPath, bodyPath],
      {
        encoding: "utf8",
        timeout: 5_000,
      },
    );
    expect(result.error).toBeUndefined();
    return { code: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
  }

  it("runs the tsx entrypoint and publishes a seal visible to closure", async () => {
    expect(await invokeCLI()).toEqual({
      code: 0,
      stdout: "synthetic_capture_published",
      stderr: "",
    });
    expect(
      await closure().inspectExact(
        { ...target, kind: "capture_probe", sha256: null },
        freshSignal(),
      ),
    ).toEqual({ status: "provider_final", sha256: target.sha256 });
  });

  it("preserves the writer fence across an entrypoint restart after physical purge", async () => {
    await publish();
    expect(await closure().closeExact(target, async () => true, freshSignal())).toBe("deleted");
    expect(await invokeCLI()).toEqual({ code: 1, stdout: "", stderr: "synthetic_capture_failed" });
    await expectOnlyWriterFence();
  });
});
