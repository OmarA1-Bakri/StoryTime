import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, open, rmdir, unlink, type FileHandle } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { buildChapterManifest, type ClosedChapterManifestSource } from "./chapterManifest";
import { chapterRenderStagingKeys, type ChapterRenderReceipt } from "./chapterRender";
import { verifyChapterThumbnail } from "./chapterThumbnailVerification";
import { compositionComputeActive, observeCompositionChild } from "./compositionCompute";
import { createFfmpegBenchmark } from "./ffmpegBenchmark";

type ChapterManifest = Extract<
  ReturnType<typeof buildChapterManifest>,
  { status: "built" }
>["manifest"];
type RenderObject = ChapterRenderReceipt["video"];
type ReplayObjects = Readonly<Pick<ChapterRenderReceipt, "video" | "captions" | "thumbnail">>;
type ContentType = "video/mp4" | "text/vtt" | "image/jpeg";

const SYNC_TOLERANCE_MS = 250;
const MAX_CHAPTER_MS = 30 * 60_000;
const MAX_VIDEO_BYTES = 768 * 1024 ** 2;
const MAX_CAPTION_BYTES = 1024 ** 2;
const MAX_THUMBNAIL_BYTES = 262_144;
const MAX_CHUNK_BYTES = 1024 ** 2;
const MAX_TOOL_TIMEOUT_MS = 5 * 60_000;
const MOV_INPUT = [
  "-max_alloc",
  String(64 * 1024 ** 2),
  "-protocol_whitelist",
  "file",
  "-max_streams",
  "2",
  "-max_pixels",
  "2097152",
  "-f",
  "mov",
  "-enable_drefs",
  "0",
  "-use_absolute_path",
  "0",
];
const SHA256 = /^[a-f0-9]{64}$/;
const OPAQUE_ID = /^[A-Za-z0-9_.~-]{1,256}$/;
const OPAQUE_VERSION = /^[A-Za-z0-9_.~+/=-]{1,1024}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type VerificationClaim = Readonly<{
  leaseId: string;
  attemptId: string;
  manifestVersion: number;
  manifestSha256: string;
  binding: ChapterManifest["binding"];
}>;

type StagingAuthority = Readonly<{
  source: ClosedChapterManifestSource;
  receipt: ChapterRenderReceipt;
}>;

export type ChapterReplayVerificationInput = Readonly<{
  manifest: ChapterManifest;
  leaseId: string;
  scratchRoot: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}>;

export type ChapterReplayVerificationDependencies = Readonly<{
  /** Return the current exact lease's canonical source and independently persisted render receipt. */
  loadAuthority: (
    claim: VerificationClaim,
    signal: AbortSignal,
  ) => Promise<StagingAuthority | null>;
  /** Resolve and attest the exact version from trusted storage policy. The byte stream is lazy. */
  openPrivateVersion: (
    claim: VerificationClaim,
    request: Readonly<{ objectKey: string; objectVersion: string }>,
    signal: AbortSignal,
  ) => Promise<{
    objectKey: string;
    objectVersion: string;
    contentType: ContentType;
    visibility: "private";
    immutable: true;
    gatewayOnly: true;
    bytes: AsyncIterable<Uint8Array>;
  } | null>;
  ffmpegPath?: string;
  ffprobePath?: string;
}>;

export type ChapterFinalReplayVerificationDependencies = Omit<
  ChapterReplayVerificationDependencies,
  "loadAuthority"
> &
  Readonly<{
    /** Resolve current authority, the verified staging receipt, and exact recorded final versions. */
    loadAuthority: (
      claim: VerificationClaim,
      signal: AbortSignal,
    ) => Promise<(StagingAuthority & Readonly<{ finalObjects: ReplayObjects }>) | null>;
  }>;

type FailureCode =
  | "invalid_input"
  | "authority_unavailable"
  | "authority_changed"
  | "object_unavailable"
  | "object_policy"
  | "object_length"
  | "object_checksum"
  | "captions_invalid"
  | "thumbnail_invalid"
  | "scratch_unavailable"
  | "tool_unavailable"
  | "probe_failed"
  | "stream_mismatch"
  | "duration_mismatch"
  | "decode_failed"
  | "sync_mismatch"
  | "cleanup_failed"
  | "cancelled"
  | "timeout";

const RETRYABLE: ReadonlySet<FailureCode> = new Set([
  "authority_unavailable",
  "object_unavailable",
  "scratch_unavailable",
  "tool_unavailable",
  "cleanup_failed",
  "timeout",
]);

export type ChapterReplayVerification =
  | Readonly<{
      status: "verified";
      schemaVersion: 1;
      receipt: ChapterRenderReceipt;
      durationMs: number;
      render: ChapterManifest["render"];
      timing: Readonly<{
        videoStartMs: number;
        videoEndMs: number;
        audioStartMs: number;
        audioEndMs: number;
        startSkewMs: number;
        endSkewMs: number;
        driftMs: number;
      }>;
      captionCueCount: number;
      decoded: true;
      privateImmutable: true;
      scratchRemoved: true;
    }>
  | Readonly<{ status: "failed"; code: FailureCode; retryable: boolean }>;

export type ChapterFinalReplayVerification =
  | (Extract<ChapterReplayVerification, { status: "verified" }> &
      Readonly<{ finalObjects: ReplayObjects }>)
  | Extract<ChapterReplayVerification, { status: "failed" }>;

class VerificationError extends Error {
  constructor(readonly code: FailureCode) {
    super(code);
  }
}

function fail(code: FailureCode): never {
  throw new VerificationError(code);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function measureObject(value: unknown, objectKey: string, maxBytes: number): RenderObject {
  if (
    !record(value) ||
    value.objectKey !== objectKey ||
    typeof value.objectVersion !== "string" ||
    !OPAQUE_VERSION.test(value.objectVersion) ||
    value.objectVersion === "null" ||
    typeof value.sha256 !== "string" ||
    !SHA256.test(value.sha256) ||
    typeof value.sizeBytes !== "number" ||
    !Number.isSafeInteger(value.sizeBytes) ||
    value.sizeBytes < 1 ||
    value.sizeBytes > maxBytes
  )
    fail("authority_changed");

  return {
    objectKey,
    objectVersion: value.objectVersion,
    sha256: value.sha256,
    sizeBytes: value.sizeBytes,
  };
}

function matchReceipt(
  value: unknown,
  claim: VerificationClaim,
  manifest: ChapterManifest,
): ChapterRenderReceipt {
  if (
    !record(value) ||
    value.schemaVersion !== 1 ||
    value.leaseId !== claim.leaseId ||
    value.attemptId !== claim.attemptId ||
    value.manifestVersion !== claim.manifestVersion ||
    value.manifestSha256 !== claim.manifestSha256 ||
    !isDeepStrictEqual(value.binding, claim.binding) ||
    typeof value.stageId !== "string" ||
    !UUID.test(value.stageId)
  )
    fail("authority_changed");

  const keys = chapterRenderStagingKeys(manifest, claim.leaseId, value.stageId);
  return {
    schemaVersion: 1,
    leaseId: claim.leaseId,
    attemptId: claim.attemptId,
    manifestVersion: claim.manifestVersion,
    manifestSha256: claim.manifestSha256,
    binding: manifest.binding,
    stageId: value.stageId,
    video: measureObject(value.video, keys.videoKey, MAX_VIDEO_BYTES),
    captions: measureObject(value.captions, keys.captionsKey, MAX_CAPTION_BYTES),
    thumbnail: measureObject(value.thumbnail, keys.thumbnailKey, MAX_THUMBNAIL_BYTES),
  };
}

function matchFinalObjects(
  value: unknown,
  manifest: ChapterManifest,
  receipt: ChapterRenderReceipt,
): ReplayObjects {
  if (!record(value)) fail("authority_changed");
  const video = measureObject(value.video, manifest.output.videoKey, MAX_VIDEO_BYTES);
  const captions = measureObject(value.captions, manifest.output.captionsKey, MAX_CAPTION_BYTES);
  const thumbnail = measureObject(
    value.thumbnail,
    manifest.output.thumbnailKey,
    MAX_THUMBNAIL_BYTES,
  );
  const objects = { video, captions, thumbnail };
  for (const kind of ["video", "captions", "thumbnail"] as const) {
    if (
      objects[kind].sizeBytes !== receipt[kind].sizeBytes ||
      objects[kind].sha256 !== receipt[kind].sha256
    )
      fail("authority_changed");
  }
  return objects;
}

/** Bound waiting on private dependencies, including a stalled object iterator. */
async function whileActive<T>(signal: AbortSignal, start: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  return await new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return start();
      })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

async function readVersion(
  dependencies: Pick<ChapterReplayVerificationDependencies, "openPrivateVersion">,
  claim: VerificationClaim,
  expected: RenderObject,
  contentType: ContentType,
  signal: AbortSignal,
  consume: (bytes: Uint8Array, offset: number) => void | Promise<void>,
) {
  let iterator: AsyncIterator<Uint8Array> | undefined;
  try {
    const object = await whileActive(signal, () =>
      dependencies.openPrivateVersion(
        claim,
        { objectKey: expected.objectKey, objectVersion: expected.objectVersion },
        signal,
      ),
    );
    if (!object) fail("object_unavailable");
    if (
      object.objectKey !== expected.objectKey ||
      object.objectVersion !== expected.objectVersion ||
      object.contentType !== contentType ||
      object.visibility !== "private" ||
      object.immutable !== true ||
      object.gatewayOnly !== true
    )
      fail("object_policy");

    const source = object.bytes[Symbol.asyncIterator]();
    iterator = source;
    const hash = createHash("sha256");
    let size = 0;
    for (;;) {
      const item = await whileActive(signal, () => source.next());
      if (item.done) break;
      if (!(item.value instanceof Uint8Array)) fail("object_unavailable");
      if (item.value.byteLength === 0) {
        await setImmediate();
        continue;
      }
      if (size + item.value.byteLength > expected.sizeBytes) fail("object_length");
      for (let offset = 0; offset < item.value.byteLength; offset += MAX_CHUNK_BYTES) {
        signal.throwIfAborted();
        // Hash and consume the same owned bytes without copying an unbounded adapter chunk.
        const bytes = Buffer.from(item.value.subarray(offset, offset + MAX_CHUNK_BYTES));
        hash.update(bytes);
        await consume(bytes, size);
        size += bytes.byteLength;
      }
    }
    if (size !== expected.sizeBytes) fail("object_length");
    if (hash.digest("hex") !== expected.sha256) fail("object_checksum");
  } catch (error) {
    if (error instanceof VerificationError) throw error;
    fail("object_unavailable");
  } finally {
    // A stalled adapter may never settle return(). Cancellation still closes local scratch.
    const source = iterator;
    if (source)
      void Promise.resolve()
        .then(() => source.return?.())
        .catch(() => undefined);
  }
}

function captionTimestamp(value: readonly string[]): number {
  const [hours, minutes, seconds, milliseconds] = value.map(Number);
  return ((hours * 60 + minutes) * 60 + seconds) * 1_000 + milliseconds;
}

function verifyCaptions(bytes: Uint8Array, manifest: ChapterManifest): number {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r\n/g, "\n");
  } catch {
    fail("captions_invalid");
  }
  // Only plain, ordered, labelled cues from the manifest are allowed in this rendition.
  if (!/^WEBVTT\n(?:\n|$)/.test(text)) fail("captions_invalid");
  const body = text.slice("WEBVTT\n".length).replace(/^\n+|\n+$/g, "");
  const cues = body.length === 0 ? [] : body.split("\n\n");
  if (cues.length !== manifest.scenes.length) fail("captions_invalid");
  const time = "(\\d{2}):([0-5]\\d):([0-5]\\d)\\.(\\d{3})";
  const timing = new RegExp(`^${time} --> ${time}$`);
  const labels = { remote: "Remote adult", child: "Child", narrator: "Story (AI-assisted)" };
  for (const [index, cue] of cues.entries()) {
    const lines = cue.split("\n");
    const match = timing.exec(lines[0]);
    if (lines.length !== 2 || !match) fail("captions_invalid");
    const { interval, speaker } = manifest.scenes[index].captions;
    const prefix = labels[speaker] + ": ";
    const label = lines[1];
    const content = label.slice(prefix.length);
    if (
      captionTimestamp(match.slice(1, 5)) !== interval.startMs ||
      captionTimestamp(match.slice(5, 9)) !== interval.endMs ||
      !label.startsWith(prefix) ||
      !content.trim() ||
      [...content].length > 180 ||
      /[<>&\p{Cc}\p{Bidi_Control}]|-->/u.test(label)
    )
      fail("captions_invalid");
  }
  return cues.length;
}

async function runTool(
  executable: string,
  args: readonly string[],
  signal: AbortSignal,
  stage: "replayProbe" | "replayDecode",
  onOutput: (chunk: Buffer) => void,
) {
  signal.throwIfAborted();
  const failure = stage === "replayProbe" ? "probe_failed" : "decode_failed";
  const benchmark =
    stage === "replayDecode" && compositionComputeActive() ? createFfmpegBenchmark() : null;
  const toolArgs = benchmark
    ? ["-hide_banner", "-nostats", "-benchmark", "-v", "info", ...args]
    : ["-v", "error", ...args];
  const env: NodeJS.ProcessEnv | undefined = benchmark
    ? { ...process.env, AV_LOG_FORCE_NOCOLOR: "1" }
    : undefined;
  if (env) delete env.FFREPORT;
  return await new Promise<void>((resolve, reject) => {
    const options = { env, shell: false, windowsHide: true };
    const start = () =>
      benchmark
        ? spawn(executable, toolArgs, { ...options, stdio: ["ignore", "pipe", "pipe"] })
        : spawn(executable, toolArgs, { ...options, stdio: ["ignore", "pipe", "ignore"] });
    let child: ReturnType<typeof start>;
    try {
      child = start();
    } catch (error) {
      observeCompositionChild(stage, null);
      reject(error);
      return;
    }
    let error: unknown;
    let benchmarkReadFailed = false;
    const kill = () => child.kill("SIGKILL");
    signal.addEventListener("abort", kill, { once: true });
    child.stderr?.on("error", () => {
      benchmarkReadFailed = true;
    });
    child.stderr?.on("data", (chunk: Buffer) => benchmark?.push(chunk));
    child.stdout.on("data", (chunk: Buffer) => {
      if (error || signal.aborted) return;
      try {
        onOutput(chunk);
      } catch (outputError) {
        error =
          outputError instanceof VerificationError ? outputError : new VerificationError(failure);
        kill();
      }
    });
    child.once("error", () => {
      error ??= new VerificationError("tool_unavailable");
    });
    // Wait for the process and its pipes before the scratch file can be removed.
    child.once("close", (code) => {
      signal.removeEventListener("abort", kill);
      const measured = benchmark?.finish() ?? null;
      const cpuMicros =
        !signal.aborted && !error && code === 0 && !benchmarkReadFailed ? measured : null;
      observeCompositionChild(stage, cpuMicros);
      if (signal.aborted) reject(signal.reason);
      else if (error) reject(error);
      else if (code !== 0) reject(new VerificationError(failure));
      else resolve();
    });
  });
}

async function probe(
  filePath: string,
  executable: string,
  manifest: ChapterManifest,
  signal: AbortSignal,
): Promise<number> {
  let output = "";
  await runTool(
    executable,
    [
      ...MOV_INPUT,
      "-show_entries",
      "format=duration:format_tags=major_brand:stream=codec_type,codec_name,width,height,pix_fmt,r_frame_rate,avg_frame_rate,sample_rate,channels:stream_disposition=attached_pic:chapter=id",
      "-of",
      "json",
      "-i",
      filePath,
    ],
    signal,
    "replayProbe",
    (chunk) => {
      if (output.length + chunk.length > 64 * 1024) fail("probe_failed");
      output += chunk.toString("latin1");
    },
  );
  let data: unknown;
  try {
    data = JSON.parse(output);
  } catch {
    fail("probe_failed");
  }
  if (!record(data) || !record(data.format) || !record(data.format.tags)) fail("probe_failed");
  const brand = data.format.tags.major_brand;
  const streams: unknown = data.streams;
  if (
    typeof brand !== "string" ||
    !/^(?:isom|iso[2-9]|mp4[12]|avc1)$/.test(brand) ||
    !Array.isArray(streams) ||
    streams.length !== 2 ||
    !Array.isArray(data.chapters) ||
    data.chapters.length !== 0
  )
    fail("stream_mismatch");
  const [video, audio]: unknown[] = streams;
  const fps = manifest.render.framesPerSecond + "/1";
  if (
    !record(video) ||
    !record(video.disposition) ||
    video.disposition.attached_pic !== 0 ||
    video.codec_type !== "video" ||
    video.codec_name !== manifest.render.videoCodec ||
    video.width !== manifest.render.width ||
    video.height !== manifest.render.height ||
    video.pix_fmt !== "yuv420p" ||
    video.r_frame_rate !== fps ||
    video.avg_frame_rate !== fps ||
    !record(audio) ||
    audio.codec_type !== "audio" ||
    audio.codec_name !== manifest.render.audioCodec ||
    audio.sample_rate !== String(manifest.render.audioSampleRateHz) ||
    audio.channels !== 1
  )
    fail("stream_mismatch");

  const duration = data.format.duration;
  if (typeof duration !== "string" || !/^\d+(?:\.\d+)?$/.test(duration)) fail("probe_failed");
  const durationMs = Number(duration) * 1_000;
  if (!Number.isFinite(durationMs) || durationMs <= 0) fail("probe_failed");
  if (Math.abs(durationMs - manifest.recording.durationMs) > SYNC_TOLERANCE_MS)
    fail("duration_mismatch");
  return durationMs;
}

type Track = { tickMs: number; span: { startMs: number; endMs: number } | null };

async function decode(
  filePath: string,
  executable: string,
  manifest: ChapterManifest,
  signal: AbortSignal,
) {
  let pending = "";
  let lines = 0;
  const video: Track = { tickMs: 0, span: null };
  const audio: Track = { tickMs: 0, span: null };

  function parseLine(line: string) {
    if (++lines > 175_000 || line.length > 512) fail("decode_failed");
    const timebase = /^#tb ([01]): (\d+)\/(\d+)$/.exec(line);
    if (timebase) {
      const track = timebase[1] === "0" ? video : audio;
      const numerator = Number(timebase[2]);
      const denominator = Number(timebase[3]);
      if (
        track.tickMs ||
        track.span ||
        !Number.isSafeInteger(numerator) ||
        !Number.isSafeInteger(denominator) ||
        numerator < 1 ||
        denominator < 1
      )
        fail("decode_failed");
      track.tickMs = (1_000 * numerator) / denominator;
      return;
    }
    if (line.startsWith("#")) return;
    const frame =
      /^([01]),\s*-?\d+,\s*(-?\d+),\s*([1-9]\d*),\s*[1-9]\d*,\s*0x[0-9a-f]{8}(?:,.*)?$/.exec(line);
    if (!frame) fail("decode_failed");
    const track = frame[1] === "0" ? video : audio;
    const pts = Number(frame[2]);
    const ticks = Number(frame[3]);
    if (!track.tickMs || !Number.isSafeInteger(pts) || !Number.isSafeInteger(ticks))
      fail("decode_failed");
    const startMs = pts * track.tickMs;
    const endMs = (pts + ticks) * track.tickMs;
    if (
      startMs < -SYNC_TOLERANCE_MS ||
      endMs > manifest.recording.durationMs + SYNC_TOLERANCE_MS ||
      (track.span && (endMs <= track.span.endMs || Math.abs(startMs - track.span.endMs) > 2))
    )
      fail("sync_mismatch");
    track.span = { startMs: track.span?.startMs ?? startMs, endMs };
  }

  await runTool(
    executable,
    [
      "-nostdin",
      "-xerror",
      "-copyts",
      ...MOV_INPUT,
      "-err_detect",
      "explode",
      "-threads",
      "1",
      "-i",
      filePath,
      "-map",
      "0:v:0",
      "-map",
      "0:a:0",
      "-fps_mode",
      "passthrough",
      "-enc_time_base:v",
      "demux",
      "-avoid_negative_ts",
      "disabled",
      "-c:v",
      "wrapped_avframe",
      "-c:a",
      "pcm_s16le",
      "-f",
      "framecrc",
      "-",
    ],
    signal,
    "replayDecode",
    (chunk) => {
      const rows = (pending + chunk.toString("ascii")).split("\n");
      pending = rows.pop() ?? "";
      if (pending.length > 512) fail("decode_failed");
      for (const row of rows) parseLine(row.endsWith("\r") ? row.slice(0, -1) : row);
    },
  );
  if (pending || !video.span || !audio.span) fail("decode_failed");
  const { startMs: videoStartMs, endMs: videoEndMs } = video.span;
  const { startMs: audioStartMs, endMs: audioEndMs } = audio.span;
  const startSkewMs = audioStartMs - videoStartMs;
  const endSkewMs = audioEndMs - videoEndMs;
  const driftMs = endSkewMs - startSkewMs;
  const durationMs = manifest.recording.durationMs;
  if (
    [
      videoStartMs,
      audioStartMs,
      videoEndMs - durationMs,
      audioEndMs - durationMs,
      startSkewMs,
      endSkewMs,
      driftMs,
    ].some((value) => Math.abs(value) > SYNC_TOLERANCE_MS)
  )
    fail("sync_mismatch");
  return { videoStartMs, videoEndMs, audioStartMs, audioEndMs, startSkewMs, endSkewMs, driftMs };
}

async function writeChunk(handle: FileHandle, chunk: Uint8Array, offset: number) {
  let written = 0;
  while (written < chunk.length) {
    const result = await handle
      .write(chunk, written, chunk.length - written, offset + written)
      .catch(() => fail("scratch_unavailable"));
    if (result.bytesWritten === 0) fail("scratch_unavailable");
    written += result.bytesWritten;
  }
}

function failure(code: FailureCode): Extract<ChapterReplayVerification, { status: "failed" }> {
  return { status: "failed", code, retryable: RETRYABLE.has(code) };
}

/** Verify a staged replay in dev/test. The receipt carries evidence for a later publication step. */
export function verifyChapterReplay(
  input: ChapterReplayVerificationInput,
  dependencies: ChapterReplayVerificationDependencies,
): Promise<ChapterReplayVerification> {
  return verifyReplay(input, { target: "staging", dependencies });
}

/** Reopen the recorded immutable destinations and verify their bytes before publication. */
export async function verifyFinalChapterReplay(
  input: ChapterReplayVerificationInput,
  dependencies: ChapterFinalReplayVerificationDependencies,
): Promise<ChapterFinalReplayVerification> {
  const result = await verifyReplay(input, { target: "final", dependencies });
  if (result.status === "failed" || "finalObjects" in result) return result;
  return failure("authority_changed");
}

type StagingTarget = Readonly<{
  target: "staging";
  dependencies: ChapterReplayVerificationDependencies;
}>;
type FinalTarget = Readonly<{
  target: "final";
  dependencies: ChapterFinalReplayVerificationDependencies;
}>;
type AuthoritySnapshot = Readonly<{
  receipt: ChapterRenderReceipt;
  finalObjects?: ReplayObjects;
}>;

async function verifyReplay(
  input: ChapterReplayVerificationInput,
  { target, dependencies }: StagingTarget | FinalTarget,
): Promise<ChapterReplayVerification | ChapterFinalReplayVerification> {
  const { manifest, leaseId, scratchRoot, timeoutMs = MAX_TOOL_TIMEOUT_MS } = input;
  const { environment, familyId, callId, chapterId, recordingId } = manifest?.binding ?? {};
  if (
    !manifest ||
    (environment !== "dev" && environment !== "test") ||
    ![leaseId, manifest.attemptId, familyId, callId, chapterId, recordingId].every(
      (id) => typeof id === "string" && OPAQUE_ID.test(id),
    ) ||
    !Number.isSafeInteger(manifest.manifestVersion) ||
    manifest.manifestVersion < 1 ||
    typeof manifest.sha256 !== "string" ||
    !SHA256.test(manifest.sha256) ||
    typeof scratchRoot !== "string" ||
    !isAbsolute(scratchRoot) ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > MAX_TOOL_TIMEOUT_MS ||
    !(manifest.recording?.durationMs > 0 && manifest.recording.durationMs <= MAX_CHAPTER_MS)
  )
    return failure("invalid_input");

  const claim = Object.freeze({
    leaseId,
    attemptId: manifest.attemptId,
    manifestVersion: manifest.manifestVersion,
    manifestSha256: manifest.sha256,
    binding: Object.freeze({ environment, familyId, callId, chapterId, recordingId }),
  });
  const deadline = new AbortController();
  const signal = input.signal ? AbortSignal.any([deadline.signal, input.signal]) : deadline.signal;
  let snapshot: AuthoritySnapshot | undefined;

  async function requireAuthority() {
    let current;
    try {
      current = await whileActive(signal, () => dependencies.loadAuthority(claim, signal));
    } catch {
      fail("authority_unavailable");
    }
    if (!current) fail("authority_changed");
    const canonical = buildChapterManifest(current.source);
    if (canonical.status !== "built" || !isDeepStrictEqual(canonical.manifest, manifest))
      fail("authority_changed");
    const receipt = matchReceipt(current.receipt, claim, canonical.manifest);
    const expected: AuthoritySnapshot =
      target === "final"
        ? {
            receipt,
            finalObjects: matchFinalObjects(
              "finalObjects" in current ? current.finalObjects : undefined,
              canonical.manifest,
              receipt,
            ),
          }
        : { receipt };
    if (snapshot && !isDeepStrictEqual(expected, snapshot)) fail("authority_changed");
    return { expected, canonical: canonical.manifest };
  }

  let scratch: string | undefined;
  let scratchFile: string | undefined;
  const deadlineTimer = setTimeout(() => deadline.abort(), timeoutMs);
  try {
    const initial = await requireAuthority();
    snapshot = initial.expected;
    const { receipt, finalObjects } = snapshot;
    const objects = finalObjects ?? receipt;
    const captions = Buffer.alloc(objects.captions.sizeBytes);
    await readVersion(
      dependencies,
      claim,
      objects.captions,
      "text/vtt",
      signal,
      (bytes, offset) => {
        captions.set(bytes, offset);
      },
    );
    const captionCueCount = verifyCaptions(captions, initial.canonical);
    await requireAuthority();

    const thumbnail = Buffer.alloc(objects.thumbnail.sizeBytes);
    await readVersion(
      dependencies,
      claim,
      objects.thumbnail,
      "image/jpeg",
      signal,
      (bytes, offset) => {
        thumbnail.set(bytes, offset);
      },
    );
    if (!(await verifyChapterThumbnail(thumbnail, objects.thumbnail, signal)))
      fail("thumbnail_invalid");
    await requireAuthority();

    let handle: FileHandle;
    try {
      scratch = await mkdtemp(join(scratchRoot, "chapter-replay-verify-"));
      const path = join(scratch, "replay.mp4");
      handle = await open(path, "wx", 0o600);
      scratchFile = path;
    } catch {
      fail("scratch_unavailable");
    }
    try {
      await readVersion(dependencies, claim, objects.video, "video/mp4", signal, (bytes, offset) =>
        writeChunk(handle, bytes, offset),
      );
    } finally {
      await handle.close().catch(() => fail("scratch_unavailable"));
    }
    await requireAuthority();
    const durationMs = await probe(
      scratchFile,
      dependencies.ffprobePath ?? process.env.FFPROBE_PATH ?? "ffprobe",
      initial.canonical,
      signal,
    );
    const timing = await decode(
      scratchFile,
      dependencies.ffmpegPath ?? process.env.FFMPEG_PATH ?? "ffmpeg",
      initial.canonical,
      signal,
    );
    try {
      await unlink(scratchFile);
      scratchFile = undefined;
      await rmdir(scratch);
      scratch = undefined;
    } catch {
      fail("cleanup_failed");
    }
    await requireAuthority();
    signal.throwIfAborted();
    return {
      status: "verified",
      schemaVersion: 1,
      receipt,
      ...(finalObjects ? { finalObjects } : {}),
      durationMs,
      render: initial.canonical.render,
      timing,
      captionCueCount,
      decoded: true,
      privateImmutable: true,
      scratchRemoved: true,
    };
  } catch (error) {
    try {
      if (scratchFile) await unlink(scratchFile);
      if (scratch) await rmdir(scratch);
    } catch {
      return failure("cleanup_failed");
    }
    if (signal.aborted) {
      const timedOut = deadline.signal.aborted && signal.reason === deadline.signal.reason;
      return failure(timedOut ? "timeout" : "cancelled");
    }
    return failure(error instanceof VerificationError ? error.code : "invalid_input");
  } finally {
    clearTimeout(deadlineTimer);
  }
}
