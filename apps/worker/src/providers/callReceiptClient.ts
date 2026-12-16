import { z } from "zod";
import { normalizeConvexSiteUrl } from "../../../../packages/validators/src/serviceBoundary";
import type { CallNotificationRunnerDependencies } from "../callNotificationRunner";
import { CALL_RECEIPT_BATCH_LIMIT, type CallReceiptQueue } from "../callReceiptRunner";
import type { createCallNotificationClient } from "./callNotificationClient";

const MAX_RESPONSE_BYTES = 16_384;
const REQUEST_TIMEOUT_MS = 2_000;
const REQUEST_FAILED = "call_receipt_service_request_failed";

const opaqueId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const positiveInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const ticketId = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
const due = z.object({ receiptId: opaqueId, version: positiveInteger }).strict();
const fence = due.extend({ workerId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) });
const lease = fence.extend({ leaseExpiresAt: positiveInteger, ticketId });
const finish = fence.extend({
  outcome: z.enum([
    "pending",
    "provider_accepted",
    "provider_rejected",
    "unregistered",
    "unavailable",
  ]),
});
const dueBatch = z.array(due).max(CALL_RECEIPT_BATCH_LIMIT);
const optionalLease = lease.nullable();
const nullResponse = z.null();

type Operation = "persist" | "list-due" | "claim" | "finish";
type CallReceiptClient = CallReceiptQueue &
  Pick<CallNotificationRunnerDependencies<string>, "persistTicket">;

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

export function createCallReceiptClient({
  siteUrl,
  secret,
  environment,
  signal,
  fetchRequest = fetch,
}: Parameters<typeof createCallNotificationClient>[0]): CallReceiptClient {
  const origin = normalizeConvexSiteUrl(siteUrl, { allowLocal: true });
  if (
    !origin ||
    (environment !== "development" && environment !== "test") ||
    typeof secret !== "string" ||
    !/^[\x21-\x7E]{32,512}$/.test(secret)
  ) {
    throw new Error("call_receipt_service_configuration_invalid");
  }

  const base = new URL("/internal/call-receipt/", origin);
  const persist = z
    .object({
      environment: z.literal(environment),
      pushTokenRef: z.string().regex(/^pushref_[a-f0-9]{32}$/),
      jobId: opaqueId,
      dispatchKey: z.string().regex(/^[A-Za-z0-9_:-]{1,256}$/),
      ticketId,
      expiresAt: positiveInteger,
    })
    .strict();

  async function request<T>(
    operation: Operation,
    body: object,
    schema: z.ZodType<T>,
    cancellation?: AbortSignal,
  ): Promise<T> {
    const signals = [AbortSignal.timeout(REQUEST_TIMEOUT_MS)];
    if (signal) signals.push(signal);
    if (cancellation) signals.push(cancellation);
    const active = AbortSignal.any(signals);
    let onAbort: (() => void) | undefined;

    try {
      active.throwIfAborted();
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error(REQUEST_FAILED));
        active.addEventListener("abort", onAbort, { once: true });
      });
      const exchange = async () => {
        const response = await fetchRequest(new URL(operation, base), {
          method: "POST",
          headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
          body: JSON.stringify({ ...body, environment }),
          cache: "no-store",
          redirect: "error",
          signal: active,
        });
        return readJson(response, active);
      };
      const result = schema.parse(await Promise.race([aborted, exchange()]));
      active.throwIfAborted();
      return result;
    } catch {
      throw new Error(REQUEST_FAILED);
    } finally {
      if (onAbort) active.removeEventListener("abort", onAbort);
    }
  }

  function parseRequest<T>(schema: z.ZodType<T>, args: unknown): T {
    const parsed = schema.safeParse(args);
    if (!parsed.success) throw new Error(REQUEST_FAILED);
    return parsed.data;
  }

  return {
    async persistTicket(args) {
      await request("persist", parseRequest(persist, args), nullResponse);
    },
    listDue: (cancellation) => request("list-due", {}, dueBatch, cancellation),
    async claim(args, cancellation) {
      const expected = parseRequest(fence, args);
      const result = await request("claim", expected, optionalLease, cancellation);
      if (
        result &&
        (result.receiptId !== expected.receiptId ||
          result.workerId !== expected.workerId ||
          result.version !== expected.version + 1)
      ) {
        throw new Error(REQUEST_FAILED);
      }
      return result;
    },
    async finish(args, cancellation) {
      return request("finish", parseRequest(finish, args), nullResponse, cancellation);
    },
  };
}
