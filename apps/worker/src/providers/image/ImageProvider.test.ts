import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FalImageProvider, MockImageProvider } from "./ImageProvider";

const endpoint = "https://fal.run/fal-ai/synthetic-fixture";
const input = { prompt: "A small blue star", sessionId: "session-fixture", turnId: "turn-fixture" };
const webp = "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";
const losslessWebp = "UklGRhwAAABXRUJQVlA4TA8AAAAvAUAAAAcQ0f/+ByKi/wEA";
const uri = `data:image/webp;base64,${webp}`;
const image = { url: uri, content_type: "image/webp", width: 1, height: 1 };
const payload = { images: [image], has_nsfw_concepts: [false] };

function transport() {
  return vi.fn<typeof fetch>().mockImplementation(async () => Response.json(payload));
}

describe("FalImageProvider private candidates", () => {
  beforeEach(() => {
    vi.stubEnv("FAL_PRIVATE_OUTPUT_VERIFIED", "true");
    vi.stubEnv("FAL_MEDIA_RETENTION_VERIFIED", "true");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it.each(["FAL_PRIVATE_OUTPUT_VERIFIED", "FAL_MEDIA_RETENTION_VERIFIED"])(
    "does not dispatch without %s",
    async (control) => {
      vi.stubEnv(control, "false");
      const fetcher = transport();
      await expect(
        new FalImageProvider("test-key", endpoint, fetcher).generate(input),
      ).rejects.toThrow(/^privacy_unverified$/);
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it("requests inline no-store output and sends only the minimized illustration request", async () => {
    const fetcher = transport();
    const result = await new FalImageProvider("test-key", endpoint, fetcher).generate(input);
    expect(result).toEqual({
      bytes: Buffer.from(webp, "base64"),
      contentType: "image/webp",
      width: 1,
      height: 1,
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [target, init] = fetcher.mock.calls[0]!;
    expect(target).toBe(endpoint);
    expect(init).toMatchObject({ method: "POST", redirect: "error", cache: "no-store" });
    expect(new Headers(init?.headers).get("X-Fal-Store-IO")).toBe("0");
    expect(JSON.parse(String(init?.body))).toEqual({
      prompt: "A small blue star. Child-safe storybook illustration; no text or logos.",
      num_images: 1,
      enable_safety_checker: true,
      output_format: "webp",
      sync_mode: true,
    });
  });

  it("derives dimensions from lossless WebP when the provider omits them", async () => {
    const bytes = Buffer.from(losslessWebp, "base64");
    const fetcher = transport().mockResolvedValueOnce(
      Response.json({
        ...payload,
        images: [{ content_type: "image/webp", url: `data:image/webp;base64,${losslessWebp}` }],
      }),
    );
    await expect(
      new FalImageProvider("test-key", endpoint, fetcher).generate(input),
    ).resolves.toEqual({ bytes, contentType: "image/webp", width: 2, height: 2 });
  });

  it.each([
    ["zero width", (bytes: Buffer) => bytes.writeUInt16LE(0, 26)],
    ["oversized width", (bytes: Buffer) => bytes.writeUInt16LE(2049, 26)],
    ["mismatched RIFF length", (bytes: Buffer) => bytes.writeUInt32LE(0, 4)],
    ["mismatched chunk length", (bytes: Buffer) => bytes.writeUInt32LE(10, 16)],
  ])(
    "rejects a WebP container with %s even without provider dimensions",
    async (_case, corrupt) => {
      const bytes = Buffer.from(webp, "base64");
      corrupt(bytes);
      const fetcher = transport().mockResolvedValueOnce(
        Response.json({
          ...payload,
          images: [
            {
              content_type: "image/webp",
              url: `data:image/webp;base64,${bytes.toString("base64")}`,
            },
          ],
        }),
      );
      await expect(
        new FalImageProvider("test-key", endpoint, fetcher).generate(input),
      ).rejects.toThrow(/^invalid_output$/);
    },
  );

  it.each([
    ["remote URL", { ...payload, images: [{ ...image, url: "https://example.invalid/private" }] }],
    ["multiple images", { ...payload, images: [image, image] }],
    ["second source", { ...payload, images: [{ ...image, data: webp }] }],
    ["missing MIME", { ...payload, images: [{ ...image, content_type: undefined }] }],
    ["wrong MIME", { ...payload, images: [{ ...image, content_type: "image/png" }] }],
    ["invalid base64", { ...payload, images: [{ ...image, url: uri + "==" }] }],
    ["invalid WebP", { ...payload, images: [{ ...image, url: "data:image/webp;base64,AAAA" }] }],
    ["invalid dimensions", { ...payload, images: [{ ...image, width: 0 }] }],
    ["inconsistent dimensions", { ...payload, images: [{ ...image, width: 2 }] }],
    ["flagged image", { ...payload, has_nsfw_concepts: [true] }],
    ["ambiguous safety result", { ...payload, has_nsfw_concepts: [false, true] }],
    ["missing safety result", { ...payload, has_nsfw_concepts: undefined }],
  ])("rejects %s without a second request", async (_case, body) => {
    const fetcher = transport().mockResolvedValueOnce(Response.json(body));
    await expect(
      new FalImageProvider("test-key", endpoint, fetcher).generate(input),
    ).rejects.toThrow(/^invalid_output$/);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("rejects oversized decoded data and cancels an oversized streamed body", async () => {
    const huge = Buffer.alloc(4 * 1024 * 1024 + 1).toString("base64");
    const fetcher = transport().mockResolvedValueOnce(
      Response.json({ ...payload, images: [{ ...image, url: `data:image/webp;base64,${huge}` }] }),
    );
    const provider = new FalImageProvider("test-key", endpoint, fetcher);
    await expect(provider.generate(input)).rejects.toThrow(/^invalid_output$/);

    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(6 * 1024 * 1024));
      },
      cancel,
    });
    fetcher.mockResolvedValueOnce(
      new Response(body, { headers: { "Content-Type": "application/json" } }),
    );
    await expect(provider.generate(input)).rejects.toThrow(/^invalid_output$/);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("rejects redirects and never sends to an endpoint outside the fal synchronous host", async () => {
    const fetcher = transport().mockResolvedValueOnce(
      Response.redirect("https://example.invalid/"),
    );
    await expect(
      new FalImageProvider("test-key", endpoint, fetcher).generate(input),
    ).rejects.toThrow(/^provider_failed$/);
    await expect(
      new FalImageProvider("test-key", "https://fal.run.example.invalid/image", fetcher).generate(
        input,
      ),
    ).rejects.toThrow(/^invalid_configuration$/);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("redacts malformed response content and transport errors", async () => {
    const fetcher = transport()
      .mockResolvedValueOnce(
        new Response("{ malformed private fixture", {
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockRejectedValueOnce(new Error("private transport fixture"));
    const provider = new FalImageProvider("test-key", endpoint, fetcher);
    await expect(provider.generate(input)).rejects.toThrow(/^invalid_output$/);
    await expect(provider.generate(input)).rejects.toThrow(/^provider_failed$/);
  });

  it("bounds a stalled dispatch and disposes a late response", async () => {
    vi.useFakeTimers();
    let deliver!: (response: Response) => void;
    const fetcher = transport().mockImplementationOnce(
      () => new Promise<Response>((resolve) => (deliver = resolve)),
    );
    const result = new FalImageProvider("test-key", endpoint, fetcher).generate(input);
    const rejection = expect(result).rejects.toThrow(/^timeout$/);
    await vi.advanceTimersByTimeAsync(8_000);
    await rejection;
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    const cancel = vi.fn();
    deliver(new Response(new ReadableStream({ cancel })));
    await vi.advanceTimersByTimeAsync(0);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("cancels a pending body read and refuses an already cancelled request", async () => {
    const controller = new AbortController();
    const cancellation = vi.fn();
    let signalRead!: () => void;
    const reading = new Promise<void>((resolve) => (signalRead = resolve));
    const body = new ReadableStream<Uint8Array>(
      { pull: signalRead, cancel: cancellation },
      { highWaterMark: 0 },
    );
    const fetcher = transport().mockResolvedValueOnce(
      new Response(body, { headers: { "Content-Type": "application/json" } }),
    );
    const provider = new FalImageProvider("test-key", endpoint, fetcher);
    const result = provider.generate(input, controller.signal);
    const rejection = expect(result).rejects.toThrow(/^cancelled$/);
    await reading;
    controller.abort(new Error("private fixture reason"));
    await rejection;
    expect(cancellation).toHaveBeenCalledTimes(1);
    await expect(provider.generate(input, controller.signal)).rejects.toThrow(/^cancelled$/);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("keeps the mock catalogue reference stable", async () => {
    await expect(new MockImageProvider().generate(input)).resolves.toEqual({
      url: "mock://illustration/session-fixture/turn-fixture",
      contentType: "image/webp",
    });
  });
});
