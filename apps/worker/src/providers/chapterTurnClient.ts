import { addAbortListener } from "node:events";
import { isDeepStrictEqual } from "node:util";
import type { z } from "zod";
import { chapterIllustrationRequests } from "../../../../packages/validators/src/chapterIllustration";
import {
  chapterTurnProcessingRequests,
  chapterTurnProcessingResponses,
  type ChapterTurnLease,
} from "../../../../packages/validators/src/chapterTurnProcessing";
import { normalizeConvexSiteUrl } from "../../../../packages/validators/src/serviceBoundary";
import type { PrivateChapterIllustrationDependencies } from "../jobs/privateChapterIllustration";
import { verifyLocalIllustrationStore } from "./storage/LocalIllustrationIdentity";
import {
  privateIllustrationKey,
  type PrivateIllustrationScope,
} from "./storage/PrivateIllustrationStore";

export type {
  ChapterTurnLease,
  ChapterTurnSeal,
  ChapterTurnUsage,
} from "../../../../packages/validators/src/chapterTurnProcessing";

type Operation = keyof typeof chapterTurnProcessingRequests;
type Request<Op extends Operation> = z.input<(typeof chapterTurnProcessingRequests)[Op]>;
type Result<Op extends Operation> = z.output<(typeof chapterTurnProcessingResponses)[Op]>;
export type ChapterTurnClient = {
  [Op in Operation]: (request: Request<Op>, signal: AbortSignal) => Promise<Result<Op>>;
};
export type ChapterIllustrationClient = Pick<
  PrivateChapterIllustrationDependencies,
  "reserve" | "confirm"
>;
export type LocalIllustrationStoreBinding = Readonly<{
  rootDirectory: string;
  expectedId: string;
}>;

const MAX_RESPONSE_BYTES = 16_384;
const REQUEST_TIMEOUT_MS = 2_000;

async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (
    signal.aborted ||
    !response.ok ||
    response.redirected ||
    Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES
  ) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error("chapter_turn_service_invalid_response");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("chapter_turn_service_invalid_response");
  const abort = addAbortListener(signal, () => {
    void reader.cancel().catch(() => undefined);
  });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let total = 0;
  let body = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) return JSON.parse(body + decoder.decode());
      total += chunk.value.byteLength;
      if (total > MAX_RESPONSE_BYTES) throw new Error("chapter_turn_service_invalid_response");
      body += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    abort[Symbol.dispose]();
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function createTransport(siteUrl: string, secret: string, fetchRequest: typeof fetch) {
  const origin = normalizeConvexSiteUrl(siteUrl, { allowLocal: true });
  if (!origin || secret.length < 32 || secret.length > 512 || /[^\x21-\x7E]/.test(secret)) {
    throw new Error("chapter_turn_service_configuration_invalid");
  }
  const base = new URL("/internal/chapter-turn/", origin);

  return function bind<Result>(
    path: string,
    schema: Pick<z.ZodType<Result>, "parse">,
    beforePost?: () => Promise<void>,
  ) {
    const endpoint = new URL(path, base);
    return async (prepare: () => unknown, signal: AbortSignal): Promise<Result> => {
      let listener: ReturnType<typeof addAbortListener> | undefined;
      try {
        signal.throwIfAborted();
        const body = JSON.stringify(prepare());
        const active = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
        active.throwIfAborted();
        const aborted = new Promise<never>((_resolve, reject) => {
          listener = addAbortListener(active, () => reject(active.reason));
        });
        const reply = (async () => {
          if (beforePost) {
            await beforePost();
            active.throwIfAborted();
          }
          const response = await fetchRequest(endpoint, {
            method: "POST",
            headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
            body,
            cache: "no-store",
            redirect: "error",
            signal: active,
          });
          return readJson(response, active);
        })();
        const result = schema.parse(await Promise.race([aborted, reply]));
        active.throwIfAborted();
        return result;
      } catch {
        throw new Error("chapter_turn_service_request_failed");
      } finally {
        listener?.[Symbol.dispose]();
      }
    };
  };
}

export function createChapterTurnClient(
  siteUrl: string,
  secret: string,
  fetchRequest: typeof fetch = fetch,
): ChapterTurnClient {
  const bind = createTransport(siteUrl, secret, fetchRequest);
  function call<Op extends Operation>(
    operation: Op,
  ): (request: Request<Op>, signal: AbortSignal) => Promise<Result<Op>> {
    const send = bind(operation === "listReady" ? "list-ready" : operation, {
      parse: (value: unknown) =>
        chapterTurnProcessingResponses[operation].parse(value) as Result<Op>,
    });
    return (request, signal) =>
      send(() => chapterTurnProcessingRequests[operation].parse(request), signal);
  }

  return {
    listReady: call("listReady"),
    claim: call("claim"),
    heartbeat: call("heartbeat"),
    finish: call("finish"),
    fail: call("fail"),
  };
}

export function createChapterIllustrationClient(
  siteUrl: string,
  secret: string,
  lease: ChapterTurnLease,
  fetchRequest: typeof fetch = fetch,
  localIllustrationStore?: LocalIllustrationStoreBinding,
): ChapterIllustrationClient {
  const bind = createTransport(siteUrl, secret, fetchRequest);
  const parsed = chapterTurnProcessingResponses.claim.safeParse({ job: lease });
  if (!parsed.success || !parsed.data.job) {
    throw new Error("chapter_turn_service_configuration_invalid");
  }
  const { jobId, workerId, leaseToken, seal } = parsed.data.job;
  const fence = { jobId, workerId, leaseToken };
  const expectedScope = {
    status: seal.status,
    environment: seal.track.environment,
    chapterId: seal.track.chapterId,
    turnId: seal.turnId,
  };
  const expectedKey = privateIllustrationKey(expectedScope);
  const store = localIllustrationStore && { ...localIllustrationStore };
  const verifyStore = store
    ? () => verifyLocalIllustrationStore(store.rootDirectory, store.expectedId)
    : undefined;
  const localStore = store ? { localStoreId: store.expectedId } : {};
  const reserve = bind("reserve-illustration", chapterTurnProcessingResponses.finish, verifyStore);
  const confirm = bind("confirm-illustration", chapterTurnProcessingResponses.finish, verifyStore);

  function checkScope(scope: PrivateIllustrationScope, key: string): void {
    if (
      !isDeepStrictEqual(scope, expectedScope) ||
      key !== expectedKey ||
      process.env.NODE_ENV === "production" ||
      (process.env.APP_ENV !== undefined && process.env.APP_ENV !== expectedScope.environment)
    ) {
      throw new Error("chapter_turn_service_request_failed");
    }
  }

  return {
    reserve(image, scope, signal) {
      return reserve(() => {
        const request = chapterIllustrationRequests.reserve.parse({
          ...fence,
          image,
          ...localStore,
        });
        checkScope(scope, request.image.key);
        return request;
      }, signal);
    },
    confirm(image, scope, signal) {
      return confirm(() => {
        const request = chapterIllustrationRequests.confirm.parse({
          ...fence,
          image,
          ...localStore,
        });
        const { key, version } = request.image;
        checkScope(scope, key);
        if (version === "null" || version === "undefined") {
          throw new Error("chapter_turn_service_request_failed");
        }
        return request;
      }, signal);
    },
  };
}
