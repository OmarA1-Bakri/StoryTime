import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { createFfmpegBenchmark } from "./ffmpegBenchmark";

const summary = "bench: utime=0.105s stime=1.023s rtime=9.500s";

function parse(...chunks: (string | Uint8Array)[]) {
  const benchmark = createFfmpegBenchmark();
  for (const chunk of chunks)
    benchmark.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return benchmark.finish();
}

describe("FFmpeg CPU benchmark stderr", () => {
  it("handles every two-chunk split and byte-by-byte CRLF input", () => {
    const output = Buffer.from(`diagnostic é\r\n${summary}\r\nbench: maxrss=123KiB\r\n`);
    for (let offset = 0; offset <= output.length; offset++) {
      expect(parse(output.subarray(0, offset), output.subarray(offset))).toBe(1_128_000);
    }
    expect(parse(...Array.from(output, (byte) => Uint8Array.of(byte)))).toBe(1_128_000);
  });

  it("accepts LF, EOF, zero CPU, and the inclusive CPU limit", () => {
    expect(parse(`${summary}\n`)).toBe(1_128_000);
    expect(parse(summary)).toBe(1_128_000);
    expect(parse("bench: utime=0.000s stime=0.000s rtime=9.500s\n")).toBe(0);
    expect(parse("bench: utime=86399.999s stime=0.001s rtime=0.001s\n")).toBe(86_400_000_000);
  });

  it.each([
    "",
    "bench: maxrss=123KiB\n",
    `diagnostic: ${summary}\n`,
    `${summary}\n${summary}\n`,
    `${summary}\nbench: utime=0.105s\n`,
    ` ${summary}\n${summary}\n`,
    `${summary} extra\n`,
    `${summary}\r\r\n`,
    `${summary.slice(0, -1)}\n`,
    "bench: utime=-0.001s stime=0.000s rtime=0.001s\n",
    "bench: utime=1.0001s stime=0.000s rtime=0.001s\n",
    "bench: utime=NaNs stime=0.000s rtime=0.001s\n",
    "bench: utime=1e3s stime=0.000s rtime=0.001s\n",
    "bench: utime=86400.000s stime=0.001s rtime=0.001s\n",
    "bench: utime=0.001s stime=0.001s rtime=86400.001s\n",
    "bench: utime=999999999999999999.000s stime=0.000s rtime=0.001s\n",
  ])("returns unknown for missing, malformed, or ambiguous input %j", (output) => {
    expect(parse(output)).toBeNull();
  });

  it("skips long unrelated diagnostics across chunks, split CRLF and EOF", () => {
    const diagnostic = "x".repeat(759);
    expect(parse(diagnostic.slice(0, 512), "x\n", summary)).toBe(1_128_000);
    const output = Buffer.from(`${diagnostic}${summary}\r\n${summary}\r\n${diagnostic}`);
    expect(parse(...Array.from(output, (byte) => Uint8Array.of(byte)))).toBe(1_128_000);
    expect(parse(diagnostic, "\r", "\n", summary, "\n", summary)).toBeNull();
  });

  it("rejects oversized benchmark candidates and ambiguous prefixes", () => {
    for (const prefix of [
      summary,
      "bench: maxrss=",
      " bench:",
      "",
      "b",
      "be",
      "ben",
      "benc",
      "bench",
    ]) {
      const line = prefix.padStart(512, " ");
      expect(parse(line, ":x\r", "\n", summary)).toBeNull();
    }
    expect(parse(summary, "\n", summary, "x".repeat(513))).toBeNull();
  });

  it("rejects excessive stderr before and after a valid summary", () => {
    const diagnostic = "x".repeat(1_048_576 - summary.length - 1);
    expect(parse(diagnostic, "\n", summary)).toBe(1_128_000);
    expect(parse(diagnostic, "x\n", summary)).toBeNull();
    const halfBudget = `${"x".repeat(511)}\n`.repeat(1_024);
    expect(parse(halfBudget, halfBudget, `${summary}\n`)).toBeNull();
    expect(parse(`${summary}\n`, halfBudget, halfBudget)).toBeNull();
  });

  it("returns a stable result after finishing", () => {
    const benchmark = createFfmpegBenchmark();
    benchmark.push(Buffer.from(summary));
    expect(benchmark.finish()).toBe(1_128_000);
    benchmark.push(Buffer.from(`\n${summary}\n`));
    expect(benchmark.finish()).toBe(1_128_000);
  });

  it.each([
    { source: "color=size=16x16:rate=1", succeeds: true },
    { source: "storytime_nonexistent_synthetic_filter", succeeds: false },
  ])("parses synthetic FFmpeg stderr for $source", ({ source, succeeds }) => {
    const env: NodeJS.ProcessEnv = { ...process.env, AV_LOG_FORCE_NOCOLOR: "1" };
    delete env.FFREPORT;
    const child = spawnSync(
      process.env.FFMPEG_PATH ?? "ffmpeg",
      [
        "-hide_banner",
        "-nostdin",
        "-nostats",
        "-benchmark",
        "-f",
        "lavfi",
        "-i",
        source,
        "-frames:v",
        "1",
        "-f",
        "null",
        "-",
      ],
      { env, timeout: 10_000, maxBuffer: 16_384, windowsHide: true },
    );
    expect(child.error).toBeUndefined();
    expect(child.status).toEqual(expect.any(Number));
    expect(child.status === 0).toBe(succeeds);
    const result = parse(...Array.from(child.stderr, (byte) => Uint8Array.of(byte)));
    if (succeeds) {
      expect(result).toEqual(expect.any(Number));
    } else {
      expect(result).toBeNull();
    }
  });
});
