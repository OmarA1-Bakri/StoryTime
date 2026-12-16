import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FalImageProvider, type PrivateImageCandidate } from "./ImageProvider";
import { verifyPrivateImage } from "./verifyPrivateImage";

vi.mock("node:child_process", { spy: true });

// Locally encoded 16x12 solid-color fixtures.
const vp8 =
  "UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoQAAwAAgA0JaACdLoB+AADsAD+8Oj3/yC5YXXI1/8gP+QH/ID/+PIAAAA=";
const vp8l = "UklGRhwAAABXRUJQVlA4TA8AAAAvD8ACAAcQ9Y/+ByKi/wEA";

function candidate(encoded = vp8l): PrivateImageCandidate {
  return {
    bytes: Buffer.from(encoded, "base64"),
    contentType: "image/webp",
    width: 16,
    height: 12,
  };
}

function controlledDecoder() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => true),
  });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
  return child;
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("verifyPrivateImage", () => {
  it.each([
    ["VP8", vp8],
    ["VP8L", vp8l],
  ])("decodes real %s pixels", async (_codec, encoded) => {
    const image = candidate(encoded);
    const result = await verifyPrivateImage(image);
    expect(result).toEqual({
      ...image,
      sha256: createHash("sha256").update(image.bytes).digest("hex"),
    });
    expect(result.bytes).not.toBe(image.bytes);
  });

  it("rejects corrupt pixels accepted by the provider's framing checks", async () => {
    const image = candidate();
    image.bytes.fill(0xff, 25, image.bytes.length - 1);
    vi.stubEnv("FAL_PRIVATE_OUTPUT_VERIFIED", "true");
    vi.stubEnv("FAL_MEDIA_RETENTION_VERIFIED", "true");
    const provider = new FalImageProvider("synthetic", "https://fal.run/test", async () =>
      Response.json({
        images: [
          {
            url: `data:image/webp;base64,${image.bytes.toString("base64")}`,
            content_type: "image/webp",
          },
        ],
        has_nsfw_concepts: [false],
      }),
    );
    const accepted = await provider.generate({
      prompt: "Synthetic solid color",
      sessionId: "synthetic",
      turnId: "synthetic",
    });
    expect(accepted).toEqual(image);
    await expect(verifyPrivateImage(accepted)).rejects.toMatchObject({ code: "invalid_image" });
    expect(spawn).toHaveBeenCalledOnce();
  });

  it("preflights swapped dimensions, oversized inputs and non-simple WebP", async () => {
    const animated = candidate();
    animated.bytes.write("ANIM", 12);
    const concatenated = candidate();
    concatenated.bytes = Buffer.concat([concatenated.bytes, concatenated.bytes]);
    for (const image of [
      { ...candidate(), width: 12, height: 16 },
      { ...candidate(), width: 2049 },
      { ...candidate(), bytes: Buffer.alloc(4 * 1024 * 1024 + 1) },
      animated,
      concatenated,
    ]) {
      await expect(verifyPrivateImage(image)).rejects.toMatchObject({ code: "invalid_image" });
    }
    expect(spawn).not.toHaveBeenCalled();
  });

  it("decodes and returns the original snapshot despite caller mutation", async () => {
    const image = candidate();
    const original = Buffer.from(image.bytes);
    const verification = verifyPrivateImage(image);
    image.bytes.fill(0);
    image.width = 12;
    await expect(verification).resolves.toMatchObject({
      bytes: original,
      width: 16,
      height: 12,
      sha256: createHash("sha256").update(original).digest("hex"),
    });
  });

  it("rejects already-aborted work without spawning", async () => {
    const controller = new AbortController();
    controller.abort("private reason");
    await expect(verifyPrivateImage(candidate(), controller.signal)).rejects.toMatchObject({
      code: "cancelled",
      message: "cancelled",
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each(["cancelled", "timeout"] as const)("kills and waits for close on %s", async (code) => {
    vi.useFakeTimers();
    const child = controlledDecoder();
    const controller = new AbortController();
    const verification = verifyPrivateImage(candidate(), controller.signal);
    const settled = vi.fn();
    void verification.then(settled, settled);
    if (code === "cancelled") controller.abort();
    else await vi.advanceTimersByTimeAsync(8_000);
    expect(child.kill).toHaveBeenCalledOnce();
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    child.emit("close", null, "SIGKILL");
    await expect(verification).rejects.toMatchObject({ code, message: code });
    expect(vi.getTimerCount()).toBe(0);
  });

  const frame = `0, 0, 0, 1, 768, ${"a".repeat(64)}\n`;
  it.each([
    ["missing frame", "#dimensions 0: 16x12\n"],
    ["multiple frames", `#dimensions 0: 16x12\n${frame}${frame}`],
    ["swapped decoded dimensions", `#dimensions 0: 12x16\n${frame}`],
  ])("rejects a decoder report with %s", async (_label, report) => {
    const child = controlledDecoder();
    const verification = verifyPrivateImage(candidate());
    child.stdout.write(report);
    child.emit("close", 0);
    await expect(verification).rejects.toMatchObject({ code: "invalid_image" });
  });

  it.each(["stdout", "stderr"] as const)(
    "kills on excessive %s and redacts output",
    async (pipe) => {
      const child = controlledDecoder();
      const verification = verifyPrivateImage(candidate());
      child[pipe].write("private".repeat(600));
      expect(child.kill).toHaveBeenCalledOnce();
      child.emit("close", null, "SIGKILL");
      await expect(verification).rejects.toMatchObject({ message: "invalid_image" });
    },
  );
});
