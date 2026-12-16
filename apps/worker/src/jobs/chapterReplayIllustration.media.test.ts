import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createLocalIllustrationStorage,
  provisionLocalIllustrationStore,
} from "../providers/storage/LocalIllustrationIdentity";
import { privateIllustrationKey } from "../providers/storage/PrivateIllustrationStore";
import { LocalPrivateReplayStorage } from "../providers/storage/PrivateReplayStorage";
import {
  materializeChapterAssets,
  type ChapterObject,
  type ChapterObjectDraft,
  type ReviewedChapterScene,
} from "./chapterAssets";
import { buildChapterManifest, type ClosedChapterManifestSource } from "./chapterManifest";
import { renderChapterReplay } from "./chapterRender";
import { verifyChapterReplay } from "./chapterReplayVerification";
import type { VerifiedChapterInput } from "./chapterRetention";
import { createReplayIllustrationReader } from "./readReplayIllustration";

const scope = {
  environment: "test",
  familyId: "synthetic-family",
  callId: "synthetic-call",
  chapterId: "synthetic-chapter",
  recordingId: "synthetic-recording",
} as const;
const leaseId = "synthetic-lease";
const durationMs = 1200;
const mediaTimeout = 20_000;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const sceneStart = [217, 683];
const sceneEnd = [683, durationMs];
const captionEnd = [417, 883];
const captions = ["The lantern glows.", "The trail is clear."];
const signal = new AbortController().signal;

let root: string;
let scratchRoot: string;
let replayStorage: LocalPrivateReplayStorage;

beforeEach(async () => {
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("AI_MODE", "mock");
  vi.stubEnv("FFREPORT", undefined);
  root = await mkdtemp(join(tmpdir(), "storytime-replay-art-"));
  scratchRoot = join(root, "scratch");
  await mkdir(scratchRoot);
  replayStorage = new LocalPrivateReplayStorage({ rootDirectory: join(root, "replay") });
});

afterEach(async () => {
  try {
    if (root) await rm(root, { recursive: true, force: true });
  } finally {
    vi.unstubAllEnvs();
  }
});

function ffmpeg(args: string[], input?: Buffer, output = "pipe:1") {
  return execFileSync(
    process.env.FFMPEG_PATH ?? "ffmpeg",
    ["-hide_banner", "-v", "error", "-nostdin", "-xerror", ...args, output],
    { input, windowsHide: true, timeout: mediaTimeout, maxBuffer: 4 * 1024 * 1024 },
  );
}

function testFont() {
  const paths = [
    process.env.STORYTIME_TEST_FONT,
    process.env.WINDIR && join(process.env.WINDIR, "Fonts", "arial.ttf"),
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
  ];
  const path = paths.find((candidate): candidate is string => !!candidate && existsSync(candidate));
  if (!path) throw new Error("Set STORYTIME_TEST_FONT to a local TrueType font");
  return path;
}

async function* body(bytes: Uint8Array) {
  yield bytes;
}

function storageRef({ objectKey, objectVersion, sizeBytes, sha256 }: ChapterObject) {
  return { key: objectKey, version: objectVersion, byteLength: sizeBytes, sha256 };
}

async function writeObject(
  draft: ChapterObjectDraft,
  bytes: AsyncIterable<Uint8Array>,
  active: AbortSignal,
): Promise<ChapterObject> {
  const stored = await replayStorage.createImmutable(draft.objectKey, bytes, {
    signal: active,
    byteLength: draft.sizeBytes,
    sha256: draft.sha256,
  });
  return { ...draft, objectVersion: stored.version };
}

async function* readObject(ref: ChapterObject, active: AbortSignal) {
  yield* await replayStorage.readPinned(storageRef(ref), { signal: active });
}

async function collect(source: AsyncIterable<Uint8Array>) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function approvedWebp(turnId: string) {
  const bytes = ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "color=0x23db43:s=320x180,drawbox=x=160:y=0:w=160:h=180:color=0xd124c5:t=fill",
    "-frames:v",
    "1",
    "-c:v",
    "libwebp",
    "-lossless",
    "1",
    "-threads",
    "1",
    "-f",
    "webp",
  ]);
  const rootDirectory = join(root, "illustrations");
  const expectedId = await provisionLocalIllustrationStore(rootDirectory);
  const localIllustrationStore = { rootDirectory, expectedId };
  const storage = createLocalIllustrationStorage(localIllustrationStore);
  const key = privateIllustrationKey({
    environment: scope.environment,
    chapterId: scope.chapterId,
    turnId,
    status: "submitted",
  });
  const stored = await storage.createImmutable(key, body(bytes), {
    sha256: sha256(bytes),
    byteLength: bytes.length,
  });
  const pin = {
    localStoreId: expectedId,
    image: { ...stored, width: 320, height: 180, contentType: "image/webp" as const },
  };
  return { bytes, pin, localIllustrationStore };
}

function closedSource(): ClosedChapterManifestSource {
  const startedAt = 100_000;
  type Event = ClosedChapterManifestSource["ledger"]["events"][number];
  const events: Event[] = [];
  function append(
    kind: Event["kind"],
    recordingOffsetMs: number,
    batonVersion: number,
    extra: Partial<Event> = {},
  ) {
    events.push({
      schemaVersion: 1,
      setupId: "synthetic-setup",
      callId: scope.callId,
      chapterId: scope.chapterId,
      sequence: events.length + 1,
      kind,
      role: "remote",
      callVersion: 1,
      chapterVersion: 3,
      authorityRevision: 1,
      batonVersion,
      occurredAt: startedAt + recordingOffsetMs,
      recordingOffsetMs,
      ...extra,
    });
  }
  const categories = ["character", "setting", "problem", "tone", "visualFormat"] as const;
  for (const [index, category] of categories.entries()) {
    append("seed_choice", index, 0, {
      category,
      optionId: category + "-option",
      role: index % 2 === 0 ? "child" : "remote",
      chapterVersion: 1,
    });
  }
  append("seed_lock", 10, 0, { chapterVersion: 2 });
  append("baton_open", 10, 1);
  append("turn_started", 60, 2, { turnId: "turn-1" });
  append("turn_submitted", 150, 3, { turnId: "turn-1" });
  append("scene_published", sceneStart[0], 4, { turnId: "turn-1", sceneVersion: 1 });
  append("baton_passed", sceneStart[0], 4, { turnId: "turn-1" });
  append("baton_open", sceneStart[0], 4, { role: "child", turnId: "turn-2" });
  const childTurn = { role: "child", turnId: "turn-2" } as const;
  append("turn_started", 300, 5, childTurn);
  append("turn_submitted", 510, 6, childTurn);
  append("scene_published", sceneStart[1], 7, { ...childTurn, sceneVersion: 2 });
  append("baton_passed", sceneStart[1], 7, childTurn);
  append("baton_open", sceneStart[1], 7, { turnId: "turn-3" });
  const closedTurn = { turnId: "turn-3", reason: "closed" } as const;
  append("turn_cancelled", 1190, 8, closedTurn);
  append("baton_locked", 1190, 8, closedTurn);

  return {
    scope,
    chapter: { status: "STOPPED", retention: "retained", version: 3 },
    recording: { phase: "stopped", version: 1, startedAt, stoppedAt: startedAt + durationMs },
    attempt: { id: "synthetic-attempt", manifestVersion: 1 },
    ledger: {
      setupId: "synthetic-setup",
      authorityRevision: 1,
      closedSequence: events.length,
      events,
    },
    expectedSegments: [],
    verifiedSegments: [],
    assets: [],
  };
}

function reviewedScenes(linked: number, pin: NonNullable<ReviewedChapterScene["illustration"]>) {
  return captions.map<ReviewedChapterScene>((caption, index) => ({
    sceneVersion: index + 1,
    turnId: `turn-${index + 1}`,
    art: index === 0 ? "garden" : "stars",
    caption,
    speaker: "narrator",
    interval: { startMs: sceneStart[index], endMs: captionEnd[index] },
    ...(index === linked && { illustration: pin }),
  }));
}

async function syntheticTracks() {
  const videoPath = join(root, "camera.mp4");
  const audioPath = join(root, "microphone.wav");
  ffmpeg(
    [
      "-f",
      "lavfi",
      "-i",
      "color=blue:s=160x120:r=30",
      "-t",
      "1.2",
      "-c:v",
      "libx264",
      "-threads",
      "1",
    ],
    undefined,
    videoPath,
  );
  ffmpeg(
    ["-f", "lavfi", "-i", "sine=f=440:r=48000", "-t", "1.2", "-c:a", "pcm_s16le"],
    undefined,
    audioPath,
  );
  const [video, audio] = await Promise.all([readFile(videoPath), readFile(audioPath)]);
  const segments: VerifiedChapterInput[] = [];
  for (const role of ["remote", "child"] as const) {
    for (const source of ["camera", "microphone"] as const) {
      const camera = source === "camera";
      const bytes = camera ? video : audio;
      const id = `${role}-${source}`;
      const { objectKey, objectVersion, ...content } = await writeObject(
        { objectKey: `private/${id}`, sizeBytes: bytes.length, sha256: sha256(bytes) },
        body(bytes),
        signal,
      );
      segments.push({
        schemaVersion: 1,
        binding: {
          ...scope,
          objectKey,
          objectVersion,
          role,
          source,
          offsetMs: 0,
          generation: 1,
          segmentId: id,
          trackSid: "track-" + id,
          egressId: "egress-" + id,
        },
        evidence: {
          ...content,
          schemaVersion: 1,
          status: "verified",
          kind: camera ? "video" : "audio",
          codec: camera ? "h264" : "pcm_s16le",
          container: camera ? "mov,mp4,m4a,3gp,3g2,mj2" : "wav",
          timebase: camera ? "1/15360" : "1/48000",
          streamCount: 1,
          durationMs,
          expectedDurationMs: durationMs,
          durationToleranceMs: 0,
          decoded: true,
          scratchRemoved: true,
        },
      });
    }
  }
  return segments;
}

function decodePixels(bytes: Buffer, filter: string, frames: number) {
  return ffmpeg(
    [
      "-threads",
      "1",
      "-i",
      "pipe:0",
      "-map",
      "0:v:0",
      "-an",
      "-filter_threads",
      "1",
      "-vf",
      filter,
      "-frames:v",
      String(frames),
      "-fps_mode",
      "passthrough",
      "-pix_fmt",
      "rgb24",
      "-c:v",
      "rawvideo",
      "-threads",
      "1",
      "-f",
      "rawvideo",
    ],
    bytes,
  );
}

function pixelPair(bytes: Buffer, width: number, x: number, y: number, step: number) {
  return [x, x + step].flatMap((column) => {
    const offset = 3 * (y * width + column);
    return [...bytes.subarray(offset, offset + 3)];
  });
}

function expectPixels(actual: number[], expected: number[], context: string) {
  expect(actual, context).toHaveLength(expected.length);
  for (const [index, channel] of actual.entries()) {
    expect(Math.abs(channel - expected[index]), context).toBeLessThanOrEqual(12);
  }
}

it.each([0, 1])(
  "renders the approved WebP in cue %i and thumbnails the first scene",
  async (linked) => {
    const { bytes, pin, localIllustrationStore } = await approvedWebp(`turn-${linked + 1}`);
    const authorize = vi.fn(async () => true);
    const readIllustration = createReplayIllustrationReader({ localIllustrationStore, authorize });
    const closed = closedSource();
    const scenes = reviewedScenes(linked, pin);
    const register = vi.fn(async (_drafts: ChapterObjectDraft[]) => {});
    const pinnedAssets = await materializeChapterAssets(
      closed,
      scenes,
      register,
      (draft, data, active) => writeObject(draft, body(data), active),
      signal,
      readIllustration,
    );
    const imageAssets = pinnedAssets.filter(({ kind }) => kind === "scene");
    const approvedDraft = {
      objectKey: `composition-assets/test/${closed.attempt.id}/${linked + 1}.webp`,
      sha256: sha256(bytes),
      sizeBytes: bytes.length,
    };
    expect(register).toHaveBeenCalledTimes(1);
    expect(register.mock.calls[0][0]).toContainEqual(approvedDraft);
    expect(authorize.mock.calls).toHaveLength(2);
    expect(imageAssets[linked]).toMatchObject(approvedDraft);
    expect(await collect(readObject(imageAssets[linked], signal))).toEqual(bytes);
    const png = imageAssets[1 - linked];
    expect(png.objectKey).toMatch(/\.png$/);
    const pngBytes = await collect(readObject(png, signal));
    expect(pngBytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const verifiedSegments = await syntheticTracks();
    const source: ClosedChapterManifestSource = {
      ...closed,
      expectedSegments: verifiedSegments.map(({ binding, evidence }) => ({
        binding,
        sha256: evidence.sha256,
        sizeBytes: evidence.sizeBytes,
      })),
      verifiedSegments,
      assets: pinnedAssets.map((asset) => {
        const scene = scenes[asset.sceneVersion - 1];
        const common = {
          ...asset,
          ...scope,
          schemaVersion: 1,
          approval: "verified_private_approved",
          assetId: `${asset.kind}-${asset.sceneVersion}`,
          turnId: scene.turnId,
        } as const;
        return asset.kind === "scene"
          ? {
              ...common,
              kind: "scene",
              format: asset.sceneVersion === linked + 1 ? "image/webp" : "image/png",
            }
          : {
              ...common,
              kind: "captions",
              format: "text/vtt",
              speaker: scene.speaker,
              interval: scene.interval,
            };
      }),
    };
    const built = buildChapterManifest(source);
    expect(built.status).toBe("built");
    if (built.status !== "built") throw new Error(built.code);
    const { manifest } = built;
    const input = { manifest, leaseId, scratchRoot, signal, timeoutMs: mediaTimeout };
    const rendered = await renderChapterReplay({
      ...input,
      authorize: async () => ({ source, leaseId }),
      fontPath: testFont(),
      readPrivate: readObject,
      stage: async ({ video, captions, thumbnail }, active) => ({
        videoVersion: (await writeObject(video, video.bytes, active)).objectVersion,
        captionsVersion: (await writeObject(captions, captions.bytes, active)).objectVersion,
        thumbnailVersion: (await writeObject(thumbnail, thumbnail.bytes, active)).objectVersion,
      }),
      discard: async () => {
        throw new Error("Unexpected staging discard");
      },
    });
    if (rendered.status !== "staged") throw new Error(rendered.code);
    const { receipt } = rendered;
    expect(await readdir(scratchRoot)).toEqual([]);
    const verified = await verifyChapterReplay(input, {
      loadAuthority: async () => ({ source, receipt }),
      openPrivateVersion: async (_claim, ref, active) => {
        for (const [object, contentType] of [
          [receipt.video, "video/mp4"],
          [receipt.captions, "text/vtt"],
          [receipt.thumbnail, "image/jpeg"],
        ] as const) {
          if (object.objectKey === ref.objectKey && object.objectVersion === ref.objectVersion) {
            return {
              ...ref,
              contentType,
              visibility: "private",
              immutable: true,
              gatewayOnly: true,
              bytes: readObject(object, active),
            };
          }
        }
        return null;
      },
    });
    expect(verified).toMatchObject({
      status: "verified",
      decoded: true,
      captionCueCount: 2,
      scratchRemoved: true,
      timing: { videoStartMs: 0, videoEndMs: durationMs },
    });
    expect(await readdir(scratchRoot)).toEqual([]);
    expect((await collect(readObject(receipt.captions, signal))).toString("utf8")).toBe(
      "WEBVTT\n\n00:00:00.217 --> 00:00:00.417\nStory (AI-assisted): The lantern glows.\n\n" +
        "00:00:00.683 --> 00:00:00.883\nStory (AI-assisted): The trail is clear.\n\n",
    );

    const webpPixels = decodePixels(bytes, "null", 1);
    const cataloguePixels = decodePixels(pngBytes, "null", 1);
    const approved = pixelPair(webpPixels, 320, 80, 22, 160);
    const catalogue = pixelPair(cataloguePixels, 320, 80, 22, 160);
    expectPixels(approved, [35, 219, 67, 209, 36, 197], "independent WebP reference");
    expectPixels(
      catalogue,
      linked === 0 ? [24, 24, 61, 24, 24, 61] : [40, 52, 80, 40, 52, 80],
      "catalogue reference",
    );
    const art = linked === 0 ? [approved, catalogue] : [catalogue, approved];
    // At 30 fps, 217 ms starts on frame 7 and 683 ms starts on frame 21.
    const video = await collect(readObject(receipt.video, signal));
    const rgb = decodePixels(video, "crop=512:16:248:82", 36);
    const frameBytes = 512 * 16 * 3;
    expect(rgb).toHaveLength(36 * frameBytes);
    for (let frame = 0; frame < 36; frame++) {
      const decoded = rgb.subarray(frame * frameBytes, (frame + 1) * frameBytes);
      const expected = frame < 7 ? [37, 57, 80, 37, 57, 80] : art[frame < 21 ? 0 : 1];
      expectPixels(pixelPair(decoded, 512, 16, 8, 480), expected, `MP4 frame ${frame}`);
    }

    // Sample the burned-in cue area above the persistent caption attribution.
    const captionFrames = decodePixels(video, "crop=640:28:320:588", 36);
    const captionFrameBytes = 640 * 28 * 3;
    expect(captionFrames).toHaveLength(36 * captionFrameBytes);
    for (let frame = 0; frame < 36; frame++) {
      const region = captionFrames.subarray(
        frame * captionFrameBytes,
        (frame + 1) * captionFrameBytes,
      );
      const brightPixels = region.filter((value, index) => index % 3 === 0 && value > 170).length;
      const captionVisible = (frame >= 7 && frame < 13) || (frame >= 21 && frame < 27);
      if (captionVisible) expect(brightPixels, `caption frame ${frame}`).toBeGreaterThan(40);
      else expect(brightPixels, `caption frame ${frame}`).toBe(0);
    }

    const thumbnail = await collect(readObject(receipt.thumbnail, signal));
    const thumbnailPixels = decodePixels(thumbnail, "null", 1);
    expect(thumbnailPixels).toHaveLength(320 * 180 * 3);
    expectPixels(pixelPair(thumbnailPixels, 320, 80, 22, 160), art[0], "first-scene thumbnail");
  },
  90_000,
);

function barrier<T>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

it("discards the linked read when authority is revoked before materialization writes", async () => {
  const { pin, localIllustrationStore } = await approvedWebp("turn-1");
  const reachedFinalCheck = barrier<void>();
  const finishFinalCheck = barrier<boolean>();
  const authorize = vi
    .fn()
    .mockResolvedValueOnce(true)
    .mockImplementationOnce(() => {
      reachedFinalCheck.release();
      return finishFinalCheck.promise;
    });
  const register = vi.fn(async (_drafts: ChapterObjectDraft[]) => {});
  const store = vi.fn((draft: ChapterObjectDraft, bytes: Uint8Array, active: AbortSignal) =>
    writeObject(draft, body(bytes), active),
  );
  const materialization = materializeChapterAssets(
    closedSource(),
    reviewedScenes(0, pin),
    register,
    store,
    signal,
    createReplayIllustrationReader({ localIllustrationStore, authorize }),
  );
  const rejected = expect(materialization).rejects.toThrow("REPLAY_ILLUSTRATION_AUTHORITY_DENIED");
  try {
    await Promise.race([reachedFinalCheck.promise, materialization]);
    expect(authorize.mock.calls).toEqual([[signal], [signal]]);
    expect(register).toHaveBeenCalledTimes(1);
    expect(store).not.toHaveBeenCalled();
  } finally {
    finishFinalCheck.release(false);
    await rejected;
  }
  expect(store).not.toHaveBeenCalled();
  expect(await readdir(scratchRoot)).toEqual([]);
}, 40_000);
