import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import type { PrivateImageCandidate } from "./ImageProvider";

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_AXIS = 2048;
const MAX_REPORT_BYTES = 4096;
const TIMEOUT_MS = 8000;

type FailureCode = "invalid_image" | "decoder_failed" | "cancelled" | "timeout";
export type VerifiedPrivateImage = PrivateImageCandidate & { sha256: string };

class PrivateImageVerificationError extends Error {
  constructor(readonly code: FailureCode) {
    super(code);
  }
}

export async function verifyPrivateImage(
  candidate: PrivateImageCandidate,
  signal?: AbortSignal,
): Promise<VerifiedPrivateImage> {
  if (signal?.aborted) throw new PrivateImageVerificationError("cancelled");

  const { bytes: input, contentType, width, height } = candidate;
  if (
    contentType !== "image/webp" ||
    !Buffer.isBuffer(input) ||
    input.length < 26 ||
    input.length > MAX_BYTES ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > MAX_AXIS ||
    height > MAX_AXIS
  ) {
    throw new PrivateImageVerificationError("invalid_image");
  }

  const bytes = Buffer.from(input);
  if (!matchesSimpleWebP(bytes, width, height)) {
    throw new PrivateImageVerificationError("invalid_image");
  }

  await decodeStill(bytes, width, height, signal);
  return {
    bytes,
    contentType,
    width,
    height,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

// The adapter supplies a simple one-chunk WebP. Check the actual coded size
// before starting FFmpeg so the decoder never receives an oversized frame.
function matchesSimpleWebP(bytes: Buffer, width: number, height: number): boolean {
  if (
    bytes.toString("latin1", 0, 4) !== "RIFF" ||
    bytes.readUInt32LE(4) !== bytes.length - 8 ||
    bytes.toString("latin1", 8, 12) !== "WEBP"
  ) {
    return false;
  }
  const length = bytes.readUInt32LE(16);
  const padding = length % 2;
  if (20 + length + padding !== bytes.length || (padding && bytes.at(-1) !== 0)) {
    return false;
  }

  switch (bytes.toString("latin1", 12, 16)) {
    case "VP8 ":
      return (
        length > 10 &&
        (bytes[20]! & 1) === 0 &&
        bytes.readUIntBE(23, 3) === 0x9d012a &&
        bytes.readUInt16LE(26) === width &&
        bytes.readUInt16LE(28) === height
      );
    case "VP8L": {
      const header = bytes.readUInt32LE(21);
      return (
        length > 5 &&
        bytes[20] === 0x2f &&
        header >>> 29 === 0 &&
        (header & 0x3fff) + 1 === width &&
        ((header >>> 14) & 0x3fff) + 1 === height
      );
    }
    default:
      return false;
  }
}

function decodeStill(
  bytes: Buffer,
  width: number,
  height: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new PrivateImageVerificationError("cancelled"));
      return;
    }
    let child;
    try {
      child = spawn(
        "ffmpeg",
        [
          "-nostdin",
          "-hide_banner",
          "-v",
          "error",
          "-xerror",
          "-err_detect",
          "explode",
          "-protocol_whitelist",
          "pipe",
          "-f",
          "webp_pipe",
          "-c:v",
          "webp",
          "-threads",
          "1",
          "-i",
          "pipe:0",
          "-map",
          "0:v:0",
          "-filter_threads",
          "1",
          "-threads",
          "1",
          "-fps_mode",
          "passthrough",
          "-f",
          "framehash",
          "pipe:1",
        ],
        { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
      );
    } catch {
      reject(new PrivateImageVerificationError("decoder_failed"));
      return;
    }

    let failure: FailureCode | undefined;
    let report = "";
    let reportBytes = 0;
    const stop = (code: FailureCode) => {
      if (failure) return;
      failure = code;
      child.kill("SIGKILL");
      child.stdin.destroy();
    };
    const abort = () => stop("cancelled");
    const timer = setTimeout(() => stop("timeout"), TIMEOUT_MS);
    signal?.addEventListener("abort", abort, { once: true });

    child.on("error", () => stop("decoder_failed"));
    child.stdin.on("error", () => stop("invalid_image"));
    child.stdout.on("error", () => stop("decoder_failed"));
    child.stderr.on("error", () => stop("decoder_failed"));
    child.stderr.on("data", () => stop("invalid_image"));
    child.stdout.on("data", (chunk: Buffer) => {
      if (failure) return;
      reportBytes += chunk.length;
      if (reportBytes > MAX_REPORT_BYTES) {
        stop("invalid_image");
        return;
      }
      report += chunk.toString("latin1");
    });
    child.once("close", (exitCode) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      const lines = report.trim().split(/\r?\n/);
      const dimensions = lines.filter((line) => line.startsWith("#dimensions "));
      const frames = lines.filter((line) => !line.startsWith("#"));
      if (failure) {
        reject(new PrivateImageVerificationError(failure));
      } else if (
        exitCode !== 0 ||
        dimensions.length !== 1 ||
        dimensions[0] !== `#dimensions 0: ${width}x${height}` ||
        frames.length !== 1 ||
        !/^0,\s*-?\d+,\s*-?\d+,\s*\d+,\s*[1-9]\d*,\s*[a-f0-9]{64}$/.test(frames[0]!)
      ) {
        reject(new PrivateImageVerificationError("invalid_image"));
      } else {
        resolve();
      }
    });

    if (signal?.aborted) abort();
    else child.stdin.end(bytes);
  });
}
