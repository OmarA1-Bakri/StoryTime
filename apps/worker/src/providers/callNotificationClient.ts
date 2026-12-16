import { z } from "zod";
import { normalizeConvexSiteUrl } from "../../../../packages/validators/src/serviceBoundary";
import type { CallNotificationQueue } from "../callNotificationRunner";

const MAX_RESPONSE_BYTES = 16_384;
const REQUEST_TIMEOUT_MS = 2_000;
const REQUEST_FAILED = "call_notification_service_request_failed";

const environmentSchema = z.enum(["development", "test"]);
const opaqueId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const timestamp = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const due = z.object({ jobId: opaqueId, version: timestamp }).strict();
const fence = due.extend({ workerId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) });
const lease = fence.extend({ leaseExpiresAt: timestamp });
const prepared = lease.extend({
  idempotencyKey: z.string().regex(/^[A-Za-z0-9_:-]{1,256}$/),
  pushTokenRef: z.string().regex(/^pushref_[a-f0-9]{32}$/),
  notification: z
    .object({
      title: z.literal("StoryTime"),
      body: z.literal("You have an incoming call."),
      data: z
        .object({
          kind: z.literal("incoming_call"),
          version: z.literal(1),
          environment: environmentSchema,
          callId: opaqueId,
          expiresAt: timestamp,
        })
        .strict(),
    })
    .strict(),
});
const receipt = fence.extend({ outcome: z.enum(["accepted", "unknown", "retryable"]) });
const empty = z.object({}).strict();
const dueBatch = z.array(due).max(16);
const optionalLease = lease.nullable();
const optionalPrepared = prepared.nullable();
const nullResponse = z.null();

type Environment = z.infer<typeof environmentSchema>;
type Fence = z.infer<typeof fence>;
type Lease = z.infer<typeof lease>;
type Operation = "list-due" | "claim" | "heartbeat" | "prepare" | "authorize-dispatch" | "receipt";

function invalidResponse(): never {
  throw new Error(REQUEST_FAILED);
}

function validateFence<T extends Lease>(result: T | null, expected: Fence): T | null {
  if (
    result &&
    (result.jobId !== expected.jobId ||
      result.workerId !== expected.workerId ||
      result.version !== expected.version + 1)
  ) {
    return invalidResponse();
  }
  return result;
}

async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (
    signal.aborted ||
    response.status !== 200 ||
    response.redirected ||
    Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES
  ) {
    void response.body?.cancel().catch(() => undefined);
    return invalidResponse();
  }
  const reader = response.body?.getReader();
  if (!reader) return invalidResponse();
  const cancelBody = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", cancelBody, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let body = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) return JSON.parse(body + decoder.decode());
      bytes += chunk.value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) return invalidResponse();
      body += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    signal.removeEventListener("abort", cancelBody);
    cancelBody();
    reader.releaseLock();
  }
}

export function createCallNotificationClient({
  siteUrl,
  secret,
  environment,
  signal,
  fetchRequest = fetch,
}: {
  siteUrl: string;
  secret: string;
  environment: Environment;
  signal?: AbortSignal;
  fetchRequest?: typeof fetch;
}): CallNotificationQueue<string> {
  const origin = normalizeConvexSiteUrl(siteUrl, { allowLocal: true });
  if (
    !origin ||
    !environmentSchema.safeParse(environment).success ||
    !/^[\x21-\x7E]{32,512}$/.test(secret)
  ) {
    throw new Error("call_notification_service_configuration_invalid");
  }
  const base = new URL("/internal/call-notification/", origin);

  async function request<T>(
    operation: Operation,
    body: object,
    responseSchema: z.ZodType<T>,
  ): Promise<T> {
    const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let onAbort: () => void = () => undefined;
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
          body: JSON.stringify({ environment, ...body }),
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
      return invalidResponse();
    } finally {
      active.removeEventListener("abort", onAbort);
    }
  }

  function parseRequest<T>(schema: z.ZodType<T>, args: unknown): T {
    const parsed = schema.safeParse(args);
    return parsed.success ? parsed.data : invalidResponse();
  }

  async function leaseOperation(
    operation: "claim" | "heartbeat" | "authorize-dispatch",
    args: Fence,
  ) {
    const expected = parseRequest(fence, args);
    return validateFence(await request(operation, expected, optionalLease), expected);
  }

  return {
    async listDue(args) {
      return request("list-due", parseRequest(empty, args), dueBatch);
    },
    claim: (args) => leaseOperation("claim", args),
    heartbeat: (args) => leaseOperation("heartbeat", args),
    async prepare(args) {
      const expected = parseRequest(fence, args);
      const result = validateFence(await request("prepare", expected, optionalPrepared), expected);
      if (
        result &&
        (result.notification.data.environment !== environment ||
          result.leaseExpiresAt > result.notification.data.expiresAt)
      ) {
        return invalidResponse();
      }
      return result;
    },
    authorizeDispatch: (args) => leaseOperation("authorize-dispatch", args),
    async receipt(args) {
      return request("receipt", parseRequest(receipt, args), nullResponse);
    },
  };
}
