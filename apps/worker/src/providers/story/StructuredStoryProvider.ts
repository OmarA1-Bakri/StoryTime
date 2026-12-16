export type StructuredStoryInput = {
  prompt: string;
  context?: string;
  signal?: AbortSignal;
};

export type StructuredStoryOutput = {
  storyBeat: string;
  caption: string;
  imagePrompt: string;
  nextTurnPrompt: string;
};

/** Schema-validated provider data that still requires safety review. */
export type StructuredStoryCandidate = {
  storyBeat: string;
  childSafeCaption: string;
  imagePrompt: string;
  nextTurnPrompt: string;
  continuitySummary: string;
  safetyDisposition: "allowed" | "replaced";
};

export interface StructuredStoryProvider {
  generate(input: StructuredStoryInput): Promise<StructuredStoryOutput>;
}

export class MockStructuredStoryProvider implements StructuredStoryProvider {
  async generate(input: StructuredStoryInput): Promise<StructuredStoryOutput> {
    return {
      storyBeat: `${input.prompt} The adventure continues with one clear choice for the next storyteller.`,
      caption: "The adventure continues.",
      imagePrompt: "warm storybook family adventure scene",
      nextTurnPrompt: "What happens next?",
    };
  }
}

const storyTextFields = {
  storyBeat: { type: "string", minLength: 1, maxLength: 1200 },
  childSafeCaption: { type: "string", minLength: 1, maxLength: 180 },
  imagePrompt: { type: "string", minLength: 1, maxLength: 600 },
  nextTurnPrompt: { type: "string", minLength: 1, maxLength: 180 },
  continuitySummary: { type: "string", minLength: 1, maxLength: 600 },
} as const;
const safetyDispositions = ["allowed", "replaced"] as const;

const storySchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    ...storyTextFields,
    safetyDisposition: { type: "string", enum: safetyDispositions },
  },
  required: [...Object.keys(storyTextFields), "safetyDisposition"],
} as const;

const MAX_RESPONSE_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;

function invalidOutput(): Error {
  return new Error("OpenAI returned invalid structured story output");
}

export class OpenAiStructuredStoryProvider implements StructuredStoryProvider {
  constructor(
    private readonly apiKey: string,
    private readonly model = "gpt-5-mini",
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async generate(input: StructuredStoryInput): Promise<StructuredStoryOutput> {
    const candidate = await this.generateCandidate(input);
    if (candidate.safetyDisposition === "replaced") {
      throw new Error("OpenAI story candidate requires replacement");
    }

    return {
      storyBeat: candidate.storyBeat,
      caption: candidate.childSafeCaption,
      imagePrompt: candidate.imagePrompt,
      nextTurnPrompt: candidate.nextTurnPrompt,
    };
  }

  async generateCandidate(input: StructuredStoryInput): Promise<StructuredStoryCandidate> {
    const caller = input.signal;
    if (caller?.aborted) throw new Error("OpenAI story request cancelled");

    const controller = new AbortController();
    const { signal } = controller;
    const cancel = () => controller.abort(new Error("OpenAI story request cancelled"));
    caller?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(
      () => controller.abort(new Error("OpenAI story request timeout")),
      REQUEST_TIMEOUT_MS,
    );
    let interrupt: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      interrupt = () => reject(signal.reason);
      signal.addEventListener("abort", interrupt, { once: true });
    });
    try {
      return await Promise.race([aborted, this.requestStory(input, signal)]);
    } finally {
      clearTimeout(timer);
      caller?.removeEventListener("abort", cancel);
      if (interrupt) signal.removeEventListener("abort", interrupt);
    }
  }

  private async requestStory(
    input: StructuredStoryInput,
    signal: AbortSignal,
  ): Promise<StructuredStoryCandidate> {
    const request: RequestInit = {
      method: "POST",
      redirect: "error",
      signal,
      headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: this.model,
        store: false,
        instructions:
          "You write one short, warm, age-appropriate story beat for a shared family story. " +
          "Avoid fear, violence, romance, personal data, commercial persuasion, and unsafe instructions. " +
          "Preserve the supplied characters and context. End with one simple invitation for the next storyteller. " +
          "Summarize only story continuity and omit personal details. " +
          "Use the replaced disposition if you substituted a safe beat because of unsafe input.",
        input: `STORY CONTEXT:\n${(input.context ?? "None").slice(0, 5000)}\n\nNEW TURN:\n${input.prompt.slice(0, 2500)}`,
        text: {
          format: { type: "json_schema", name: "story_turn", strict: true, schema: storySchema },
        },
      }),
    };

    let response: Response;
    try {
      response = await this.fetcher("https://api.openai.com/v1/responses", request);
    } catch {
      signal.throwIfAborted();
      throw new Error("OpenAI story request failed");
    }
    if (signal.aborted || response.redirected || !response.ok) {
      void response.body?.cancel().catch(() => undefined);
      signal.throwIfAborted();
      if (
        response.redirected ||
        response.status === 0 ||
        (response.status >= 300 && response.status < 400)
      ) {
        throw new Error("OpenAI story request failed");
      }
      throw new Error(`OpenAI story generation failed (${response.status})`);
    }
    if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) {
      void response.body?.cancel().catch(() => undefined);
      throw invalidOutput();
    }
    try {
      const body = await readBody(response.body, signal);
      signal.throwIfAborted();
      return parseStoryOutput(extractResponseText(parseUniqueJson(body)));
    } catch {
      signal.throwIfAborted();
      throw invalidOutput();
    }
  }
}

async function readBody(body: Response["body"], signal: AbortSignal): Promise<string> {
  if (!body) throw invalidOutput();
  const reader = body.getReader();
  const cancel = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw invalidOutput();
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!signal.aborted) cancel();
    reader.releaseLock();
  }
}

function extractResponseText(payload: unknown): string {
  if (
    !isRecord(payload) ||
    (payload.status !== undefined && payload.status !== "completed") ||
    payload.error != null ||
    payload.incomplete_details != null ||
    payload.refusal != null
  ) {
    throw invalidOutput();
  }
  if (typeof payload.output_text === "string" && payload.output === undefined) {
    return payload.output_text;
  }
  if (payload.output_text !== undefined || !Array.isArray(payload.output)) throw invalidOutput();

  let text: string | undefined;
  for (const item of payload.output) {
    if (
      !isRecord(item) ||
      (item.status !== undefined && item.status !== "completed") ||
      item.refusal != null
    ) {
      throw invalidOutput();
    }
    if (
      item.type === "reasoning" &&
      (item.content == null ||
        (Array.isArray(item.content) &&
          item.content.every(
            (part: unknown) =>
              isRecord(part) && part.type === "reasoning_text" && typeof part.text === "string",
          )))
    ) {
      continue;
    }
    if (
      (item.type !== undefined && item.type !== "message") ||
      (item.role !== undefined && item.role !== "assistant") ||
      !Array.isArray(item.content) ||
      item.content.length !== 1 ||
      text !== undefined
    ) {
      throw invalidOutput();
    }
    const part: unknown = item.content[0];
    if (
      !isRecord(part) ||
      part.type !== "output_text" ||
      typeof part.text !== "string" ||
      part.refusal != null
    ) {
      throw invalidOutput();
    }
    text = part.text;
  }
  if (text === undefined) throw invalidOutput();
  return text;
}

function parseStoryOutput(text: string): StructuredStoryCandidate {
  const value = parseUniqueJson(text);
  if (!isStoryCandidate(value)) throw invalidOutput();
  return value;
}

function parseUniqueJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  // JSON.parse validates the syntax but collapses duplicate keys. Scan the validated
  // strings and object boundaries to catch duplicates, including escaped equivalents.
  const objects: Set<string>[] = [];
  for (const [token, quoted, separator] of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/gs)) {
    if (token === "{") {
      objects.push(new Set());
    } else if (token === "}") {
      objects.pop();
    } else if (quoted && separator) {
      const key: string = JSON.parse(quoted);
      const keys = objects.at(-1);
      if (keys?.has(key)) throw invalidOutput();
      keys?.add(key);
    }
  }
  return value;
}

function isStoryCandidate(value: unknown): value is StructuredStoryCandidate {
  if (!isRecord(value) || Object.keys(value).length !== storySchema.required.length) return false;
  if (
    !Object.hasOwn(value, "safetyDisposition") ||
    !safetyDispositions.some((disposition) => disposition === value.safetyDisposition)
  ) {
    return false;
  }
  for (const [key, limits] of Object.entries(storyTextFields)) {
    const field = value[key];
    if (
      !Object.hasOwn(value, key) ||
      typeof field !== "string" ||
      field.trim().length < limits.minLength ||
      [...field].length > limits.maxLength
    ) {
      return false;
    }
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
