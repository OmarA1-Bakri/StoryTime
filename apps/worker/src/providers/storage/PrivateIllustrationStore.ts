import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import { addAbortSignal } from "node:stream";
import { z } from "zod";
import { verifyPrivateImage, type VerifiedPrivateImage } from "../image/verifyPrivateImage";
import type { PrivateReplayObject, PrivateReplayStorage } from "./PrivateReplayStorage";

const opaqueId = z
  .string()
  .min(1)
  .max(128)
  .refine((id) => !/[^A-Za-z0-9_-]/.test(id));
const scopeSchema = z
  .object({
    status: z.literal("submitted"),
    environment: z.enum(["development", "test"]),
    chapterId: opaqueId,
    turnId: opaqueId,
  })
  .strict();
const reviewFields = {
  sha256: z
    .string()
    .length(64)
    .regex(/^[a-f0-9]+$/),
  flagged: z.literal(false),
  categories: z.tuple([]),
};
const reviewSchema = z
  .unknown()
  .refine(
    (value) =>
      typeof value === "object" &&
      value !== null &&
      Reflect.ownKeys(value).length === Object.keys(reviewFields).length &&
      Object.keys(reviewFields).every((key) => Object.hasOwn(value, key)),
  )
  .pipe(z.object(reviewFields).strict());

export type PrivateIllustrationScope = Readonly<z.infer<typeof scopeSchema>>;
export type PrivateIllustrationReceipt = Readonly<
  PrivateReplayObject & Pick<VerifiedPrivateImage, "contentType" | "width" | "height">
>;

type StoreInput = {
  scope: PrivateIllustrationScope;
  image: VerifiedPrivateImage;
  /** The caller obtains this verdict from the independent reviewer of the verified WebP bytes. */
  independentReview: unknown;
  /** Revalidate the exact submitted turn, consent and job authority against current server state. */
  authorize: (scope: PrivateIllustrationScope, signal: AbortSignal) => boolean | Promise<boolean>;
  signal: AbortSignal;
};

function parseScope(scope: PrivateIllustrationScope): PrivateIllustrationScope {
  const parsed = scopeSchema.safeParse(scope);
  if (!parsed.success) throw new Error("PRIVATE_ILLUSTRATION_INVALID_SCOPE");
  return Object.freeze(parsed.data);
}

/** The caller can register this key before PUT so a lost receipt can be reconciled by scope. */
export function privateIllustrationKey(scope: PrivateIllustrationScope): string {
  const { environment, chapterId, turnId } = parseScope(scope);
  const digest = createHash("sha256")
    .update(JSON.stringify([environment, chapterId, turnId]))
    .digest("hex");
  return `private/illustrations/v1/${digest}.webp`;
}

function abortError(): Error {
  const error = new Error("PRIVATE_ILLUSTRATION_ABORTED");
  error.name = "AbortError";
  return error;
}

function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) throw abortError();
}

async function requireAuthority(
  authorize: StoreInput["authorize"],
  scope: PrivateIllustrationScope,
  signal: AbortSignal,
): Promise<void> {
  checkAbort(signal);
  let listener: ReturnType<typeof addAbortListener> | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    listener = addAbortListener(signal, () => reject(abortError()));
  });
  let allowed: boolean;
  try {
    allowed = await Promise.race([
      aborted,
      Promise.resolve().then(() => {
        checkAbort(signal);
        return authorize(scope, signal);
      }),
    ]);
  } catch {
    checkAbort(signal);
    throw new Error("PRIVATE_ILLUSTRATION_AUTHORITY_DENIED");
  } finally {
    listener?.[Symbol.dispose]();
  }
  checkAbort(signal);
  if (allowed !== true) throw new Error("PRIVATE_ILLUSTRATION_AUTHORITY_DENIED");
}

async function* body(bytes: Uint8Array) {
  yield bytes;
}

export class PrivateIllustrationStore {
  constructor(
    private readonly writer: Pick<PrivateReplayStorage, "createImmutable">,
    private readonly reader: Pick<PrivateReplayStorage, "readPinned">,
  ) {}

  async store(input: StoreInput): Promise<PrivateIllustrationReceipt> {
    const { signal, authorize, independentReview } = input;
    checkAbort(signal);
    const scope = parseScope(input.scope);
    if (
      process.env.NODE_ENV === "production" ||
      (process.env.APP_ENV !== undefined && process.env.APP_ENV !== scope.environment)
    ) {
      throw new Error("PRIVATE_ILLUSTRATION_DISABLED");
    }
    const key = privateIllustrationKey(scope);

    const { bytes: candidate, sha256: verifiedDigest, width, height, contentType } = input.image;
    if (!Buffer.isBuffer(candidate) || candidate.byteLength > 4 * 1024 * 1024) {
      throw new Error("PRIVATE_ILLUSTRATION_INVALID_IMAGE");
    }
    const bytes = Buffer.from(candidate);
    const byteLength = bytes.byteLength;
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (verifiedDigest !== sha256) throw new Error("PRIVATE_ILLUSTRATION_INVALID_IMAGE");
    const review = reviewSchema.safeParse(independentReview);
    if (!review.success || review.data.sha256 !== sha256) {
      throw new Error("PRIVATE_ILLUSTRATION_UNAPPROVED");
    }
    try {
      // Verify the captured dimensions as well as the caller's mutable bytes.
      await verifyPrivateImage({ bytes, contentType, width, height }, signal);
    } catch {
      checkAbort(signal);
      throw new Error("PRIVATE_ILLUSTRATION_INVALID_IMAGE");
    }

    await requireAuthority(authorize, scope, signal);
    checkAbort(signal);
    const version = await this.write(key, bytes, sha256, signal);
    const reference = { key, version, byteLength, sha256 };
    await this.confirmReadback(reference, signal);
    // A late commit stays private and is reconciled by the registered key under fresh authority.
    await requireAuthority(authorize, scope, signal);
    checkAbort(signal);
    return Object.freeze({ ...reference, contentType, width, height });
  }

  private async write(key: string, bytes: Buffer, sha256: string, signal: AbortSignal) {
    const byteLength = bytes.byteLength;
    let object: PrivateReplayObject;
    try {
      object = await this.writer.createImmutable(key, body(bytes), { byteLength, sha256, signal });
    } catch (error) {
      checkAbort(signal);
      if (error instanceof Error && error.message === "PRIVATE_REPLAY_KEY_CONFLICT") {
        throw new Error("PRIVATE_ILLUSTRATION_KEY_CONFLICT");
      }
      throw new Error("PRIVATE_ILLUSTRATION_STORAGE_ERROR");
    }
    checkAbort(signal);
    if (
      object?.key !== key ||
      typeof object.version !== "string" ||
      !object.version ||
      object.sha256 !== sha256 ||
      object.byteLength !== byteLength
    ) {
      throw new Error("PRIVATE_ILLUSTRATION_READBACK_MISMATCH");
    }
    return object.version;
  }

  private async confirmReadback(
    reference: PrivateReplayObject,
    signal: AbortSignal,
  ): Promise<void> {
    const hash = createHash("sha256");
    let size = 0;
    let invalid = false;
    try {
      const stream = await this.reader.readPinned(reference, { signal });
      for await (const chunk of addAbortSignal(signal, stream) as AsyncIterable<unknown>) {
        if (!(chunk instanceof Uint8Array) || chunk.byteLength > reference.byteLength - size) {
          invalid = true;
          break;
        }
        hash.update(chunk);
        size += chunk.byteLength;
      }
    } catch {
      checkAbort(signal);
      throw new Error("PRIVATE_ILLUSTRATION_STORAGE_ERROR");
    }
    checkAbort(signal);
    if (invalid || size !== reference.byteLength || hash.digest("hex") !== reference.sha256) {
      throw new Error("PRIVATE_ILLUSTRATION_READBACK_MISMATCH");
    }
  }
}
