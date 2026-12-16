import { addAbortListener } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { chapterIllustrationRequests } from "../../../../packages/validators/src/chapterIllustration";
import type { FalImageProvider } from "../providers/image/ImageProvider";
import {
  verifyPrivateImage,
  type VerifiedPrivateImage,
} from "../providers/image/verifyPrivateImage";
import type { OpenAiSafetyProvider } from "../providers/safety/SafetyProvider";
import {
  privateIllustrationKey,
  type PrivateIllustrationReceipt,
  type PrivateIllustrationScope,
  type PrivateIllustrationStore,
} from "../providers/storage/PrivateIllustrationStore";

export type PrivateIllustrationReservation = Omit<PrivateIllustrationReceipt, "version">;

type ProviderStage = "image" | "image_safety";
type StageOutcome = "succeeded" | "failed" | "rejected" | "cancelled";

type Authority = Parameters<PrivateIllustrationStore["store"]>[0]["authorize"];
type Acknowledgement = { accepted: boolean };
type Acknowledge<Image> = (
  image: Image,
  scope: PrivateIllustrationScope,
  signal: AbortSignal,
) => Promise<Acknowledgement>;

export type PrivateChapterIllustrationDependencies = {
  image: Pick<FalImageProvider, "generate">;
  safety: Pick<OpenAiSafetyProvider, "moderateImage">;
  storage: Pick<PrivateIllustrationStore, "store">;
  /** Recheck the submitted turn, consent and the exact job lease. */
  authorize: Authority;
  /** Acknowledge only a committed reservation or an identical idempotent retry. */
  reserve: Acknowledge<PrivateIllustrationReservation>;
  /** Acknowledge only a committed confirmation or an identical idempotent retry. */
  confirm: Acknowledge<PrivateIllustrationReceipt>;
  onProviderStage?(event: { stage: ProviderStage; outcome: StageOutcome }): void | Promise<void>;
};

type Input = {
  scope: PrivateIllustrationScope;
  /** The image prompt already approved by the submitted turn's text safety gate. */
  imagePrompt: string;
};

type PreparedIllustration = {
  persist(signal: AbortSignal): Promise<PrivateIllustrationReceipt>;
};

function checkAbort(signal: AbortSignal): void {
  if (!signal.aborted) return;
  const error = new Error("PRIVATE_ILLUSTRATION_ABORTED");
  error.name = "AbortError";
  throw error;
}

function checkEnvironment(scope: PrivateIllustrationScope): void {
  if (
    process.env.NODE_ENV === "production" ||
    (process.env.APP_ENV !== undefined && process.env.APP_ENV !== scope.environment)
  ) {
    throw new Error("PRIVATE_ILLUSTRATION_DISABLED");
  }
}

async function requireAcknowledgement(
  operation: () => boolean | Promise<boolean>,
  signal: AbortSignal,
  failure: string,
): Promise<void> {
  checkAbort(signal);
  let listener: ReturnType<typeof addAbortListener> | undefined;
  const aborted = new Promise<boolean>((resolve) => {
    listener = addAbortListener(signal, () => resolve(false));
  });
  let accepted: unknown;
  try {
    accepted = await Promise.race([aborted, operation()]);
  } catch {
    accepted = false;
  } finally {
    listener?.[Symbol.dispose]();
  }
  checkAbort(signal);
  if (accepted !== true) throw new Error(failure);
}

/**
 * Opt-in development/test path. Keep the returned handle for persistence retries
 * under the same job binding. Reserve and confirm must atomically check server authority.
 */
export async function preparePrivateChapterIllustration(
  input: Input,
  deps: PrivateChapterIllustrationDependencies,
  signal: AbortSignal,
): Promise<PreparedIllustration> {
  checkAbort(signal);
  const scope = Object.freeze({ ...input.scope });
  const key = privateIllustrationKey(scope);
  checkEnvironment(scope);
  const imagePrompt = input.imagePrompt;
  if (typeof imagePrompt !== "string" || !imagePrompt.trim() || imagePrompt.length > 600) {
    throw new Error("PRIVATE_ILLUSTRATION_INVALID_PROMPT");
  }

  async function authorize(active: AbortSignal): Promise<void> {
    checkAbort(active);
    checkEnvironment(scope);
    await requireAcknowledgement(
      () => deps.authorize(scope, active),
      active,
      "PRIVATE_ILLUSTRATION_AUTHORITY_DENIED",
    );
  }

  async function report(stage: ProviderStage, outcome: StageOutcome): Promise<void> {
    try {
      await deps.onProviderStage?.({ stage, outcome });
    } catch {
      checkAbort(signal);
      throw new Error("PRIVATE_ILLUSTRATION_USAGE_HOOK_FAILED");
    }
  }

  async function runProvider<T>(
    stage: ProviderStage,
    run: () => Promise<T>,
    failure: string,
    isApproved: (result: T) => boolean = () => true,
  ): Promise<T> {
    await authorize(signal);
    checkAbort(signal);
    checkEnvironment(scope);
    let result: T;
    try {
      result = await run();
    } catch {
      await report(stage, signal.aborted ? "cancelled" : "failed");
      checkAbort(signal);
      throw new Error(failure);
    }
    const approved = isApproved(result);
    await report(stage, signal.aborted ? "cancelled" : approved ? "succeeded" : "rejected");
    checkAbort(signal);
    if (!approved) throw new Error("PRIVATE_ILLUSTRATION_UNAPPROVED");
    return result;
  }

  const candidate = await runProvider(
    "image",
    () =>
      deps.image.generate(
        { prompt: imagePrompt, sessionId: scope.chapterId, turnId: scope.turnId },
        signal,
      ),
    "PRIVATE_ILLUSTRATION_GENERATION_FAILED",
  );
  let reviewed: VerifiedPrivateImage | undefined;
  try {
    reviewed = await verifyPrivateImage(candidate, signal);
  } catch {
    checkAbort(signal);
    throw new Error("PRIVATE_ILLUSTRATION_INVALID_IMAGE");
  }
  const { sha256, width, height, contentType, bytes } = reviewed;
  const independentReview = Object.freeze({
    sha256,
    flagged: false,
    categories: Object.freeze([]),
  });
  const imageForReview = { ...reviewed, bytes: Buffer.from(bytes) };
  await runProvider(
    "image_safety",
    () => deps.safety.moderateImage(imageForReview, signal),
    "PRIVATE_ILLUSTRATION_REVIEW_FAILED",
    (verdict) => isDeepStrictEqual(verdict, independentReview),
  );
  const reservation: PrivateIllustrationReservation = Object.freeze({
    key,
    sha256,
    byteLength: bytes.byteLength,
    width,
    height,
    contentType,
  });

  async function acknowledge(
    operation: () => Promise<Acknowledgement>,
    active: AbortSignal,
    failure: string,
  ) {
    await authorize(active);
    checkEnvironment(scope);
    await requireAcknowledgement(
      async () => (await operation())?.accepted === true,
      active,
      failure,
    );
  }

  let receipt: PrivateIllustrationReceipt | undefined;
  let confirmed = false;
  let persisting = false;
  return {
    async persist(active) {
      checkAbort(active);
      if (persisting) throw new Error("PRIVATE_ILLUSTRATION_PERSIST_IN_PROGRESS");
      persisting = true;
      try {
        if (reviewed) {
          await acknowledge(
            () => deps.reserve(reservation, scope, active),
            active,
            "PRIVATE_ILLUSTRATION_RESERVE_FAILED",
          );
          checkAbort(active);
          let stored: PrivateIllustrationReceipt;
          try {
            stored = await deps.storage.store({
              scope,
              image: reviewed,
              signal: active,
              independentReview,
              authorize: async (storeScope, storeSignal) => {
                if (!isDeepStrictEqual(storeScope, scope)) return false;
                await authorize(storeSignal);
                return true;
              },
            });
          } catch (error) {
            checkAbort(active);
            if (
              error instanceof Error &&
              error.message === "PRIVATE_ILLUSTRATION_AUTHORITY_DENIED"
            ) {
              throw new Error("PRIVATE_ILLUSTRATION_AUTHORITY_DENIED");
            }
            throw new Error("PRIVATE_ILLUSTRATION_STORE_FAILED");
          }
          checkAbort(active);
          const { version, ...storedMetadata } = stored;
          if (
            version === "null" ||
            !chapterIllustrationRequests.confirm.shape.image.shape.version.safeParse(version)
              .success ||
            !isDeepStrictEqual(storedMetadata, reservation)
          ) {
            throw new Error("PRIVATE_ILLUSTRATION_RECEIPT_MISMATCH");
          }
          receipt = Object.freeze({ ...reservation, version });
          reviewed = undefined;
        }
        if (!receipt) throw new Error("PRIVATE_ILLUSTRATION_RECEIPT_MISMATCH");
        if (confirmed) {
          await authorize(active);
        } else {
          const pinned = receipt;
          await acknowledge(
            () => deps.confirm(pinned, scope, active),
            active,
            "PRIVATE_ILLUSTRATION_CONFIRM_FAILED",
          );
          confirmed = true;
        }
        checkAbort(active);
        return receipt;
      } finally {
        persisting = false;
      }
    },
  };
}
