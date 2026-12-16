import { afterEach, describe, expect, it, vi } from "vitest";

import { SubmittedWavProvider } from "./SubmittedWavProvider";

const endpoint = "https://api.groq.com/openai/v1/audio/transcriptions";
const result = { text: "A paper star.", confidence: 0.73, language: "english" };

function clip(sampleRate = 44_100, sampleCount = 4_409) {
  const wav = Buffer.alloc(44 + 2 * sampleCount, 0xab);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(2 * sampleRate, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  return { wav, durationMs: (sampleCount * 1000) / sampleRate };
}

function setup(implementation: typeof fetch = async () => Response.json(result), model?: string) {
  const transport = vi.fn(implementation);
  const provider = new SubmittedWavProvider({
    apiKey: "fixture-key",
    retentionApproved: true,
    transport,
    timeoutMs: 500,
    model,
  });
  return { provider, transport, signal: new AbortController().signal };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(() => vi.useRealTimers());

describe("SubmittedWavProvider", () => {
  it("sends one redirect-free multipart POST of exactly the submitted bytes", async () => {
    const { provider, transport, signal } = setup();
    const submitted = clip();
    const padded = Buffer.concat([Buffer.alloc(4), submitted.wav, Buffer.alloc(4)]);
    await expect(
      provider.transcribe({ ...submitted, wav: padded.subarray(4, -4) }, signal),
    ).resolves.toEqual({
      ...result,
      durationMs: submitted.durationMs,
      provider: "groq",
      model: "whisper-large-v3-turbo",
    });
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0]!;
    expect(url).toBe(endpoint);
    expect(init).toMatchObject({
      method: "POST",
      redirect: "error",
      headers: { Authorization: "Bearer fixture-key" },
      signal: expect.any(AbortSignal),
    });
    expect(init?.body).toBeInstanceOf(FormData);
    const form = init?.body as FormData;
    expect([...form.keys()].sort()).toEqual(["file", "model", "response_format", "temperature"]);
    expect(form.get("model")).toBe("whisper-large-v3-turbo");
    expect(form.get("response_format")).toBe("verbose_json");
    expect(form.get("temperature")).toBe("0");
    const file = form.get("file") as File;
    expect(file.name).toBe("turn.wav");
    expect(file.type).toBe("audio/wav");
    expect(Buffer.from(await file.arrayBuffer())).toEqual(submitted.wav);
  });

  it.each([undefined, false, "true"])("requires explicit retention approval (%s)", (approval) => {
    const transport = vi.fn<typeof fetch>();
    expect(
      () =>
        new SubmittedWavProvider({
          apiKey: "fixture-key",
          retentionApproved: approval as boolean,
          transport,
        }),
    ).toThrow(/^retention_unapproved$/);
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([
    ["RIFF tag", 0],
    ["RIFF size", 4],
    ["WAVE tag", 8],
    ["format tag", 12],
    ["format size", 16],
    ["PCM code", 20],
    ["channel count", 22],
    ["sample rate", 24],
    ["byte rate", 28],
    ["block align", 32],
    ["sample depth", 34],
    ["data tag", 36],
    ["data size", 40],
  ])("rejects a malformed %s before transport", async (_field, offset) => {
    const { provider, transport, signal } = setup();
    const submitted = clip();
    submitted.wav[offset] = submitted.wav[offset]! ^ 0x80;
    await expect(provider.transcribe(submitted, signal)).rejects.toThrow(/^invalid_clip$/);
    expect(transport).not.toHaveBeenCalled();
  });

  const invalidClips = [
    ["empty payload", () => clip(8_000, 0)],
    ["low sample rate", () => clip(7_999, 8)],
    ["high sample rate", () => clip(48_001, 48)],
    ["duration over 60 seconds", () => clip(8_000, 480_001)],
    ["length over maximum", () => clip(48_000, 2_880_001)],
    ["rounded duration", () => ({ ...clip(), durationMs: Math.round(clip().durationMs) })],
    ["non-finite duration", () => ({ ...clip(), durationMs: NaN })],
    ["truncated header", () => ({ ...clip(), wav: clip().wav.subarray(0, 43) })],
    ["truncated payload", () => ({ ...clip(), wav: clip().wav.subarray(0, -2) })],
    ["partial sample", () => ({ ...clip(), wav: clip().wav.subarray(0, -1) })],
    ["trailing bytes", () => ({ ...clip(), wav: Buffer.concat([clip().wav, Buffer.alloc(2)]) })],
  ] satisfies [string, () => ReturnType<typeof clip>][];

  it.each(invalidClips)("rejects %s before transport", async (_name, submitted) => {
    const { provider, transport, signal } = setup();
    await expect(provider.transcribe(submitted(), signal)).rejects.toThrow(/^invalid_clip$/);
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([
    [8_000, 1],
    [48_000, 2_880_000],
  ])("accepts boundary clips (%d Hz, %d samples)", async (rate, samples) => {
    const { provider, transport, signal } = setup();
    const submitted = clip(rate, samples);
    await expect(provider.transcribe(submitted, signal)).resolves.toMatchObject({
      ...result,
      durationMs: submitted.durationMs,
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([{ confidence: null }, { confidence: "0.9" }, { confidence: -1 }, { confidence: 1.1 }])(
    "rejects malformed supplied confidence (%j)",
    async (evidence) => {
      const { provider, signal } = setup(
        vi.fn(async () => Response.json({ ...result, ...evidence })),
      );
      await expect(provider.transcribe(clip(), signal)).rejects.toThrow(/^invalid_output$/);
    },
  );

  it("preserves absent confidence, the exact clip duration, and the configured model", async () => {
    const { provider, signal, transport } = setup(
      async () =>
        Response.json({ text: "Draft", language: "english", duration: 0.1, model: "ignored" }),
      "whisper-large-v3",
    );
    const submitted = clip();
    const output = await provider.transcribe(submitted, signal);
    expect(output).toEqual({
      text: "Draft",
      language: "english",
      durationMs: submitted.durationMs,
      provider: "groq",
      model: "whisper-large-v3",
    });
    expect(output).not.toHaveProperty("confidence");
    expect((transport.mock.calls[0]?.[1]?.body as FormData).get("model")).toBe(output.model);
  });

  it.each([
    { language: undefined },
    { language: " " },
    { language: ["english"] },
    { language: "english\nprivate details" },
    { duration: "0.1" },
    { duration: -1 },
    { duration: 61 },
  ])("rejects malformed transcription metadata (%j)", async (metadata) => {
    const { provider, signal } = setup(async () => Response.json({ ...result, ...metadata }));
    await expect(provider.transcribe(clip(), signal)).rejects.toThrow(/^invalid_output$/);
  });

  it.each([" ", "a".repeat(2501), [], null])("rejects invalid transcript text", async (value) => {
    const { provider, signal } = setup(
      vi.fn(async () => Response.json({ ...result, text: value })),
    );
    await expect(provider.transcribe(clip(), signal)).rejects.toThrow(/^invalid_output$/);
  });

  it("projects validated output and preserves zero confidence", async () => {
    const response = {
      ...result,
      text: "  Draft  ",
      confidence: 0,
      ignored: "extra provider content",
    };
    const { provider, signal } = setup(vi.fn(async () => Response.json(response)));
    const submitted = clip();
    await expect(provider.transcribe(submitted, signal)).resolves.toEqual({
      text: "Draft",
      confidence: 0,
      language: result.language,
      durationMs: submitted.durationMs,
      provider: "groq",
      model: "whisper-large-v3-turbo",
    });
  });

  it.each(["not JSON", "null", "[]"])("normalizes malformed response %s", async (body) => {
    const { provider, signal } = setup(vi.fn(async () => new Response(body)));
    await expect(provider.transcribe(clip(), signal)).rejects.toThrow(/^invalid_output$/);
  });

  it("bounds actual streamed response bytes and cancels the producer", async () => {
    const cancel = vi.fn();
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(64 * 1024));
          controller.enqueue(new Uint8Array(1));
        },
        cancel,
      }),
    );
    const { provider, signal } = setup(vi.fn(async () => response));
    await expect(provider.transcribe(clip(), signal)).rejects.toThrow(/^invalid_output$/);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each([302, 429, 503])("normalizes HTTP %d and never retries", async (status) => {
    const { provider, transport, signal } = setup(
      vi.fn(async () => new Response("private provider message", { status })),
    );
    await expect(provider.transcribe(clip(), signal)).rejects.toThrow(/^provider_failed$/);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("redacts transport errors", async () => {
    const { provider, signal } = setup(
      vi.fn(async () => {
        throw new Error("private URL and key");
      }),
    );
    const error: unknown = await provider
      .transcribe(clip(), signal)
      .catch((failure: unknown) => failure);
    expect(error).toMatchObject({ message: "provider_failed", code: "provider_failed" });
    expect(error).not.toHaveProperty("cause");
  });

  it("rejects a prior abort without calling transport", async () => {
    const { provider, transport } = setup();
    await expect(
      provider.transcribe(clip(), AbortSignal.abort(new Error("private reason"))),
    ).rejects.toThrow(/^cancelled$/);
    expect(transport).not.toHaveBeenCalled();
  });

  it.each(["timeout", "cancelled"])(
    "settles a stalled upload on %s and closes a late response",
    async (code) => {
      vi.useFakeTimers();
      const entered = deferred<AbortSignal>();
      const pending = deferred<Response>();
      const closed = deferred<void>();
      const { provider, transport } = setup(
        vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
          entered.resolve(init!.signal!);
          return pending.promise;
        }),
      );
      const controller = new AbortController();
      const check = expect(provider.transcribe(clip(), controller.signal)).rejects.toThrow(
        new RegExp(`^${code}$`),
      );
      const transportSignal = await entered.promise;
      if (code === "timeout") await vi.advanceTimersByTimeAsync(500);
      else controller.abort(new Error("private reason"));
      await check;
      expect(transportSignal.aborted).toBe(true);
      pending.resolve(new Response(new ReadableStream({ cancel: () => closed.resolve() })));
      await closed.promise;
      expect(transport).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("includes stalled response reads in the deadline", async () => {
    vi.useFakeTimers();
    const reading = deferred<void>();
    const cancel = vi.fn();
    const { provider, signal } = setup(
      vi.fn(
        async () =>
          new Response(
            new ReadableStream({ pull: () => reading.resolve(), cancel }, { highWaterMark: 0 }),
          ),
      ),
    );
    const check = expect(provider.transcribe(clip(), signal)).rejects.toThrow(/^timeout$/);
    await reading.promise;
    await vi.advanceTimersByTimeAsync(500);
    await check;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
