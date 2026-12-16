import { callActions, incomingCallKey, parseCallView, type CallId } from "./foregroundCalls";

export function callNotificationEnvironment(value: string | undefined) {
  return value === "development" || value === "test" ? value : null;
}

type CallNotificationEnvironment = NonNullable<ReturnType<typeof callNotificationEnvironment>>;
type CallPrompt = { callId: CallId; expiresAt: number };
type ResponseSource = {
  subscribe: (receive: (response: unknown) => void) => () => void;
  startup: () => Promise<unknown>;
};
const payloadKeys = new Set(["kind", "version", "environment", "callId", "expiresAt"]);

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function parseCallNotificationResponse(
  response: unknown,
  defaultAction: string,
  environment: CallNotificationEnvironment,
  now: number,
): CallPrompt | null {
  const action = record(response);
  if (action?.actionIdentifier !== defaultAction) return null;
  const request = record(record(action.notification)?.request);
  const data = record(record(request?.content)?.data);
  if (
    !data ||
    Object.keys(data).length !== payloadKeys.size ||
    Object.keys(data).some((key) => !payloadKeys.has(key)) ||
    data.kind !== "incoming_call" ||
    data.version !== 1 ||
    data.environment !== environment ||
    typeof data.callId !== "string" ||
    typeof data.expiresAt !== "number" ||
    !Number.isSafeInteger(data.expiresAt) ||
    data.expiresAt <= now
  ) {
    return null;
  }
  const callId = incomingCallKey({ callId: data.callId });
  return callId ? { callId, expiresAt: data.expiresAt } : null;
}

const retryDelays = [1_000, 3_000];

export function listenForCallNotificationResponses({
  source,
  defaultAction,
  environment,
  handled,
  isActive,
  read,
  open,
  now = Date.now,
}: {
  source: ResponseSource;
  defaultAction: string;
  environment: CallNotificationEnvironment;
  handled: Map<CallId, number>;
  isActive: () => boolean;
  read: (callId: CallId, isCurrent: () => boolean) => Promise<unknown>;
  open: (callId: CallId) => void;
  now?: () => number;
}) {
  let stopped = false;
  let liveReceived = false;
  let pending: CallPrompt | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;

  async function resolve(prompt: CallPrompt, attempt = 0) {
    const current = () => !stopped && pending === prompt && isActive() && now() < prompt.expiresAt;
    if (!current()) return;
    let raw: unknown;
    try {
      raw = await read(prompt.callId, current);
    } catch {
      if (!current()) return;
      const delay = retryDelays[attempt];
      if (delay !== undefined && now() + delay < prompt.expiresAt) {
        retry = setTimeout(() => void resolve(prompt, attempt + 1), delay);
        return;
      }
      pending = null;
      return;
    }
    if (!current()) return;
    pending = null;
    handled.set(prompt.callId, prompt.expiresAt);
    const view = parseCallView(raw);
    if (!view || view.callId !== prompt.callId || view.childSafetyRequested) return;
    const actions = callActions(view, now());
    if (actions.acknowledge || actions.accept || actions.decline) open(view.callId);
  }

  function receive(response: unknown, live: boolean) {
    if (stopped || !isActive()) return;
    const timestamp = now();
    const prompt = parseCallNotificationResponse(response, defaultAction, environment, timestamp);
    if (!prompt) return;
    if (live) liveReceived = true;
    for (const [callId, expiresAt] of handled) {
      if (expiresAt <= timestamp) handled.delete(callId);
    }
    if (
      handled.has(prompt.callId) ||
      (pending?.callId === prompt.callId && pending.expiresAt > timestamp)
    ) {
      return;
    }
    clearTimeout(retry);
    pending = prompt;
    void resolve(prompt);
  }

  const unsubscribe = source.subscribe((response) => receive(response, true));
  void source.startup().then(
    (response) => {
      if (!liveReceived) receive(response, false);
    },
    () => {}, // Live taps can still be received if the startup read fails.
  );
  return () => {
    stopped = true;
    clearTimeout(retry);
    unsubscribe();
  };
}
