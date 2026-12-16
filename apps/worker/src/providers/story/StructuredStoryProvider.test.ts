import { describe, expect, it, vi } from "vitest";
import { SafeStoryProvider } from "./SafeStoryProvider";
import { OpenAiStructuredStoryProvider } from "./StructuredStoryProvider";

const story = {
  storyBeat: "A fox found a glowing leaf.",
  childSafeCaption: "A glowing leaf!",
  imagePrompt: "A fox with a glowing leaf",
  nextTurnPrompt: "Where should the fox go?",
  continuitySummary: "The fox has found a glowing leaf.",
  safetyDisposition: "allowed",
};
const legacyStory = {
  storyBeat: story.storyBeat,
  caption: story.childSafeCaption,
  imagePrompt: story.imagePrompt,
  nextTurnPrompt: story.nextTurnPrompt,
};
const storyText = JSON.stringify(story);
const textPart = { type: "output_text", text: storyText };
const envelope = { output_text: storyText };
const invalidOutput = /^OpenAI returned invalid structured story output$/;
const encoder = new TextEncoder();

function fixture(fetcher: typeof fetch) {
  return new OpenAiStructuredStoryProvider("test-key", "test-model", fetcher);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

describe("OpenAiStructuredStoryProvider", () => {
  it("requests non-stored structured output and parses it", async () => {
    const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body.model).toBe("test-model");
      expect(body.store).toBe(false);
      expect(body.text).toEqual({
        format: {
          type: "json_schema",
          name: "story_turn",
          strict: true,
          schema: {
            type: "object",
            additionalProperties: false,
            properties: {
              storyBeat: { type: "string", minLength: 1, maxLength: 1200 },
              childSafeCaption: { type: "string", minLength: 1, maxLength: 180 },
              imagePrompt: { type: "string", minLength: 1, maxLength: 600 },
              nextTurnPrompt: { type: "string", minLength: 1, maxLength: 180 },
              continuitySummary: { type: "string", minLength: 1, maxLength: 600 },
              safetyDisposition: { type: "string", enum: ["allowed", "replaced"] },
            },
            required: Object.keys(story),
          },
        },
      });
      return new Response(
        JSON.stringify({
          output: [
            {
              content: [
                {
                  type: "output_text",
                  text: storyText,
                },
              ],
            },
          ],
        }),
      );
    });
    const result = await new OpenAiStructuredStoryProvider(
      "test-key",
      "test-model",
      fetcher,
    ).generate({ prompt: "Mina explores" });
    expect(result).toStrictEqual(legacyStory);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it.each(["allowed", "replaced"])(
    "preserves %s as advisory candidate data",
    async (disposition) => {
      const candidate = { ...story, safetyDisposition: disposition };
      const provider = fixture(async () =>
        Response.json({ output_text: JSON.stringify(candidate) }),
      );
      await expect(provider.generateCandidate({ prompt: "hello" })).resolves.toStrictEqual(
        candidate,
      );
    },
  );

  it("rejects legacy projection of a candidate requiring replacement without retrying", async () => {
    const fetcher = vi.fn(async () =>
      Response.json({ output_text: JSON.stringify({ ...story, safetyDisposition: "replaced" }) }),
    );
    await expect(fixture(fetcher).generate({ prompt: "hello" })).rejects.toThrow(
      /^OpenAI story candidate requires replacement$/,
    );
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("accepts one completed message after a reasoning item", async () => {
    const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe("error");
      return Response.json({
        status: "completed",
        error: null,
        incomplete_details: null,
        output: [
          {
            type: "reasoning",
            summary: [],
            content: [{ type: "reasoning_text", text: "synthetic" }],
          },
          { type: "message", role: "assistant", status: "completed", content: [textPart] },
        ],
      });
    });
    await expect(fixture(fetcher).generate({ prompt: "hello" })).resolves.toStrictEqual(
      legacyStory,
    );
  });

  it.each([
    ["extra key", { ...story, internal: "synthetic upstream detail" }],
    ["missing key", { ...story, storyBeat: undefined }],
    ["legacy shape", legacyStory],
    ["legacy caption key", { ...story, childSafeCaption: undefined, caption: legacyStory.caption }],
    ["wrong type", { ...story, childSafeCaption: 1 }],
    ["blank field", { ...story, imagePrompt: " \n\t " }],
    ["arrays", [story]],
    ["long beat", { ...story, storyBeat: "x".repeat(1201) }],
    ["long caption", { ...story, childSafeCaption: "x".repeat(181) }],
    ["long image prompt", { ...story, imagePrompt: "x".repeat(601) }],
    ["long next prompt", { ...story, nextTurnPrompt: "x".repeat(181) }],
    ["missing continuity summary", { ...story, continuitySummary: undefined }],
    ["non-string continuity summary", { ...story, continuitySummary: null }],
    ["blank continuity summary", { ...story, continuitySummary: " \n\t " }],
    ["long continuity summary", { ...story, continuitySummary: "🌿".repeat(601) }],
    ["missing safety disposition", { ...story, safetyDisposition: undefined }],
    ["non-string safety disposition", { ...story, safetyDisposition: true }],
    ["unknown safety disposition", { ...story, safetyDisposition: "blocked" }],
    ["padded safety disposition", { ...story, safetyDisposition: "allowed " }],
  ])("rejects a story with %s", async (_label, output) => {
    const provider = fixture(async () => Response.json({ output_text: JSON.stringify(output) }));
    await expect(provider.generate({ prompt: "hello" })).rejects.toThrow(invalidOutput);
  });

  it.each([
    ["incomplete", { ...envelope, status: "incomplete" }],
    ["failed", { ...envelope, status: "failed" }],
    ["unknown status", { ...envelope, status: "future_state" }],
    ["error metadata", { ...envelope, error: { message: "synthetic upstream detail" } }],
    ["incomplete metadata", { ...envelope, incomplete_details: { reason: "max_output_tokens" } }],
    ["message still in progress", { output: [{ status: "in_progress", content: [textPart] }] }],
    ["wrong role", { output: [{ role: "user", content: [textPart] }] }],
    ["refusal", { output: [{ content: [{ type: "refusal", refusal: "synthetic detail" }] }] }],
    ["text then refusal", { output: [{ content: [textPart, { type: "refusal" }] }] }],
    ["refusal then text", { output: [{ content: [{ type: "refusal" }, textPart] }] }],
    ["duplicate fragments", { output: [{ content: [textPart, textPart] }] }],
    ["duplicate messages", { output: [{ content: [textPart] }, { content: [textPart] }] }],
    ["two envelope forms", { ...envelope, output: [{ content: [textPart] }] }],
    ["malformed sibling", { output: [{ content: [textPart] }, null] }],
    ["empty output", { output: [] }],
  ])("rejects the %s envelope", async (_label, payload) => {
    const provider = fixture(async () => Response.json(payload));
    await expect(provider.generate({ prompt: "hello" })).rejects.toThrow(invalidOutput);
  });

  it.each([
    ["outer JSON", "{ synthetic upstream detail"],
    ["inner JSON", JSON.stringify({ output_text: "{ synthetic upstream detail" })],
    [
      "duplicate envelope status",
      '{"status":"incomplete","status":"completed",' + JSON.stringify(envelope).slice(1),
    ],
    [
      "duplicate escaped story key",
      JSON.stringify({ output_text: '{"childSafeC\\u0061ption":"extra",' + storyText.slice(1) }),
    ],
    [
      "duplicate disposition",
      JSON.stringify({ output_text: '{"safetyDisposition":"replaced",' + storyText.slice(1) }),
    ],
    ["invalid UTF-8", new Uint8Array([0xc3, 0x28])],
  ])("rejects %s before generated content is moderated", async (_label, body) => {
    const moderate = vi.fn(async () => ({ flagged: false, categories: [] }));
    const provider = new SafeStoryProvider(
      fixture(async () => new Response(body)),
      { moderate },
    );
    await expect(provider.generate({ prompt: "hello" })).rejects.toThrow(invalidOutput);
    expect(moderate.mock.calls).toEqual([["\nhello"]]);
  });

  it("preserves valid multibyte text split inside a UTF-8 sequence at the field limit", async () => {
    const expected = {
      ...story,
      childSafeCaption: "🌿".repeat(180),
      continuitySummary: "🌿".repeat(600),
    };
    const bytes = encoder.encode(JSON.stringify({ output_text: JSON.stringify(expected) }));
    const split = bytes.indexOf(0xf0) + 1;
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.subarray(0, split));
          controller.enqueue(bytes.subarray(split));
          controller.close();
        },
      }),
    );
    await expect(
      fixture(async () => response).generateCandidate({ prompt: "hello" }),
    ).resolves.toStrictEqual(expected);
  });

  it("enforces the byte cap even if a multibyte stream advertises a shorter length", async () => {
    const bytes = encoder.encode(JSON.stringify({ ...envelope, padding: "🌿".repeat(16_384) }));
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.subarray(0, 32_768));
          controller.enqueue(bytes.subarray(32_768));
          controller.close();
        },
      }),
      { headers: { "Content-Length": "10" } },
    );
    await expect(fixture(async () => response).generate({ prompt: "hello" })).rejects.toThrow(
      invalidOutput,
    );
  });

  it("cancels a response with an oversized declared length before reading it", async () => {
    const cancel = vi.fn();
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(JSON.stringify(envelope)));
        },
        cancel,
      }),
      { headers: { "Content-Length": "65537" } },
    );
    vi.useFakeTimers();
    try {
      const settled = vi.fn();
      const check = fixture(async () => response)
        .generate({ prompt: "hello" })
        .catch(settled);
      await vi.advanceTimersByTimeAsync(0);
      expect(cancel).toHaveBeenCalledOnce();
      await check;
      expect(settled.mock.calls[0]?.[0]).toHaveProperty(
        "message",
        "OpenAI returned invalid structured story output",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("normalizes transport rejection and rejects an already-followed redirect", async () => {
    const redirected = Response.json(envelope);
    Object.defineProperty(redirected, "redirected", { value: true });
    const rejectTransport = fixture(async () => {
      throw new Error("synthetic upstream detail");
    });
    const followedRedirect = fixture(async () => redirected);
    for (const provider of [rejectTransport, followedRedirect]) {
      await expect(provider.generate({ prompt: "hello" })).rejects.toThrow(
        /^OpenAI story request failed$/,
      );
    }
  });

  it("does not dispatch a pre-aborted request", async () => {
    const fetcher = vi.fn(async () => Response.json(envelope));
    await expect(
      fixture(fetcher).generate({
        prompt: "hello",
        signal: AbortSignal.abort(new Error("synthetic private reason")),
      }),
    ).rejects.toThrow(/^OpenAI story request cancelled$/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(["timeout", "cancelled"])(
    "rejects a %s fetch and discards its late response",
    async (reason) => {
      vi.useFakeTimers();
      try {
        const controller = new AbortController();
        const late = deferred<Response>();
        const cancelledBody = deferred<void>();
        const fetcher = vi.fn((_url: RequestInfo | URL, _init?: RequestInit) => late.promise);
        const settled = vi.fn();
        const check = fixture(fetcher)
          .generate({ prompt: "hello", signal: controller.signal })
          .catch(settled);
        if (reason === "timeout") await vi.advanceTimersByTimeAsync(10_000);
        else {
          controller.abort(new Error("synthetic private reason"));
          await vi.advanceTimersByTimeAsync(0);
        }
        expect(settled).toHaveBeenCalledWith(new Error(`OpenAI story request ${reason}`));
        expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
        late.resolve(new Response(new ReadableStream({ cancel: () => cancelledBody.resolve() })));
        await cancelledBody.promise;
        await check;
        expect(fetcher).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["timeout", "cancelled"])("cancels an active body on %s", async (reason) => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const pulling = deferred<void>();
      const cancel = vi.fn();
      const response = new Response(
        new ReadableStream(
          {
            pull: () => pulling.resolve(),
            cancel,
          },
          { highWaterMark: 0 },
        ),
      );
      const settled = vi.fn();
      const check = fixture(async () => response)
        .generate({ prompt: "hello", signal: controller.signal })
        .catch(settled);
      await pulling.promise;
      if (reason === "timeout") await vi.advanceTimersByTimeAsync(10_000);
      else {
        controller.abort(new Error("synthetic private reason"));
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(settled).toHaveBeenCalledWith(new Error(`OpenAI story request ${reason}`));
      expect(cancel).toHaveBeenCalledOnce();
      await check;
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not include provider response bodies in HTTP errors", async () => {
    const fetcher = vi.fn(async () => new Response("secret upstream detail", { status: 429 }));
    await expect(
      new OpenAiStructuredStoryProvider("key", "model", fetcher).generate({
        prompt: "hello",
      }),
    ).rejects.toThrow("(429)");
  });
});
