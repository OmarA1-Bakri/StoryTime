import { ChildProcess, execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { verifyChapterThumbnail } from "./chapterThumbnailVerification";
import { observeCompositionChild } from "./compositionCompute";

vi.mock("./compositionCompute", () => ({ observeCompositionChild: vi.fn() }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const run = promisify(execFile);
const ffmpeg = process.env.FFMPEG_PATH ?? "ffmpeg";

async function makeImage(size: string, codec: "mjpeg" | "png", pixelFormat?: string) {
  const { stdout } = await run(
    ffmpeg,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      `testsrc=size=${size}:rate=1`,
      "-frames:v",
      "1",
      "-threads",
      "1",
      "-flags:v",
      "+bitexact",
      "-c:v",
      codec,
      ...(pixelFormat ? ["-pix_fmt", pixelFormat] : []),
      "-f",
      "image2pipe",
      "pipe:1",
    ],
    { encoding: "buffer", timeout: 10_000, maxBuffer: 262_144, windowsHide: true },
  );
  return stdout;
}

function receipt(bytes: Buffer) {
  return { sha256: createHash("sha256").update(bytes).digest("hex"), sizeBytes: bytes.length };
}

function headerWithPayload(marker: number, payload: Buffer) {
  const header = Buffer.from([0xff, marker, 0, 0]);
  header.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([header, payload]);
}

function startControlledDecoder() {
  vi.useFakeTimers();
  const child = Object.assign(new ChildProcess(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  vi.mocked(spawn).mockReturnValueOnce(child);
  const kill = vi.spyOn(child, "kill").mockReturnValue(true);
  return { child, kill };
}

describe("verifyChapterThumbnail", () => {
  let jpeg: Buffer;
  let subsampledJpeg: Buffer;
  let wrongSize: Buffer;
  let png: Buffer;

  beforeAll(async () => {
    [jpeg, subsampledJpeg, wrongSize, png] = await Promise.all([
      makeImage("320x180", "mjpeg"),
      makeImage("320x180", "mjpeg", "yuvj420p"),
      makeImage("320x181", "mjpeg"),
      makeImage("320x180", "png"),
    ]);
  }, 15_000);

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  function verify(bytes: Buffer, expected = receipt(bytes), signal = new AbortController().signal) {
    return verifyChapterThumbnail(bytes, expected, signal);
  }

  it("verifies a synthetic JPEG encoded independently of the renderer", async () => {
    await expect(verify(jpeg)).resolves.toBe(true);
    expect(spawn).toHaveBeenCalledOnce();
    expect(vi.mocked(observeCompositionChild).mock.calls).toEqual([["thumbnailVerify", null]]);
  });

  it("accepts the same scan without its optional JFIF envelope", async () => {
    expect(jpeg[3]).toBe(0xe0);
    const afterJfif = 4 + jpeg.readUInt16BE(4);
    const bytes = Buffer.concat([jpeg.subarray(0, 2), jpeg.subarray(afterJfif)]);
    await expect(verify(bytes)).resolves.toBe(true);
  });

  it("verifies a 4:2:0 JPEG with a partial block group at the bottom edge", async () => {
    await expect(verify(subsampledJpeg)).resolves.toBe(true);
  });

  it("rejects a matching receipt for truncated JPEG bytes", async () => {
    await expect(verify(jpeg.subarray(0, -8))).resolves.toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("rejects corrupt scan data even with matching receipt and end marker", async () => {
    const scanMarker = jpeg.indexOf(Buffer.from([0xff, 0xda]));
    expect(scanMarker).toBeGreaterThan(0);
    const scanStart = scanMarker + 2 + jpeg.readUInt16BE(scanMarker + 2);
    const bytes = Buffer.concat([jpeg.subarray(0, scanStart), Buffer.from([0x01, 0xff, 0xd9])]);
    await expect(verify(bytes)).resolves.toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("rejects different dimensions and formats before decoding", async () => {
    await expect(verify(wrongSize)).resolves.toBe(false);
    await expect(verify(png)).resolves.toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    ["comment", 0xfe],
    ["EXIF or XMP", 0xe1],
    ["ICC or secondary image", 0xe2],
    ["unknown application", 0xef],
  ])("rejects embedded %s payloads", async (_name, marker) => {
    const afterJfif = 4 + jpeg.readUInt16BE(4);
    const bytes = Buffer.concat([
      jpeg.subarray(0, afterJfif),
      headerWithPayload(marker, Buffer.from("synthetic source metadata")),
      jpeg.subarray(afterJfif),
    ]);
    await expect(verify(bytes)).resolves.toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("rejects a JFIF header with an embedded thumbnail", async () => {
    const embeddedJfif = Buffer.from("4a46494600010200000100010101002400", "hex");
    const bytes = Buffer.concat([
      jpeg.subarray(0, 2),
      headerWithPayload(0xe0, embeddedJfif),
      jpeg.subarray(4 + jpeg.readUInt16BE(4)),
    ]);
    await expect(verify(bytes)).resolves.toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("rejects appended bytes and concatenated images", async () => {
    await expect(verify(Buffer.concat([jpeg, Buffer.from("trailer")]))).resolves.toBe(false);
    await expect(verify(Buffer.concat([jpeg, jpeg]))).resolves.toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("rejects bytes between the final encoded block and the end marker", async () => {
    const bytes = Buffer.concat([
      jpeg.subarray(0, -2),
      Buffer.from("synthetic trailing payload"),
      jpeg.subarray(-2),
    ]);
    await expect(verify(bytes)).resolves.toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("rejects oversized assets even with a matching receipt", async () => {
    const bytes = Buffer.concat([jpeg, Buffer.alloc(262_145 - jpeg.length)]);
    await expect(verify(bytes)).resolves.toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("rejects incorrect receipt length and digest", async () => {
    const expected = receipt(jpeg);
    await expect(verify(jpeg, { ...expected, sizeBytes: jpeg.length - 1 })).resolves.toBe(false);
    await expect(verify(jpeg, { ...expected, sha256: "a".repeat(64) })).resolves.toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("rejects a pre-aborted request before spawning", async () => {
    await expect(verify(jpeg, receipt(jpeg), AbortSignal.abort())).resolves.toBe(false);
    expect(spawn).not.toHaveBeenCalled();
    expect(observeCompositionChild).not.toHaveBeenCalled();
  });

  it("fails closed when the decoder executable is missing", async () => {
    vi.stubEnv("FFMPEG_PATH", join(tmpdir(), randomUUID(), "ffmpeg"));
    await expect(verify(jpeg)).resolves.toBe(false);
    expect(spawn).toHaveBeenCalledOnce();
    expect(vi.mocked(observeCompositionChild).mock.calls).toEqual([["thumbnailVerify", null]]);
  });

  it("requires a decoded frame even when the decoder exits successfully", async () => {
    const { child, kill } = startControlledDecoder();
    const result = verify(jpeg);
    child.stdout.write("#dimensions 0: 320x180\n");
    child.emit("close", 0, null);

    await expect(result).resolves.toBe(false);
    expect(kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["abort", "timeout", "oversized report", "diagnostic", "process error"] as const)(
    "terminates on %s and waits for process closure",
    async (reason) => {
      const { child, kill } = startControlledDecoder();
      const controller = new AbortController();
      const removeAbortListener = vi.spyOn(controller.signal, "removeEventListener");
      const settled = vi.fn();
      const result = verify(jpeg, receipt(jpeg), controller.signal).then(settled);

      switch (reason) {
        case "abort":
          controller.abort();
          break;
        case "timeout":
          vi.advanceTimersByTime(5_000);
          break;
        case "oversized report":
          child.stdout.write(Buffer.alloc(1_025));
          break;
        case "diagnostic":
          child.stderr.write("bench: utime=0.001s stime=0.001s rtime=0.002s\n");
          break;
        case "process error":
          child.emit("error", new Error("synthetic process error"));
          break;
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(kill.mock.calls).toEqual([["SIGKILL"]]);
      expect(settled).not.toHaveBeenCalled();
      expect(observeCompositionChild).not.toHaveBeenCalled();

      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      child.emit("close", null, "SIGKILL");
      await result;
      expect(settled.mock.calls).toEqual([[false]]);
      expect(vi.mocked(observeCompositionChild).mock.calls).toEqual([["thumbnailVerify", null]]);
      expect(removeAbortListener).toHaveBeenCalledWith("abort", expect.any(Function));
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
