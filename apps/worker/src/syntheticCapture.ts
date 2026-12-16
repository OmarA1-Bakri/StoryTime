import { lstat, open } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { CHAPTER_SEGMENT_MAX_BYTES } from "./jobs/chapterSegment";
import {
  publishSyntheticStoppedCapture,
  syntheticCaptureProducerOptions,
  syntheticStoppedCaptureSchema,
} from "./jobs/syntheticCaptureProducer";

async function readExactFile(path: string, maxBytes: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || before.size < 1n || before.size > BigInt(maxBytes)) {
    throw new Error("synthetic_capture_input_file_invalid");
  }
  const file = await open(path, "r");
  try {
    const unchanged = async () => {
      const current = await file.stat({ bigint: true });
      return (
        current.isFile() &&
        current.dev === before.dev &&
        current.ino === before.ino &&
        current.size === before.size &&
        current.ctimeNs === before.ctimeNs &&
        current.mtimeNs === before.mtimeNs
      );
    };
    if (!(await unchanged())) throw new Error("synthetic_capture_input_file_invalid");
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw new Error("synthetic_capture_input_file_invalid");
      offset += bytesRead;
    }
    if (!(await unchanged())) throw new Error("synthetic_capture_input_file_invalid");
    signal.throwIfAborted();
    return bytes;
  } finally {
    await file.close();
  }
}

// Usage: tsx src/syntheticCapture.ts <candidate-and-evidence.json> <synthetic-track>
async function main(args: string[]) {
  syntheticCaptureProducerOptions();
  const [metadataPath, bodyPath] = args;
  if (args.length !== 2 || !metadataPath || !bodyPath) {
    throw new Error("synthetic_capture_arguments_invalid");
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    const { signal } = controller;
    const metadata = await readExactFile(metadataPath, 16 * 1024, signal);
    const { candidate, evidence } = syntheticStoppedCaptureSchema.parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(metadata)),
    );
    const body = await readExactFile(
      bodyPath,
      Math.min(evidence.expectation.sizeBytes, CHAPTER_SEGMENT_MAX_BYTES),
      signal,
    );
    await publishSyntheticStoppedCapture(candidate, evidence, body, signal);
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  void main(process.argv.slice(2)).then(
    () => console.log("synthetic_capture_published"),
    () => {
      console.error("synthetic_capture_failed");
      process.exitCode = 1;
    },
  );
}
