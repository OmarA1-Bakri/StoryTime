import { z } from "zod";
import {
  chapterPurgeClaimSchema,
  chapterPurgeCommandSchemas,
} from "../../../../packages/validators/src/chapterPurge";
import { normalizeConvexSiteUrl } from "../../../../packages/validators/src/serviceBoundary";

const readyDeletions = z.array(chapterPurgeCommandSchemas.claim.shape.deletionId).max(16);
const responses = {
  listReady: z.union([
    readyDeletions,
    z
      .object({
        deletions: readyDeletions,
        cursor: chapterPurgeCommandSchemas.listReady.shape.cursor.unwrap(),
      })
      .strict(),
  ]),
  claim: chapterPurgeClaimSchema.nullable(),
  heartbeat: z.boolean(),
  authorize: z.boolean(),
  commit: z.enum(["committed", "duplicate", "stale"]),
  reconcile: z.enum(["quarantined", "purging", "partial", "completed"]).nullable(),
};

export type ChapterPurgeClaim = z.infer<typeof chapterPurgeClaimSchema>;
type Operation = keyof typeof chapterPurgeCommandSchemas;
type Request<Op extends Operation> = z.input<(typeof chapterPurgeCommandSchemas)[Op]>;
type Result<Op extends Operation> = z.output<(typeof responses)[Op]>;
export type ChapterPurgeClient = {
  [Op in Operation]: (request: Request<Op>, signal: AbortSignal) => Promise<Result<Op>>;
};

const MAX_RESPONSE_BYTES = 16_384;
const REQUEST_TIMEOUT_MS = 8_000;

async function readJson(response: Response): Promise<unknown> {
  if (!response.ok || Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error("chapter_purge_invalid_response");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("chapter_purge_invalid_response");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let total = 0;
  let body = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return JSON.parse(body + decoder.decode());
      total += chunk.value.byteLength;
      if (total > MAX_RESPONSE_BYTES) throw new Error("chapter_purge_invalid_response");
      body += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function createChapterPurgeClient(
  siteUrl: string,
  secret: string,
  fetchRequest: typeof fetch = fetch,
): ChapterPurgeClient {
  const origin = normalizeConvexSiteUrl(siteUrl, { allowLocal: true });
  if (!origin || secret.length < 32 || secret.length > 512 || /[^\x21-\x7E]/.test(secret)) {
    throw new Error("chapter_purge_service_configuration_invalid");
  }
  const base = new URL("/internal/chapter-purge/", origin);

  function call<Op extends Operation>(
    operation: Op,
  ): (request: Request<Op>, signal: AbortSignal) => Promise<Result<Op>> {
    const endpoint = new URL(operation === "listReady" ? "list-ready" : operation, base);
    return async (request, signal) => {
      try {
        signal.throwIfAborted();
        const response = await fetchRequest(endpoint, {
          method: "POST",
          headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
          body: JSON.stringify(chapterPurgeCommandSchemas[operation].parse(request)),
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        });
        return responses[operation].parse(await readJson(response)) as Result<Op>;
      } catch {
        throw new Error("chapter_purge_service_request_failed");
      }
    };
  }

  return {
    listReady: call("listReady"),
    claim: call("claim"),
    heartbeat: call("heartbeat"),
    authorize: call("authorize"),
    commit: call("commit"),
    reconcile: call("reconcile"),
  };
}
