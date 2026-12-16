import { spawn } from "node:child_process";
import { renameSync, statSync } from "node:fs";
import { z } from "zod";
import type { MuxerMeasurement } from "../capture-producer/producer";
import type { Format } from "./evidence";

export const spoolLimit = 32 * 1024 * 1024;
const maxOutput = 64 * 1024;

export function profile(format: Format) {
  if (format.kind === "audio") {
    return {
      rate: 48_000,
      unitBytes: 2,
      input: ["-f", "s16le", "-ar", "48000", "-ac", "1"],
      encode: ["-c:a", "pcm_s16le", "-f", "wav"],
      decode: ["-c:a", "pcm_s16le"],
      codec: "pcm_s16le",
      container: "wav",
      timebase: "1/48000",
      ticksPerUnit: 1,
    };
  }

  return {
    rate: 25,
    unitBytes: (format.width * format.height * 3) / 2,
    input: [
      "-f",
      "rawvideo",
      "-pixel_format",
      "yuv420p",
      "-video_size",
      `${format.width}x${format.height}`,
      "-framerate",
      "25",
    ],
    encode: [
      "-c:v",
      "libx264",
      "-qp",
      "0",
      "-pix_fmt",
      "yuv420p",
      "-video_track_timescale",
      "25000",
      "-f",
      "mp4",
    ],
    decode: ["-c:v", "rawvideo", "-pix_fmt", "yuv420p", "-fps_mode", "passthrough"],
    codec: "h264",
    container: "mov,mp4,m4a,3gp,3g2,mj2",
    timebase: "1/25000",
    ticksPerUnit: 1000,
  };
}

export type MediaTools = { ffmpeg: string; ffprobe: string };

function run(executable: string, args: string[], signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    const child = spawn(executable, args, {
      env: { NODE_ENV: "test", PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    const stop = () => {
      failed = true;
      child.kill("SIGKILL");
    };
    child.on("error", () => {
      failed = true;
    });
    child.stdout.on("data", (bytes: Buffer) => {
      size += bytes.byteLength;
      if (size > maxOutput) stop();
      else chunks.push(bytes);
    });
    // Wait for the process and all its handles to close before the spool can be removed.
    child.once("close", (code) => {
      signal.removeEventListener("abort", stop);
      if (failed || code !== 0 || signal.aborted) reject(new Error("recorder_media_failed"));
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
  });
}

const probeSchema = z.object({
  streams: z
    .array(
      z.object({
        codec_type: z.string(),
        codec_name: z.string(),
        time_base: z.string(),
        duration_ts: z.number().int().safe().positive(),
      }),
    )
    .length(1),
  frames: z.array(z.object({ pts: z.literal(0) })).length(1),
  format: z.object({ format_name: z.string() }),
});

export async function sealMedia({
  tools,
  format,
  raw,
  partial,
  sealed,
  units,
  retainedHash,
  signal,
}: {
  tools: MediaTools;
  format: Format;
  raw: string;
  partial: string;
  sealed: string;
  units: number;
  retainedHash: string;
  signal: AbortSignal;
}): Promise<Omit<MuxerMeasurement["expectation"], "sha256" | "sizeBytes">> {
  const selected = profile(format);
  for (const name of ["ffmpeg", "ffprobe"] as const) {
    const version = await run(tools[name], ["-version"], signal);
    if (!new RegExp(`^${name} version 8\\.1\\.1(?:[- +]|\\r?$)`).test(version)) {
      throw new Error("unpinned_recorder_media_tools");
    }
  }

  const ffmpeg = ["-nostdin", "-v", "error", "-xerror", "-max_alloc", String(spoolLimit)];
  await run(
    tools.ffmpeg,
    [
      ...ffmpeg,
      "-n",
      "-protocol_whitelist",
      "file",
      ...selected.input,
      "-i",
      raw,
      "-map",
      "0:0",
      "-map_metadata",
      "-1",
      "-fflags",
      "+bitexact",
      "-threads",
      "1",
      ...selected.encode,
      "-fs",
      String(spoolLimit),
      partial,
    ],
    signal,
  );
  const { size } = statSync(partial);
  if (size <= 0 || size > spoolLimit) throw new Error("recorder_spool_limit");
  renameSync(partial, sealed);

  const probe = await run(
    tools.ffprobe,
    [
      "-v",
      "error",
      "-max_alloc",
      String(spoolLimit),
      "-protocol_whitelist",
      "file",
      "-read_intervals",
      "%+#1",
      "-show_frames",
      "-show_streams",
      "-show_format",
      "-show_entries",
      "frame=pts:stream=codec_type,codec_name,time_base,duration_ts:format=format_name",
      "-of",
      "json",
      sealed,
    ],
    signal,
  );
  const {
    streams: [stream],
    format: container,
  } = probeSchema.parse(JSON.parse(probe));
  if (
    !stream ||
    stream.codec_type !== format.kind ||
    stream.codec_name !== selected.codec ||
    stream.time_base !== selected.timebase ||
    stream.duration_ts !== units * selected.ticksPerUnit ||
    container.format_name !== selected.container
  ) {
    throw new Error("invalid_retained_mux");
  }

  // The allowed codecs have no priming. A zero first decoded PTS, exact decoded length and
  // full decoded hash prove that the first retained native unit survived trim and mux unchanged.
  const decoded = await run(
    tools.ffmpeg,
    [
      ...ffmpeg,
      "-protocol_whitelist",
      "file",
      "-threads",
      "1",
      "-i",
      sealed,
      "-map",
      "0:0",
      ...selected.decode,
      "-threads",
      "1",
      "-f",
      "hash",
      "-hash",
      "sha256",
      "pipe:1",
    ],
    signal,
  );
  if (decoded.trim() !== `SHA256=${retainedHash}`) throw new Error("retained_samples_changed");

  return {
    kind: format.kind,
    codec: selected.codec,
    container: selected.container,
    timebase: selected.timebase,
    durationMs: Math.ceil((units * 1000) / selected.rate),
    durationToleranceMs: 1,
  };
}
