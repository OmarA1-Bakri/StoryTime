import { ChildProcess, execFileSync, spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { renderChapterThumbnail } from "./chapterThumbnail";
import { createCompositionCompute } from "./compositionCompute";

vi.mock("node:child_process", async (importOriginal) => {
  const childProcess = await importOriginal<typeof import("node:child_process")>();
  return { ...childProcess, spawn: vi.fn(childProcess.spawn) };
});

const ffmpeg = process.env.FFMPEG_PATH ?? "ffmpeg";
const active = () => new AbortController().signal;

function ff(args: string[], input?: Buffer) {
  return execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-nostdin", ...args], {
    input,
    windowsHide: true,
    timeout: 15_000,
    maxBuffer: 1024 * 1024,
  });
}

function fixture(codec: string, size = "384x240") {
  return ff([
    "-f",
    "lavfi",
    "-i",
    `testsrc2=size=${size}`,
    "-frames:v",
    "1",
    "-c:v",
    codec,
    "-threads",
    "1",
    "-f",
    "image2pipe",
    "pipe:1",
  ]);
}

function verifyJpeg(bytes: Buffer) {
  expect(bytes.length).toBeLessThanOrEqual(262_144);
  expect(bytes.readUInt16BE(0)).toBe(0xffd8);
  expect(bytes.readUInt16BE(bytes.length - 2)).toBe(0xffd9);
  // Inspect the encoded dimensions before decoding rather than resizing during verification.
  const sof0 = bytes.indexOf(Buffer.from([0xff, 0xc0]));
  expect(sof0).toBeGreaterThan(0);
  expect(bytes.readUInt16BE(sof0 + 5)).toBe(180);
  expect(bytes.readUInt16BE(sof0 + 7)).toBe(320);
  const pixels = ff(
    [
      "-xerror",
      "-f",
      "jpeg_pipe",
      "-i",
      "pipe:0",
      "-pix_fmt",
      "rgb24",
      "-threads",
      "1",
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    bytes,
  );
  expect(pixels.length).toBe(320 * 180 * 3);
  return pixels;
}

function heldProcess() {
  const process = Object.assign(new ChildProcess(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  vi.mocked(spawn).mockReturnValueOnce(process);
  return { process, kill };
}

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("chapter thumbnail with local FFmpeg", () => {
  it.each([
    ["image/png", "png"],
    ["image/jpeg", "mjpeg"],
    ["image/webp", "libwebp"],
  ] as const)("renders repeatable, decodable JPEG from %s", async (format, codec) => {
    const source = { bytes: fixture(codec), format };
    const first = await renderChapterThumbnail(source, active());
    const second = await renderChapterThumbnail(source, active());
    expect(first.equals(second)).toBe(true);
    verifyJpeg(first);
  });

  it("renders a repeatable illustrated fallback when the scene is absent", async () => {
    const first = await renderChapterThumbnail(null, active());
    const [, unmeteredArgs, unmeteredOptions] = vi.mocked(spawn).mock.lastCall!;
    expect(unmeteredArgs?.slice(0, 3)).toEqual(["-hide_banner", "-loglevel", "error"]);
    expect(unmeteredArgs).not.toContain("-benchmark");
    expect(unmeteredOptions?.stdio).toEqual(["pipe", "pipe", "ignore"]);
    const publish = vi.fn(async () => true);
    const compute = createCompositionCompute(publish);
    const second = await compute.run(() => renderChapterThumbnail(null, active()));
    await compute.finish();
    expect(first.equals(second)).toBe(true);
    const [, meteredArgs, meteredOptions] = vi.mocked(spawn).mock.lastCall!;
    expect(meteredArgs?.slice(0, 5)).toEqual([
      "-hide_banner",
      "-loglevel",
      "info",
      "-benchmark",
      "-nostats",
    ]);
    expect(meteredOptions?.stdio).toEqual(["pipe", "pipe", "pipe"]);
    expect(publish).toHaveBeenLastCalledWith(
      [{ stage: "thumbnail", cpuMicros: expect.any(Number) }],
      true,
      expect.any(AbortSignal),
    );
    const pixels = verifyJpeg(first);
    const center = (110 * 320 + 160) * 3;
    expect(pixels.subarray(0, 3).equals(pixels.subarray(center, center + 3))).toBe(false);
  });

  it("discards embedded XMP and comments from JPEG input", async () => {
    const original = fixture("mjpeg");
    const xmp = Buffer.from(
      "http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>synthetic-private-metadata</x:xmpmeta>",
    );
    const comment = Buffer.from("synthetic-private-comment");
    const marker = (code: number, payload: Buffer) =>
      Buffer.concat([Buffer.from([0xff, code, 0, payload.length + 2]), payload]);
    const bytes = Buffer.concat([
      original.subarray(0, 2),
      marker(0xe1, xmp),
      marker(0xfe, comment),
      original.subarray(2),
    ]);
    const actual = await renderChapterThumbnail({ bytes, format: "image/jpeg" }, active());
    const expected = await renderChapterThumbnail(
      { bytes: original, format: "image/jpeg" },
      active(),
    );
    expect(actual.equals(expected)).toBe(true);
    expect(actual.includes(xmp)).toBe(false);
    expect(actual.includes(comment)).toBe(false);
    expect(actual.includes(Buffer.from([0xff, 0xe1]))).toBe(false);
    expect(actual.includes(Buffer.from([0xff, 0xfe]))).toBe(false);
  });

  describe("source rejection without fallback", () => {
    let jpeg: Buffer;

    beforeAll(() => {
      jpeg = fixture("mjpeg");
    });

    it("rejects a truncated PNG signature", async () => {
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      await expect(
        renderChapterThumbnail({ bytes, format: "image/png" }, active()),
      ).rejects.toThrow(/^thumbnail_render_failed$/);
      expect(spawn).toHaveBeenCalledTimes(1);
    });

    it("rejects a genuine JPEG labeled as PNG", async () => {
      await expect(
        renderChapterThumbnail({ bytes: jpeg, format: "image/png" }, active()),
      ).rejects.toThrow(/^thumbnail_render_failed$/);
      expect(spawn).toHaveBeenCalledTimes(1);
    });

    it("rejects an external-reference playlist labeled as PNG", async () => {
      const bytes = Buffer.from("ffconcat version 1.0\nfile 'https://example.invalid/scene.png'\n");
      await expect(
        renderChapterThumbnail({ bytes, format: "image/png" }, active()),
      ).rejects.toThrow(/^thumbnail_render_failed$/);
      expect(spawn).toHaveBeenCalledTimes(1);
    });
  });

  it("rejects empty and over-limit buffers before starting FFmpeg", async () => {
    for (const bytes of [Buffer.alloc(0), Buffer.alloc(16 * 1024 * 1024 + 1)]) {
      await expect(
        renderChapterThumbnail({ bytes, format: "image/png" }, active()),
      ).rejects.toThrow("thumbnail_invalid_source");
    }
    expect(spawn).not.toHaveBeenCalled();
  });

  it("rejects a small compressed image above the decoder pixel limit", async () => {
    const bytes = ff([
      "-f",
      "lavfi",
      "-i",
      "color=gray:size=4200x4200",
      "-frames:v",
      "1",
      "-c:v",
      "png",
      "-threads",
      "1",
      "-f",
      "image2pipe",
      "pipe:1",
    ]);
    expect(bytes.length).toBeLessThan(1024 * 1024);
    await expect(renderChapterThumbnail({ bytes, format: "image/png" }, active())).rejects.toThrow(
      "thumbnail_render_failed",
    );
  });
});

describe("chapter thumbnail process lifecycle", () => {
  it("rejects pre-aborted work without spawning or disclosing the abort reason", async () => {
    const controller = new AbortController();
    controller.abort(new Error("private reason"));
    await expect(renderChapterThumbnail(null, controller.signal)).rejects.toThrow(
      /^thumbnail_cancelled$/,
    );
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each(["cancelled", "timeout", "invalid_output"])(
    "closes stdin, kills FFmpeg and waits for pipe closure on %s",
    async (failure) => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const { process, kill } = heldProcess();
      const publish = vi.fn(async () => true);
      const compute = createCompositionCompute(publish);
      const removeListener = vi.spyOn(controller.signal, "removeEventListener");
      let settled = false;
      const rendered = compute
        .run(() => renderChapterThumbnail(null, controller.signal))
        .finally(() => {
          settled = true;
        });
      const rejected = expect(rendered).rejects.toThrow(`thumbnail_${failure}`);
      process.stderr.write("bench: utime=1.000s stime=0.125s rtime=0.850s\n");
      if (failure === "cancelled") controller.abort();
      if (failure === "timeout") await vi.advanceTimersByTimeAsync(10_000);
      if (failure === "invalid_output") process.stdout.write(Buffer.alloc(262_145));
      expect(kill).toHaveBeenCalledTimes(1);
      expect(kill).toHaveBeenCalledWith("SIGKILL");
      expect(process.stdin.destroyed).toBe(true);
      process.emit("exit", null, "SIGKILL");
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(publish).not.toHaveBeenCalled();
      process.stdout.destroy();
      process.stderr.destroy();
      compute.run(() => process.emit("close", null, "SIGKILL"));
      await rejected;
      await compute.finish();
      expect(publish).toHaveBeenLastCalledWith(
        [{ stage: "thumbnail", cpuMicros: null }],
        true,
        expect.any(AbortSignal),
      );
      expect(removeListener).toHaveBeenCalledWith("abort", expect.any(Function));
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("disables FFmpeg reports and normalizes spawn errors after close", async () => {
    vi.stubEnv("FFREPORT", "file=synthetic-ffmpeg-report.log");
    const { process } = heldProcess();
    const publish = vi.fn(async () => true);
    const compute = createCompositionCompute(publish);
    const result = expect(
      compute.run(() => renderChapterThumbnail(null, active())),
    ).rejects.toThrow(/^thumbnail_tool_unavailable$/);
    expect(vi.mocked(spawn).mock.lastCall?.[2]?.env).not.toHaveProperty("FFREPORT");
    process.emit("error", new Error("private local path"));
    compute.run(() => process.emit("close", -1));
    await result;
    await compute.finish();
    expect(publish).toHaveBeenLastCalledWith(
      [{ stage: "thumbnail", cpuMicros: null }],
      true,
      expect.any(AbortSignal),
    );
  });
});
