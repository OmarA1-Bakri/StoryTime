import { z } from "zod";

export type TextProviderInput = {
  wav: Buffer;
  durationMs: number;
};

export const transcriptionOutput = z
  .object({
    text: z.string().trim().min(1).max(2500),
    confidence: z.number().finite().min(0).max(1).optional(),
    language: z
      .string()
      .trim()
      .max(40)
      .regex(/^[a-z]+(?:[ -][a-z0-9]+)*$/i),
    durationMs: z.number().finite().positive().max(60_000),
    provider: z.enum(["fixture", "groq"]),
    model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/),
  })
  .strict();

export type TextProviderOutput = z.infer<typeof transcriptionOutput>;

export interface TextProvider {
  transcribe(input: TextProviderInput, signal: AbortSignal): Promise<TextProviderOutput>;
}

export class MockTextProvider implements TextProvider {
  async transcribe({ wav, durationMs }: TextProviderInput, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!Buffer.isBuffer(wav) || wav.length <= 44) throw new Error("invalid_clip");
    return transcriptionOutput.parse({
      text: "A paper star twinkles beside the path.",
      confidence: 1,
      language: "en",
      durationMs,
      provider: "fixture",
      model: "submitted-wav-v1",
    });
  }
}
