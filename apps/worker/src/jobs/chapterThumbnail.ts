import { spawn } from "node:child_process";
import { compositionComputeActive, observeCompositionChild } from "./compositionCompute";
import { createFfmpegBenchmark } from "./ffmpegBenchmark";

const WIDTH = 320;
const HEIGHT = 180;
const MAX_SOURCE_BYTES = 16 * 1024 * 1024;
const MAX_SOURCE_PIXELS = 4096 * 4096;
const MAX_THUMBNAIL_BYTES = 256 * 1024;
const TIMEOUT_MS = 10_000;
const IMAGE_FORMATS = {
  "image/png": ["png_pipe", "png"],
  "image/jpeg": ["jpeg_pipe", "mjpeg"],
  "image/webp": ["webp_pipe", "webp"],
} as const;

type ThumbnailSource = { bytes: Buffer; format: keyof typeof IMAGE_FORMATS };

function neutralIllustration(): Buffer {
  const pixels = Buffer.alloc(WIDTH * HEIGHT * 3);
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const nearHill = y >= 113 + ((x - 205) / 13) ** 2;
      const farHill = y >= 93 + ((x - 106) / 15) ** 2;
      const sun = (x - 234) ** 2 + (y - 58) ** 2 <= 22 ** 2;
      const color = nearHill ? 0x687f79 : farHill ? 0x9aa99b : sun ? 0xefcc89 : 0xf5eddf;
      pixels.writeUIntBE(color, (y * WIDTH + x) * 3, 3);
    }
  }
  return Buffer.concat([Buffer.from(`P6\n${WIDTH} ${HEIGHT}\n255\n`), pixels]);
}

/** The caller supplies the first approved scene after verifying its immutable object bytes. */
export async function renderChapterThumbnail(
  source: ThumbnailSource | null,
  signal: AbortSignal,
): Promise<Buffer> {
  if (signal.aborted) throw new Error("thumbnail_cancelled");
  if (
    source !== null &&
    (!Object.hasOwn(IMAGE_FORMATS, source.format) ||
      !Buffer.isBuffer(source.bytes) ||
      source.bytes.length === 0 ||
      source.bytes.length > MAX_SOURCE_BYTES)
  ) {
    throw new Error("thumbnail_invalid_source");
  }

  const [demuxer, decoder] = source === null ? ["ppm_pipe", "ppm"] : IMAGE_FORMATS[source.format];
  const bytes = source === null ? neutralIllustration() : source.bytes;
  const measuring = compositionComputeActive();
  const args = [
    "-hide_banner",
    "-loglevel",
    measuring ? "info" : "error",
    ...(measuring ? ["-benchmark", "-nostats"] : []),
    "-nostdin",
    "-xerror",
    "-max_alloc",
    String(128 * 1024 * 1024),
    "-filter_threads",
    "1",
    "-protocol_whitelist",
    "pipe",
    "-f",
    demuxer,
    "-c:v",
    decoder,
    "-threads",
    "1",
    "-max_pixels",
    String(MAX_SOURCE_PIXELS),
    "-err_detect",
    "explode",
    "-noautorotate",
    "-i",
    "pipe:0",
    "-map",
    "0:v:0",
    "-frames:v",
    "1",
    "-map_metadata",
    "-1",
    "-vf",
    `scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=bicubic,pad=${WIDTH}:${HEIGHT}:(ow-iw)/2:(oh-ih)/2:color=0xf5eddf,setsar=1,sidedata=mode=delete`,
    "-c:v",
    "mjpeg",
    "-threads",
    "1",
    "-flags:v",
    "+bitexact",
    "-q:v",
    "4",
    "-pix_fmt",
    "yuvj420p",
    "-f",
    "image2pipe",
    "pipe:1",
  ];

  return new Promise((resolve, reject) => {
    let benchmark = measuring ? createFfmpegBenchmark() : undefined;
    let child;
    try {
      const env = { ...process.env };
      delete env.FFREPORT;
      if (measuring) {
        delete env.AV_LOG_FORCE_COLOR;
        env.AV_LOG_FORCE_NOCOLOR = "1";
      }
      child = spawn(process.env.FFMPEG_PATH ?? "ffmpeg", args, {
        env,
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", measuring ? "pipe" : "ignore"],
      });
    } catch {
      if (measuring) observeCompositionChild("thumbnail", null);
      reject(new Error("thumbnail_tool_unavailable"));
      return;
    }
    child.stderr?.on("data", (chunk: Buffer) => benchmark?.push(chunk));
    child.stderr?.on("error", () => {
      benchmark = undefined;
    });

    const chunks: Buffer[] = [];
    let size = 0;
    let failure: string | undefined;
    const stop = (code: string) => {
      if (failure) return;
      failure = code;
      child.stdin?.destroy();
      child.kill("SIGKILL");
    };
    const abort = () => stop("thumbnail_cancelled");
    const timer = setTimeout(() => stop("thumbnail_timeout"), TIMEOUT_MS);
    signal.addEventListener("abort", abort, { once: true });
    child.once("error", () => {
      failure ??= "thumbnail_tool_unavailable";
    });
    child.stdin?.on("error", () => stop("thumbnail_render_failed"));
    child.stdout?.on("error", () => stop("thumbnail_render_failed"));
    child.stdout?.on("data", (chunk: Buffer) => {
      if (failure) return;
      size += chunk.length;
      if (size > MAX_THUMBNAIL_BYTES) stop("thumbnail_invalid_output");
      else chunks.push(chunk);
    });
    // Settle after process and pipe closure on success, failure and cancellation.
    child.once("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (signal.aborted) failure ??= "thumbnail_cancelled";
      if (failure || code !== 0) {
        if (measuring) observeCompositionChild("thumbnail", null);
        reject(new Error(failure ?? "thumbnail_render_failed"));
        return;
      }
      const jpeg = Buffer.concat(chunks, size);
      if (size < 4 || jpeg.readUInt16BE(0) !== 0xffd8 || jpeg.readUInt16BE(size - 2) !== 0xffd9) {
        if (measuring) observeCompositionChild("thumbnail", null);
        reject(new Error("thumbnail_invalid_output"));
        return;
      }
      if (measuring) observeCompositionChild("thumbnail", benchmark?.finish() ?? null);
      resolve(jpeg);
    });
    if (signal.aborted) abort();
    else child.stdin?.end(bytes);
  });
}
