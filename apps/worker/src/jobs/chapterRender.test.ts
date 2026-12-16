import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import type { EventEmitter } from "node:events";
import { existsSync, ReadStream, watch } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildChapterManifest, type ClosedChapterManifestSource } from "./chapterManifest";
import { renderChapterReplay, type ChapterRenderInput } from "./chapterRender";
import { verifyChapterReplay } from "./chapterReplayVerification";
import type { VerifiedChapterInput } from "./chapterRetention";
import { renderChapterThumbnail } from "./chapterThumbnail";
import { createCompositionCompute } from "./compositionCompute";

vi.mock("node:child_process", async (importOriginal) => {
  const childProcess = await importOriginal<typeof import("node:child_process")>();
  return { ...childProcess, spawn: vi.fn(childProcess.spawn) };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, rm: vi.fn(fs.rm) };
});

const ffmpeg = process.env.FFMPEG_PATH ?? "ffmpeg";
const ffprobe = process.env.FFPROBE_PATH ?? "ffprobe";
const FIXTURE_TOOL_TIMEOUT_MS = 15_000;
const RENDER_TIMEOUT_MS = 20_000;
const CLEANUP_ALLOWANCE_MS = 10_000;
const scope = {
  environment: "test",
  familyId: "family",
  callId: "call",
  chapterId: "chapter",
  recordingId: "recording",
} as const;
const start = 100_000;
const duration = 2407;
const leaseId = "render-lease";
type Event = ClosedChapterManifestSource["ledger"]["events"][number];
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function holdClose(emitter: EventEmitter, release: Promise<void>, onClose: () => void) {
  const emit = emitter.emit.bind(emitter);
  vi.spyOn(emitter, "emit").mockImplementation((event, ...args: unknown[]) => {
    if (event !== "close") return emit(event, ...args);
    void release.then(() => emit(event, ...args));
    onClose();
    return true;
  });
}

function ff(args: string[]) {
  return execFileSync(ffmpeg, ["-hide_banner", "-v", "error", "-nostdin", ...args], {
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
    timeout: FIXTURE_TOOL_TIMEOUT_MS,
  });
}

function ledgerEvent(
  sequence: number,
  kind: Event["kind"],
  offset: number,
  extra: Partial<Event> = {},
): Event {
  return {
    schemaVersion: 1,
    setupId: "setup",
    callId: scope.callId,
    chapterId: scope.chapterId,
    sequence,
    kind,
    role: "remote",
    callVersion: 2,
    chapterVersion: sequence <= 5 ? 1 : sequence === 6 ? 2 : 3,
    authorityRevision: 2,
    batonVersion: Math.max(0, sequence - 6),
    occurredAt: start + offset,
    recordingOffsetMs: offset,
    ...extra,
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function collect(chunks: AsyncIterable<Uint8Array>) {
  const items = [];
  for await (const chunk of chunks) items.push(chunk);
  return Buffer.concat(items);
}

function fontPath() {
  const choices = [
    process.env.STORYTIME_TEST_FONT,
    process.env.WINDIR && join(process.env.WINDIR, "Fonts", "arial.ttf"),
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
  ];
  const path = choices.find((value): value is string => Boolean(value && existsSync(value)));
  if (!path) throw new Error("Set STORYTIME_TEST_FONT to a local TrueType font");
  return path;
}

describe("chapter replay renderer with real FFmpeg", () => {
  let root: string;
  let scratchRoot: string;
  let source: ClosedChapterManifestSource;
  const objects = new Map<string, Buffer>();

  function object(name: string, bytes: Buffer) {
    const objectKey = `private/${name}`;
    objects.set(objectKey, bytes);
    return { objectKey, objectVersion: `v-${name}`, sizeBytes: bytes.length, sha256: sha(bytes) };
  }

  async function track(
    role: "remote" | "child",
    source: "camera" | "microphone",
    offsetMs: number,
    fixture: string,
  ): Promise<VerifiedChapterInput> {
    const camera = source === "camera";
    const name = `${role}-${source}-${offsetMs}`;
    const path = join(root, name + (camera ? ".mp4" : ".wav"));
    ff([
      "-f",
      "lavfi",
      "-i",
      camera ? `color=${fixture}:s=160x120:r=30` : `sine=f=${fixture}:r=48000`,
      "-t",
      "0.6",
      ...(camera ? ["-c:v", "libx264", "-threads", "1"] : ["-c:a", "pcm_s16le"]),
      path,
    ]);
    const { sha256, sizeBytes, ...ref } = object(name, await readFile(path));
    return {
      schemaVersion: 1,
      binding: {
        ...scope,
        ...ref,
        role,
        source,
        offsetMs,
        segmentId: name,
        trackSid: `track-${name}`,
        egressId: `egress-${name}`,
        generation: 1,
      },
      evidence: {
        schemaVersion: 1,
        status: "verified",
        kind: camera ? "video" : "audio",
        codec: camera ? "h264" : "pcm_s16le",
        streamCount: 1,
        container: camera ? "mov,mp4,m4a,3gp,3g2,mj2" : "wav",
        timebase: camera ? "1/15360" : "1/48000",
        durationMs: 600,
        expectedDurationMs: 600,
        durationToleranceMs: 0,
        sha256,
        sizeBytes,
        decoded: true,
        scratchRemoved: true,
      },
    };
  }

  async function asset(
    sceneVersion: number,
    color: string,
    startMs: number,
    endMs: number,
    wording: string,
  ) {
    const path = join(root, `art-${sceneVersion}.png`);
    ff(["-f", "lavfi", "-i", `color=${color}:s=160x90`, "-frames:v", "1", "-threads", "1", path]);
    const common = {
      ...scope,
      schemaVersion: 1,
      approval: "verified_private_approved",
      sceneVersion,
      turnId: `turn-${sceneVersion}`,
    } as const;
    return [
      {
        ...common,
        ...object(`scene-${sceneVersion}`, await readFile(path)),
        kind: "scene",
        format: "image/png",
        assetId: `scene-${sceneVersion}`,
      },
      {
        ...common,
        ...object(
          `vtt-${sceneVersion}`,
          Buffer.from(
            `WEBVTT\n\n${new Date(startMs).toISOString().slice(11, 23)} --> ${new Date(endMs).toISOString().slice(11, 23)}\n${wording}\n`,
          ),
        ),
        kind: "captions",
        format: "text/vtt",
        assetId: `captions-${sceneVersion}`,
        speaker: sceneVersion === 1 ? "remote" : "narrator",
        interval: { startMs, endMs },
      },
    ] as const;
  }

  beforeAll(
    async () => {
      root = await mkdtemp(join(tmpdir(), "storytime-render-tests-"));
      scratchRoot = join(root, "scratch");
      await mkdir(scratchRoot);
      const verifiedSegments = [
        await track("remote", "camera", 100, "red"),
        await track("remote", "camera", 1200, "lime"),
        await track("child", "camera", 200, "blue"),
        await track("remote", "microphone", 0, "440"),
        await track("remote", "microphone", 1200, "440"),
        await track("child", "microphone", 300, "880"),
        await track("child", "microphone", 1200, "880"),
      ];
      const categories = ["character", "setting", "problem", "tone", "visualFormat"] as const;
      const events = [
        ...categories.map((category, i) =>
          ledgerEvent(i + 1, "seed_choice", i, {
            category,
            optionId: `option-${i}`,
            role: i % 2 ? "remote" : "child",
          }),
        ),
        ledgerEvent(6, "seed_lock", 10),
        ledgerEvent(7, "baton_open", 10),
        ledgerEvent(8, "turn_started", 120, { turnId: "turn-1" }),
        ledgerEvent(9, "turn_submitted", 300, { turnId: "turn-1" }),
        ledgerEvent(10, "scene_published", 450, { turnId: "turn-1", sceneVersion: 1 }),
        ledgerEvent(11, "baton_passed", 450, { turnId: "turn-1", batonVersion: 4 }),
        ledgerEvent(12, "baton_open", 450, { turnId: "turn-2", role: "child", batonVersion: 4 }),
        ledgerEvent(13, "turn_started", 550, { turnId: "turn-2", role: "child", batonVersion: 5 }),
        ledgerEvent(14, "turn_submitted", 900, {
          turnId: "turn-2",
          role: "child",
          batonVersion: 6,
        }),
        ledgerEvent(15, "scene_fallback", 1350, {
          turnId: "turn-2",
          sceneVersion: 2,
          role: "child",
          batonVersion: 7,
        }),
        ledgerEvent(16, "baton_passed", 1350, { turnId: "turn-2", role: "child", batonVersion: 7 }),
        ledgerEvent(17, "baton_open", 1350, { turnId: "turn-3", batonVersion: 7 }),
        ledgerEvent(18, "turn_cancelled", 2400, {
          turnId: "turn-3",
          reason: "closed",
          batonVersion: 8,
        }),
        ledgerEvent(19, "baton_locked", 2400, {
          turnId: "turn-3",
          reason: "closed",
          batonVersion: 8,
        }),
      ];
      source = {
        scope,
        chapter: { status: "STOPPED", retention: "retained", version: 3 },
        recording: { phase: "stopped", version: 1, startedAt: start, stoppedAt: start + duration },
        attempt: { id: "attempt", manifestVersion: 1 },
        ledger: { setupId: "setup", authorityRevision: 2, closedSequence: events.length, events },
        expectedSegments: verifiedSegments.map(({ binding, evidence }) => ({
          binding,
          sha256: evidence.sha256,
          sizeBytes: evidence.sizeBytes,
        })),
        verifiedSegments,
        assets: [
          ...(await asset(1, "yellow", 500, 800, "The moon is awake.")),
          ...(await asset(2, "magenta", 1400, 1700, "The story continues.")),
        ],
      };
    },
    9 * FIXTURE_TOOL_TIMEOUT_MS + CLEANUP_ALLOWANCE_MS,
  );

  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  function fixture(current = source) {
    const built = buildChapterManifest(current);
    if (built.status !== "built") throw new Error(built.code);
    const readPrivate = vi.fn<ChapterRenderInput["readPrivate"]>(async function* (ref) {
      const bytes = objects.get(ref.objectKey);
      if (!bytes) throw new Error("Unknown fixture object");
      expect(ref.objectVersion).toBe(`v-${ref.objectKey.slice("private/".length)}`);
      yield bytes;
    });
    const storage = new Map<string, Buffer>();
    const stage = vi.fn<ChapterRenderInput["stage"]>(async (request) => {
      for (const item of [request.video, request.captions, request.thumbnail]) {
        const bytes = await collect(item.bytes);
        expect(bytes.length).toBe(item.sizeBytes);
        expect(sha(bytes)).toBe(item.sha256);
        storage.set(item.objectKey, bytes);
      }
      return {
        videoVersion: "video-version",
        captionsVersion: "captions-version",
        thumbnailVersion: "thumbnail-version",
      };
    });
    const discard = vi.fn<ChapterRenderInput["discard"]>(async ({ video, captions, thumbnail }) => {
      storage.delete(video.objectKey);
      storage.delete(captions.objectKey);
      storage.delete(thumbnail.objectKey);
    });
    return {
      input: {
        manifest: built.manifest,
        leaseId,
        authorize: vi.fn<ChapterRenderInput["authorize"]>(async () => ({
          source: current,
          leaseId,
        })),
        readPrivate,
        stage,
        discard,
        scratchRoot,
        fontPath: fontPath(),
        timeoutMs: RENDER_TIMEOUT_MS,
      },
      storage,
    };
  }

  function pixel(picture: Buffer, x: number, y: number) {
    return [...picture.subarray((1280 * y + x) * 3, (1280 * y + x) * 3 + 3)];
  }

  function brightCaptionPixels(picture: Buffer) {
    let count = 0;
    for (let y = 592; y < 630; y++) {
      for (let x = 400; x < 880; x++) {
        const offset = (1280 * y + x) * 3;
        if (picture[offset]! > 200 && picture[offset + 1]! > 200 && picture[offset + 2]! > 200)
          count++;
      }
    }
    return count;
  }

  function tone(pcm: Buffer, at: number, frequency: number) {
    const begin = Math.round(at * 48_000);
    const count = 4800;
    let real = 0;
    let imaginary = 0;
    for (let i = 0; i < count; i++) {
      const sample = pcm.readInt16LE((begin + i) * 2);
      const angle = (2 * Math.PI * frequency * i) / 48_000;
      real += Math.cos(angle) * sample;
      imaginary += Math.sin(angle) * sample;
    }
    return (2 / count) * Math.hypot(real, imaginary);
  }

  it(
    "stages deterministic rendered pixels, mixed microphones, gaps and matching caption timing",
    async () => {
      const { input, storage } = fixture({ ...source, assets: [...source.assets].reverse() });
      vi.mocked(spawn).mockClear();
      const result = await renderChapterReplay(input);
      expect(result.status).toBe("staged");
      if (result.status !== "staged") throw new Error(result.code);
      const [, unmeteredArgs, unmeteredOptions] = vi.mocked(spawn).mock.calls[0]!;
      expect(unmeteredArgs?.slice(0, 4)).toEqual(["-nostdin", "-hide_banner", "-v", "error"]);
      expect(unmeteredArgs).not.toContain("-benchmark");
      expect(unmeteredOptions?.stdio).toBe("ignore");
      expect(input.authorize).toHaveBeenCalledTimes(3);
      expect(input.stage).toHaveBeenCalledOnce();
      expect(input.discard).not.toHaveBeenCalled();
      const { video, captions, thumbnail, manifestSha256 } = result.receipt;
      expect(manifestSha256).toBe(input.manifest.sha256);
      expect(video.objectKey).toMatch(/^staging\/replays\/test\/[a-f0-9]{64}\/replay\.mp4$/);
      expect(video.objectKey).not.toBe(input.manifest.output.videoKey);
      expect(thumbnail.objectKey).toBe(video.objectKey.replace(/replay\.mp4$/, "thumbnail.jpg"));
      expect(thumbnail.objectVersion).toBe("thumbnail-version");
      expect(thumbnail.sizeBytes).toBeGreaterThan(0);
      expect(thumbnail.sizeBytes).toBeLessThanOrEqual(262_144);
      const thumbnailPath = join(root, "staged-thumbnail.jpg");
      await writeFile(thumbnailPath, storage.get(thumbnail.objectKey)!);
      const thumbnailPixels = ff([
        "-i",
        thumbnailPath,
        "-frames:v",
        "1",
        "-pix_fmt",
        "rgb24",
        "-f",
        "rawvideo",
        "pipe:1",
      ]);
      expect(thumbnailPixels.length).toBe(320 * 180 * 3);
      const center = (90 * 320 + 160) * 3;
      const [red, green, blue] = thumbnailPixels.subarray(center, center + 3);
      expect(red).toBeGreaterThan(230);
      expect(green).toBeGreaterThan(230);
      expect(blue).toBeLessThan(25);
      expect(storage.get(captions.objectKey)?.toString()).toBe(
        "WEBVTT\n\n00:00:00.500 --> 00:00:00.800\nRemote adult: The moon is awake.\n\n00:00:01.400 --> 00:00:01.700\nStory (AI-assisted): The story continues.\n\n",
      );
      const path = join(root, "rendered.mp4");
      await writeFile(path, storage.get(video.objectKey)!);
      const probe = JSON.parse(
        execFileSync(
          ffprobe,
          ["-v", "error", "-show_streams", "-show_format", "-of", "json", path],
          {
            timeout: FIXTURE_TOOL_TIMEOUT_MS,
          },
        ).toString(),
      );
      expect(probe.streams).toMatchObject([
        {
          codec_name: "h264",
          pix_fmt: "yuv420p",
          width: 1280,
          height: 720,
          avg_frame_rate: "30/1",
          nb_frames: "73",
        },
        { codec_name: "aac", sample_rate: "48000", channels: 1 },
      ]);
      expect(Number(probe.format.duration)).toBeCloseTo(73 / 30, 2);
      const picture = (at: string) =>
        ff(["-ss", at, "-i", path, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
      const preScene = picture("0.40");
      const firstScene = picture("0.60");
      const gap = picture("1.00");
      const rejoined = picture("1.30");
      const secondScene = picture("1.50");
      const postCaption = picture("1.90");
      expect(pixel(preScene, 400, 200)[0]).toBeLessThan(100);
      expect(pixel(firstScene, 400, 200)[0]).toBeGreaterThan(200);
      expect(pixel(firstScene, 400, 200)[1]).toBeGreaterThan(200);
      expect(pixel(firstScene, 400, 200)[2]).toBeLessThan(30);
      expect(pixel(firstScene, 1110, 150)[0]).toBeGreaterThan(200);
      expect(pixel(firstScene, 1110, 420)[2]).toBeGreaterThan(200);
      expect(pixel(gap, 1110, 150)[0]).toBeLessThan(100);
      expect(pixel(gap, 1110, 420)[2]).toBeLessThan(130);
      expect(pixel(rejoined, 1110, 150)[1]).toBeGreaterThan(200);
      expect(pixel(secondScene, 400, 200)[0]).toBeGreaterThan(200);
      expect(pixel(secondScene, 400, 200)[1]).toBeLessThan(30);
      expect(pixel(secondScene, 400, 200)[2]).toBeGreaterThan(200);
      expect([preScene, gap, rejoined, postCaption].map(brightCaptionPixels)).toEqual([0, 0, 0, 0]);
      expect(brightCaptionPixels(firstScene)).toBeGreaterThan(100);
      expect(brightCaptionPixels(secondScene)).toBeGreaterThan(100);
      const pcm = ff(["-i", path, "-map", "0:a:0", "-f", "s16le", "-"]);
      expect(tone(pcm, 0.15, 440)).toBeGreaterThan(1400);
      expect(tone(pcm, 0.15, 880)).toBeLessThan(25);
      expect(tone(pcm, 0.42, 440)).toBeGreaterThan(1400);
      expect(tone(pcm, 0.42, 880)).toBeGreaterThan(1400);
      expect(tone(pcm, 0.73, 440)).toBeLessThan(25);
      expect(tone(pcm, 0.73, 880)).toBeGreaterThan(1400);
      expect(tone(pcm, 1.03, 440)).toBeLessThan(25);
      expect(tone(pcm, 1.03, 880)).toBeLessThan(25);
      expect(pixel(picture("1.150"), 1110, 150)[1]).toBeLessThan(100);
      expect(pixel(picture("1.200"), 1110, 150)[1]).toBeGreaterThan(200);
      expect(tone(pcm, 1.08, 440)).toBeLessThan(25);
      expect(tone(pcm, 1.22, 440)).toBeGreaterThan(1400);
      expect(tone(pcm, 1.4, 440)).toBeGreaterThan(1400);
      expect(tone(pcm, 1.4, 880)).toBeGreaterThan(1400);
      expect(tone(pcm, 2.0, 440)).toBeLessThan(25);
      const verified = await verifyChapterReplay(
        { manifest: input.manifest, leaseId, scratchRoot, timeoutMs: RENDER_TIMEOUT_MS },
        {
          ffmpegPath: ffmpeg,
          ffprobePath: ffprobe,
          loadAuthority: async () => ({ source, receipt: result.receipt }),
          openPrivateVersion: async (_, requested) => {
            const ref = [video, captions, thumbnail].find(
              ({ objectKey, objectVersion }) =>
                objectKey === requested.objectKey && objectVersion === requested.objectVersion,
            );
            const bytes = ref && storage.get(ref.objectKey);
            if (!bytes) return null;
            return {
              ...requested,
              contentType:
                requested.objectKey === video.objectKey
                  ? "video/mp4"
                  : requested.objectKey === captions.objectKey
                    ? "text/vtt"
                    : "image/jpeg",
              visibility: "private",
              immutable: true,
              gatewayOnly: true,
              bytes: (async function* () {
                for (let offset = 0; offset < bytes.length; offset += 65_536)
                  yield bytes.subarray(offset, offset + 65_536);
              })(),
            };
          },
        },
      );
      expect(verified).toMatchObject({
        status: "verified",
        receipt: result.receipt,
      });
      if (verified.status === "verified")
        expect(verified.durationMs).toBeCloseTo((73 / 30) * 1000, 1);
      const publish = vi.fn(async () => true);
      const compute = createCompositionCompute(publish);
      vi.mocked(spawn).mockClear();
      const repeat = await compute.run(() => renderChapterReplay(input));
      await compute.finish();
      expect(repeat.status).toBe("staged");
      if (repeat.status === "staged") {
        expect(repeat.receipt.video.sha256).toBe(video.sha256);
        expect(repeat.receipt.video.objectKey).not.toBe(video.objectKey);
        expect(repeat.receipt.captions.sha256).toBe(captions.sha256);
        expect(repeat.receipt.thumbnail.sha256).toBe(thumbnail.sha256);
        expect(repeat.receipt.thumbnail.objectKey).not.toBe(thumbnail.objectKey);
      }
      const [, meteredArgs, meteredOptions] = vi.mocked(spawn).mock.calls[0]!;
      expect(meteredArgs?.slice(0, 6)).toEqual([
        "-nostdin",
        "-hide_banner",
        "-v",
        "info",
        "-benchmark",
        "-nostats",
      ]);
      expect(meteredOptions?.stdio).toEqual(["ignore", "ignore", "pipe"]);
      expect(publish).toHaveBeenLastCalledWith(
        [
          { stage: "render", cpuMicros: expect.any(Number) },
          { stage: "thumbnail", cpuMicros: expect.any(Number) },
        ],
        true,
        expect.any(AbortSignal),
      );
      expect(await readdir(scratchRoot)).toEqual([]);
    },
    10 * FIXTURE_TOOL_TIMEOUT_MS + 3 * RENDER_TIMEOUT_MS + CLEANUP_ALLOWANCE_MS,
  );

  it(
    "stages the fixed illustration for a valid chapter with no scenes",
    async () => {
      const events = [
        ...source.ledger.events.slice(0, 7),
        ledgerEvent(8, "turn_cancelled", 2400, { reason: "closed", batonVersion: 2 }),
        ledgerEvent(9, "baton_locked", 2400, { reason: "closed", batonVersion: 2 }),
      ];
      const { input, storage } = fixture({
        ...source,
        assets: [],
        ledger: { ...source.ledger, events, closedSequence: events.length },
      });
      const result = await renderChapterReplay(input);
      if (result.status !== "staged") throw new Error(result.code);
      const fallback = await renderChapterThumbnail(null, new AbortController().signal);
      expect(storage.get(result.receipt.thumbnail.objectKey)).toEqual(fallback);
      expect(await readdir(scratchRoot)).toEqual([]);
    },
    RENDER_TIMEOUT_MS + CLEANUP_ALLOWANCE_MS,
  );

  it("rejects corrupt first-scene bytes even when later scenes are valid", async () => {
    const { input } = fixture();
    input.readPrivate.mockImplementation(async function* (ref) {
      const bytes = Buffer.from(objects.get(ref.objectKey)!);
      if (ref.objectKey === "private/scene-1") bytes[0] ^= 1;
      yield bytes;
    });
    expect(await renderChapterReplay(input)).toEqual({
      status: "failed",
      code: "checksum_mismatch",
    });
    expect(input.stage).not.toHaveBeenCalled();
    expect(await readdir(scratchRoot)).toEqual([]);
  });

  it("rejects an altered manifest and a noncurrent lease without reading private objects", async () => {
    const { input } = fixture();
    const altered = {
      ...input.manifest,
      output: { videoKey: "private/other", captionsKey: "private/other-captions" },
    };
    expect(await renderChapterReplay({ ...input, manifest: altered })).toEqual({
      status: "failed",
      code: "manifest_mismatch",
    });
    expect(await renderChapterReplay({ ...input, leaseId: "expired" })).toEqual({
      status: "failed",
      code: "authority_denied",
    });
    expect(input.readPrivate).not.toHaveBeenCalled();
    expect(input.stage).not.toHaveBeenCalled();
    expect(await readdir(scratchRoot)).toEqual([]);
  });

  it.each(["size_mismatch", "checksum_mismatch"] as const)(
    "rejects input %s before FFmpeg staging",
    async (code) => {
      const { input } = fixture();
      input.readPrivate.mockImplementation(async function* (ref) {
        const bytes = Buffer.from(objects.get(ref.objectKey)!);
        if (code === "size_mismatch") yield bytes.subarray(1);
        else {
          bytes[0] = bytes[0]! ^ 1;
          yield bytes;
        }
      });
      expect(await renderChapterReplay(input)).toEqual({ status: "failed", code });
      expect(input.stage).not.toHaveBeenCalled();
      expect(await readdir(scratchRoot)).toEqual([]);
    },
  );

  it.each([
    "00:00:00.400 --> 00:00:00.700\nOutside the approved interval",
    "00:00:00.550 --> 00:00:00.750\nShorter than the approved interval",
    "00:00:00.500 --> 00:00:00.800\n<v Intruder>Unapproved speaker markup",
    "00:00:00.500 --> 00:00:00.800 position:10%\nUnexpected cue setting",
  ])("rejects unsafe or unbound caption syntax", async (cue) => {
    const altered = Buffer.from(`WEBVTT\n\n${cue}\n`);
    const changed = {
      ...source,
      assets: source.assets.map((asset) =>
        asset.assetId === "captions-1"
          ? { ...asset, sha256: sha(altered), sizeBytes: altered.length }
          : asset,
      ),
    };
    const { input } = fixture(changed);
    input.readPrivate.mockImplementation(async function* (ref) {
      yield ref.objectKey === "private/vtt-1" ? altered : objects.get(ref.objectKey)!;
    });
    expect(await renderChapterReplay(input)).toEqual({
      status: "failed",
      code: "invalid_captions",
    });
    expect(input.stage).not.toHaveBeenCalled();
    expect(await readdir(scratchRoot)).toEqual([]);
  });

  it("cancels a stalled private read with scratch cleanup", async () => {
    const { input } = fixture();
    const entered = deferred();
    const stall = deferred();
    const controller = new AbortController();
    input.readPrivate.mockImplementation(async function* () {
      entered.resolve();
      await stall.promise;
      yield Buffer.alloc(1);
    });
    const rendering = renderChapterReplay({ ...input, signal: controller.signal });
    await entered.promise;
    controller.abort();
    expect(await rendering).toEqual({ status: "failed", code: "cancelled" });
    stall.resolve();
    expect(input.stage).not.toHaveBeenCalled();
    expect(await readdir(scratchRoot)).toEqual([]);
  });

  it("bounds a stalled authority request with the job deadline", async () => {
    const { input } = fixture();
    const entered = deferred();
    const stall = deferred();
    input.authorize.mockImplementation(async () => {
      entered.resolve();
      await stall.promise;
      return { source, leaseId };
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const rendering = renderChapterReplay({ ...input, timeoutMs: 10 });
      await entered.promise;
      await vi.advanceTimersByTimeAsync(10);
      expect(await rendering).toEqual({ status: "failed", code: "timeout" });
      expect(input.readPrivate).not.toHaveBeenCalled();
      expect(input.stage).not.toHaveBeenCalled();
      expect(await readdir(scratchRoot)).toEqual([]);
    } finally {
      stall.resolve();
      vi.useRealTimers();
    }
  });

  it(
    "terminates FFmpeg after it opens its output and removes partial local files",
    async () => {
      const { input } = fixture({
        ...source,
        recording: { ...source.recording, stoppedAt: start + 60_000 },
      });
      const controller = new AbortController();
      const childClosing = deferred();
      const childClose = deferred();
      const realSpawn = (
        await vi.importActual<typeof import("node:child_process")>("node:child_process")
      ).spawn;
      vi.mocked(spawn).mockImplementationOnce((...args) => {
        const child = realSpawn(...args);
        holdClose(child, childClose.promise, childClosing.resolve);
        return child;
      });
      vi.mocked(rm).mockClear();
      let outputOpened = false;
      // Watch the parent handle so Windows can remove the job directory while it is observed.
      const rootWatcher = watch(scratchRoot, { recursive: true }, (_, name) => {
        if (!name?.startsWith("chapter-render-") || !name.endsWith(`${sep}replay.mp4`)) return;
        if (!existsSync(join(scratchRoot, name))) return;
        outputOpened = true;
        controller.abort();
      });
      const watcherClosed = new Promise<void>((resolve) => rootWatcher.once("close", resolve));
      rootWatcher.on("error", () => controller.abort());
      const publish = vi.fn(async () => true);
      const compute = createCompositionCompute(publish);
      const rendering = compute.run(() =>
        renderChapterReplay({ ...input, signal: controller.signal }),
      );
      try {
        const phase = await Promise.race([
          childClosing.promise.then(() => "closing"),
          rendering.then(() => "finished"),
        ]);
        expect(phase).toBe("closing");
        expect(outputOpened).toBe(true);
        expect(rm).not.toHaveBeenCalled();
        expect(publish).not.toHaveBeenCalled();
        childClose.resolve();
        expect(await rendering).toEqual({
          status: "failed",
          code: "cancelled",
        });
        await compute.finish();
        expect(publish).toHaveBeenLastCalledWith(
          [{ stage: "render", cpuMicros: null }],
          true,
          expect.any(AbortSignal),
        );
        expect(input.stage).not.toHaveBeenCalled();
        expect(await readdir(scratchRoot)).toEqual([]);
      } finally {
        childClose.resolve();
        rootWatcher.close();
        await watcherClosed;
        await rendering;
      }
    },
    RENDER_TIMEOUT_MS + CLEANUP_ALLOWANCE_MS,
  );

  it.each([
    "before_stage",
    "after_stage",
    "cancel_stage",
    "unread_thumbnail",
    "invalid_thumbnail_version",
  ] as const)(
    "cleans recovery state for %s",
    async (scenario) => {
      const { input, storage } = fixture();
      const controller = new AbortController();
      if (scenario === "before_stage" || scenario === "after_stage") {
        input.authorize.mockResolvedValueOnce({ leaseId, source });
        if (scenario === "after_stage") input.authorize.mockResolvedValueOnce({ leaseId, source });
        input.authorize.mockResolvedValueOnce(null);
      } else {
        input.stage.mockImplementationOnce(async (request) => {
          const artifacts =
            scenario === "unread_thumbnail"
              ? [request.video, request.captions]
              : [request.thumbnail, request.video, request.captions];
          for (const item of artifacts) storage.set(item.objectKey, await collect(item.bytes));
          if (scenario === "cancel_stage") controller.abort();
          return {
            videoVersion: "video-version",
            captionsVersion: "captions-version",
            thumbnailVersion:
              scenario === "invalid_thumbnail_version" ? "null" : "thumbnail-version",
          };
        });
      }
      const expected =
        scenario === "cancel_stage"
          ? "cancelled"
          : scenario === "unread_thumbnail" || scenario === "invalid_thumbnail_version"
            ? "staging_failed"
            : "authority_denied";
      expect(await renderChapterReplay({ ...input, signal: controller.signal })).toEqual({
        status: "failed",
        code: expected,
      });
      if (scenario === "before_stage") expect(input.stage).not.toHaveBeenCalled();
      else expect(input.discard).toHaveBeenCalledOnce();
      expect(storage.size).toBe(0);
      expect(await readdir(scratchRoot)).toEqual([]);
    },
    RENDER_TIMEOUT_MS + CLEANUP_ALLOWANCE_MS,
  );

  it.each(["reject", "abort"] as const)(
    "waits for all staging readers to close after %s",
    async (scenario) => {
      const { input } = fixture();
      const controller = new AbortController();
      const allClosing = deferred();
      const videoClose = deferred();
      const captionsClose = deferred();
      const thumbnailClose = deferred();
      let closing = 0;
      vi.mocked(rm).mockClear();

      input.stage.mockImplementationOnce(async ({ video, captions, thumbnail }) => {
        for (const [item, release] of [
          [video, videoClose],
          [captions, captionsClose],
          [thumbnail, thumbnailClose],
        ] as const) {
          const stream = item.bytes;
          if (!(stream instanceof ReadStream)) throw new Error("Missing scratch reader");
          holdClose(stream, release.promise, () => {
            if (++closing === 3) allClosing.resolve();
          });
          const chunk = await stream[Symbol.asyncIterator]().next();
          if (chunk.done) throw new Error("Empty staging fixture");
          stream.emit("error", new Error("Synthetic read error before close"));
        }
        if (scenario === "abort") {
          controller.abort();
          await thumbnailClose.promise;
        }
        throw new Error("Synthetic stage rejection");
      });

      const rendering = renderChapterReplay({ ...input, signal: controller.signal });
      try {
        const phase = await Promise.race([
          allClosing.promise.then(() => "closing"),
          rendering.then(() => "finished"),
        ]);
        expect(phase).toBe("closing");
        // Let promise continuations run while close events are held.
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(rm).not.toHaveBeenCalled();
        videoClose.resolve();
        captionsClose.resolve();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(rm).not.toHaveBeenCalled();
      } finally {
        videoClose.resolve();
        captionsClose.resolve();
        thumbnailClose.resolve();
        await rendering;
      }
      expect(await rendering).toEqual({
        status: "failed",
        code: scenario === "abort" ? "cancelled" : "staging_failed",
      });
      expect(input.discard).toHaveBeenCalledOnce();
      expect(await readdir(scratchRoot)).toEqual([]);
    },
    RENDER_TIMEOUT_MS + CLEANUP_ALLOWANCE_MS,
  );
});
