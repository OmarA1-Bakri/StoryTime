import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHAPTER_SEGMENT_MAX_BYTES,
  CHAPTER_SEGMENT_MAX_TIMEOUT_MS,
  verifyChapterSegment,
  type ChapterSegmentCommand,
  type ChapterSegmentCommandResult,
  type ChapterSegmentDependencies,
  type ChapterSegmentExpectation,
  type ChapterSegmentFailureCode,
  type ChapterSegmentInput,
  type ChapterSegmentProcessRunner,
} from "./chapterSegment";

type ProbeDocument = {
  streams: Array<Record<string, unknown>>;
  format: Record<string, unknown>;
};

type CommandHandler = (
  command: ChapterSegmentCommand,
  index: number,
) => ChapterSegmentCommandResult | Promise<ChapterSegmentCommandResult>;

type VerifyOverrides = Partial<ChapterSegmentInput> & {
  dependencies?: ChapterSegmentDependencies;
};

const expectation: ChapterSegmentExpectation = {
  kind: "audio",
  codec: "aac",
  container: "mov,mp4,m4a,3gp,3g2,mj2",
  timebase: "1/48000",
  durationMs: 1_000,
};

const chunkA = Buffer.from("synthetic-private-raw-");
const chunkB = Buffer.from("chapter-segment-bytes");
const sourceBytes = Buffer.concat([chunkA, chunkB]);
const sourceSha256 = createHash("sha256").update(sourceBytes).digest("hex");

let scratchRoot: string;

beforeEach(async () => {
  scratchRoot = await mkdtemp(join(tmpdir(), "storytime-chapter-segment-unit-"));
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(scratchRoot, { recursive: true, force: true });
});

function byteSource(chunks: Uint8Array[] = [chunkA, chunkB]): AsyncIterable<Uint8Array> {
  return (async function* () {
    for (const chunk of chunks) yield chunk;
  })();
}

function failingSource(): AsyncIterable<Uint8Array> {
  return (async function* () {
    yield chunkA;
    throw new Error("private storage failure: do-not-leak");
  })();
}

function nonBinarySource(): AsyncIterable<Uint8Array> {
  return (async function* () {
    yield "not-bytes" as unknown as Uint8Array;
  })();
}

function validProbeDocument(): ProbeDocument {
  return {
    streams: [{ index: 0, codec_type: "audio", codec_name: "aac", time_base: "1/48000" }],
    format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "1.000000" },
  };
}

function videoProbeDocument(): ProbeDocument {
  return {
    streams: [{ index: 0, codec_type: "video", codec_name: "h264", time_base: "1/15360" }],
    format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "1.000000" },
  };
}

function commandResult(
  overrides: Partial<ChapterSegmentCommandResult> = {},
): ChapterSegmentCommandResult {
  return {
    exitCode: 0,
    stdout: "",
    timedOut: false,
    cancelled: false,
    spawnFailed: false,
    stdoutTruncated: false,
    ...overrides,
  };
}

function doubleRunner(handler?: CommandHandler): {
  runCommand: ChapterSegmentProcessRunner;
  commands: ChapterSegmentCommand[];
} {
  const commands: ChapterSegmentCommand[] = [];
  const runCommand: ChapterSegmentProcessRunner = async (command) => {
    commands.push(command);
    if (handler !== undefined) return await handler(command, commands.length - 1);
    return command.captureStdout
      ? commandResult({ stdout: JSON.stringify(validProbeDocument()) })
      : commandResult();
  };
  return { runCommand, commands };
}

async function verify(overrides: VerifyOverrides = {}) {
  const { dependencies, ...inputOverrides } = overrides;
  return await verifyChapterSegment(
    {
      source: byteSource(),
      expectation: { ...expectation },
      maxBytes: 4_096,
      scratchRoot,
      timeoutMs: 5_000,
      ...inputOverrides,
    },
    {
      ffprobePath: "ffprobe",
      ffmpegPath: "ffmpeg",
      ...dependencies,
    },
  );
}

async function expectCleanScratch(): Promise<void> {
  expect(await readdir(scratchRoot)).toEqual([]);
}

describe("verifyChapterSegment", () => {
  it("verifies one expected audio stream with bounded file-only tools and removes scratch", async () => {
    const { runCommand, commands } = doubleRunner();

    const result = await verify({ dependencies: { runCommand } });

    expect(result.status).toBe("verified");
    if (result.status !== "verified") return;
    expect(result).toMatchObject({
      schemaVersion: 1,
      kind: "audio",
      streamCount: 1,
      codec: "aac",
      container: "mov,mp4,m4a,3gp,3g2,mj2",
      timebase: "1/48000",
      durationMs: 1_000,
      expectedDurationMs: 1_000,
      durationToleranceMs: 250,
      sizeBytes: sourceBytes.byteLength,
      sha256: sourceSha256,
      decoded: true,
      scratchRemoved: true,
    });

    expect(commands).toHaveLength(2);
    expect(commands[0]).toMatchObject({
      executable: "ffprobe",
      captureStdout: true,
      timeoutMs: expect.any(Number),
    });
    expect(commands[0].args).toEqual(
      expect.arrayContaining([
        "-protocol_whitelist",
        "file",
        "-show_entries",
        "format=format_name,duration:stream=index,codec_type,codec_name,time_base",
        "-of",
        "json",
        "-i",
      ]),
    );
    expect(commands[0].args[commands[0].args.indexOf("-protocol_whitelist") + 1]).toBe("file");
    expect(commands[1]).toMatchObject({
      executable: "ffmpeg",
      captureStdout: false,
      timeoutMs: expect.any(Number),
    });
    expect(commands[1].args).toEqual(expect.arrayContaining(["-xerror", "-map", "0:a:0"]));
    expect(commands[1].args[commands[1].args.indexOf("-protocol_whitelist") + 1]).toBe("file");
    expect(commands[1].args.slice(-3)).toEqual(["-f", "null", "-"]);

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(scratchRoot);
    expect(serialized).not.toContain("segment.media");
    await expectCleanScratch();
  });

  it("verifies one expected video stream and maps the video stream for decode", async () => {
    const { runCommand, commands } = doubleRunner((command) =>
      command.captureStdout
        ? commandResult({ stdout: JSON.stringify(videoProbeDocument()) })
        : commandResult(),
    );

    const result = await verify({
      expectation: {
        kind: "video",
        codec: "h264",
        container: "mov,mp4,m4a,3gp,3g2,mj2",
        timebase: "1/15360",
        durationMs: 1_000,
      },
      dependencies: { runCommand },
    });

    expect(result.status).toBe("verified");
    if (result.status !== "verified") return;
    expect(result).toMatchObject({ kind: "video", codec: "h264", timebase: "1/15360" });
    expect(commands[1].args).toEqual(expect.arrayContaining(["-map", "0:v:0"]));
    expect(commands[1].args).not.toContain("0:a:0");
    await expectCleanScratch();
  });

  const mismatchCases: Array<{
    name: string;
    code: ChapterSegmentFailureCode;
    mutate: (document: ProbeDocument) => void;
  }> = [
    {
      name: "more than one stream",
      code: "unexpected_stream",
      mutate: (document) => {
        document.streams.push({ ...document.streams[0] });
      },
    },
    {
      name: "a different stream kind",
      code: "stream_kind_mismatch",
      mutate: (document) => {
        document.streams[0].codec_type = "video";
      },
    },
    {
      name: "a different codec",
      code: "codec_mismatch",
      mutate: (document) => {
        document.streams[0].codec_name = "mp3";
      },
    },
    {
      name: "a different container",
      code: "container_mismatch",
      mutate: (document) => {
        document.format.format_name = "matroska,webm";
      },
    },
    {
      name: "a different timebase",
      code: "timebase_mismatch",
      mutate: (document) => {
        document.streams[0].time_base = "1/90000";
      },
    },
    {
      name: "a duration outside tolerance",
      code: "duration_mismatch",
      mutate: (document) => {
        document.format.duration = "1.400000";
      },
    },
    {
      name: "a probe document without a codec",
      code: "probe_malformed",
      mutate: (document) => {
        delete document.streams[0].codec_name;
      },
    },
    {
      name: "a probe document without a format",
      code: "probe_malformed",
      mutate: (document) => {
        delete (document as { format?: ProbeDocument["format"] }).format;
      },
    },
  ];

  it.each(mismatchCases)("rejects $name without decoding", async ({ code, mutate }) => {
    const document = validProbeDocument();
    mutate(document);
    const { runCommand, commands } = doubleRunner((command) =>
      command.captureStdout ? commandResult({ stdout: JSON.stringify(document) }) : commandResult(),
    );

    const result = await verify({ dependencies: { runCommand } });

    expect(result).toMatchObject({
      status: "failed",
      code,
      stage: "probe",
      retryable: false,
      cleanup: "complete",
    });
    expect(commands).toHaveLength(1);
    await expectCleanScratch();
  });

  const runnerFailureCases: Array<{
    name: string;
    code: ChapterSegmentFailureCode;
    stage: "probe" | "decode";
    handler: CommandHandler;
  }> = [
    {
      name: "a nonzero probe exit",
      code: "probe_failed",
      stage: "probe",
      handler: (command) =>
        command.captureStdout
          ? commandResult({ exitCode: 1, stdout: "secret tool diagnostic: do-not-leak" })
          : commandResult(),
    },
    {
      name: "malformed probe JSON",
      code: "probe_malformed",
      stage: "probe",
      handler: (command) =>
        command.captureStdout
          ? commandResult({ stdout: "secret tool diagnostic: do-not-leak" })
          : commandResult(),
    },
    {
      name: "truncated probe output",
      code: "probe_malformed",
      stage: "probe",
      handler: (command) =>
        command.captureStdout
          ? commandResult({ stdoutTruncated: true, stdout: '{"streams":' })
          : commandResult(),
    },
    {
      name: "a probe spawn failure",
      code: "tool_unavailable",
      stage: "probe",
      handler: () => commandResult({ spawnFailed: true }),
    },
    {
      name: "a probe timeout",
      code: "timeout",
      stage: "probe",
      handler: () => commandResult({ timedOut: true }),
    },
    {
      name: "a probe cancellation",
      code: "cancelled",
      stage: "probe",
      handler: () => commandResult({ cancelled: true }),
    },
    {
      name: "a nonzero decode exit",
      code: "decode_failed",
      stage: "decode",
      handler: (command) =>
        command.captureStdout
          ? commandResult({ stdout: JSON.stringify(validProbeDocument()) })
          : commandResult({ exitCode: 1 }),
    },
    {
      name: "a decode spawn failure",
      code: "tool_unavailable",
      stage: "decode",
      handler: (command) =>
        command.captureStdout
          ? commandResult({ stdout: JSON.stringify(validProbeDocument()) })
          : commandResult({ spawnFailed: true }),
    },
    {
      name: "a decode timeout",
      code: "timeout",
      stage: "decode",
      handler: (command) =>
        command.captureStdout
          ? commandResult({ stdout: JSON.stringify(validProbeDocument()) })
          : commandResult({ timedOut: true }),
    },
    {
      name: "a decode cancellation",
      code: "cancelled",
      stage: "decode",
      handler: (command) =>
        command.captureStdout
          ? commandResult({ stdout: JSON.stringify(validProbeDocument()) })
          : commandResult({ cancelled: true }),
    },
  ];

  it.each(runnerFailureCases)(
    "rejects $name with redacted evidence",
    async ({ code, stage, handler }) => {
      const { runCommand } = doubleRunner(handler);

      const result = await verify({ dependencies: { runCommand } });

      expect(result).toMatchObject({
        status: "failed",
        code,
        stage,
        cleanup: "complete",
      });
      expect(JSON.stringify(result)).not.toContain("secret tool diagnostic");
      expect(JSON.stringify(result)).not.toContain("do-not-leak");
      await expectCleanScratch();
    },
  );

  it("rejects a stream that exceeds the declared byte bound before probing", async () => {
    const { runCommand, commands } = doubleRunner();

    const result = await verify({
      source: byteSource([Buffer.alloc(8), Buffer.alloc(8)]),
      maxBytes: 10,
      dependencies: { runCommand },
    });

    expect(result).toMatchObject({
      status: "failed",
      code: "source_too_large",
      stage: "source",
      retryable: false,
      cleanup: "complete",
    });
    expect(commands).toHaveLength(0);
    await expectCleanScratch();
  });

  it("rejects an empty source before probing", async () => {
    const { runCommand, commands } = doubleRunner();

    const result = await verify({ source: byteSource([]), dependencies: { runCommand } });

    expect(result).toMatchObject({
      status: "failed",
      code: "source_empty",
      stage: "source",
      retryable: false,
      cleanup: "complete",
    });
    expect(commands).toHaveLength(0);
    await expectCleanScratch();
  });

  it("rejects a declared checksum mismatch before probing", async () => {
    const { runCommand, commands } = doubleRunner();

    const result = await verify({
      expectedSha256: "0".repeat(64),
      dependencies: { runCommand },
    });

    expect(result).toMatchObject({
      status: "failed",
      code: "checksum_mismatch",
      stage: "source",
      retryable: false,
      cleanup: "complete",
    });
    expect(commands).toHaveLength(0);
    await expectCleanScratch();
  });

  it("rejects an unreadable source with a redacted failure", async () => {
    const { runCommand, commands } = doubleRunner();

    const result = await verify({ source: failingSource(), dependencies: { runCommand } });

    expect(result).toMatchObject({
      status: "failed",
      code: "source_unreadable",
      stage: "source",
      retryable: true,
      cleanup: "complete",
    });
    expect(JSON.stringify(result)).not.toContain("do-not-leak");
    expect(commands).toHaveLength(0);
    await expectCleanScratch();
  });

  it("rejects a non-byte source chunk", async () => {
    const { runCommand } = doubleRunner();

    const result = await verify({ source: nonBinarySource(), dependencies: { runCommand } });

    expect(result).toMatchObject({ status: "failed", code: "source_unreadable", stage: "source" });
    await expectCleanScratch();
  });

  it("fails with scratch_unavailable when the scratch directory cannot be created", async () => {
    const { runCommand, commands } = doubleRunner();

    const result = await verify({
      dependencies: {
        runCommand,
        createScratchDirectory: async () => {
          throw new Error("private scratch root denied");
        },
      },
    });

    expect(result).toMatchObject({
      status: "failed",
      code: "scratch_unavailable",
      stage: "source",
      retryable: true,
      cleanup: "complete",
    });
    expect(JSON.stringify(result)).not.toContain("private scratch root");
    expect(commands).toHaveLength(0);
    await expectCleanScratch();
  });

  it("fails closed when scratch removal fails after verification", async () => {
    const { runCommand } = doubleRunner();

    const result = await verify({
      dependencies: {
        runCommand,
        removeScratchDirectory: async () => {
          throw new Error("scratch is busy");
        },
      },
    });

    expect(result).toMatchObject({
      status: "failed",
      code: "cleanup_failed",
      stage: "cleanup",
      retryable: true,
      cleanup: "failed",
    });
    expect(JSON.stringify(result)).not.toContain("scratch is busy");
    expect(await readdir(scratchRoot)).toHaveLength(1);
  });

  it("keeps the original normalized cause when cleanup also fails", async () => {
    const { runCommand } = doubleRunner((command) =>
      command.captureStdout ? commandResult({ exitCode: 1 }) : commandResult(),
    );

    const result = await verify({
      dependencies: {
        runCommand,
        removeScratchDirectory: async () => {
          throw new Error("scratch is busy");
        },
      },
    });

    expect(result).toMatchObject({
      status: "failed",
      code: "cleanup_failed",
      stage: "cleanup",
      cause: "probe_failed",
      retryable: true,
      cleanup: "failed",
    });
  });

  it("cancels before consuming the source when the signal is already aborted", async () => {
    const { runCommand, commands } = doubleRunner();
    const controller = new AbortController();
    controller.abort();

    const result = await verify({
      signal: controller.signal,
      dependencies: { runCommand },
    });

    expect(result).toMatchObject({
      status: "failed",
      code: "cancelled",
      stage: "lifecycle",
      retryable: false,
      cleanup: "complete",
    });
    expect(commands).toHaveLength(0);
    await expectCleanScratch();
  });

  it("cancels a stalled source without probing or leaking scratch", async () => {
    const { runCommand, commands } = doubleRunner();
    const controller = new AbortController();

    const source = (async function* () {
      yield chunkA;
      controller.abort();
      await new Promise<void>(() => {});
    })();

    const result = await verify({
      source,
      signal: controller.signal,
      dependencies: { runCommand },
    });

    expect(result).toMatchObject({
      status: "failed",
      code: "cancelled",
      stage: "source",
      retryable: false,
      cleanup: "complete",
    });
    expect(commands).toHaveLength(0);
    await expectCleanScratch();
  });

  it("times out a stalled source on a controlled clock without probing or leaking scratch", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { runCommand, commands } = doubleRunner();
    let markStalled!: () => void;
    const stalled = new Promise<void>((resolve) => {
      markStalled = resolve;
    });
    const source = (async function* () {
      yield chunkA;
      markStalled();
      await new Promise<void>(() => {});
    })();

    const pending = verify({
      source,
      timeoutMs: 5_000,
      dependencies: { runCommand },
    });
    await Promise.race([
      stalled,
      pending.then(() => {
        throw new Error("segment verification settled before the source stalled");
      }),
    ]);
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await pending;

    expect(result).toMatchObject({
      status: "failed",
      code: "timeout",
      stage: "source",
      retryable: true,
      cleanup: "complete",
    });
    expect(commands).toHaveLength(0);
    await expectCleanScratch();
  });

  const invalidInputCases: Array<{ name: string; input: Partial<ChapterSegmentInput> }> = [
    { name: "a zero byte bound", input: { maxBytes: 0 } },
    {
      name: "a byte bound above the hard cap",
      input: { maxBytes: CHAPTER_SEGMENT_MAX_BYTES + 1 },
    },
    { name: "a relative scratch root", input: { scratchRoot: "relative/scratch" } },
    { name: "a zero expected duration", input: { expectation: { ...expectation, durationMs: 0 } } },
    {
      name: "a tolerance above the cap",
      input: { expectation: { ...expectation, durationToleranceMs: 2_001 } },
    },
    { name: "a malformed checksum", input: { expectedSha256: "not-a-digest" } },
    {
      name: "an uppercase codec value",
      input: { expectation: { ...expectation, codec: "AAC" } },
    },
    { name: "a zero timeout", input: { timeoutMs: 0 } },
    { name: "a timeout above the cap", input: { timeoutMs: CHAPTER_SEGMENT_MAX_TIMEOUT_MS + 1 } },
    {
      name: "a non-iterable source",
      input: { source: null as unknown as AsyncIterable<Uint8Array> },
    },
    {
      name: "a malformed abort signal",
      input: { signal: { aborted: false } as AbortSignal },
    },
  ];

  it.each(invalidInputCases)("rejects invalid input: $name", async ({ input }) => {
    const { runCommand, commands } = doubleRunner();

    const result = await verify({ ...input, dependencies: { runCommand } });

    expect(result).toMatchObject({
      status: "failed",
      code: "invalid_input",
      stage: "input",
      retryable: false,
      cleanup: "complete",
    });
    expect(commands).toHaveLength(0);
    await expectCleanScratch();
  });
});
