const MAX_LINE_BYTES = 512;
const MAX_STDERR_BYTES = 1_048_576;
const MAX_CPU_MICROS = 86_400_000_000;

// FFmpeg 8.1.1 prints seconds rounded to milliseconds. Require the whole line.
const summary =
  /^bench: utime=([0-9]{1,5}\.[0-9]{3})s stime=([0-9]{1,5}\.[0-9]{3})s rtime=([0-9]{1,5}\.[0-9]{3})s(?![\s\S])/;
const memory = /^bench: maxrss=[0-9]+KiB(?![\s\S])/;

function toMicros(seconds: string): number {
  return Number(seconds.replace(".", "")) * 1_000;
}

/** Feed one child's stderr and read the result after a successful process close. */
export function createFfmpegBenchmark(): {
  push(chunk: Uint8Array): void;
  finish(): number | null;
} {
  const line = Buffer.alloc(MAX_LINE_BYTES);
  let totalBytes = 0;
  let length = 0;
  let skippingDiagnostic = false;
  let cpuMicros: number | null = null;
  let invalid = false;
  let finished = false;

  function readLine() {
    const end = line[length - 1] === 13 ? length - 1 : length;
    const text = line.toString("latin1", 0, end);
    length = 0;
    if (!text.trimStart().startsWith("bench:") || memory.test(text)) return;

    const match = summary.exec(text);
    if (!match || cpuMicros !== null) {
      invalid = true;
      return;
    }

    const cpu = toMicros(match[1]) + toMicros(match[2]);
    if (cpu > MAX_CPU_MICROS || toMicros(match[3]) > MAX_CPU_MICROS) {
      invalid = true;
      return;
    }
    cpuMicros = cpu;
  }

  return {
    push(chunk) {
      if (invalid || finished) return;
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_STDERR_BYTES) {
        invalid = true;
        return;
      }

      for (const byte of chunk) {
        if (skippingDiagnostic) {
          if (byte === 10) skippingDiagnostic = false;
        } else if (byte === 10) {
          readLine();
          if (invalid) return;
        } else if (length === line.length) {
          // Whitespace or a partial marker could still become a benchmark.
          const prefix = line.toString("latin1").trimStart();
          if (prefix.startsWith("bench:") || "bench:".startsWith(prefix)) {
            invalid = true;
            return;
          }
          length = 0;
          skippingDiagnostic = true;
        } else {
          line[length++] = byte;
        }
      }
    },
    finish() {
      if (!finished) {
        if (!invalid && length > 0) readLine();
        line.fill(0);
        finished = true;
      }
      return invalid ? null : cpuMicros;
    },
  };
}
