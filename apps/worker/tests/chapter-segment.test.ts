import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyChapterSegment, type ChapterSegmentExpectation } from "../src/jobs/chapterSegment";

const ffmpeg = process.env.FFMPEG_PATH ?? "ffmpeg";
const ffprobe = process.env.FFPROBE_PATH ?? "ffprobe";
const maxFixtureBytes = 8 * 1024 * 1024;

type FixtureProbe = {
  streams: Array<{ codec_type: string; codec_name: string; time_base: string }>;
  format: { format_name: string; duration: string };
};

let root: string;
let fixturesRoot: string;
let scratchRoot: string;
let audioPath: string;
let videoPath: string;
let corruptPath: string;

function runTool(executable: string, args: string[]): string {
  return execFileSync(executable, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });
}

function probeFixture(path: string): FixtureProbe {
  const output = runTool(ffprobe, [
    "-hide_banner",
    "-v",
    "error",
    "-protocol_whitelist",
    "file",
    "-show_entries",
    "format=format_name,duration:stream=codec_type,codec_name,time_base",
    "-of",
    "json",
    "-i",
    path,
  ]);
  return JSON.parse(output) as FixtureProbe;
}

function expectationFor(
  path: string,
  kind: ChapterSegmentExpectation["kind"],
  durationMs: number,
): ChapterSegmentExpectation {
  const probe = probeFixture(path);
  const stream = probe.streams[0];
  if (stream === undefined) throw new Error("Synthetic fixture has no stream");
  return {
    kind,
    codec: stream.codec_name,
    container: probe.format.format_name,
    timebase: stream.time_base,
    durationMs,
  };
}

async function sha256File(path: string): Promise<string> {
  return createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "storytime-chapter-segment-integration-"));
  fixturesRoot = join(root, "fixtures");
  scratchRoot = join(root, "scratch");
  audioPath = join(fixturesRoot, "synthetic-audio.m4a");
  videoPath = join(fixturesRoot, "synthetic-video.mp4");
  corruptPath = join(fixturesRoot, "corrupt.media");
  await mkdir(fixturesRoot, { recursive: true });
  await mkdir(scratchRoot, { recursive: true });

  runTool(ffmpeg, [
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000:duration=1",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-ac",
    "2",
    "-map_metadata",
    "-1",
    "-fflags",
    "+bitexact",
    "-flags:a",
    "+bitexact",
    audioPath,
  ]);
  runTool(ffmpeg, [
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x180:rate=30:duration=1",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-pix_fmt",
    "yuv420p",
    "-r",
    "30",
    "-g",
    "30",
    "-keyint_min",
    "30",
    "-sc_threshold",
    "0",
    "-threads",
    "1",
    "-map_metadata",
    "-1",
    "-fflags",
    "+bitexact",
    "-flags:v",
    "+bitexact",
    videoPath,
  ]);

  const corruptBytes = Buffer.alloc(4_096);
  for (let index = 0; index < corruptBytes.length; index += 1) {
    corruptBytes[index] = (index * 37 + 11) % 256;
  }
  await writeFile(corruptPath, corruptBytes);
}, 60_000);

afterAll(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true });
});

describe("verifyChapterSegment with real synthetic media", () => {
  it("verifies a generated private raw audio segment with ffprobe and FFmpeg decode", async () => {
    const expectation = expectationFor(audioPath, "audio", 1_000);
    const bytes = await readFile(audioPath);

    const result = await verifyChapterSegment({
      source: createReadStream(audioPath),
      expectation,
      maxBytes: maxFixtureBytes,
      scratchRoot,
      timeoutMs: 30_000,
      expectedSha256: await sha256File(audioPath),
    });

    expect(result.status).toBe("verified");
    if (result.status !== "verified") return;
    expect(result).toMatchObject({
      schemaVersion: 1,
      kind: "audio",
      streamCount: 1,
      codec: "aac",
      timebase: "1/48000",
      expectedDurationMs: 1_000,
      durationToleranceMs: 250,
      sizeBytes: bytes.byteLength,
      sha256: await sha256File(audioPath),
      decoded: true,
      scratchRemoved: true,
    });
    expect(result.container).toContain("mp4");
    expect(result.durationMs).toBeGreaterThanOrEqual(900);
    expect(result.durationMs).toBeLessThanOrEqual(1_100);
    expect(await readdir(scratchRoot)).toEqual([]);
  }, 30_000);

  it("verifies a generated private raw video segment with ffprobe and FFmpeg decode", async () => {
    const expectation = expectationFor(videoPath, "video", 1_000);

    const result = await verifyChapterSegment({
      source: createReadStream(videoPath),
      expectation,
      maxBytes: maxFixtureBytes,
      scratchRoot,
      timeoutMs: 30_000,
    });

    expect(result.status).toBe("verified");
    if (result.status !== "verified") return;
    expect(result).toMatchObject({
      kind: "video",
      streamCount: 1,
      codec: "h264",
      timebase: expectation.timebase,
      expectedDurationMs: 1_000,
      decoded: true,
      scratchRemoved: true,
    });
    expect(result.container).toContain("mp4");
    expect(result.durationMs).toBeGreaterThanOrEqual(900);
    expect(result.durationMs).toBeLessThanOrEqual(1_100);
    expect(await readdir(scratchRoot)).toEqual([]);
  }, 30_000);

  it("rejects corrupt private raw bytes with a normalized probe failure and no retained scratch", async () => {
    const result = await verifyChapterSegment({
      source: createReadStream(corruptPath),
      expectation: expectationFor(audioPath, "audio", 1_000),
      maxBytes: maxFixtureBytes,
      scratchRoot,
      timeoutMs: 30_000,
    });

    expect(result).toMatchObject({
      status: "failed",
      code: "probe_failed",
      stage: "probe",
      retryable: false,
      cleanup: "complete",
    });
    expect(JSON.stringify(result)).not.toContain(corruptPath);
    expect(await readdir(scratchRoot)).toEqual([]);
  }, 30_000);

  it("rejects real media that does not match the declared codec", async () => {
    const expectation = expectationFor(videoPath, "video", 1_000);

    const result = await verifyChapterSegment({
      source: createReadStream(videoPath),
      expectation: { ...expectation, codec: "vp9" },
      maxBytes: maxFixtureBytes,
      scratchRoot,
      timeoutMs: 30_000,
    });

    expect(result).toMatchObject({
      status: "failed",
      code: "codec_mismatch",
      stage: "probe",
      cleanup: "complete",
    });
    expect(await readdir(scratchRoot)).toEqual([]);
  }, 30_000);
});
