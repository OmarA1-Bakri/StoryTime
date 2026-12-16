import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { chapterTurnProcessingRequests } from "../../../../packages/validators/src/chapterTurnProcessing";
import {
  createChapterIllustrationClient,
  type ChapterTurnClient,
  type ChapterTurnLease,
  type ChapterTurnSeal,
  type ChapterTurnUsage,
  type LocalIllustrationStoreBinding,
} from "../providers/chapterTurnClient";
import { MockImageProvider } from "../providers/image/ImageProvider";
import { MockSafetyProvider, type SafetyProvider } from "../providers/safety/SafetyProvider";
import { createLocalIllustrationStorage } from "../providers/storage/LocalIllustrationIdentity";
import { PrivateIllustrationStore } from "../providers/storage/PrivateIllustrationStore";
import {
  MockStructuredStoryProvider,
  type StructuredStoryInput,
} from "../providers/story/StructuredStoryProvider";
import { MockTextProvider, transcriptionOutput } from "../providers/text/TextProvider";
import {
  preparePrivateChapterIllustration,
  type PrivateChapterIllustrationDependencies,
} from "./privateChapterIllustration";

const BATCH_LIMIT = 4;
const POLL_MS = 500;
const HEARTBEAT_MS = 1_000;
const STAGE_TIMEOUT_MS = 1_500;
const MAX_ATTEMPT_MS = 12_000;

type Clip = {
  status: "ready";
  wav: Buffer;
  sha256: string;
  sizeBytes: number;
  sampleCount: number;
  sampleRate: number;
  durationMs: number;
  dispose(): void;
};

type ChapterTurnSource = {
  read(input: {
    seal: ChapterTurnSeal;
    authorize(signal: AbortSignal): Promise<ChapterTurnSeal | null>;
    signal: AbortSignal;
  }): Promise<Clip | { status: "failed"; code: string }>;
  dispose(): void;
};

export type ChapterTurnSourceResolver = (
  seal: ChapterTurnSeal,
  signal: AbortSignal,
) => Promise<ChapterTurnSource | null>;

type StoryContext = Pick<ChapterTurnLease, "ageBand" | "seed">;
type Providers = {
  transcribe(input: Pick<Clip, "wav" | "durationMs">, signal: AbortSignal): Promise<unknown>;
  moderate(text: string, signal: AbortSignal): Promise<unknown>;
  generateStory(
    input: StoryContext & { transcript: string },
    signal: AbortSignal,
  ): Promise<unknown>;
  generateCandidate?(input: StructuredStoryInput): Promise<unknown>;
  generateImage(prompt: string, signal: AbortSignal): Promise<unknown>;
  reviewImage(image: z.infer<typeof illustration>, signal: AbortSignal): Promise<unknown>;
};

type PrivateIllustration = Pick<PrivateChapterIllustrationDependencies, "image" | "safety"> & {
  siteUrl: string;
  secret: string;
  fetchRequest: typeof fetch;
} & (
    | { localIllustrationStore: LocalIllustrationStoreBinding; storage?: never }
    | { localIllustrationStore?: never; storage: PrivateChapterIllustrationDependencies["storage"] }
  );

export type ChapterTurnProcessingDependencies = {
  workerId: string;
  environment: ChapterTurnSeal["track"]["environment"];
  queue: ChapterTurnClient;
  getSource: ChapterTurnSourceResolver;
  providers: Providers;
  /** Explicit injection for synthetic development and test turns. */
  privateIllustration?: PrivateIllustration;
};

const text = (max: number) => z.string().trim().min(1).max(max);
const moderation = z
  .object({ flagged: z.boolean(), categories: z.array(text(80)).max(32) })
  .strict()
  .refine(({ flagged, categories }) => flagged || categories.length === 0, {
    message: "A clean moderation decision cannot include category hits",
  });
const approvedOutput = chapterTurnProcessingRequests.finish.shape.output;
const savedStory = approvedOutput.pick({ storyBeat: true, caption: true, nextTurnPrompt: true });
const story = savedStory.extend({ imagePrompt: text(600) });
const candidateText = (max: number) =>
  z.string().refine((value) => value.trim().length > 0 && [...value].length <= max);
const candidateFields = {
  storyBeat: candidateText(1200),
  childSafeCaption: candidateText(180),
  imagePrompt: candidateText(600),
  nextTurnPrompt: candidateText(180),
  continuitySummary: candidateText(600),
  safetyDisposition: z.enum(["allowed", "replaced"]),
};
const storyCandidate = z
  .unknown()
  .refine(
    (value) =>
      typeof value === "object" &&
      value !== null &&
      Reflect.ownKeys(value).length === Object.keys(candidateFields).length &&
      Object.keys(candidateFields).every((key) => Object.hasOwn(value, key)),
  )
  .pipe(z.object(candidateFields).strict());
const illustration = approvedOutput.shape.image.pick({ art: true }).strict();
const reviewedCaption = "The stars are gone, but one little sparkle is waiting by the path.";

type Code = Parameters<ChapterTurnClient["fail"]>[0]["code"];
type Stage = ChapterTurnUsage["stage"];
type Reporter = (event: "chapter_turn_unavailable") => void;

const fixtureModels = {
  stt: "submitted-wav-v1",
  transcript_safety: "synthetic-text-review-v1",
  story: "synthetic-story-v1",
  story_safety: "synthetic-text-review-v1",
  image: "synthetic-art-v1",
  image_safety: "reviewed-art-catalogue-v1",
} satisfies Record<Stage, string>;

class ProcessingFailure extends Error {
  constructor(readonly code: Code) {
    super(code);
  }
}

/** This pipeline accepts only synthetic PCM and uses the reviewed built-in illustration catalogue. */
export function createSyntheticChapterTurnProviders(): Providers {
  const stt = new MockTextProvider();
  const director = new MockStructuredStoryProvider();
  const safety: SafetyProvider = new MockSafetyProvider();
  const image = new MockImageProvider();
  return {
    transcribe(input, signal) {
      return stt.transcribe(input, signal);
    },
    async moderate(value, signal) {
      signal.throwIfAborted();
      return safety.moderate(value);
    },
    async generateStory({ transcript, ageBand, seed }, signal) {
      signal.throwIfAborted();
      const result = await director.generate({
        prompt: transcript,
        context: JSON.stringify({ ageBand, seed }),
      });
      return { ...result, caption: reviewedCaption };
    },
    async generateImage(prompt, signal) {
      signal.throwIfAborted();
      const candidate = await image.generate({ prompt, sessionId: "synthetic", turnId: "stars" });
      if (candidate.url !== "mock://illustration/synthetic/stars") {
        throw new ProcessingFailure("invalid_output");
      }
      return { art: "stars" };
    },
    async reviewImage(candidate, signal) {
      signal.throwIfAborted();
      const flagged = !illustration.safeParse(candidate).success;
      return { flagged, categories: [] };
    },
  };
}

function validClip(clip: Clip, seal: ChapterTurnSeal): boolean {
  const { wav, sha256, sizeBytes, sampleCount, sampleRate, durationMs } = clip;
  return (
    Buffer.isBuffer(wav) &&
    Number.isSafeInteger(sampleCount) &&
    sampleCount > 0 &&
    Number.isSafeInteger(sampleRate) &&
    sampleRate >= 8_000 &&
    sampleRate <= 48_000 &&
    sizeBytes === 44 + 2 * sampleCount &&
    wav.length === sizeBytes &&
    durationMs === (sampleCount * 1000) / sampleRate &&
    durationMs <= Math.min(60_000, seal.endMs - seal.startMs) &&
    wav.toString("ascii", 0, 4) === "RIFF" &&
    wav.toString("ascii", 8, 12) === "WAVE" &&
    createHash("sha256").update(wav).digest("hex") === sha256
  );
}

function sameLease(current: ChapterTurnLease, expected: ChapterTurnLease): boolean {
  return isDeepStrictEqual({ ...current, leaseUntil: expected.leaseUntil }, expected);
}

async function abortable<T>(call: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return call();
      })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

async function runClaim(
  lease: ChapterTurnLease,
  { queue, getSource, providers, privateIllustration }: ChapterTurnProcessingDependencies,
  stop: AbortSignal,
): Promise<void> {
  const remaining = lease.fallbackAt - Date.now();
  if (remaining < 1 || lease.leaseUntil <= Date.now()) return;
  const fence = { jobId: lease.jobId, workerId: lease.workerId, leaseToken: lease.leaseToken };
  const lifetime = new AbortController();
  const signal = AbortSignal.any([stop, lifetime.signal]);
  const deadline = setTimeout(() => lifetime.abort(), Math.min(remaining, MAX_ATTEMPT_MS));
  const usage: ChapterTurnUsage[] = [];

  async function authorize(active: AbortSignal): Promise<ChapterTurnSeal | null> {
    try {
      active.throwIfAborted();
      signal.throwIfAborted();
      const { job } = await queue.heartbeat(fence, active);
      if (
        signal.aborted ||
        active.aborted ||
        !job ||
        !sameLease(job, lease) ||
        job.leaseUntil <= Date.now() ||
        job.fallbackAt <= Date.now()
      ) {
        lifetime.abort();
        return null;
      }
      return job.seal;
    } catch {
      lifetime.abort();
      return null;
    }
  }

  async function requireAuthority(active = signal): Promise<void> {
    if (!(await authorize(active))) signal.throwIfAborted();
  }

  const heartbeatStop = new AbortController();
  const heartbeatDelay = AbortSignal.any([signal, heartbeatStop.signal]);
  const heartbeat = (async () => {
    try {
      while (!heartbeatDelay.aborted) {
        await delay(HEARTBEAT_MS, undefined, { signal: heartbeatDelay });
        if (heartbeatDelay.aborted) break;
        const check = authorize(signal);
        if (!(await abortable(() => check, signal))) break;
      }
    } catch {
      if (!heartbeatDelay.aborted) lifetime.abort();
    }
  })();

  async function requireTerminalAuthority(): Promise<void> {
    // A committed terminal receipt ends the lease even if its reply is lost.
    // Stop new ticks and let any in-flight authority check finish before settlement.
    heartbeatStop.abort();
    await heartbeat;
    await requireAuthority();
  }

  async function stage<T>(
    name: Stage,
    schema: z.ZodType<T>,
    invoke: (active: AbortSignal) => Promise<unknown>,
    units = 1,
    blocked?: (result: T) => boolean,
  ): Promise<T> {
    await requireAuthority();
    const timeout = new AbortController();
    const active = AbortSignal.any([signal, timeout.signal]);
    const timer = setTimeout(() => timeout.abort(), STAGE_TIMEOUT_MS);
    let status: ChapterTurnUsage["status"] = "failed";
    try {
      let result: unknown;
      try {
        result = await abortable(() => invoke(active), active);
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ProcessingFailure) throw error;
        throw new ProcessingFailure(timeout.signal.aborted ? "timeout" : "provider_unavailable");
      }
      signal.throwIfAborted();
      const parsed = schema.safeParse(result);
      if (!parsed.success) throw new ProcessingFailure("invalid_output");
      if (blocked?.(parsed.data)) {
        status = "blocked";
        throw new ProcessingFailure("blocked");
      }
      status = "succeeded";
      return parsed.data;
    } finally {
      clearTimeout(timer);
      usage.push({
        stage: name,
        status,
        model: fixtureModels[name],
        provider: "fixture",
        unit: name === "stt" ? "audio_ms" : "request",
        units,
        costMicros: 0,
      });
    }
  }

  async function produce() {
    await requireAuthority();
    let source: ChapterTurnSource | null;
    try {
      source = await getSource(lease.seal, signal);
    } catch {
      throw new ProcessingFailure("source_unavailable");
    }
    if (!source) throw new ProcessingFailure("source_unavailable");
    try {
      signal.throwIfAborted();
      const clip = await source.read({ seal: lease.seal, authorize, signal });
      if (clip.status === "failed") {
        if (clip.code === "authority_denied" || clip.code === "cancelled") {
          lifetime.abort();
          signal.throwIfAborted();
        }
        throw new ProcessingFailure(
          clip.code === "source_unavailable" ? "source_unavailable" : "invalid_output",
        );
      }
      let transcript: string;
      try {
        if (!validClip(clip, lease.seal)) throw new ProcessingFailure("invalid_output");
        const result = await stage(
          "stt",
          transcriptionOutput.refine((result) => result.durationMs === clip.durationMs),
          (active) => providers.transcribe({ wav: clip.wav, durationMs: clip.durationMs }, active),
          Math.ceil(clip.durationMs),
        );
        transcript = result.text;
      } finally {
        clip.dispose();
      }
      return transcript;
    } finally {
      source.dispose();
    }
  }

  async function reviewStory(texts: string[]): Promise<void> {
    await stage(
      "story_safety",
      moderation,
      (active) => providers.moderate(texts.join("\n"), active),
      1,
      (result) => result.flagged,
    );
  }

  async function directStory(transcript: string) {
    const { ageBand, seed } = lease;
    const generateCandidate = providers.generateCandidate?.bind(providers);
    if (generateCandidate) {
      const candidate = await stage(
        "story",
        storyCandidate,
        (signal) =>
          generateCandidate({
            prompt: transcript,
            context: JSON.stringify({ ageBand, seed }),
            signal,
          }),
        1,
        (result) => result.safetyDisposition === "replaced",
      );
      const { storyBeat, childSafeCaption, nextTurnPrompt, imagePrompt, continuitySummary } =
        candidate;
      await reviewStory([
        storyBeat,
        childSafeCaption,
        nextTurnPrompt,
        imagePrompt,
        continuitySummary,
      ]);
      const projected = savedStory.safeParse({
        storyBeat,
        caption: childSafeCaption,
        nextTurnPrompt,
      });
      if (!projected.success) throw new ProcessingFailure("invalid_output");
      return { storyOutput: projected.data, imagePrompt };
    }

    const { imagePrompt, ...storyOutput } = await stage("story", story, (active) =>
      providers.generateStory({ transcript, ageBand, seed }, active),
    );
    await reviewStory([...Object.values(storyOutput), imagePrompt]);
    return { storyOutput, imagePrompt };
  }

  async function catalogueImage(imagePrompt: string) {
    const image = await stage("image", illustration, (active) =>
      providers.generateImage(imagePrompt, active),
    );
    await stage(
      "image_safety",
      moderation,
      (active) => providers.reviewImage(image, active),
      1,
      (result) => result.flagged,
    );
    return image;
  }

  async function privateImage(imagePrompt: string, deps: PrivateIllustration) {
    const { status, turnId, track } = lease.seal;
    const scope = { status, turnId, chapterId: track.chapterId, environment: track.environment };
    const { localIllustrationStore } = deps;
    try {
      const client = createChapterIllustrationClient(
        deps.siteUrl,
        deps.secret,
        lease,
        deps.fetchRequest,
        localIllustrationStore,
      );
      const localStorage = localIllustrationStore
        ? createLocalIllustrationStorage(localIllustrationStore)
        : undefined;
      const storage = localStorage
        ? new PrivateIllustrationStore(localStorage, localStorage)
        : deps.storage;
      if (!storage) throw new ProcessingFailure("interrupted");
      const prepared = await abortable(
        () =>
          preparePrivateChapterIllustration(
            { scope, imagePrompt },
            {
              image: deps.image,
              safety: deps.safety,
              storage,
              authorize: async (requested, active) =>
                isDeepStrictEqual(requested, scope) && (await authorize(active)) !== null,
              reserve: (image, requested, active) =>
                retryReceipt(
                  () => client.reserve(image, requested, active),
                  active,
                  () => requireAuthority(active),
                ),
              confirm: (image, requested, active) =>
                retryReceipt(
                  () => client.confirm(image, requested, active),
                  active,
                  () => requireAuthority(active),
                ),
              onProviderStage({ stage, outcome }) {
                usage.push({
                  stage,
                  status:
                    outcome === "rejected"
                      ? "blocked"
                      : outcome === "succeeded"
                        ? "succeeded"
                        : "failed",
                  model:
                    stage === "image"
                      ? "synthetic-private-webp-v1"
                      : "synthetic-private-image-review-v1",
                  provider: "fixture",
                  unit: "request",
                  units: 1,
                  costMicros: 0,
                });
              },
            },
            signal,
          ),
        signal,
      );
      const { sha256, version } = await abortable(() => prepared.persist(signal), signal);
      return { art: "stars" as const, illustration: { sha256, version } };
    } catch (error) {
      signal.throwIfAborted();
      switch (error instanceof Error ? error.message : undefined) {
        case "PRIVATE_ILLUSTRATION_UNAPPROVED":
          throw new ProcessingFailure("blocked");
        case "PRIVATE_ILLUSTRATION_INVALID_PROMPT":
        case "PRIVATE_ILLUSTRATION_INVALID_IMAGE":
        case "PRIVATE_ILLUSTRATION_RECEIPT_MISMATCH":
          throw new ProcessingFailure("invalid_output");
        case "PRIVATE_ILLUSTRATION_GENERATION_FAILED":
        case "PRIVATE_ILLUSTRATION_REVIEW_FAILED":
          throw new ProcessingFailure("provider_unavailable");
        default:
          throw new ProcessingFailure("interrupted");
      }
    }
  }

  try {
    let output: Parameters<ChapterTurnClient["finish"]>[0]["output"];
    try {
      const transcript = await produce();
      await stage(
        "transcript_safety",
        moderation,
        (active) => providers.moderate(transcript, active),
        1,
        (result) => result.flagged,
      );
      const { imagePrompt, storyOutput } = await directStory(transcript);
      const image = privateIllustration
        ? await privateImage(imagePrompt, privateIllustration)
        : await catalogueImage(imagePrompt);
      output = { kind: "approved", ...storyOutput, image, usage };
    } catch (error) {
      if (signal.aborted) return;
      const code = error instanceof ProcessingFailure ? error.code : "interrupted";
      await requireTerminalAuthority();
      const receipt = { ...fence, code, usage };
      await retryReceipt(() => queue.fail(receipt, signal), signal);
      return;
    }
    await requireTerminalAuthority();
    const receipt = { ...fence, output };
    await retryReceipt(() => queue.finish(receipt, signal), signal);
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    clearTimeout(deadline);
    lifetime.abort();
    await heartbeat;
  }
}

async function retryReceipt<T>(
  call: () => Promise<T>,
  signal: AbortSignal,
  beforeRetry?: () => Promise<void>,
): Promise<T> {
  try {
    return await call();
  } catch {
    // The server may have applied the first call before the response was lost.
    signal.throwIfAborted();
    await beforeRetry?.();
    signal.throwIfAborted();
    return call();
  }
}

export async function runChapterTurnBatch(
  dependencies: ChapterTurnProcessingDependencies,
  signal: AbortSignal,
  report?: Reporter,
): Promise<void> {
  const { queue, workerId, environment } = dependencies;
  signal.throwIfAborted();
  const { jobIds } = await queue.listReady({ limit: BATCH_LIMIT }, signal);
  for (const jobId of new Set(jobIds.slice(0, BATCH_LIMIT))) {
    if (signal.aborted) break;
    try {
      const { job } = await queue.claim({ jobId, workerId }, signal);
      if (
        job &&
        job.jobId === jobId &&
        job.workerId === workerId &&
        job.seal.track.environment === environment
      ) {
        await runClaim(job, dependencies, signal);
      }
    } catch (error) {
      if (signal.aborted) break;
      if (!report) throw error;
      report("chapter_turn_unavailable");
    }
  }
}

export async function runChapterTurnLoop(
  dependencies: ChapterTurnProcessingDependencies,
  signal: AbortSignal,
  report: Reporter,
): Promise<void> {
  while (!signal.aborted) {
    try {
      await runChapterTurnBatch(dependencies, signal, report);
    } catch {
      if (!signal.aborted) report("chapter_turn_unavailable");
    }
    try {
      await delay(POLL_MS, undefined, { signal });
    } catch {
      return;
    }
  }
}
