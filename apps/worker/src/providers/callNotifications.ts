type Environment = "development" | "test";

export type CallPrompt = {
  kind: "incoming_call";
  version: 1;
  environment: Environment;
  callId: string;
  expiresAt: number;
};

export type PreparedCallPrompt = {
  pushTokenRef: string;
  dispatchKey: string;
  notification: CallPrompt;
};

export type CallPromptSendResult =
  | { outcome: "accepted"; ticketId: string }
  | { outcome: "unknown" }
  | { outcome: "retryable"; reason: "resolver_unavailable" | "rate_limited" }
  | { outcome: "unregistered" }
  | {
      outcome: "skipped";
      reason: "invalid" | "expired" | "target_unavailable" | "dispatch_denied";
    };

export type CallPromptReceiptResult =
  | { outcome: "provider_accepted" }
  | { outcome: "pending" }
  | { outcome: "unregistered" }
  | { outcome: "provider_rejected" }
  | { outcome: "unavailable" };

type Dependencies = {
  environment: Environment;
  resolveToken: (
    target: { environment: Environment; pushTokenRef: string },
    signal: AbortSignal,
  ) => Promise<{ environment: Environment; token: string } | null>;
  /** Consume the exact prepared fence once, with current call/device authority checked atomically. */
  confirmDispatch: (prompt: Readonly<PreparedCallPrompt>, signal: AbortSignal) => Promise<boolean>;
  fetchRequest: typeof fetch;
  now?: () => number;
  deadlineSignal?: () => AbortSignal;
};

const EXPO_ENDPOINT = "https://exp.host/--/api/v2/push/";
const MAX_PROMPT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 2_000;
const MAX_RESPONSE_BYTES = 8_192;
const OPAQUE_ID = /^[A-Za-z0-9_-]{1,256}$/;
const DISPATCH_KEY = /^[A-Za-z0-9_:-]{1,256}$/;
const TOKEN_REF = /^pushref_[a-f0-9]{32}$/;
const EXPO_TOKEN = /^(?:Expo|Exponent)PushToken\[[A-Za-z0-9_-]{1,128}\]$/;
const TICKET_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parsePrompt(input: unknown, environment: Environment): PreparedCallPrompt | undefined {
  const prepared = record(input);
  const prompt = record(prepared?.notification);
  if (
    !prepared ||
    typeof prepared.pushTokenRef !== "string" ||
    !TOKEN_REF.test(prepared.pushTokenRef) ||
    typeof prepared.dispatchKey !== "string" ||
    !DISPATCH_KEY.test(prepared.dispatchKey) ||
    !prompt ||
    Object.keys(prompt).length !== 5 ||
    prompt.kind !== "incoming_call" ||
    prompt.version !== 1 ||
    prompt.environment !== environment ||
    typeof prompt.callId !== "string" ||
    !OPAQUE_ID.test(prompt.callId) ||
    typeof prompt.expiresAt !== "number" ||
    !Number.isSafeInteger(prompt.expiresAt)
  ) {
    return undefined;
  }
  return Object.freeze({
    pushTokenRef: prepared.pushTokenRef,
    dispatchKey: prepared.dispatchKey,
    notification: Object.freeze({
      kind: "incoming_call",
      version: 1,
      environment,
      callId: prompt.callId,
      expiresAt: prompt.expiresAt,
    }),
  });
}

async function withAbort<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error("call_notification_interrupted"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([aborted, work()]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (signal.aborted || Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) {
    void response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const cancelBody = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", cancelBody, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let body = "";
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return JSON.parse(body + decoder.decode());
      bytes += chunk.value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) return undefined;
      body += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    signal.removeEventListener("abort", cancelBody);
    cancelBody();
    reader.releaseLock();
  }
}

function errorCode(item: Record<string, unknown> | undefined): unknown {
  return record(item?.details)?.error;
}

function parseTicket(status: number, body: unknown): CallPromptSendResult {
  const envelope = record(body);
  const errors = envelope?.errors;
  if (
    status === 429 &&
    envelope?.data === undefined &&
    Array.isArray(errors) &&
    errors.length === 1 &&
    record(errors[0])?.code === "TOO_MANY_REQUESTS"
  ) {
    return { outcome: "retryable", reason: "rate_limited" };
  }
  if (status !== 200 || errors !== undefined) return { outcome: "unknown" };
  const data = envelope?.data;
  const ticket = record(Array.isArray(data) && data.length === 1 ? data[0] : data);
  if (
    ticket?.status === "ok" &&
    ticket.details === undefined &&
    typeof ticket.id === "string" &&
    TICKET_ID.test(ticket.id)
  ) {
    return { outcome: "accepted", ticketId: ticket.id };
  }
  if (ticket?.status === "error" && ticket.id === undefined) {
    if (errorCode(ticket) === "DeviceNotRegistered") return { outcome: "unregistered" };
  }
  return { outcome: "unknown" };
}

function parseReceipt(status: number, body: unknown, ticketId: string): CallPromptReceiptResult {
  const envelope = record(body);
  const receipts = record(envelope?.data);
  if (status !== 200 || envelope?.errors !== undefined || !receipts) {
    return { outcome: "unavailable" };
  }
  const ids = Object.keys(receipts);
  if (ids.length === 0) return { outcome: "pending" };
  if (ids.length !== 1 || ids[0] !== ticketId) return { outcome: "unavailable" };
  const receipt = record(receipts[ticketId]);
  if (receipt?.status === "ok" && receipt.details === undefined)
    return { outcome: "provider_accepted" };
  if (receipt?.status === "error" && typeof errorCode(receipt) === "string") {
    return {
      outcome: errorCode(receipt) === "DeviceNotRegistered" ? "unregistered" : "provider_rejected",
    };
  }
  return { outcome: "unavailable" };
}

export function createExpoCallNotifications({
  environment,
  resolveToken,
  confirmDispatch,
  fetchRequest,
  now = Date.now,
  deadlineSignal = () => AbortSignal.timeout(REQUEST_TIMEOUT_MS),
}: Dependencies) {
  if (environment !== "development" && environment !== "test") {
    throw new Error("call_notification_environment_invalid");
  }

  function operationSignal(signal: AbortSignal): AbortSignal {
    return AbortSignal.any([signal, deadlineSignal()]);
  }

  async function post(path: "send" | "getReceipts", body: object, signal: AbortSignal) {
    return withAbort(signal, async () => {
      const response = await fetchRequest(EXPO_ENDPOINT + path, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify(body),
        cache: "no-store",
        redirect: "error",
        signal,
      });
      return { status: response.status, body: await readJson(response, signal) };
    });
  }

  function promptWindow(expiresAt: number): "invalid" | "expired" | "open" {
    const timestamp = now();
    if (!Number.isSafeInteger(timestamp) || expiresAt - timestamp > MAX_PROMPT_MS) return "invalid";
    // Expo accepts whole Unix seconds. Round down to keep the provider deadline inside the call window.
    return Math.floor(expiresAt / 1_000) * 1_000 > timestamp ? "open" : "expired";
  }

  return {
    async send(input: unknown, cancellation: AbortSignal): Promise<CallPromptSendResult> {
      const prepared = parsePrompt(input, environment);
      if (!prepared) return { outcome: "skipped", reason: "invalid" };
      const { notification, pushTokenRef } = prepared;
      const initialWindow = promptWindow(notification.expiresAt);
      if (initialWindow !== "open") return { outcome: "skipped", reason: initialWindow };
      const signal = operationSignal(cancellation);
      if (signal.aborted) return { outcome: "skipped", reason: "dispatch_denied" };

      let target;
      try {
        target = await withAbort(signal, () => resolveToken({ environment, pushTokenRef }, signal));
      } catch {
        return cancellation.aborted
          ? { outcome: "skipped", reason: "dispatch_denied" }
          : { outcome: "retryable", reason: "resolver_unavailable" };
      }
      if (
        target?.environment !== environment ||
        typeof target.token !== "string" ||
        !EXPO_TOKEN.test(target.token)
      ) {
        return { outcome: "skipped", reason: "target_unavailable" };
      }
      const token = target.token;
      try {
        const permitted = await withAbort(signal, () => confirmDispatch(prepared, signal));
        if (permitted !== true || signal.aborted)
          return { outcome: "skipped", reason: "dispatch_denied" };
      } catch {
        return { outcome: "skipped", reason: "dispatch_denied" };
      }

      const finalWindow = promptWindow(notification.expiresAt);
      if (finalWindow !== "open") return { outcome: "skipped", reason: finalWindow };
      try {
        const result = await post(
          "send",
          {
            to: token,
            title: "StoryTime",
            body: "You have an incoming call.",
            expiration: Math.floor(notification.expiresAt / 1_000),
            data: notification,
          },
          signal,
        );
        return parseTicket(result.status, result.body);
      } catch {
        // No proof that Expo rejected the submission. The queue must not resend.
        return { outcome: "unknown" };
      }
    },

    async getReceipt(
      ticketId: string,
      cancellation: AbortSignal,
    ): Promise<CallPromptReceiptResult> {
      if (typeof ticketId !== "string" || !TICKET_ID.test(ticketId))
        return { outcome: "unavailable" };
      try {
        const result = await post(
          "getReceipts",
          { ids: [ticketId] },
          operationSignal(cancellation),
        );
        return parseReceipt(result.status, result.body, ticketId);
      } catch {
        return { outcome: "unavailable" };
      }
    },
  };
}
