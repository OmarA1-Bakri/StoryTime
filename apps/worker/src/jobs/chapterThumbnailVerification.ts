import { spawn } from "node:child_process";
import { observeCompositionChild } from "./compositionCompute";
import { createHash } from "node:crypto";

const WIDTH = 320;
const HEIGHT = 180;
const MAX_BYTES = 262_144;
const DECODE_TIMEOUT_MS = 5_000;
const MAX_DECODE_REPORT_BYTES = 1_024;
const SHA256 = /^[a-f0-9]{64}$/;
const EMPTY_JFIF = Buffer.from("4a46494600010200000100010000", "hex");

type HuffmanTable = Map<number, number>;
type Component = { id: number; horizontal: number; vertical: number; quantization: number };
type ScanComponent = { blocks: number; dc: HuffmanTable; ac: HuffmanTable };

function readHuffmanTables(segment: Buffer, tables: Map<number, HuffmanTable>): boolean {
  for (let offset = 0; offset < segment.length;) {
    if (offset + 17 > segment.length) return false;
    const selector = segment[offset++];
    if (selector > 0x13 || (selector & 0x0f) > 3) return false;
    const counts = segment.subarray(offset, offset + 16);
    offset += 16;
    const table: HuffmanTable = new Map();
    let code = 0;
    for (const [index, count] of counts.entries()) {
      const prefix = 1 << (index + 1);
      // JPEG reserves the all-ones code for padding.
      if (code + count >= prefix || offset + count > segment.length) return false;
      for (let symbol = 0; symbol < count; symbol++) {
        table.set(prefix + code, segment[offset++]);
        code++;
      }
      code *= 2;
    }
    if (table.size === 0 || table.size > 256) return false;
    tables.set(selector, table);
  }
  return segment.length > 0;
}

function hasExactScan(
  bytes: Buffer,
  start: number,
  scan: readonly ScanComponent[],
  blockGroups: number,
): boolean {
  let offset = start;
  let octet = 0;
  let remainingBits = 0;

  function readBit(): number {
    if (remainingBits === 0) {
      if (offset >= bytes.length - 2) throw new Error("incomplete JPEG scan");
      octet = bytes[offset++];
      if (octet === 0xff && bytes[offset++] !== 0x00) throw new Error("invalid JPEG byte stuffing");
      remainingBits = 8;
    }
    remainingBits--;
    return (octet >> remainingBits) & 1;
  }

  function readSymbol(table: HuffmanTable): number {
    let code = 1;
    for (let length = 1; length <= 16; length++) {
      code = (code << 1) | readBit();
      const symbol = table.get(code);
      if (symbol !== undefined) return symbol;
    }
    throw new Error("invalid JPEG Huffman code");
  }

  function skipBits(count: number) {
    for (let bit = 0; bit < count; bit++) readBit();
  }

  function readBlock(dc: HuffmanTable, ac: HuffmanTable): boolean {
    const dcSize = readSymbol(dc);
    if (dcSize > 11) return false;
    skipBits(dcSize);
    for (let coefficient = 1; coefficient < 64;) {
      const symbol = readSymbol(ac);
      if (symbol === 0) return true;
      const zeros = symbol >> 4;
      const size = symbol & 0x0f;
      if (symbol === 0xf0) {
        coefficient += 16;
        if (coefficient > 64) return false;
        continue;
      }
      coefficient += zeros;
      if (size === 0 || size > 10 || coefficient >= 64) return false;
      skipBits(size);
      coefficient++;
    }
    return true;
  }

  // FFmpeg can decode an image while skipping bytes between the last block and EOI.
  for (let group = 0; group < blockGroups; group++) {
    for (const { blocks, dc, ac } of scan) {
      for (let block = 0; block < blocks; block++) {
        if (!readBlock(dc, ac)) return false;
      }
    }
  }

  const padding = (1 << remainingBits) - 1;
  return (
    (octet & padding) === padding &&
    offset + 2 === bytes.length &&
    bytes[offset] === 0xff &&
    bytes[offset + 1] === 0xd9
  );
}

function verifyScan(
  bytes: Buffer,
  start: number,
  end: number,
  components: readonly Component[],
  tables: ReadonlyMap<number, HuffmanTable>,
): boolean {
  const scan: ScanComponent[] = [];
  for (const [index, component] of components.entries()) {
    const offset = start + 1 + 2 * index;
    const selectors = bytes[offset + 1];
    const dc = tables.get(selectors >> 4);
    const ac = tables.get(0x10 | (selectors & 0x0f));
    if (bytes[offset] !== component.id || !dc || !ac) return false;
    scan.push({ blocks: component.horizontal * component.vertical, dc, ac });
  }

  const width = 8 * Math.max(...components.map(({ horizontal }) => horizontal));
  const height = 8 * Math.max(...components.map(({ vertical }) => vertical));
  const blockGroups = Math.ceil(WIDTH / width) * Math.ceil(HEIGHT / height);
  return hasExactScan(bytes, end, scan, blockGroups);
}

function hasThumbnailStructure(bytes: Buffer): boolean {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  const components: Component[] = [];
  const quantizationTables = new Set<number>();
  const huffmanTables = new Map<number, HuffmanTable>();
  for (let offset = 2; offset + 4 <= bytes.length;) {
    if (bytes[offset] !== 0xff) return false;
    const marker = bytes[offset + 1];
    const length = bytes.readUInt16BE(offset + 2);
    const start = offset + 4;
    const end = start + length - 2;
    if (length < 2 || end > bytes.length) return false;

    switch (marker) {
      case 0xe0: // Only the fixed square-pixel JFIF header, with no embedded thumbnail.
        if (offset !== 2 || !bytes.subarray(start, end).equals(EMPTY_JFIF)) return false;
        break;
      case 0xc0: {
        // One baseline frame, 8-bit precision and three components.
        if (
          components.length > 0 ||
          length !== 17 ||
          bytes[start] !== 8 ||
          bytes.readUInt16BE(start + 1) !== HEIGHT ||
          bytes.readUInt16BE(start + 3) !== WIDTH ||
          bytes[start + 5] !== 3
        )
          return false;
        let totalBlocks = 0;
        for (let index = start + 6; index < end; index += 3) {
          const id = bytes[index];
          const horizontal = bytes[index + 1] >> 4;
          const vertical = bytes[index + 1] & 0x0f;
          if (
            horizontal < 1 ||
            horizontal > 4 ||
            vertical < 1 ||
            vertical > 4 ||
            components.some((component) => component.id === id)
          )
            return false;
          totalBlocks += horizontal * vertical;
          components.push({ id, horizontal, vertical, quantization: bytes[index + 2] });
        }
        if (totalBlocks > 10) return false;
        break;
      }
      case 0xc4: // Huffman tables.
        if (!readHuffmanTables(bytes.subarray(start, end), huffmanTables)) return false;
        break;
      case 0xdb: // Quantization tables.
        if (length === 2 || (length - 2) % 65 !== 0) return false;
        for (let index = start; index < end; index += 65) {
          if (bytes[index] > 3 || bytes.subarray(index + 1, index + 65).includes(0)) return false;
          quantizationTables.add(bytes[index]);
        }
        break;
      case 0xda: // One interleaved baseline scan covering all three components.
        return (
          components.length === 3 &&
          components.every(({ quantization }) => quantizationTables.has(quantization)) &&
          length === 12 &&
          bytes[start] === 3 &&
          bytes[end - 3] === 0 &&
          bytes[end - 2] === 63 &&
          bytes[end - 1] === 0 &&
          verifyScan(bytes, start, end, components, huffmanTables)
        );
      default: // Includes comments, EXIF, XMP, ICC, and secondary images.
        return false;
    }
    offset = end;
  }
  return false;
}

function reportsOneThumbnail(report: string): boolean {
  const lines = report.trimEnd().split(/\r?\n/);
  const dimensions = lines.filter((line) => line.startsWith("#dimensions"));
  const frames = lines.filter((line) => !line.startsWith("#"));
  return (
    dimensions.length === 1 &&
    dimensions[0] === `#dimensions 0: ${WIDTH}x${HEIGHT}` &&
    frames.length === 1 &&
    /^0,\s*0,\s*0,\s*1,\s*[1-9]\d*,\s*0x[a-f0-9]{8}$/.test(frames[0])
  );
}

function decodeThumbnail(bytes: Buffer, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const env = { ...process.env };
    delete env.FFREPORT;
    const start = () =>
      spawn(
        process.env.FFMPEG_PATH ?? "ffmpeg",
        [
          "-hide_banner",
          "-nostdin",
          "-v",
          "warning",
          "-xerror",
          "-threads",
          "1",
          "-err_detect",
          "explode",
          "-protocol_whitelist",
          "pipe",
          "-f",
          "image2pipe",
          "-c:v",
          "mjpeg",
          "-i",
          "pipe:0",
          "-map",
          "0:v:0",
          "-fps_mode",
          "passthrough",
          "-c:v",
          "wrapped_avframe",
          "-f",
          "framecrc",
          "pipe:1",
        ],
        { env, shell: false, windowsHide: true, stdio: "pipe" },
      );
    let child: ReturnType<typeof start>;
    try {
      child = start();
    } catch {
      observeCompositionChild("thumbnailVerify", null);
      resolve(false);
      return;
    }
    let failed = false;
    let report = "";
    const stop = () => {
      if (failed) return;
      failed = true;
      child.kill("SIGKILL");
    };
    const deadline = setTimeout(stop, DECODE_TIMEOUT_MS);
    signal.addEventListener("abort", stop, { once: true });
    child.on("error", stop);
    child.stdin.on("error", stop);
    child.stdout.on("error", stop);
    child.stderr.on("error", stop);
    // Any decoder diagnostic fails verification. Discard it without logging or buffering.
    child.stderr.on("data", stop);
    child.stdout.on("data", (chunk: Buffer) => {
      if (failed) return;
      if (report.length + chunk.length > MAX_DECODE_REPORT_BYTES) {
        stop();
        return;
      }
      report += chunk.toString("latin1");
    });
    child.once("close", (code) => {
      clearTimeout(deadline);
      signal.removeEventListener("abort", stop);
      // Benchmark output would violate the decoder's stderr check.
      observeCompositionChild("thumbnailVerify", null);
      resolve(!failed && !signal.aborted && code === 0 && reportsOneThumbnail(report));
    });
    if (signal.aborted) stop();
    else child.stdin.end(bytes);
  });
}

/** Verify reopened thumbnail bytes against the immutable receipt. */
export async function verifyChapterThumbnail(
  bytes: Buffer,
  expected: { sha256: string; sizeBytes: number },
  signal: AbortSignal,
): Promise<boolean> {
  if (
    signal.aborted ||
    !Buffer.isBuffer(bytes) ||
    bytes.length === 0 ||
    bytes.length > MAX_BYTES ||
    bytes.length !== expected.sizeBytes ||
    !SHA256.test(expected.sha256)
  )
    return false;

  // Use the same owned bytes for the digest, structure check, and asynchronous decoder input.
  const snapshot = Buffer.from(bytes);
  try {
    if (
      createHash("sha256").update(snapshot).digest("hex") !== expected.sha256 ||
      !hasThumbnailStructure(snapshot)
    )
      return false;
    return await decodeThumbnail(snapshot, signal);
  } catch {
    return false;
  }
}
