import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { renderChapterThumbnail } from "./chapterThumbnail";
import { verifyChapterThumbnail } from "./chapterThumbnailVerification";

const scenes = [
  { format: "image/png", codec: "png", size: "384x240" },
  { format: "image/jpeg", codec: "mjpeg", size: "384x240" },
  { format: "image/webp", codec: "libwebp", size: "240x384" },
] as const;

const comment = Buffer.from("synthetic scene metadata");

function sceneFixture({ format, codec, size }: (typeof scenes)[number]) {
  const env = { ...process.env };
  delete env.FFREPORT;
  const image = execFileSync(
    process.env.FFMPEG_PATH ?? "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostdin",
      "-f",
      "lavfi",
      "-i",
      `testsrc2=size=${size}:rate=1`,
      "-frames:v",
      "1",
      "-c:v",
      codec,
      "-threads",
      "1",
      "-f",
      "image2pipe",
      "pipe:1",
    ],
    { env, timeout: 10_000, maxBuffer: 262_144, windowsHide: true },
  );
  const bytes =
    format === "image/jpeg"
      ? Buffer.concat([
          image.subarray(0, 2),
          Buffer.from([0xff, 0xfe, 0, comment.length + 2]),
          comment,
          image.subarray(2),
        ])
      : image;
  return { bytes, format };
}

function receipt(bytes: Buffer) {
  return { sha256: createHash("sha256").update(bytes).digest("hex"), sizeBytes: bytes.length };
}

describe("chapter thumbnail renderer and verifier with local FFmpeg", () => {
  it.each(scenes)(
    "verifies repeatable 320x180 JPEG bytes from a $size $format scene",
    async (scene) => {
      const source = sceneFixture(scene);
      const { signal } = new AbortController();
      const first = await renderChapterThumbnail(source, signal);
      const second = await renderChapterThumbnail(source, signal);
      const expected = receipt(first);

      expect(expected.sizeBytes).toBeGreaterThan(0);
      expect(expected.sizeBytes).toBeLessThanOrEqual(262_144);
      expect(receipt(second)).toEqual(expected);
      await expect(verifyChapterThumbnail(second, expected, signal)).resolves.toBe(true);
    },
    30_000,
  );

  it("verifies the repeatable 320x180 fallback when the scene is absent", async () => {
    const { signal } = new AbortController();
    const first = await renderChapterThumbnail(null, signal);
    const second = await renderChapterThumbnail(null, signal);
    const expected = receipt(first);

    expect(receipt(second)).toEqual(expected);
    await expect(verifyChapterThumbnail(second, expected, signal)).resolves.toBe(true);
  }, 30_000);

  it("rejects swapped receipts and corrupt rendered bytes", async () => {
    const { signal } = new AbortController();
    const fromScene = await renderChapterThumbnail(sceneFixture(scenes[0]), signal);
    const fallback = await renderChapterThumbnail(null, signal);
    const sceneReceipt = receipt(fromScene);
    const fallbackReceipt = receipt(fallback);
    expect(sceneReceipt.sha256).not.toBe(fallbackReceipt.sha256);

    await expect(verifyChapterThumbnail(fromScene, fallbackReceipt, signal)).resolves.toBe(false);
    await expect(
      verifyChapterThumbnail(
        fromScene,
        { ...sceneReceipt, sha256: fallbackReceipt.sha256 },
        signal,
      ),
    ).resolves.toBe(false);

    // Retain the end marker and give the verifier a fresh receipt for the truncated scan.
    const corrupt = Buffer.concat([fromScene.subarray(0, -10), fromScene.subarray(-2)]);
    await expect(verifyChapterThumbnail(corrupt, receipt(corrupt), signal)).resolves.toBe(false);
  }, 30_000);
});
