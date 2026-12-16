import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildChapterManifest, type ClosedChapterManifestSource } from "./chapterManifest";
import { chapterRenderStagingKeys, type ChapterRenderReceipt } from "./chapterRender";
import {
  verifyChapterReplay,
  verifyFinalChapterReplay,
  type ChapterFinalReplayVerificationDependencies,
  type ChapterReplayVerificationDependencies,
} from "./chapterReplayVerification";
import type { VerifiedChapterInput } from "./chapterRetention";
import { renderChapterThumbnail } from "./chapterThumbnail";
import { createCompositionCompute } from "./compositionCompute";
import * as ffmpegBenchmark from "./ffmpegBenchmark";

// The positive copy fixture runs staging and final verification with separate 10s deadlines.
vi.setConfig({ testTimeout: 25_000 });

const run = promisify(execFile);
const FIXTURE_TOOL_TIMEOUT_MS = 15_000;
const startedAt = 1_000_000;
const binding = {
  environment: "test",
  familyId: "family",
  chapterId: "chapter",
  callId: "call",
  recordingId: "recording",
} as const;
const leaseId = "lease-1";
const stageId = "00000000-0000-4000-8000-000000000001";
const inputDigest = "a".repeat(64);
const sidecar = Buffer.from("WEBVTT\n\n00:00:00.200 --> 00:00:00.900\nRemote adult: A marker\n\n");

function makeSource(): ClosedChapterManifestSource {
  const verifiedSegments: VerifiedChapterInput[] = [];
  for (const role of ["remote", "child"] as const) {
    for (const source of ["camera", "microphone"] as const) {
      const id = role + "-" + source;
      verifiedSegments.push({
        schemaVersion: 1,
        binding: {
          ...binding,
          role,
          source,
          segmentId: id,
          trackSid: "track-" + id,
          egressId: "egress-" + id,
          objectKey: "private/" + id,
          objectVersion: "v1",
          generation: 1,
          offsetMs: 0,
        },
        evidence: {
          schemaVersion: 1,
          status: "verified",
          kind: source === "camera" ? "video" : "audio",
          codec: source === "camera" ? "h264" : "aac",
          streamCount: 1,
          container: "mov,mp4,m4a,3gp,3g2,mj2",
          timebase: "1/48000",
          durationMs: 1_000,
          expectedDurationMs: 1_000,
          durationToleranceMs: 0,
          sha256: inputDigest,
          sizeBytes: 100,
          decoded: true,
          scratchRemoved: true,
        },
      });
    }
  }
  type Event = ClosedChapterManifestSource["ledger"]["events"][number];
  const categories = ["character", "setting", "problem", "tone", "visualFormat"] as const;
  function stamp(
    sequence: number,
    recordingOffsetMs: number,
    event: Pick<Event, "kind" | "chapterVersion" | "batonVersion"> & Partial<Event>,
  ): Event {
    return {
      schemaVersion: 1,
      setupId: "setup",
      callId: binding.callId,
      chapterId: binding.chapterId,
      sequence,
      role: "remote",
      callVersion: 1,
      authorityRevision: 1,
      occurredAt: startedAt + recordingOffsetMs,
      recordingOffsetMs,
      ...event,
    };
  }
  const firstTurn = { chapterVersion: 3, turnId: "turn" };
  const pass = { ...firstTurn, batonVersion: 4 };
  const closed = {
    chapterVersion: 3,
    batonVersion: 5,
    role: "child",
    turnId: "child-turn",
    reason: "closed",
  } as const;
  const events = [
    ...categories.map((category, index) =>
      stamp(index + 1, index, {
        kind: "seed_choice",
        chapterVersion: 1,
        batonVersion: 0,
        category,
        optionId: category + "-option",
        role: index % 2 === 0 ? "child" : "remote",
      }),
    ),
    stamp(6, 10, { kind: "seed_lock", chapterVersion: 2, batonVersion: 0 }),
    stamp(7, 10, { kind: "baton_open", chapterVersion: 3, batonVersion: 1 }),
    stamp(8, 100, { ...firstTurn, kind: "turn_started", batonVersion: 2 }),
    stamp(9, 150, { ...firstTurn, kind: "turn_submitted", batonVersion: 3 }),
    stamp(10, 200, { ...pass, kind: "scene_published", sceneVersion: 1 }),
    stamp(11, 200, { ...pass, kind: "baton_passed" }),
    stamp(12, 200, { ...pass, kind: "baton_open", role: "child", turnId: "child-turn" }),
    stamp(13, 950, { ...closed, kind: "turn_cancelled" }),
    stamp(14, 950, { ...closed, kind: "baton_locked" }),
  ];
  const asset = {
    ...binding,
    schemaVersion: 1,
    approval: "verified_private_approved",
    sceneVersion: 1,
    turnId: "turn",
    objectVersion: "version",
    sizeBytes: 50,
    sha256: inputDigest,
  } as const;
  return {
    scope: binding,
    chapter: { status: "STOPPED", retention: "retained", version: 4 },
    recording: { phase: "stopped", version: 1, startedAt, stoppedAt: startedAt + 1_000 },
    attempt: { id: "attempt", manifestVersion: 1 },
    ledger: { setupId: "setup", authorityRevision: 1, closedSequence: events.length, events },
    expectedSegments: verifiedSegments.map(({ binding, evidence }) => ({
      binding,
      sha256: evidence.sha256,
      sizeBytes: evidence.sizeBytes,
    })),
    verifiedSegments,
    assets: [
      {
        ...asset,
        kind: "scene",
        format: "image/png",
        assetId: "image",
        objectKey: "private/story.png",
      },
      {
        ...asset,
        kind: "captions",
        format: "text/vtt",
        assetId: "caption",
        objectKey: "private/story.vtt",
        speaker: "remote",
        interval: { startMs: 200, endMs: 900 },
      },
    ],
  };
}

let root: string;
let scratchRoot: string;
let jpeg: Buffer;
const media = new Map<string, Buffer>();

async function generate(name: string, audio: readonly string[], duration = "1") {
  const path = join(root, name + ".mp4");
  await run(
    process.env.FFMPEG_PATH ?? "ffmpeg",
    [
      "-nostdin",
      "-v",
      "error",
      "-xerror",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=1280x720:rate=30:duration=" + duration,
      ...audio,
      "-map",
      "0:v:0",
      ...(audio.length ? ["-map", "1:a:0"] : []),
      "-c:v",
      "libx264",
      "-threads:v",
      "1",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-threads:a",
      "1",
      "-movflags",
      "+faststart",
      path,
    ],
    { timeout: FIXTURE_TOOL_TIMEOUT_MS, windowsHide: true },
  );
  media.set(name, await readFile(path));
}

beforeAll(
  async () => {
    root = await mkdtemp(join(tmpdir(), "chapter-replay-fixtures-"));
    scratchRoot = await mkdtemp(join(root, "scratch-"));
    jpeg = await renderChapterThumbnail(null, new AbortController().signal);
    const sine = (duration: string, offset = "0") => [
      "-itsoffset",
      offset,
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=1000:sample_rate=48000:duration=" + duration,
    ];
    await generate("valid", sine("1"));
    await generate("within-tolerance", sine("0.79", "0.20"));
    await generate("late-start", sine("0.60", "0.40"));
    await generate("early-end", sine("0.65"));
    await generate("end-to-start-drift", sine("0.62", "0.19"));
    await generate("wrong-duration", sine("1.40"), "1.40");
    await generate("missing-audio", []);
    const corrupt = Buffer.from(media.get("valid")!);
    const payload = corrupt.indexOf("mdat") + 4;
    if (payload < 8) throw new Error("Synthetic MP4 fixture has no media data");
    // Keep the first packets intact so ffprobe can read the expected stream properties.
    corrupt.fill(0, payload + Math.floor((corrupt.length - payload) / 2));
    media.set("corrupt-decode", corrupt);
  },
  7 * FIXTURE_TOOL_TIMEOUT_MS + 5_000,
);

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

function reference(objectKey: string, bytes: Uint8Array, objectVersion: string) {
  return {
    objectKey,
    objectVersion,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    sizeBytes: bytes.length,
  };
}

function candidate(
  video: Uint8Array,
  captions: Uint8Array = sidecar,
  thumbnail: Uint8Array = jpeg,
) {
  const source = makeSource();
  const built = buildChapterManifest(source);
  if (built.status !== "built") throw new Error(built.code);
  const { manifest } = built;
  const keys = chapterRenderStagingKeys(manifest, leaseId, stageId);
  const receipt: ChapterRenderReceipt = {
    schemaVersion: 1,
    binding,
    leaseId,
    stageId,
    attemptId: manifest.attemptId,
    manifestVersion: manifest.manifestVersion,
    manifestSha256: manifest.sha256,
    video: reference(keys.videoKey, video, "video-v1"),
    captions: reference(keys.captionsKey, captions, "captions-v1"),
    thumbnail: reference(keys.thumbnailKey, thumbnail, "thumbnail-v1"),
  };
  const loadAuthority = vi.fn<ChapterReplayVerificationDependencies["loadAuthority"]>(async () => ({
    source,
    receipt,
  }));
  const openPrivateVersion = vi.fn<ChapterReplayVerificationDependencies["openPrivateVersion"]>(
    async (_claim, request) => {
      const object = (
        [
          { ref: receipt.video, contentType: "video/mp4", bytes: video },
          { ref: receipt.captions, contentType: "text/vtt", bytes: captions },
          { ref: receipt.thumbnail, contentType: "image/jpeg", bytes: thumbnail },
        ] as const
      ).find(
        ({ ref }) =>
          ref.objectKey === request.objectKey && ref.objectVersion === request.objectVersion,
      );
      if (!object) return null;
      const { contentType, bytes } = object;
      return {
        ...request,
        contentType,
        visibility: "private",
        immutable: true,
        gatewayOnly: true,
        bytes: (async function* () {
          const midpoint = Math.floor(bytes.length / 2);
          yield bytes.subarray(0, midpoint);
          yield bytes.subarray(midpoint);
        })(),
      };
    },
  );
  return {
    input: { manifest, leaseId, scratchRoot, timeoutMs: 10_000 },
    source,
    receipt,
    dependencies: { loadAuthority, openPrivateVersion },
  };
}

function fixture(name = "valid", captions?: Uint8Array, thumbnail?: Uint8Array) {
  const bytes = media.get(name);
  if (!bytes) throw new Error("Missing synthetic MP4 fixture");
  return candidate(bytes, captions, thumbnail);
}

function finalFixture(name = "valid", captions = sidecar, thumbnail = jpeg) {
  const staged = fixture(name, captions, thumbnail);
  const { input, source, receipt } = staged;
  const finalObjects = {
    video: {
      ...receipt.video,
      objectKey: input.manifest.output.videoKey,
      objectVersion: "final-video-v1",
    },
    captions: {
      ...receipt.captions,
      objectKey: input.manifest.output.captionsKey,
      objectVersion: "final-captions-v1",
    },
    thumbnail: {
      ...receipt.thumbnail,
      objectKey: input.manifest.output.thumbnailKey,
      objectVersion: "final-thumbnail-v1",
    },
  };
  const authority = { source, receipt, finalObjects };
  const loadAuthority = vi.fn<ChapterFinalReplayVerificationDependencies["loadAuthority"]>(
    async () => authority,
  );
  const openPrivateVersion = vi.fn<
    ChapterFinalReplayVerificationDependencies["openPrivateVersion"]
  >(async (_claim, request) => {
    const object = (
      [
        { ref: finalObjects.video, contentType: "video/mp4", bytes: media.get(name)! },
        { ref: finalObjects.captions, contentType: "text/vtt", bytes: captions },
        { ref: finalObjects.thumbnail, contentType: "image/jpeg", bytes: thumbnail },
      ] as const
    ).find(
      ({ ref }) =>
        ref.objectKey === request.objectKey && ref.objectVersion === request.objectVersion,
    );
    if (!object) return null;
    return {
      objectKey: object.ref.objectKey,
      objectVersion: object.ref.objectVersion,
      contentType: object.contentType,
      visibility: "private",
      immutable: true,
      gatewayOnly: true,
      bytes: (async function* () {
        yield object.bytes;
      })(),
    };
  });
  return { staged, input, authority, dependencies: { loadAuthority, openPrivateVersion } };
}

function thumbnailFixture(target: "staged" | "final", thumbnail = jpeg) {
  if (target === "staged") {
    const { input, dependencies } = fixture("valid", sidecar, thumbnail);
    return { dependencies, verify: () => verifyChapterReplay(input, dependencies) };
  }
  const { input, dependencies } = finalFixture("valid", sidecar, thumbnail);
  return { dependencies, verify: () => verifyFinalChapterReplay(input, dependencies) };
}

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

describe.each(["staged", "final"] as const)("%s thumbnail verification", (target) => {
  it("rejects a malformed JPEG even when its size and digest match the receipt", async () => {
    const { dependencies, verify } = thumbnailFixture(target, jpeg.subarray(0, -2));
    await expect(verify()).resolves.toStrictEqual({
      status: "failed",
      code: "thumbnail_invalid",
      retryable: false,
    });
    expect(dependencies.openPrivateVersion).toHaveBeenCalledTimes(2);
    await expect(readdir(scratchRoot)).resolves.toEqual([]);
  });

  it.each([
    ["missing version", "object_unavailable", true],
    ["substituted version", "object_policy", false],
    ["wrong MIME type", "object_policy", false],
    ["short read", "object_length", false],
    ["different bytes", "object_checksum", false],
  ] as const)("rejects %s", async (scenario, code, retryable) => {
    const { dependencies, verify } = thumbnailFixture(target);
    const read = dependencies.openPrivateVersion.getMockImplementation()!;
    const readBytes = vi.fn(async function* () {
      if (scenario === "short read") {
        yield jpeg.subarray(0, -1);
      } else {
        const different = Buffer.from(jpeg);
        different[different.length - 1] ^= 1;
        yield different;
      }
    });
    dependencies.openPrivateVersion.mockImplementation(async (...args) => {
      const opened = await read(...args);
      if (opened?.contentType !== "image/jpeg") return opened;
      if (scenario === "missing version") return null;
      return {
        ...opened,
        objectVersion:
          scenario === "substituted version" ? "alternate-version" : opened.objectVersion,
        contentType: scenario === "wrong MIME type" ? "video/mp4" : opened.contentType,
        bytes: { [Symbol.asyncIterator]: readBytes },
      };
    });
    await expect(verify()).resolves.toStrictEqual({ status: "failed", code, retryable });
    expect(dependencies.openPrivateVersion).toHaveBeenCalledTimes(2);
    expect(readBytes).toHaveBeenCalledTimes(
      code === "object_length" || code === "object_checksum" ? 1 : 0,
    );
    await expect(readdir(scratchRoot)).resolves.toEqual([]);
  });

  it("discards the JPEG evidence when authority is revoked during its read", async () => {
    const { dependencies, verify } = thumbnailFixture(target);
    const read = dependencies.openPrivateVersion.getMockImplementation()!;
    const entered = barrier();
    const resume = barrier();
    dependencies.openPrivateVersion.mockImplementation(async (...args) => {
      const opened = await read(...args);
      if (opened?.contentType !== "image/jpeg") return opened;
      return {
        ...opened,
        bytes: (async function* () {
          entered.release();
          await resume.wait;
          yield* opened.bytes;
        })(),
      };
    });
    const verification = verify();
    await entered.wait;
    dependencies.loadAuthority.mockResolvedValue(null);
    resume.release();
    await expect(verification).resolves.toStrictEqual({
      status: "failed",
      code: "authority_changed",
      retryable: false,
    });
    expect(dependencies.loadAuthority).toHaveBeenCalledTimes(3);
    expect(dependencies.openPrivateVersion).toHaveBeenCalledTimes(2);
    await expect(readdir(scratchRoot)).resolves.toEqual([]);
  });
});

describe("final chapter replay verification", () => {
  it("reopens the recorded destination versions after staging verification", async () => {
    const { staged, input, authority, dependencies } = finalFixture();
    const send = vi.fn<Parameters<typeof createCompositionCompute>[0]>(async () => true);
    const compute = createCompositionCompute(send);
    const staging = await compute.run(verifyChapterReplay, staged.input, staged.dependencies);
    if (staging.status !== "verified") throw new Error(staging.code);
    dependencies.loadAuthority.mockResolvedValue({ ...authority, receipt: staging.receipt });
    await expect(compute.run(verifyFinalChapterReplay, input, dependencies)).resolves.toStrictEqual(
      {
        ...staging,
        finalObjects: authority.finalObjects,
      },
    );
    await compute.finish();
    const observations = [
      { stage: "thumbnailVerify", cpuMicros: null },
      { stage: "replayProbe", cpuMicros: null },
      { stage: "replayDecode", cpuMicros: expect.any(Number) },
    ];
    expect(send).toHaveBeenLastCalledWith(
      [...observations, ...observations],
      true,
      expect.any(AbortSignal),
    );
    expect(dependencies.openPrivateVersion.mock.calls.map(([, ref]) => ref)).toEqual([
      { objectKey: input.manifest.output.captionsKey, objectVersion: "final-captions-v1" },
      { objectKey: input.manifest.output.thumbnailKey, objectVersion: "final-thumbnail-v1" },
      { objectKey: input.manifest.output.videoKey, objectVersion: "final-video-v1" },
    ]);
    expect(dependencies.loadAuthority).toHaveBeenCalledTimes(5);
    expect(dependencies.loadAuthority.mock.calls.map(([claim]) => claim.leaseId)).toEqual(
      Array(5).fill(input.leaseId),
    );
    await expect(readdir(scratchRoot)).resolves.toEqual([]);
  });

  it("rejects swapped keys, staging keys, and metadata mismatches before reads", async () => {
    const { input, authority, dependencies } = finalFixture();
    const { video, captions, thumbnail } = authority.finalObjects;
    for (const finalObjects of [
      {
        video: { ...video, objectKey: captions.objectKey },
        captions: { ...captions, objectKey: video.objectKey },
        thumbnail,
      },
      { video: authority.receipt.video, captions, thumbnail },
      { video: { ...video, sha256: inputDigest }, captions, thumbnail },
      { video, captions: { ...captions, sizeBytes: captions.sizeBytes + 1 }, thumbnail },
      { video, captions: { ...captions, objectVersion: "null" }, thumbnail },
      { video, captions, thumbnail: authority.receipt.thumbnail },
      { video, captions, thumbnail: { ...thumbnail, sha256: inputDigest } },
      { video, captions, thumbnail: { ...thumbnail, sizeBytes: thumbnail.sizeBytes + 1 } },
      { video, captions, thumbnail: { ...thumbnail, sizeBytes: 262_145 } },
      { video, captions, thumbnail: undefined },
    ]) {
      dependencies.loadAuthority.mockResolvedValueOnce({
        ...authority,
        finalObjects: finalObjects as typeof authority.finalObjects,
      });
      await expect(verifyFinalChapterReplay(input, dependencies)).resolves.toStrictEqual({
        status: "failed",
        code: "authority_changed",
        retryable: false,
      });
    }
    expect(dependencies.openPrivateVersion).not.toHaveBeenCalled();
  });

  it("rejects a storage response for a different final version before consuming bytes", async () => {
    const { input, authority, dependencies } = finalFixture();
    const next = vi.fn();
    dependencies.openPrivateVersion.mockResolvedValueOnce({
      ...authority.finalObjects.captions,
      objectVersion: "latest-v2",
      contentType: "text/vtt",
      visibility: "private",
      immutable: true,
      gatewayOnly: true,
      bytes: { [Symbol.asyncIterator]: () => ({ next }) },
    });
    await expect(verifyFinalChapterReplay(input, dependencies)).resolves.toMatchObject({
      status: "failed",
      code: "object_policy",
    });
    expect(next).not.toHaveBeenCalled();
  });

  it.each([
    [
      "video",
      (mediaBytes) => Buffer.concat([Buffer.from([0xff]), mediaBytes.subarray(1)]),
      "object_checksum",
    ],
    ["captions", (mediaBytes) => mediaBytes.subarray(0, -1), "object_length"],
  ] satisfies ["video" | "captions", (bytes: Buffer) => Buffer, string][])(
    "rejects corrupt final %s bytes despite matching destination metadata",
    async (kind, corrupt, code) => {
      const { input, authority, dependencies } = finalFixture();
      const read = dependencies.openPrivateVersion.getMockImplementation()!;
      dependencies.openPrivateVersion.mockImplementation(async (...args) => {
        const opened = await read(...args);
        if (!opened || opened.objectKey !== authority.finalObjects[kind].objectKey) return opened;
        return {
          ...opened,
          bytes: (async function* () {
            for await (const bytes of opened.bytes) yield corrupt(Buffer.from(bytes));
          })(),
        };
      });
      await expect(verifyFinalChapterReplay(input, dependencies)).resolves.toMatchObject({
        status: "failed",
        code,
      });
      await expect(readdir(scratchRoot)).resolves.toEqual([]);
    },
  );

  it.each([
    ["corrupt-decode", sidecar, "decode_failed"],
    ["late-start", sidecar, "sync_mismatch"],
    ["valid", Buffer.from("WEBVTT\n\n"), "captions_invalid"],
  ] as const)(
    "checks final %s contents beyond the recorded digest",
    async (name, captions, code) => {
      const { input, dependencies } = finalFixture(name, captions);
      await expect(verifyFinalChapterReplay(input, dependencies)).resolves.toMatchObject({
        status: "failed",
        code,
      });
      await expect(readdir(scratchRoot)).resolves.toEqual([]);
    },
  );

  it("stops before opening the video when authority revokes the lease after the caption read", async () => {
    const { input, authority, dependencies } = finalFixture();
    dependencies.loadAuthority.mockResolvedValueOnce(authority).mockResolvedValueOnce(null);
    await expect(verifyFinalChapterReplay(input, dependencies)).resolves.toMatchObject({
      status: "failed",
      code: "authority_changed",
    });
    expect(dependencies.openPrivateVersion).toHaveBeenCalledTimes(1);
    await expect(readdir(scratchRoot)).resolves.toEqual([]);
  });

  it.each(["revoked lease", "replaced final version", "changed staging receipt"] as const)(
    "discards evidence after full decode for a %s",
    async (change) => {
      const { input, authority, dependencies } = finalFixture();
      const { finalObjects, receipt } = authority;
      const changed = {
        "revoked lease": null,
        "replaced final version": {
          ...authority,
          finalObjects: {
            ...finalObjects,
            thumbnail: { ...finalObjects.thumbnail, objectVersion: "final-thumbnail-v2" },
          },
        },
        "changed staging receipt": {
          ...authority,
          receipt: {
            ...receipt,
            thumbnail: { ...receipt.thumbnail, objectVersion: "thumbnail-v2" },
          },
        },
      };
      dependencies.loadAuthority
        .mockResolvedValueOnce(authority)
        .mockResolvedValueOnce(authority)
        .mockResolvedValueOnce(authority)
        .mockResolvedValueOnce(authority)
        .mockResolvedValueOnce(changed[change]);
      await expect(verifyFinalChapterReplay(input, dependencies)).resolves.toMatchObject({
        status: "failed",
        code: "authority_changed",
      });
      expect(dependencies.loadAuthority).toHaveBeenCalledTimes(5);
      expect(dependencies.openPrivateVersion).toHaveBeenCalledTimes(3);
      await expect(readdir(scratchRoot)).resolves.toEqual([]);
    },
  );
});

describe("chapter replay verification", () => {
  it("verifies the exact immutable private MP4, ordered VTT and JPEG under current authority", async () => {
    const { input, receipt, dependencies } = fixture();
    const result = await verifyChapterReplay(input, dependencies);
    expect(result).toMatchObject({
      status: "verified",
      schemaVersion: 1,
      receipt,
      durationMs: 1_000,
      captionCueCount: 1,
      decoded: true,
      privateImmutable: true,
      scratchRemoved: true,
    });
    if (result.status !== "verified") throw new Error(result.code);
    expect(result.timing.videoStartMs).toBe(0);
    expect(result.timing.audioStartMs).toBe(0);
    expect(result.timing.videoEndMs).toBeCloseTo(1_000);
    expect(result.timing.audioEndMs).toBeGreaterThanOrEqual(1_000);
    expect(Math.abs(result.timing.endSkewMs)).toBeLessThan(22);
    expect(dependencies.openPrivateVersion.mock.calls.map(([, ref]) => ref)).toStrictEqual([
      { objectKey: receipt.captions.objectKey, objectVersion: "captions-v1" },
      { objectKey: receipt.thumbnail.objectKey, objectVersion: "thumbnail-v1" },
      { objectKey: receipt.video.objectKey, objectVersion: "video-v1" },
    ]);
    expect(dependencies.loadAuthority).toHaveBeenCalledTimes(5);
    await expect(readdir(scratchRoot)).resolves.toEqual([]);
  });

  it("accepts a measurable offset and drift within the inclusive synchronization tolerance", async () => {
    const { input, dependencies } = fixture("within-tolerance");
    const result = await verifyChapterReplay(input, dependencies);
    if (result.status !== "verified") throw new Error(result.code);
    expect(result.timing.startSkewMs).toBeGreaterThan(150);
    expect(result.timing.startSkewMs).toBeLessThanOrEqual(250);
    expect(Math.abs(result.timing.driftMs)).toBeLessThanOrEqual(250);
  });

  it.each([
    ["late-start", "sync_mismatch"],
    ["early-end", "sync_mismatch"],
    ["end-to-start-drift", "sync_mismatch"],
    ["wrong-duration", "duration_mismatch"],
    ["missing-audio", "stream_mismatch"],
    ["corrupt-decode", "decode_failed"],
  ])("rejects generated %s MP4 evidence", async (name, code) => {
    const { input, dependencies } = fixture(name);
    await expect(verifyChapterReplay(input, dependencies)).resolves.toStrictEqual({
      status: "failed",
      code,
      retryable: false,
    });
    await expect(readdir(scratchRoot)).resolves.toEqual([]);
  });

  it("rejects corrupted containers at probe even if the bytes match the expected receipt", async () => {
    const { input, dependencies } = candidate(Buffer.from("invalid MP4"));
    const send = vi.fn<Parameters<typeof createCompositionCompute>[0]>(async () => true);
    const compute = createCompositionCompute(send);
    await expect(compute.run(verifyChapterReplay, input, dependencies)).resolves.toMatchObject({
      status: "failed",
      code: "probe_failed",
    });
    await compute.finish();
    expect(send).toHaveBeenLastCalledWith(
      [
        { stage: "thumbnailVerify", cpuMicros: null },
        { stage: "replayProbe", cpuMicros: null },
      ],
      true,
      expect.any(AbortSignal),
    );
  });

  it.each(["corrupt-decode", "missing-tool", "malformed-benchmark"] as const)(
    "records unknown replay decode CPU for %s",
    async (scenario) => {
      const { input, dependencies } = fixture(
        scenario === "corrupt-decode" ? "corrupt-decode" : "valid",
      );
      const send = vi.fn<Parameters<typeof createCompositionCompute>[0]>(async () => true);
      const compute = createCompositionCompute(send);
      const tools =
        scenario === "missing-tool"
          ? { ...dependencies, ffmpegPath: join(scratchRoot, "missing-ffmpeg") }
          : dependencies;
      const malformed = ffmpegBenchmark.createFfmpegBenchmark();
      malformed.push(Buffer.from("bench: utime=invalid stime=0.001s rtime=0.002s\n"));
      const benchmark = vi.spyOn(ffmpegBenchmark, "createFfmpegBenchmark");
      if (scenario === "malformed-benchmark") {
        benchmark.mockReturnValueOnce({ push: () => {}, finish: malformed.finish });
      }
      try {
        const result = await compute.run(verifyChapterReplay, input, tools);
        expect(result).toMatchObject(
          scenario === "malformed-benchmark"
            ? { status: "verified" }
            : {
                status: "failed",
                code: scenario === "missing-tool" ? "tool_unavailable" : "decode_failed",
              },
        );
        await compute.finish();
        expect(send).toHaveBeenLastCalledWith(
          [
            { stage: "thumbnailVerify", cpuMicros: null },
            { stage: "replayProbe", cpuMicros: null },
            { stage: "replayDecode", cpuMicros: null },
          ],
          true,
          expect.any(AbortSignal),
        );
      } finally {
        benchmark.mockRestore();
      }
    },
  );

  it.each([
    ["video digest", "video", { sha256: "b".repeat(64) }, "object_checksum"],
    ["caption digest", "captions", { sha256: "b".repeat(64) }, "object_checksum"],
    ["long video", "video", { sizeBytes: 1 }, "object_length"],
    ["short video", "video", { sizeBytes: 700_000_000 }, "object_length"],
  ] as const)(
    "rejects mismatching independent %s evidence before media tools",
    async (_, kind, diff, code) => {
      const { input, dependencies, receipt, source } = fixture();
      dependencies.loadAuthority.mockResolvedValue({
        source,
        receipt: { ...receipt, [kind]: { ...receipt[kind], ...diff } },
      });
      await expect(
        verifyChapterReplay(input, { ...dependencies, ffmpegPath: "bad", ffprobePath: "bad" }),
      ).resolves.toMatchObject({ status: "failed", code });
      await expect(readdir(scratchRoot)).resolves.toEqual([]);
    },
  );

  it.each([
    Buffer.from("WEBVTT\n\n"),
    Buffer.from(sidecar.toString().replace("00:00:00.900", "00:00:00.901")),
    Buffer.from(sidecar.toString().replace("00:00:00.200", "00:00:00.201")),
    Buffer.from(sidecar.toString().replace("Remote adult", "Child")),
    Buffer.from(sidecar.toString().replace("A marker", "<script>marker</script>")),
    Buffer.concat([sidecar.subarray(0, -2), Buffer.from([0xff, 10, 10])]),
  ])("rejects an independently hashed malformed sidecar", async (captions) => {
    const { input, dependencies } = fixture("valid", captions);
    await expect(verifyChapterReplay(input, dependencies)).resolves.toMatchObject({
      status: "failed",
      code: "captions_invalid",
    });
    expect(dependencies.openPrivateVersion).toHaveBeenCalledTimes(1);
  });

  it("rejects wrong keys, manifest versions and deletion/lease denial before reading media", async () => {
    const { input, dependencies, receipt, source } = fixture();
    for (const current of [
      { source, receipt: { ...receipt, manifestVersion: receipt.manifestVersion + 1 } },
      { source, receipt: { ...receipt, leaseId: "stale-lease" } },
      {
        source,
        receipt: {
          ...receipt,
          video: { ...receipt.video, objectKey: input.manifest.output.videoKey },
        },
      },
      {
        source: { ...source, chapter: { ...source.chapter, version: source.chapter.version + 1 } },
        receipt,
      },
      null,
    ]) {
      dependencies.loadAuthority.mockResolvedValueOnce(current);
      await expect(verifyChapterReplay(input, dependencies)).resolves.toStrictEqual({
        status: "failed",
        code: "authority_changed",
        retryable: false,
      });
    }
    expect(dependencies.openPrivateVersion).not.toHaveBeenCalled();
  });

  it("fails closed before consuming bytes when exact storage policy evidence is missing", async () => {
    const { input, dependencies, receipt } = fixture();
    const next = vi.fn();
    const policy = {
      ...receipt.captions,
      contentType: "text/vtt",
      visibility: "private",
      immutable: true,
      gatewayOnly: true,
      bytes: { [Symbol.asyncIterator]: () => ({ next }) },
    } as const;
    for (const diff of [
      { objectVersion: "different" },
      { objectKey: "staging/replays/test/different" },
      { contentType: "video/mp4" },
      { visibility: "public" },
      { immutable: false },
      { gatewayOnly: false },
    ]) {
      // An adapter/driver can violate its declared type at runtime.
      dependencies.openPrivateVersion.mockResolvedValueOnce({
        ...policy,
        ...diff,
      } as typeof policy);
      await expect(verifyChapterReplay(input, dependencies)).resolves.toMatchObject({
        status: "failed",
        code: "object_policy",
      });
    }
    expect(next).not.toHaveBeenCalled();
  });

  it("discards successful decode evidence when the lease or staged receipt changes", async () => {
    const { input, dependencies, source, receipt } = fixture();
    const base = { source, receipt };
    dependencies.loadAuthority
      .mockResolvedValueOnce(base)
      .mockResolvedValueOnce(base)
      .mockResolvedValueOnce(base)
      .mockResolvedValueOnce(base)
      .mockResolvedValueOnce({
        source,
        receipt: { ...receipt, thumbnail: { ...receipt.thumbnail, objectVersion: "thumbnail-v2" } },
      });
    await expect(verifyChapterReplay(input, dependencies)).resolves.toMatchObject({
      status: "failed",
      code: "authority_changed",
    });
    expect(dependencies.loadAuthority).toHaveBeenCalledTimes(5);
    await expect(readdir(scratchRoot)).resolves.toEqual([]);
  });

  it("checks quarantine or lease loss after downloading and before opening media tools", async () => {
    const { input, dependencies, source, receipt } = fixture();
    dependencies.loadAuthority
      .mockResolvedValueOnce({ source, receipt })
      .mockResolvedValueOnce({ source, receipt })
      .mockResolvedValueOnce({ source, receipt })
      .mockResolvedValueOnce(null);
    await expect(
      verifyChapterReplay(input, { ...dependencies, ffprobePath: "bad" }),
    ).resolves.toMatchObject({ status: "failed", code: "authority_changed" });
    expect(dependencies.openPrivateVersion).toHaveBeenCalledTimes(3);
    await expect(readdir(scratchRoot)).resolves.toEqual([]);
  });

  it("bounds a stalled authority dependency and performs no reads after expiry", async () => {
    const { input, dependencies } = fixture();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      dependencies.loadAuthority.mockImplementationOnce(async () => {
        vi.advanceTimersByTime(input.timeoutMs);
        return await new Promise<never>(() => {});
      });
      await expect(verifyChapterReplay(input, dependencies)).resolves.toStrictEqual({
        status: "failed",
        code: "timeout",
        retryable: true,
      });
      expect(dependencies.openPrivateVersion).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a stalled private media read and removes only its own scratch", async () => {
    const { input, dependencies } = fixture();
    const controller = new AbortController();
    const originalOpen = dependencies.openPrivateVersion.getMockImplementation()!;
    const close = vi.fn(async () => new Promise<never>(() => {}));
    dependencies.openPrivateVersion.mockImplementation(async (...args) => {
      const version = await originalOpen(...args);
      if (version?.contentType !== "video/mp4") return version;
      return {
        ...version,
        bytes: {
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              controller.abort(new Error("sensitive provider details"));
              return await new Promise<never>(() => {});
            },
            return: close,
          }),
        },
      };
    });
    await expect(
      verifyChapterReplay({ ...input, signal: controller.signal }, dependencies),
    ).resolves.toStrictEqual({ status: "failed", code: "cancelled", retryable: false });
    expect(close).toHaveBeenCalledOnce();
    await expect(readdir(scratchRoot)).resolves.toEqual([]);
  });

  it("redacts provider failures and allows a clean independent retry", async () => {
    const { input, dependencies } = fixture();
    dependencies.openPrivateVersion.mockRejectedValueOnce(new Error("sensitive provider details"));
    await expect(verifyChapterReplay(input, dependencies)).resolves.toStrictEqual({
      status: "failed",
      code: "object_unavailable",
      retryable: true,
    });
    await expect(verifyChapterReplay(input, dependencies)).resolves.toMatchObject({
      status: "verified",
    });
    await expect(readdir(scratchRoot)).resolves.toEqual([]);
  });
});
