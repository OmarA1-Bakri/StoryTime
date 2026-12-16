import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { buildChapterManifest, type ClosedChapterManifestSource } from "./chapterManifest";
import { renderChapterThumbnail } from "./chapterThumbnail";
import { compositionComputeActive, observeCompositionChild } from "./compositionCompute";
import { createFfmpegBenchmark } from "./ffmpegBenchmark";

type Manifest = Extract<ReturnType<typeof buildChapterManifest>, { status: "built" }>["manifest"];
type Interval = { startMs: number; endMs: number };
type ObjectRef = Readonly<{
  objectKey: string;
  objectVersion: string;
  sha256: string;
  sizeBytes: number;
}>;
type StageBinding = Readonly<{
  schemaVersion: 1;
  binding: Manifest["binding"];
  manifestSha256: string;
  manifestVersion: number;
  attemptId: string;
  leaseId: string;
  stageId: string;
}>;
type Draft = Omit<ObjectRef, "objectVersion">;
type Artifacts<T> = Readonly<{ video: T; captions: T; thumbnail: T }>;
type StageObject = Draft & { bytes: AsyncIterable<Uint8Array> };

export type ChapterRenderReceipt = StageBinding & Artifacts<ObjectRef>;
export type ChapterRenderInput = {
  manifest: unknown;
  leaseId: string;
  /** Re-resolve the current lease, retention and deletion authority on every call. */
  authorize: (signal: AbortSignal) => Promise<{
    leaseId: string;
    source: ClosedChapterManifestSource;
  } | null>;
  /** Open only the requested immutable version from private storage under this lease. */
  readPrivate: (ref: ObjectRef, signal: AbortSignal) => AsyncIterable<Uint8Array>;
  /** Fully consume all streams. Stage private create-only versions under the supplied keys.
   * Recheck the lease and deletion state at commit. Honor abort and clean up partial writes.
   */
  stage: (
    request: StageBinding & Artifacts<StageObject>,
    signal: AbortSignal,
  ) => Promise<{ videoVersion: string; captionsVersion: string; thumbnailVersion: string }>;
  /** Idempotently discard only this invocation's staging namespace, including partial writes. */
  discard: (request: StageBinding & Artifacts<Draft>, signal: AbortSignal) => Promise<void>;
  /** Service-private filesystem directory and trusted deployment font, never caller paths. */
  scratchRoot: string;
  fontPath: string;
  signal?: AbortSignal;
  timeoutMs?: number;
};

type FailureCode =
  | "environment_unavailable"
  | "invalid_configuration"
  | "authority_denied"
  | "manifest_mismatch"
  | "render_limits"
  | "unsupported_input"
  | "scratch_unavailable"
  | "source_unreadable"
  | "size_mismatch"
  | "checksum_mismatch"
  | "invalid_captions"
  | "tool_unavailable"
  | "render_failed"
  | "invalid_output"
  | "staging_failed"
  | "cancelled"
  | "timeout"
  | "cleanup_failed"
  | "staging_cleanup_failed";

type Result =
  { status: "staged"; receipt: ChapterRenderReceipt } | { status: "failed"; code: FailureCode };

const MiB = 1024 * 1024;
const MAX_TIMELINE_MS = 30 * 60_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_TRACKS = 96;
const MAX_SCENES = 48;
const MAX_CAPTION_BYTES = 32 * 1024;
const MAX_SIDECAR_BYTES = MAX_SCENES * 1024;
const MAX_IMAGE_BYTES = 16 * MiB;
const MAX_THUMBNAIL_BYTES = 256 * 1024;
const MAX_TOTAL_INPUT_BYTES = 1024 * MiB;
const MAX_OUTPUT_BYTES = 768 * MiB;
const TIMECODE = /^(\d{2}):([0-5]\d):([0-5]\d)\.(\d{3})$/;
const LABELS = { remote: "Remote adult", child: "Child", narrator: "Story (AI-assisted)" } as const;
const IMAGE_FORMATS = {
  "image/png": "png_pipe",
  "image/jpeg": "jpeg_pipe",
  "image/webp": "webp_pipe",
} as const;

class RenderFailure extends Error {
  constructor(readonly code: FailureCode) {
    super(code);
  }
}

function fail(code: FailureCode): never {
  throw new RenderFailure(code);
}

export function chapterRenderStagingKeys(
  manifest: Pick<Manifest, "binding" | "sha256">,
  leaseId: string,
  stageId: string,
) {
  const namespace = createHash("sha256")
    .update(JSON.stringify([manifest.sha256, leaseId, stageId]))
    .digest("hex");
  const prefix = `staging/replays/${manifest.binding.environment}/${namespace}`;
  return {
    videoKey: `${prefix}/${VIDEO_NAME}`,
    captionsKey: `${prefix}/${CAPTIONS_NAME}`,
    thumbnailKey: `${prefix}/${THUMBNAIL_NAME}`,
  };
}

function abortable<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return operation();
      })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

async function currentManifest(input: ChapterRenderInput, candidate: unknown, signal: AbortSignal) {
  const authorized = await abortable(() => input.authorize(signal), signal);
  if (!authorized || authorized.leaseId !== input.leaseId) fail("authority_denied");
  const result = buildChapterManifest(authorized.source);
  if (result.status !== "built") fail("authority_denied");
  if (!isDeepStrictEqual(candidate, result.manifest)) fail("manifest_mismatch");
  return result.manifest;
}

function mediaDemuxer(container: string): string {
  switch (container) {
    case "mov,mp4,m4a,3gp,3g2,mj2":
      return "mov";
    case "matroska,webm":
      return "matroska";
    case "wav":
    case "ogg":
      return container;
    default:
      fail("unsupported_input");
  }
}

function checkLimits(manifest: Manifest) {
  const segments = manifest.streams.flatMap(({ segments }) => segments);
  if (
    manifest.recording.durationMs > MAX_TIMELINE_MS ||
    segments.length > MAX_TRACKS ||
    manifest.scenes.length > MAX_SCENES ||
    manifest.ledger.closedSequence > 4096
  ) {
    fail("render_limits");
  }
  let inputBytes = 0;
  for (const { evidence } of segments) {
    mediaDemuxer(evidence.container);
    inputBytes += evidence.sizeBytes;
  }
  for (const { image, captions } of manifest.scenes) {
    if (image.sizeBytes > MAX_IMAGE_BYTES || captions.sizeBytes > MAX_CAPTION_BYTES) {
      fail("render_limits");
    }
    inputBytes += image.sizeBytes + captions.sizeBytes;
  }
  if (inputBytes > MAX_TOTAL_INPUT_BYTES) fail("render_limits");
}

async function download(
  input: ChapterRenderInput,
  ref: ObjectRef,
  path: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const file = await open(path, "wx", 0o600);
  const hash = createHash("sha256");
  let iterator: AsyncIterator<Uint8Array> | undefined;
  let size = 0;
  try {
    const { objectKey, objectVersion, sha256, sizeBytes } = ref;
    const refForRead = Object.freeze({ objectKey, objectVersion, sha256, sizeBytes });
    const chunks = input.readPrivate(refForRead, signal)[Symbol.asyncIterator]();
    iterator = chunks;
    for (;;) {
      const chunk = await abortable(() => chunks.next(), signal);
      if (chunk.done) break;
      if (!(chunk.value instanceof Uint8Array) || !chunk.value.byteLength)
        fail("source_unreadable");
      if (chunk.value.byteLength > ref.sizeBytes - size) fail("size_mismatch");
      const bytes = Buffer.from(chunk.value);
      size += bytes.byteLength;
      hash.update(bytes);
      await file.writeFile(bytes);
    }
    if (size !== ref.sizeBytes) fail("size_mismatch");
    if (hash.digest("hex") !== ref.sha256) fail("checksum_mismatch");
  } finally {
    await file.close();
    // Closing a stalled async iterator must not hold job scratch open.
    void Promise.resolve()
      .then(() => iterator?.return?.())
      .catch(() => undefined);
  }
}

function parseTimecode(value: string): number {
  const match = TIMECODE.exec(value);
  if (!match) fail("invalid_captions");
  return (
    ((Number(match[1]) * 60 + Number(match[2])) * 60 + Number(match[3])) * 1000 + Number(match[4])
  );
}

function timecode(ms: number) {
  return new Date(ms).toISOString().slice(11, 23);
}

type Cue = Interval & { text: string };

function parseCaption(bytes: Buffer, captions: Manifest["scenes"][number]["captions"]): Cue {
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true })
      .decode(bytes)
      .replaceAll("\r\n", "\n")
      .trimEnd();
  } catch {
    fail("invalid_captions");
  }
  const [header, block, extraBlock] = source.split("\n\n");
  if (header !== "WEBVTT" || !block || extraBlock !== undefined) fail("invalid_captions");
  const [timing, ...lines] = block.split("\n");
  const [start, end, extra] = (timing ?? "").split(" --> ");
  if (!start || !end || extra !== undefined) fail("invalid_captions");
  const startMs = parseTimecode(start);
  const endMs = parseTimecode(end);
  const text = lines.join(" ").trim();
  if (
    startMs !== captions.interval.startMs ||
    endMs !== captions.interval.endMs ||
    !text ||
    [...text].length > 180 ||
    /[<>&\p{Cc}\p{Bidi_Control}]/u.test(text) ||
    text.includes("-->")
  )
    fail("invalid_captions");
  return { startMs, endMs, text: `${LABELS[captions.speaker]}: ${text}` };
}

type LocalMedia = { name: string; demuxer: string };
type LocalTrack = LocalMedia & Interval & Pick<Manifest["streams"][number], "role" | "source">;
type LocalScene = LocalMedia & Interval;
type LocalInputs = { tracks: LocalTrack[]; scenes: LocalScene[]; cues: Cue[] };

async function prepare(
  input: ChapterRenderInput,
  manifest: Manifest,
  scratch: string,
  signal: AbortSignal,
) {
  const local: LocalInputs = { tracks: [], scenes: [], cues: [] };
  for (const stream of manifest.streams) {
    for (const { binding, evidence } of stream.segments) {
      const name = `track-${local.tracks.length}.media`;
      await download(
        input,
        {
          objectKey: binding.objectKey,
          objectVersion: binding.objectVersion,
          sha256: evidence.sha256,
          sizeBytes: evidence.sizeBytes,
        },
        join(scratch, name),
        signal,
      );
      local.tracks.push({
        name,
        demuxer: mediaDemuxer(evidence.container),
        role: stream.role,
        source: stream.source,
        startMs: binding.offsetMs,
        endMs: binding.offsetMs + evidence.durationMs,
      });
    }
  }
  for (const { image, captions, interval } of manifest.scenes) {
    const name = `scene-${local.scenes.length}.media`;
    const captionPath = join(scratch, `captions-${local.scenes.length}.source`);
    await download(input, image, join(scratch, name), signal);
    await download(input, captions, captionPath, signal);
    local.scenes.push({ name, demuxer: IMAGE_FORMATS[image.format], ...interval });
    local.cues.push(parseCaption(await readFile(captionPath, { signal }), captions));
  }
  return local;
}

function frame(ms: number) {
  return Math.ceil((ms * 30) / 1000);
}

function enabled({ startMs, endMs }: Interval) {
  return `gte(round(t*30),${frame(startMs)})*lt(round(t*30),${frame(endMs)})`;
}

function label(text: string, x: string | number, y: number, size: number, when?: string) {
  const content = text.endsWith(".txt") ? `textfile=${text}` : `text=${text}`;
  return `drawtext=fontfile=font.ttf:${content}:expansion=none:fontcolor=white:fontsize=${size}:x=${x}:y=${y}${when ? `:enable='${when}'` : ""}`;
}

function wrapCaption(text: string) {
  const lines: string[] = [];
  let line: string[] = [];
  for (const word of text.split(/\s+/u)) {
    const letters = [...word];
    if (line.length && line.length + 1 + letters.length > 46) {
      lines.push(line.join(""));
      line = [];
    }
    if (line.length) line.push(" ");
    while (letters.length > 46) lines.push(letters.splice(0, 46).join(""));
    line.push(...letters);
  }
  if (line.length) lines.push(line.join(""));
  if (lines.length > 5) fail("invalid_captions");
  return lines.join("\n");
}

const TILES = {
  remote: { y: 69, labelY: 42, micY: 280 },
  child: { y: 338, labelY: 311, micY: 549 },
};

function videoGraph(manifest: Manifest, local: LocalInputs, filters: string[]) {
  const drawing = [
    "drawbox=x=24:y=24:w=960:h=540:color=0x253950:t=fill",
    "drawbox=x=1012:y=69:w=244:h=204:color=0x253950:t=fill",
    "drawbox=x=1012:y=338:w=244:h=204:color=0x253950:t=fill",
    label("Story illustration pending", 363, 274, 24),
    ...(["remote", "child"] as const).flatMap((role) => {
      const tile = TILES[role];
      const microphone = manifest.streams.find(
        (stream) => stream.role === role && stream.source === "microphone",
      );
      return [
        label(LABELS[role], 1012, tile.labelY, 20),
        label("Camera unavailable", 1046, tile.y + 94, 16),
        ...(microphone?.gaps.length
          ? [
              label(
                "Microphone unavailable",
                1012,
                tile.micY,
                16,
                microphone.gaps.map(enabled).join("+"),
              ),
            ]
          : []),
      ];
    }),
    "drawbox=x=0:y=584:w=1280:h=136:color=0x192b3a:t=fill",
    label("AI-assisted captions", 24, 695, 14),
  ];
  filters.push(`color=c=0x102031:s=1280x720:r=30,${drawing.join(",")}[base0]`);
  const inputs = [
    ...local.tracks
      .map((track, index) => ({
        ...track,
        index,
        still: false,
        x: 1012,
        y: TILES[track.role].y,
        width: 244,
        height: 204,
      }))
      .filter(({ source }) => source === "camera"),
    ...local.scenes.map((scene, index) => ({
      ...scene,
      index: local.tracks.length + index,
      still: true,
      x: 24,
      y: 24,
      width: 960,
      height: 540,
    })),
  ];
  let base = "base0";
  for (const media of inputs) {
    const length = frame(media.endMs) - frame(media.startMs);
    if (length < 1) continue;
    const { width, height, index, x, y } = media;
    const content = `scaled${index}`;
    const next = `base${index + 1}`;
    const trim = media.still ? "trim=end_frame=1,tpad=stop=-1:stop_mode=clone," : "";
    filters.push(
      `[${index}:v:0]setpts=PTS-STARTPTS,${trim}fps=30,trim=end_frame=${length},scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=0x192b3a,setsar=1,format=yuv420p,settb=1/30,setpts=N+${frame(media.startMs)}[${content}]`,
    );
    filters.push(
      `[${base}][${content}]overlay=x=${x}:y=${y}:eof_action=pass:repeatlast=0:enable='${enabled(media)}'[${next}]`,
    );
    base = next;
  }
  const overlays = [
    ...local.scenes.map((scene) => label("AI-assisted illustration", 24, 565, 14, enabled(scene))),
    ...local.cues.map((cue, i) => label(`cue-${i}.txt`, "(w-tw)/2", 592, 20, enabled(cue))),
  ];
  filters.push(
    `[${base}]${[...overlays, `trim=end_frame=${frame(manifest.recording.durationMs)}`, "format=yuv420p"].join(",")}[picture]`,
  );
}

function audioGraph(manifest: Manifest, local: LocalInputs, filters: string[]) {
  const samples = (ms: number) => ms * 48;
  const roles = ["remote", "child"] as const;
  for (const role of roles) {
    const clips = [];
    let cursor = 0;
    function silence(endMs: number) {
      if (endMs === cursor) return;
      const name = `${role}gap${clips.length}`;
      filters.push(`anullsrc=r=48000:cl=mono,atrim=end_sample=${samples(endMs - cursor)}[${name}]`);
      clips.push(`[${name}]`);
    }
    for (const [index, track] of local.tracks.entries()) {
      if (track.role !== role || track.source !== "microphone") continue;
      silence(track.startMs);
      const length = samples(track.endMs - track.startMs);
      filters.push(
        `[${index}:a:0]asetpts=PTS-STARTPTS,aresample=48000:async=1:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=mono,apad=whole_len=${length},atrim=end_sample=${length},asetpts=N/SR/TB[audio${index}]`,
      );
      clips.push(`[audio${index}]`);
      cursor = track.endMs;
    }
    silence(manifest.recording.durationMs);
    filters.push(`${clips.join("")}concat=n=${clips.length}:v=0:a=1[${role}]`);
  }
  filters.push("[remote][child]amix=inputs=2:normalize=0:weights='0.5 0.5'[sound]");
}

function stopFfmpeg(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null)
    return Promise.resolve();
  if (process.platform !== "win32") {
    child.kill("SIGKILL");
    return Promise.resolve();
  }
  // A Windows launcher can own the PID while its encoder still holds the scratch cwd.
  const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
  return new Promise((resolve) => {
    execFile(
      taskkill,
      ["/pid", String(child.pid), "/t", "/f"],
      { timeout: 5_000, windowsHide: true },
      (error) => {
        if (error) child.kill("SIGKILL");
        resolve();
      },
    );
  });
}

function runFfmpeg(args: string[], scratch: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const measuring = compositionComputeActive();
  const logging = measuring ? ["-v", "info", "-benchmark", "-nostats"] : ["-v", "error"];
  return new Promise((resolve, reject) => {
    let benchmark = measuring ? createFfmpegBenchmark() : undefined;
    const env = measuring ? { ...process.env } : undefined;
    if (env) {
      delete env.FFREPORT;
      delete env.AV_LOG_FORCE_COLOR;
      env.AV_LOG_FORCE_NOCOLOR = "1";
    }
    let child: ChildProcess;
    try {
      child = spawn(
        process.env.FFMPEG_PATH ?? "ffmpeg",
        ["-nostdin", "-hide_banner", ...logging, ...args],
        {
          cwd: scratch,
          env,
          windowsHide: true,
          shell: false,
          stdio: measuring ? ["ignore", "ignore", "pipe"] : "ignore",
        },
      );
    } catch (error) {
      if (measuring) observeCompositionChild("render", null);
      reject(error);
      return;
    }
    child.stderr?.on("data", (chunk: Buffer) => benchmark?.push(chunk));
    child.stderr?.on("error", () => {
      benchmark = undefined;
    });
    let termination: Promise<void> | undefined;
    const abort = () => {
      termination = stopFfmpeg(child);
    };
    let unavailable = false;
    signal.addEventListener("abort", abort, { once: true });
    child.once("error", () => {
      unavailable = true;
    });
    // Keep the scratch directory until the child has closed, including after abort.
    child.once("close", async (code) => {
      signal.removeEventListener("abort", abort);
      if (measuring) {
        const cpuMicros =
          !signal.aborted && !unavailable && code === 0 ? benchmark?.finish() : null;
        observeCompositionChild("render", cpuMicros ?? null);
      }
      await termination;
      if (signal.aborted) reject(signal.reason);
      else if (unavailable) reject(new RenderFailure("tool_unavailable"));
      else if (code !== 0) reject(new RenderFailure("render_failed"));
      else resolve();
    });
  });
}

const VIDEO_NAME = "replay.mp4";
const CAPTIONS_NAME = "captions.vtt";
const THUMBNAIL_NAME = "thumbnail.jpg";

async function render(
  manifest: Manifest,
  local: LocalInputs,
  scratch: string,
  signal: AbortSignal,
) {
  const filters: string[] = [];
  videoGraph(manifest, local, filters);
  audioGraph(manifest, local, filters);
  await writeFile(join(scratch, "graph.txt"), filters.join(";\n"), { signal, mode: 0o600 });
  for (const [index, cue] of local.cues.entries()) {
    await writeFile(join(scratch, `cue-${index}.txt`), wrapCaption(cue.text), {
      signal,
      mode: 0o600,
    });
  }
  const vtt = local.cues.map(
    ({ startMs, endMs, text }) => `${timecode(startMs)} --> ${timecode(endMs)}\n${text}\n\n`,
  );
  await writeFile(join(scratch, CAPTIONS_NAME), `WEBVTT\n\n${vtt.join("")}`, {
    signal,
    mode: 0o600,
  });
  const sources = [...local.tracks, ...local.scenes].flatMap(({ demuxer, name }) => [
    "-protocol_whitelist",
    "file",
    "-max_streams",
    "1",
    "-max_pixels",
    "16777216",
    "-threads",
    "1",
    "-f",
    demuxer,
    ...(demuxer === "mov" ? ["-enable_drefs", "0", "-use_absolute_path", "0"] : []),
    "-i",
    name,
  ]);
  await runFfmpeg(
    [
      "-xerror",
      "-n",
      "-max_alloc",
      String(64 * MiB),
      "-filter_complex_threads",
      "1",
      ...sources,
      "-/filter_complex",
      "graph.txt",
      "-map",
      "[picture]",
      "-map",
      "[sound]",
      "-map_metadata",
      "-1",
      "-map_chapters",
      "-1",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "21",
      "-maxrate",
      "3M",
      "-bufsize",
      "6M",
      "-pix_fmt",
      "yuv420p",
      "-fps_mode",
      "cfr",
      "-r",
      "30",
      "-threads:v",
      "2",
      "-c:a",
      "aac",
      "-ar",
      "48000",
      "-ac",
      "1",
      "-b:a",
      "96k",
      "-threads:a",
      "1",
      "-movflags",
      "+faststart",
      "-fflags",
      "+bitexact",
      "-fs",
      String(MAX_OUTPUT_BYTES),
      "-f",
      "mp4",
      VIDEO_NAME,
    ],
    scratch,
    signal,
  );
}

function openScratchRead(path: string, signal: AbortSignal) {
  const stream = createReadStream(path, { signal });
  const closed = new Promise<void>((resolve) => stream.once("close", resolve));
  // Staging may leave a stream unread. Errors are also recorded on stream.errored.
  stream.on("error", () => undefined);
  return { stream, closed };
}

async function outputDigest(
  path: string,
  objectKey: string,
  limit: number,
  signal: AbortSignal,
): Promise<Draft> {
  const info = await stat(path);
  if (info.size <= 0 || info.size >= limit) fail("invalid_output");
  const hash = createHash("sha256");
  const { stream, closed } = openScratchRead(path, signal);
  try {
    for await (const chunk of stream) hash.update(chunk);
  } finally {
    stream.destroy();
    await closed;
  }
  if (stream.errored) throw stream.errored;
  return Object.freeze({ objectKey, sizeBytes: info.size, sha256: hash.digest("hex") });
}

function immutableVersion(version: unknown): version is string {
  return (
    typeof version === "string" &&
    /^[A-Za-z0-9_.~+/=-]{1,1024}$/.test(version) &&
    version !== "null"
  );
}

async function stageFiles(
  input: ChapterRenderInput,
  request: StageBinding & Artifacts<Draft>,
  scratch: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const { stream: video, closed: videoClosed } = openScratchRead(join(scratch, VIDEO_NAME), signal);
  const { stream: captions, closed: captionsClosed } = openScratchRead(
    join(scratch, CAPTIONS_NAME),
    signal,
  );
  const { stream: thumbnail, closed: thumbnailClosed } = openScratchRead(
    join(scratch, THUMBNAIL_NAME),
    signal,
  );
  let versions: Awaited<ReturnType<ChapterRenderInput["stage"]>>;
  try {
    versions = await abortable(
      () =>
        input.stage(
          Object.freeze({
            ...request,
            video: Object.freeze({ ...request.video, bytes: video }),
            captions: Object.freeze({ ...request.captions, bytes: captions }),
            thumbnail: Object.freeze({ ...request.thumbnail, bytes: thumbnail }),
          }),
          signal,
        ),
      signal,
    );
  } finally {
    video.destroy();
    captions.destroy();
    thumbnail.destroy();
    await Promise.all([videoClosed, captionsClosed, thumbnailClosed]);
  }
  if (
    video.errored ||
    captions.errored ||
    thumbnail.errored ||
    !video.readableEnded ||
    !captions.readableEnded ||
    !thumbnail.readableEnded ||
    video.bytesRead !== request.video.sizeBytes ||
    captions.bytesRead !== request.captions.sizeBytes ||
    thumbnail.bytesRead !== request.thumbnail.sizeBytes ||
    !immutableVersion(versions.videoVersion) ||
    !immutableVersion(versions.captionsVersion) ||
    !immutableVersion(versions.thumbnailVersion)
  )
    fail("staging_failed");
  return Object.freeze({
    ...request,
    video: Object.freeze({ ...request.video, objectVersion: versions.videoVersion }),
    captions: Object.freeze({ ...request.captions, objectVersion: versions.captionsVersion }),
    thumbnail: Object.freeze({ ...request.thumbnail, objectVersion: versions.thumbnailVersion }),
  });
}

/** Render staged synthetic media. Durable verification and publication are separate job steps. */
export async function renderChapterReplay(input: ChapterRenderInput): Promise<Result> {
  input = { ...input };
  const deadline = new AbortController();
  const signal = input.signal ? AbortSignal.any([deadline.signal, input.signal]) : deadline.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scratch: string | undefined;
  let manifest: Manifest | undefined;
  let draft: (StageBinding & Artifacts<Draft>) | undefined;
  let code: FailureCode = "invalid_configuration";
  let result: Result;
  try {
    if (process.env.NODE_ENV !== "development" && process.env.NODE_ENV !== "test")
      fail("environment_unavailable");
    const timeout = input.timeoutMs ?? MAX_TIMEOUT_MS;
    if (
      !Number.isSafeInteger(timeout) ||
      timeout < 1 ||
      timeout > MAX_TIMEOUT_MS ||
      !isAbsolute(input.scratchRoot) ||
      !isAbsolute(input.fontPath) ||
      !/^[A-Za-z0-9_.~-]{1,256}$/.test(input.leaseId)
    )
      fail("invalid_configuration");
    timer = setTimeout(() => deadline.abort(), timeout);
    code = "authority_denied";
    manifest = await currentManifest(input, input.manifest, signal);
    checkLimits(manifest);
    code = "scratch_unavailable";
    const font = await stat(input.fontPath);
    if (!font.isFile() || font.size <= 0 || font.size > 24 * MiB) fail("invalid_configuration");
    scratch = await mkdtemp(join(input.scratchRoot, "chapter-render-"));
    await copyFile(input.fontPath, join(scratch, "font.ttf"));
    code = "source_unreadable";
    const local = await prepare(input, manifest, scratch, signal);
    code = "render_failed";
    await render(manifest, local, scratch, signal);
    const firstScene = manifest.scenes[0];
    const thumbnailPath = join(scratch, THUMBNAIL_NAME);
    const thumbnailBytes = await renderChapterThumbnail(
      firstScene
        ? {
            bytes: await readFile(join(scratch, local.scenes[0].name), { signal }),
            format: firstScene.image.format,
          }
        : null,
      signal,
    );
    await writeFile(thumbnailPath, thumbnailBytes, { signal, mode: 0o600 });
    const stageId = randomUUID();
    const keys = chapterRenderStagingKeys(manifest, input.leaseId, stageId);
    code = "invalid_output";
    const video = await outputDigest(
      join(scratch, VIDEO_NAME),
      keys.videoKey,
      MAX_OUTPUT_BYTES,
      signal,
    );
    const captions = await outputDigest(
      join(scratch, CAPTIONS_NAME),
      keys.captionsKey,
      MAX_SIDECAR_BYTES,
      signal,
    );
    const thumbnail = await outputDigest(
      thumbnailPath,
      keys.thumbnailKey,
      MAX_THUMBNAIL_BYTES + 1,
      signal,
    );
    code = "authority_denied";
    await currentManifest(input, manifest, signal);
    draft = Object.freeze({
      schemaVersion: 1,
      binding: manifest.binding,
      manifestSha256: manifest.sha256,
      attemptId: manifest.attemptId,
      manifestVersion: manifest.manifestVersion,
      leaseId: input.leaseId,
      stageId,
      video,
      captions,
      thumbnail,
    });
    code = "staging_failed";
    const receipt = await stageFiles(input, draft, scratch, signal);
    result = { status: "staged", receipt };
  } catch (error) {
    result = { status: "failed", code: error instanceof RenderFailure ? error.code : code };
  }
  if (scratch !== undefined) {
    try {
      await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      result = { status: "failed", code: "cleanup_failed" };
    }
  }
  if (result.status === "staged" && manifest) {
    try {
      await currentManifest(input, manifest, signal);
      signal.throwIfAborted();
    } catch (error) {
      result = {
        status: "failed",
        code: error instanceof RenderFailure ? error.code : "authority_denied",
      };
    }
  }
  if (result.status === "failed" && result.code !== "cleanup_failed") {
    if (deadline.signal.aborted) result = { status: "failed", code: "timeout" };
    else if (signal.aborted) result = { status: "failed", code: "cancelled" };
  }
  clearTimeout(timer);
  if (draft && result.status === "failed") {
    try {
      const failedDraft = draft;
      const cleanup = AbortSignal.timeout(5000);
      await abortable(() => input.discard(failedDraft, cleanup), cleanup);
    } catch {
      result = { status: "failed", code: "staging_cleanup_failed" };
    }
  }
  return result;
}
