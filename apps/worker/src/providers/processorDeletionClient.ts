import { z } from "zod";
import { chapterPurgeFenceSchema } from "../../../../packages/validators/src/chapterPurge";
import {
  processorDeletionResultSchema,
  processorDeletionTaskSchema,
} from "../../../../packages/validators/src/processorDeletion";
import { normalizeConvexSiteUrl } from "../../../../packages/validators/src/serviceBoundary";
import type { ProcessorDeletionQueue } from "../jobs/processorDeletion";

const MAX_RESPONSE_BYTES = 16_384;
const REQUEST_TIMEOUT_MS = 8_000;
const REQUEST_FAILED = "processor_deletion_service_request_failed";

type Operation = "claim" | "authorize" | "heartbeat" | "settle";
export type ProcessorDeletionLease = z.infer<typeof chapterPurgeFenceSchema>;
export type ProcessorDeletionClient = ProcessorDeletionQueue<ProcessorDeletionLease> & {
  heartbeat(lease: ProcessorDeletionLease, signal: AbortSignal): Promise<boolean>;
};

async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (
    signal.aborted ||
    response.status !== 200 ||
    response.redirected ||
    !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "") ||
    Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES
  ) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(REQUEST_FAILED);
  }

  const reader = response.body?.getReader();
  if (!reader) throw new Error(REQUEST_FAILED);
  const cancel = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let body = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) return JSON.parse(body + decoder.decode());
      bytes += chunk.value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new Error(REQUEST_FAILED);
      body += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

export function createProcessorDeletionClient({
  environment,
  siteUrl,
  secret,
  deletionId,
  fetchRequest = fetch,
}: {
  environment: string | undefined;
  siteUrl: string | undefined;
  secret: string | undefined;
  deletionId: string;
  fetchRequest?: typeof fetch;
}): ProcessorDeletionClient {
  const origin = normalizeConvexSiteUrl(siteUrl, { allowLocal: true });
  const boundDeletion = chapterPurgeFenceSchema.shape.deletionId.safeParse(deletionId);
  if (
    (environment !== "development" && environment !== "test") ||
    !origin ||
    typeof secret !== "string" ||
    secret.length < 32 ||
    secret.length > 512 ||
    /[^\x21-\x7E]/.test(secret) ||
    !boundDeletion.success
  ) {
    throw new Error("processor_deletion_service_configuration_invalid");
  }

  const base = new URL("/internal/processor-deletion/", origin);
  const authorization = `Bearer ${secret}`;
  const leaseCommand = z
    .object({
      lease: chapterPurgeFenceSchema.refine((lease) => lease.deletionId === boundDeletion.data),
    })
    .strict();
  const settleCommand = leaseCommand
    .extend({ result: processorDeletionResultSchema })
    .refine(({ lease, result }) => lease.attempt === result.attempt);
  const claimReply = leaseCommand
    .extend({ phase: z.enum(["request", "verify"]), task: processorDeletionTaskSchema })
    .refine(({ lease, task }) => lease.attempt === task.attempt)
    .nullable();

  function call<Request, Result>(
    operation: Operation,
    commandSchema: z.ZodType<Request>,
    responseSchema: z.ZodType<Result>,
  ) {
    const endpoint = new URL(operation, base);
    return async (command: Request, signal: AbortSignal): Promise<Result> => {
      const active = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
      let onAbort: (() => void) | undefined;
      try {
        active.throwIfAborted();
        const body = JSON.stringify(commandSchema.parse(command));
        active.throwIfAborted();
        const aborted = new Promise<never>((_, reject) => {
          onAbort = () => reject(new Error(REQUEST_FAILED));
          active.addEventListener("abort", onAbort, { once: true });
        });
        const exchange = async () => {
          const response = await fetchRequest(endpoint, {
            method: "POST",
            headers: { authorization, "content-type": "application/json" },
            body,
            cache: "no-store",
            redirect: "error",
            signal: active,
          });
          return readJson(response, active);
        };
        const result = responseSchema.parse(await Promise.race([aborted, exchange()]));
        active.throwIfAborted();
        return result;
      } catch {
        throw new Error(REQUEST_FAILED);
      } finally {
        if (onAbort) active.removeEventListener("abort", onAbort);
      }
    };
  }

  const claim = call(
    "claim",
    z.object({ deletionId: z.literal(boundDeletion.data) }).strict(),
    claimReply,
  );
  const authorize = call("authorize", leaseCommand, z.boolean());
  const heartbeat = call("heartbeat", leaseCommand, z.boolean());
  const settle = call("settle", settleCommand, z.enum(["committed", "duplicate", "stale"]));
  return {
    claim: (signal) => claim({ deletionId: boundDeletion.data }, signal),
    authorize: (lease, signal) => authorize({ lease }, signal),
    heartbeat: (lease, signal) => heartbeat({ lease }, signal),
    settle: (lease, result, signal) => settle({ lease, result }, signal),
  };
}
