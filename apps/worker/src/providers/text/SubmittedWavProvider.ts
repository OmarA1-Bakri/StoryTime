import { z } from "zod";

import {
  transcriptionOutput,
  type TextProvider,
  type TextProviderInput,
  type TextProviderOutput,
} from "./TextProvider";

const ENDPOINT = "https://api.groq.com/openai/v1/audio/transcriptions";
const MODEL = "whisper-large-v3-turbo";
const WAV_HEADER_BYTES = 44;
const MAX_SAMPLE_RATE = 48_000;
const MAX_SECONDS = 60;
const MAX_WAV_BYTES = WAV_HEADER_BYTES + 2 * MAX_SAMPLE_RATE * MAX_SECONDS;
const MAX_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 120_000;

const transcription = transcriptionOutput
  .pick({ text: true, confidence: true, language: true })
  .extend({ duration: z.number().finite().min(0).max(MAX_SECONDS).optional() })
  .strip();

type Options = {
  apiKey: string;
  /** Trusted account attestation that the required STT retention control is active. */
  retentionApproved: boolean;
  transport: typeof fetch;
  timeoutMs?: number;
  model?: string;
};

type FailureCode =
  | "retention_unapproved"
  | "invalid_configuration"
  | "invalid_clip"
  | "cancelled"
  | "timeout"
  | "provider_failed"
  | "invalid_output";

class SubmittedWavError extends Error {
  constructor(readonly code: FailureCode) {
    super(code);
  }
}

/** Transcribes one upstream-authorized clip in the exact layout emitted by chapterTurnClip. */
export class SubmittedWavProvider implements TextProvider {
  private readonly apiKey: string;
  private readonly transport: typeof fetch;
  private readonly timeoutMs: number;
  private readonly model: string;

  constructor({
    apiKey,
    retentionApproved,
    transport,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    model = MODEL,
  }: Options) {
    if (retentionApproved !== true) throw new SubmittedWavError("retention_unapproved");
    if (
      typeof apiKey !== "string" ||
      !/^[\x21-\x7e]+$/.test(apiKey) ||
      typeof transport !== "function" ||
      !transcriptionOutput.shape.model.safeParse(model).success ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > MAX_TIMEOUT_MS
    ) {
      throw new SubmittedWavError("invalid_configuration");
    }
    this.apiKey = apiKey;
    this.transport = transport;
    this.timeoutMs = timeoutMs;
    this.model = model;
  }

  readonly transcribe = async (
    { wav, durationMs }: TextProviderInput,
    callerSignal: AbortSignal,
  ): Promise<TextProviderOutput> => {
    if (callerSignal.aborted) throw new SubmittedWavError("cancelled");
    if (!validSubmittedWav(wav, durationMs)) throw new SubmittedWavError("invalid_clip");

    const deadline = new AbortController();
    const signal = deadline.signal;
    const cancel = () => deadline.abort("cancelled");
    callerSignal.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(() => deadline.abort("timeout"), this.timeoutMs);
    try {
      return await new Promise<TextProviderOutput>((resolve, reject) => {
        const interrupt = () => {
          reject(new SubmittedWavError(signal.reason === "timeout" ? "timeout" : "cancelled"));
        };
        signal.addEventListener("abort", interrupt, { once: true });
        void this.send(wav, durationMs, signal)
          .then(resolve, reject)
          .finally(() => signal.removeEventListener("abort", interrupt));
      });
    } catch (error) {
      if (error instanceof SubmittedWavError) throw error;
      throw new SubmittedWavError("provider_failed");
    } finally {
      clearTimeout(timer);
      callerSignal.removeEventListener("abort", cancel);
    }
  };

  private async send(
    wav: Buffer,
    durationMs: number,
    signal: AbortSignal,
  ): Promise<TextProviderOutput> {
    const form = new FormData();
    form.append("file", new Blob([Uint8Array.from(wav)], { type: "audio/wav" }), "turn.wav");
    form.append("model", this.model);
    form.append("response_format", "verbose_json");
    form.append("temperature", "0");

    const response = await this.transport(ENDPOINT, {
      method: "POST",
      redirect: "error",
      headers: { Authorization: `Bearer ${this.apiKey}` },
      body: form,
      signal,
    });
    if (signal.aborted || response.redirected || !response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new SubmittedWavError("provider_failed");
    }
    const { text, language, confidence } = await readTranscription(response.body, signal);
    return {
      text,
      language,
      // The sample count gives the exact duration even when the upstream value is rounded.
      durationMs,
      provider: "groq",
      model: this.model,
      ...(confidence === undefined ? {} : { confidence }),
    };
  }
}

function validSubmittedWav(wav: Buffer, durationMs: number): boolean {
  if (!Buffer.isBuffer(wav) || wav.length <= WAV_HEADER_BYTES || wav.length > MAX_WAV_BYTES) {
    return false;
  }
  const dataBytes = wav.length - WAV_HEADER_BYTES;
  const sampleRate = wav.readUInt32LE(24);
  return (
    dataBytes % 2 === 0 &&
    sampleRate >= 8_000 &&
    sampleRate <= MAX_SAMPLE_RATE &&
    durationMs === ((dataBytes / 2) * 1000) / sampleRate &&
    durationMs <= MAX_SECONDS * 1000 &&
    wav.toString("latin1", 0, 4) === "RIFF" &&
    wav.readUInt32LE(4) === wav.length - 8 &&
    wav.toString("latin1", 8, 16) === "WAVEfmt " &&
    wav.readUInt32LE(16) === 16 &&
    wav.readUInt16LE(20) === 1 &&
    wav.readUInt16LE(22) === 1 &&
    wav.readUInt32LE(28) === 2 * sampleRate &&
    wav.readUInt16LE(32) === 2 &&
    wav.readUInt16LE(34) === 16 &&
    wav.toString("latin1", 36, 40) === "data" &&
    wav.readUInt32LE(40) === dataBytes
  );
}

async function readTranscription(
  body: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
): Promise<z.infer<typeof transcription>> {
  if (!body) throw new SubmittedWavError("invalid_output");
  const reader = body.getReader();
  const stopReading = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", stopReading, { once: true });
  const bytes = new Uint8Array(MAX_RESPONSE_BYTES);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > bytes.length - size) throw new SubmittedWavError("invalid_output");
      bytes.set(value, size);
      size += value.byteLength;
    }
  } finally {
    signal.removeEventListener("abort", stopReading);
    if (!signal.aborted) stopReading();
    reader.releaseLock();
  }

  const text = new TextDecoder("utf-8", { fatal: true });
  try {
    return transcription.parse(JSON.parse(text.decode(bytes.subarray(0, size))));
  } catch {
    throw new SubmittedWavError("invalid_output");
  }
}
