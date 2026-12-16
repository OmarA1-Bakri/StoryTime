import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import process from "node:process";
import { z } from "zod";
import {
  chapterIllustrationLocalStoreIdSchema,
  chapterIllustrationRequests,
} from "../../../../packages/validators/src/chapterIllustration";
import { verifyPrivateImage } from "../providers/image/verifyPrivateImage";
import {
  createLocalIllustrationStorage,
  verifyLocalIllustrationStore,
} from "../providers/storage/LocalIllustrationIdentity";

const illustrationSchema = z
  .object({
    image: chapterIllustrationRequests.confirm.shape.image,
    localStoreId: chapterIllustrationLocalStoreIdSchema.optional(),
  })
  .strict();

type ReplayIllustration = z.infer<typeof illustrationSchema>;
type Dependencies = {
  localIllustrationStore: { rootDirectory: string; expectedId: string };
  authorize: (signal: AbortSignal) => Promise<boolean>;
};

function abortError(): Error {
  const error = new Error("REPLAY_ILLUSTRATION_ABORTED");
  error.name = "AbortError";
  return error;
}

function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) throw abortError();
}

async function requireAuthority(
  authorize: Dependencies["authorize"],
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
        return authorize(signal);
      }),
    ]);
  } catch {
    checkAbort(signal);
    throw new Error("REPLAY_ILLUSTRATION_AUTHORITY_DENIED");
  } finally {
    listener?.[Symbol.dispose]();
  }
  checkAbort(signal);
  if (allowed !== true) throw new Error("REPLAY_ILLUSTRATION_AUTHORITY_DENIED");
}

export function createReplayIllustrationReader({
  localIllustrationStore: { rootDirectory, expectedId },
  authorize,
}: Dependencies) {
  const environment = process.env.APP_ENV;

  function checkSandbox(): void {
    const { AI_MODE, APP_ENV, NODE_ENV } = process.env;
    if (
      (environment !== "development" && environment !== "test") ||
      APP_ENV !== environment ||
      NODE_ENV !== environment ||
      AI_MODE !== "mock"
    ) {
      throw new Error("REPLAY_ILLUSTRATION_DISABLED");
    }
  }

  return async (illustration: ReplayIllustration, signal: AbortSignal): Promise<Uint8Array> => {
    checkAbort(signal);
    checkSandbox();
    const pin = illustrationSchema.safeParse(illustration);
    if (!pin.success || pin.data.localStoreId !== expectedId || !pin.data.localStoreId) {
      throw new Error("REPLAY_ILLUSTRATION_INVALID_PIN");
    }
    const { image } = pin.data;

    await requireAuthority(authorize, signal);
    checkSandbox();
    let bytes: Buffer;
    try {
      const storage = createLocalIllustrationStorage({ rootDirectory, expectedId });
      const body = await storage.readPinned(image, { signal });
      bytes = Buffer.alloc(image.byteLength);
      let offset = 0;
      for await (const chunk of body as AsyncIterable<unknown>) {
        if (!(chunk instanceof Uint8Array) || chunk.byteLength > bytes.length - offset) {
          throw new Error("REPLAY_ILLUSTRATION_UNAVAILABLE");
        }
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      checkAbort(signal);
      if (
        offset !== bytes.length ||
        createHash("sha256").update(bytes).digest("hex") !== image.sha256
      ) {
        throw new Error("REPLAY_ILLUSTRATION_UNAVAILABLE");
      }
      await verifyPrivateImage({ ...image, bytes }, signal);
    } catch {
      checkAbort(signal);
      throw new Error("REPLAY_ILLUSTRATION_UNAVAILABLE");
    }

    await requireAuthority(authorize, signal);
    try {
      await verifyLocalIllustrationStore(rootDirectory, expectedId);
    } catch {
      checkAbort(signal);
      throw new Error("REPLAY_ILLUSTRATION_UNAVAILABLE");
    }
    checkAbort(signal);
    checkSandbox();
    return bytes;
  };
}
