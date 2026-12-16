import { createHash } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { verifyPrivateImage, type VerifiedPrivateImage } from "../image/verifyPrivateImage";
import { OpenAiSafetyProvider } from "./SafetyProvider";

// Locally encoded 16x12 solid-color WebP.
const encoded = "UklGRhwAAABXRUJQVlA4TA8AAAAvD8ACAAcQ9Y/+ByKi/wEA";
const clean = '{"results":[{"flagged":false,"categories":{"violence":false}}]}';
const approved = { zdrApproved: true, imageReviewApproved: true };
let verified: VerifiedPrivateImage;

beforeAll(async () => {
  verified = await verifyPrivateImage({
    bytes: Buffer.from(encoded, "base64"),
    contentType: "image/webp",
    width: 16,
    height: 12,
  });
});

afterEach(() => vi.useRealTimers());

function reviewer(transport: typeof fetch, controls = approved) {
  const textTransport = vi.fn<typeof fetch>(async () => {
    throw new Error("Unexpected text transport");
  });
  return {
    safety: new OpenAiSafetyProvider("synthetic", undefined, textTransport, {
      ...controls,
      transport,
    }),
    textTransport,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe("OpenAiSafetyProvider private image review", () => {
  it.each([false, true])(
    "binds a flagged=%s verdict to the exact decoded WebP",
    async (flagged) => {
      const snapshot = {
        ...verified,
        bytes: Buffer.from(verified.bytes),
        turnId: "synthetic-turn",
      };
      const transport = vi.fn<typeof fetch>(async (_url, request) => {
        snapshot.bytes.fill(0);
        snapshot.sha256 = "a".repeat(64);
        expect(request?.body).toBe(
          JSON.stringify({
            model: "omni-moderation-latest",
            input: [{ type: "image_url", image_url: { url: `data:image/webp;base64,${encoded}` } }],
          }),
        );
        return Response.json({
          results: [{ flagged, categories: { violence: flagged, "sexual/minors": false } }],
        });
      });
      const { safety, textTransport } = reviewer(transport);
      const sha256 = createHash("sha256").update(Buffer.from(encoded, "base64")).digest("hex");
      await expect(safety.moderateImage(snapshot)).resolves.toEqual({
        sha256,
        flagged,
        categories: flagged ? ["violence"] : [],
      });
      expect(transport).toHaveBeenCalledOnce();
      expect(transport).toHaveBeenCalledWith(
        "https://api.openai.com/v1/moderations",
        expect.objectContaining({ method: "POST", redirect: "error" }),
      );
      expect(textTransport).not.toHaveBeenCalled();
    },
  );

  it.each([
    { zdrApproved: false, imageReviewApproved: true },
    { zdrApproved: true, imageReviewApproved: false },
    { zdrApproved: false, imageReviewApproved: false },
  ])("requires both explicit approvals before dispatch (%#)", async (controls) => {
    const transport = vi.fn<typeof fetch>(async () => new Response(clean));
    const { safety, textTransport } = reviewer(transport, controls);
    await expect(safety.moderateImage(verified)).rejects.toThrow("image review is unapproved");
    expect(transport).not.toHaveBeenCalled();
    expect(textTransport).not.toHaveBeenCalled();
  });

  it("keeps image dispatch disabled for existing constructors", async () => {
    const transport = vi.fn<typeof fetch>(async () => new Response(clean));
    const safety = new OpenAiSafetyProvider("synthetic", undefined, transport);
    await expect(safety.moderateImage(verified)).rejects.toThrow("image review is unapproved");
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([
    ["malformed digest", () => ({ sha256: "a".repeat(64) + "\n" })],
    ["mismatched digest", () => ({ sha256: "a".repeat(64) })],
    ["different bytes", () => ({ bytes: Buffer.alloc(verified.bytes.length) })],
    ["oversized bytes", () => ({ bytes: Buffer.alloc(4 * 1024 * 1024 + 1) })],
    ["different media type", () => ({ contentType: "image/png" as const })],
    ["invalid dimensions", () => ({ width: 0 })],
  ])("rejects %s before dispatch", async (_label, patch) => {
    const transport = vi.fn<typeof fetch>(async () => new Response(clean));
    const { safety } = reviewer(transport);
    // Simulate malformed input crossing a runtime boundary despite the TypeScript contract.
    const input = { ...verified, ...patch() } as VerifiedPrivateImage;
    await expect(safety.moderateImage(input)).rejects.toThrow("image input is invalid");
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([
    ["malformed JSON", "{"],
    ["missing verdict", '{"results":[{"categories":{"violence":false}}]}'],
    ["missing categories", '{"results":[{"flagged":false}]}'],
    ["contradictory verdict", '{"results":[{"flagged":false,"categories":{"violence":true}}]}'],
    ["contradictory hit", '{"results":[{"flagged":true,"categories":{"violence":false}}]}'],
    [
      "duplicate verdict",
      '{"results":[{"flagged":true,"flagged":false,"categories":{"violence":false}}]}',
    ],
    ["provider refusal", '{"error":{"message":"synthetic refusal"}}'],
    ["oversized response", " ".repeat(64 * 1024) + clean],
  ])("rejects %s without returning a digest-bound verdict", async (_label, body) => {
    const { safety } = reviewer(async () => new Response(body));
    await expect(safety.moderateImage(verified)).rejects.toThrow(
      /^OpenAI moderation returned invalid output$/,
    );
  });

  it.each(["HTTP redirect", "redirected success", "transport failure"])(
    "rejects %s without exposing transport details",
    async (failure) => {
      const { safety } = reviewer(async () => {
        if (failure === "transport failure") throw new Error("synthetic private detail");
        if (failure === "HTTP redirect") return new Response(null, { status: 307 });
        const response = new Response(clean);
        Object.defineProperty(response, "redirected", { value: true });
        return response;
      });
      await expect(safety.moderateImage(verified)).rejects.toThrow(
        /^OpenAI moderation request failed$/,
      );
    },
  );

  it("rejects a pre-aborted request without dispatch", async () => {
    const transport = vi.fn<typeof fetch>(async () => new Response(clean));
    const { safety } = reviewer(transport);
    await expect(
      safety.moderateImage(verified, AbortSignal.abort("synthetic private reason")),
    ).rejects.toThrow(/^OpenAI moderation request cancelled$/);
    expect(transport).not.toHaveBeenCalled();
  });

  it.each(["timeout", "cancelled"])("disposes a late verdict after %s", async (reason) => {
    vi.useFakeTimers();
    const response = deferred<Response>();
    const disposed = deferred<void>();
    const transport = vi.fn<typeof fetch>(() => response.promise);
    const { safety } = reviewer(transport);
    const caller = new AbortController();
    const check = expect(safety.moderateImage(verified, caller.signal)).rejects.toThrow(
      new RegExp(`^OpenAI moderation request ${reason}$`),
    );
    expect(transport).toHaveBeenCalledOnce();
    if (reason === "timeout") await vi.advanceTimersByTimeAsync(10_000);
    else caller.abort("synthetic private reason");
    await check;
    expect(transport.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    response.resolve(new Response(new ReadableStream({ cancel: () => disposed.resolve() })));
    await disposed.promise;
    expect(vi.getTimerCount()).toBe(0);
  });
});
