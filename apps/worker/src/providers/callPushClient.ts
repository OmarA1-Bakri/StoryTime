import { z } from "zod";
import { normalizeConvexSiteUrl } from "../../../../packages/validators/src/serviceBoundary";
import type { CallNotificationRunnerDependencies } from "../callNotificationRunner";
import type { createCallNotificationClient } from "./callNotificationClient";

const MAX_RESPONSE_BYTES = 16_384;
const REQUEST_TIMEOUT_MS = 2_000;
const REQUEST_FAILED = "call_notification_service_request_failed";

type CallPushCallbacks = Pick<
  CallNotificationRunnerDependencies<string>,
  "resolveToken" | "clearUnregisteredReference"
>;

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

export function createCallPushClient({
  siteUrl,
  secret,
  environment,
  signal,
  fetchRequest = fetch,
}: Parameters<typeof createCallNotificationClient>[0]): CallPushCallbacks {
  const origin = normalizeConvexSiteUrl(siteUrl, { allowLocal: true });
  if (
    !origin ||
    (environment !== "development" && environment !== "test") ||
    typeof secret !== "string" ||
    !/^[\x21-\x7E]{32,512}$/.test(secret)
  ) {
    throw new Error("call_notification_service_configuration_invalid");
  }

  const base = new URL("/internal/call-notification/", origin);
  const targetSchema = z
    .object({
      environment: z.literal(environment),
      pushTokenRef: z.string().regex(/^pushref_[a-f0-9]{32}$/),
    })
    .strict();
  const destinationSchema = z
    .object({
      environment: z.literal(environment),
      token: z.string().regex(/^(?:Expo|Exponent)PushToken\[[A-Za-z0-9_-]{1,128}\]$/),
    })
    .strict()
    .nullable();
  const clearedSchema = z.boolean();

  async function request<T>(
    operation: "resolve" | "compare-clear",
    target: z.infer<typeof targetSchema>,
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
      const body = targetSchema.parse(target);
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error(REQUEST_FAILED));
        active.addEventListener("abort", onAbort, { once: true });
      });
      const exchange = async () => {
        const response = await fetchRequest(new URL(operation, base), {
          method: "POST",
          headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
          body: JSON.stringify(body),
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

  return {
    resolveToken: (target, cancellation) =>
      request("resolve", target, destinationSchema, cancellation),
    async clearUnregisteredReference(target) {
      await request("compare-clear", target, clearedSchema);
    },
  };
}
