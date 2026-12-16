import { chapterRetentionRequests } from "../../../../packages/validators/src/chapterCapture";
import { normalizeConvexSiteUrl } from "../../../../packages/validators/src/serviceBoundary";
import type { runChapterCaptureImport } from "../jobs/chapterCaptureImport";
import type {
  ChapterRetentionDependencies,
  ChapterRetentionJob,
  ChapterRetentionLease,
} from "../jobs/chapterRetention";

const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_REQUEST_BYTES = 16 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;

export type ChapterRetentionFailureCode = "timeout" | "worker_unavailable" | "verification_failed";
type CaptureImport = Parameters<typeof runChapterCaptureImport>[1];

export type ChapterRetentionClient = Pick<ChapterRetentionDependencies, "commit" | "loadLease"> & {
  list: (signal: AbortSignal) => Promise<readonly string[]>;
  claim: (jobId: string, signal: AbortSignal) => Promise<ChapterRetentionJob | null>;
  heartbeat: (job: ChapterRetentionJob, signal: AbortSignal) => Promise<boolean>;
  fail: (
    job: ChapterRetentionJob,
    code: ChapterRetentionFailureCode,
    signal: AbortSignal,
  ) => Promise<boolean>;
};

export type ChapterCaptureClient = Pick<CaptureImport, "reserve" | "admit"> & {
  listCapture: (
    cursor: string | null,
    signal: AbortSignal,
  ) => Promise<{ candidates: readonly unknown[]; cursor: string | null }>;
};

function invalidResponse(): never {
  throw new Error("chapter_retention_invalid_response");
}

function isId(value: unknown): value is string {
  return chapterRetentionRequests.claim.shape.jobId.safeParse(value).success;
}

function parseClaim(value: unknown, expectedId: string): ChapterRetentionJob | null {
  if (value === null) return null;
  const parsed = chapterRetentionRequests.load.shape.job.safeParse(value);
  return parsed.success && parsed.data.jobId === expectedId ? parsed.data : invalidResponse();
}

function parseLease(value: unknown): ChapterRetentionLease | null {
  if (value === null) return null;
  if (typeof value !== "object") return invalidResponse();
  const { authority, receipt, ...fence } = value as Record<string, unknown>;
  if (authority !== "allowed") return invalidResponse();
  const { fence: fenceSchema, receipt: receiptSchema } = chapterRetentionRequests.commit.shape;
  const parsedFence = fenceSchema.safeParse(fence);
  const parsedReceipt = receiptSchema.nullable().safeParse(receipt);
  if (!parsedFence.success || !parsedReceipt.success) return invalidResponse();
  return { ...parsedFence.data, authority, receipt: parsedReceipt.data };
}

function parseBatch(value: unknown): readonly unknown[] {
  if (!Array.isArray(value) || value.length > 64) return invalidResponse();
  return value;
}

function parseCapturePage(value: unknown) {
  if (typeof value !== "object" || value === null || Object.keys(value).length !== 2) {
    return invalidResponse();
  }
  const { candidates, cursor } = value as Record<string, unknown>;
  if (cursor !== null && (typeof cursor !== "string" || !cursor.length || cursor.length > 4096)) {
    return invalidResponse();
  }
  return { candidates: parseBatch(candidates), cursor };
}

function parseBoolean(value: unknown): boolean {
  return typeof value === "boolean" ? value : invalidResponse();
}

async function readBoundedJson(response: Response): Promise<unknown> {
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) {
    void response.body?.cancel().catch(() => undefined);
    return invalidResponse();
  }
  const reader = response.body?.getReader();
  if (!reader) return invalidResponse();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let body = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) return invalidResponse();
      body += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function createChapterRetentionClient(
  siteUrl: string,
  secret: string,
  fetchRequest: typeof fetch = fetch,
): ChapterRetentionClient & ChapterCaptureClient {
  const origin = normalizeConvexSiteUrl(siteUrl, { allowLocal: true });
  if (!origin || !/^[\x21-\x7E]{32,512}$/.test(secret)) {
    throw new Error("chapter_retention_service_configuration_invalid");
  }
  const endpoint = new URL("/internal/chapter-retention/", origin);

  async function request(
    operation: keyof typeof chapterRetentionRequests,
    payload: object,
    signal: AbortSignal,
  ): Promise<unknown> {
    try {
      signal.throwIfAborted();
      const body = JSON.stringify(chapterRetentionRequests[operation].parse(payload));
      if (Buffer.byteLength(body) > MAX_REQUEST_BYTES) return invalidResponse();
      const response = await fetchRequest(new URL(operation, endpoint), {
        method: "POST",
        headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
        body,
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        return invalidResponse();
      }
      return await readBoundedJson(response);
    } catch {
      throw new Error("chapter_retention_service_request_failed");
    }
  }

  return {
    async list(signal) {
      const ids = parseBatch(await request("list", {}, signal));
      return ids.every(isId) ? ids : invalidResponse();
    },
    async claim(jobId, signal) {
      if (!isId(jobId)) return invalidResponse();
      return parseClaim(await request("claim", { jobId }, signal), jobId);
    },
    async loadLease(job, signal) {
      return parseLease(await request("load", { job }, signal));
    },
    async heartbeat(job, signal) {
      return parseBoolean(await request("heartbeat", { job }, signal));
    },
    async fail(job, code, signal) {
      return parseBoolean(await request("fail", { job, code }, signal));
    },
    async commit(fence, receipt, signal) {
      const result = await request("commit", { fence, receipt }, signal);
      return result === "committed" || result === "duplicate" || result === "stale"
        ? result
        : invalidResponse();
    },
    async listCapture(cursor, signal) {
      return parseCapturePage(
        await request("capture-list", cursor === null ? {} : { cursor }, signal),
      );
    },
    async reserve(manifest, signal) {
      const result = await request("capture-reserve", { manifest }, signal);
      return result === null || isId(result) ? result : invalidResponse();
    },
    async admit(intentId, metadata, signal) {
      const result = await request("capture-admit", { intentId, metadata }, signal);
      return result === "admitted" || result === "duplicate" || result === "stale"
        ? result
        : invalidResponse();
    },
  };
}
