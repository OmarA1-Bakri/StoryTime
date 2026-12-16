import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAiSafetyProvider } from "./SafetyProvider";

const cleanResult = '{"results":[{"flagged":false,"categories":{"violence":false}}]}';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("OpenAiSafetyProvider", () => {
  it.each([
    ["missing verdict", '{"results":[{"categories":{"violence":false}}]}'],
    ["non-boolean verdict", '{"results":[{"flagged":"false","categories":{"violence":false}}]}'],
    ["missing categories", '{"results":[{"flagged":false}]}'],
    ["empty categories", '{"results":[{"flagged":false,"categories":{}}]}'],
    ["array categories", '{"results":[{"flagged":false,"categories":[false]}]}'],
    ["non-boolean category", '{"results":[{"flagged":false,"categories":{"violence":0}}]}'],
    ["no results", '{"results":[]}'],
    [
      "multiple results",
      '{"results":[{"flagged":false,"categories":{"violence":false}},{"flagged":true,"categories":{"violence":true}}]}',
    ],
    ["null result", '{"results":[null]}'],
    ["unflagged with a hit", '{"results":[{"flagged":false,"categories":{"violence":true}}]}'],
    ["flagged without a hit", '{"results":[{"flagged":true,"categories":{"violence":false}}]}'],
    [
      "duplicate verdict",
      '{"results":[{"flagged":true,"flagged":false,"categories":{"violence":false}}]}',
    ],
    [
      "duplicate escaped category",
      '{"results":[{"flagged":false,"categories":{"violence":true,"\\u0076iolence":false}}]}',
    ],
    ["duplicate envelope key", '{"results":[],' + cleanResult.slice(1)],
    ["invalid JSON", cleanResult.slice(0, -1)],
    [
      "invalid category name",
      JSON.stringify({ results: [{ flagged: false, categories: { "": false } }] }),
    ],
    [
      "category name with a trailing newline",
      JSON.stringify({ results: [{ flagged: false, categories: { "violence\n": false } }] }),
    ],
    ["error envelope alongside a verdict", '{"error":{"code":"synthetic"},' + cleanResult.slice(1)],
    [
      "oversized category name",
      JSON.stringify({ results: [{ flagged: false, categories: { ["a".repeat(65)]: false } }] }),
    ],
    [
      "too many categories",
      JSON.stringify({
        results: [
          {
            flagged: false,
            categories: Object.fromEntries(
              Array.from({ length: 33 }, (_, i) => ["cat" + i, false]),
            ),
          },
        ],
      }),
    ],
  ])("rejects %s", async (_label, body) => {
    const safety = new OpenAiSafetyProvider("key", "model", async () => new Response(body));
    await expect(safety.moderate("text")).rejects.toThrow(
      "OpenAI moderation returned invalid output",
    );
  });

  it.each(["", " \t\n", "a".repeat(10_001), "text\uD800", "text\0"])(
    "rejects unreviewable text (case %#) before fetching",
    async (input) => {
      const fetcher = vi.fn(async () => new Response(cleanResult));
      const safety = new OpenAiSafetyProvider("key", "model", fetcher);
      await expect(safety.moderate(input)).rejects.toThrow("OpenAI moderation input is invalid");
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it("rejects an oversized serialized request before fetching", async () => {
    const fetcher = vi.fn(async () => new Response(cleanResult));
    const safety = new OpenAiSafetyProvider("key", "é".repeat(10_000), fetcher);
    await expect(safety.moderate("\x01".repeat(10_000))).rejects.toThrow(
      "OpenAI moderation input is invalid",
    );
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("sends the full text at the input limit with redirects disabled and accepts wire metadata", async () => {
    const text = "a".repeat(9_997) + "😀\n";
    const body = JSON.stringify({
      id: "synthetic",
      model: "model",
      results: [
        {
          flagged: false,
          categories: { violence: false, "self-harm/intent": false },
          category_scores: { violence: 0.01 },
          category_applied_input_types: { violence: ["text"] },
        },
      ],
    });
    const fetcher = vi.fn<typeof fetch>(async () => new Response(body));
    const safety = new OpenAiSafetyProvider("key", "model", fetcher);
    await expect(safety.moderate(text)).resolves.toEqual({ flagged: false, categories: [] });
    expect(fetcher).toHaveBeenCalledWith(
      "https://api.openai.com/v1/moderations",
      expect.objectContaining({
        redirect: "error",
        body: JSON.stringify({ model: "model", input: text }),
      }),
    );
  });

  it("rejects invalid UTF-8 even in otherwise ignorable metadata", async () => {
    const text = '{"id":"x",' + cleanResult.slice(1);
    const bytes = new TextEncoder().encode(text);
    bytes[text.indexOf("x")] = 0xff;
    const safety = new OpenAiSafetyProvider("key", "model", async () => new Response(bytes));
    await expect(safety.moderate("text")).rejects.toThrow(
      "OpenAI moderation returned invalid output",
    );
  });

  it("accepts multibyte metadata split across chunks", async () => {
    const text = '{"id":"é",' + cleanResult.slice(1);
    const bytes = new TextEncoder().encode(text);
    const boundary = text.indexOf("é") + 1;
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(bytes.subarray(0, boundary));
        stream.enqueue(bytes.subarray(boundary));
        stream.close();
      },
    });
    const safety = new OpenAiSafetyProvider("key", "model", async () => new Response(body));
    await expect(safety.moderate("text")).resolves.toEqual({ flagged: false, categories: [] });
  });

  it.each(["declared", "streamed"])(
    "rejects a %s oversized response and cancels it",
    async (kind) => {
      const cancel = vi.fn();
      const body = new ReadableStream<Uint8Array>({
        start(stream) {
          stream.enqueue(new Uint8Array(40 * 1024));
          stream.enqueue(new Uint8Array(40 * 1024));
        },
        cancel,
      });
      const headers = { "content-length": kind === "declared" ? "81920" : "1" };
      const safety = new OpenAiSafetyProvider(
        "key",
        "model",
        async () => new Response(body, { headers }),
      );
      await expect(safety.moderate("text")).rejects.toThrow(
        "OpenAI moderation returned invalid output",
      );
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it.each([302, 429])("cancels an HTTP %i response without exposing the body", async (status) => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    const safety = new OpenAiSafetyProvider(
      "key",
      "model",
      async () => new Response(body, { status }),
    );
    await expect(safety.moderate("text")).rejects.toThrow("OpenAI moderation request failed");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("normalizes transport errors", async () => {
    const safety = new OpenAiSafetyProvider("key", "model", async () => {
      throw new Error("private upstream detail");
    });
    await expect(safety.moderate("text")).rejects.toThrow(/^OpenAI moderation request failed$/);
  });

  it("honors an already-aborted caller without forwarding the reason", async () => {
    const fetcher = vi.fn(async () => new Response(cleanResult));
    const safety = new OpenAiSafetyProvider("key", "model", fetcher);
    await expect(
      safety.moderate("text", AbortSignal.abort("private caller detail")),
    ).rejects.toThrow(/^OpenAI moderation request cancelled$/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(["timeout", "cancelled"])(
    "settles on %s and discards a late response",
    async (reason) => {
      vi.useFakeTimers();
      const response = deferred<Response>();
      const disposed = deferred<void>();
      const caller = new AbortController();
      const fetcher = vi.fn<typeof fetch>(() => response.promise);
      const safety = new OpenAiSafetyProvider("key", "model", fetcher);
      const check = expect(safety.moderate("text", caller.signal)).rejects.toThrow(
        new RegExp("^OpenAI moderation request " + reason + "$"),
      );
      if (reason === "timeout") await vi.advanceTimersByTimeAsync(10_000);
      else caller.abort("private caller detail");
      await check;
      expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
      response.resolve(new Response(new ReadableStream({ cancel: () => disposed.resolve() })));
      await disposed.promise;
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["timeout", "cancelled"])("cancels an in-flight body on %s", async (reason) => {
    vi.useFakeTimers();
    const reading = deferred<void>();
    const never = deferred<void>();
    const caller = new AbortController();
    const cancel = vi.fn(() => never.promise);
    const body = new ReadableStream<Uint8Array>(
      { pull: () => reading.resolve(), cancel },
      { highWaterMark: 0 },
    );
    const safety = new OpenAiSafetyProvider("key", "model", async () => new Response(body));
    const check = expect(safety.moderate("text", caller.signal)).rejects.toThrow(
      new RegExp("^OpenAI moderation request " + reason + "$"),
    );
    await reading.promise;
    if (reason === "timeout") await vi.advanceTimersByTimeAsync(10_000);
    else caller.abort("private caller detail");
    await check;
    expect(cancel).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    never.resolve();
  });

  it("returns only matched categories", async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            results: [{ flagged: true, categories: { violence: true, harassment: false } }],
          }),
        ),
    );
    const result = await new OpenAiSafetyProvider("key", "model", fetcher as typeof fetch).moderate(
      "text",
    );
    expect(result).toEqual({ flagged: true, categories: ["violence"] });
  });
});
