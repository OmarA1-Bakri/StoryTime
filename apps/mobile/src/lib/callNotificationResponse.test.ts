import { afterEach, describe, expect, it, vi } from "vitest";
import {
  callNotificationEnvironment,
  listenForCallNotificationResponses,
  parseCallNotificationResponse,
} from "./callNotificationResponse";
import type { CallId } from "./foregroundCalls";

const defaultAction = "expo.modules.notifications.actions.DEFAULT";
const now = 1_800_000_000_000;
const payload = {
  kind: "incoming_call",
  version: 1,
  environment: "test",
  callId: "call_1",
  expiresAt: now + 10_000,
};
const ringing = {
  callId: payload.callId,
  role: "recipient",
  status: "RINGING",
  expiresAt: payload.expiresAt,
  version: 2,
  authorityRevision: 1,
  canAccept: true,
  canDecline: true,
  canAcknowledge: false,
  canCancel: false,
};

function tap(data: unknown = payload, actionIdentifier = defaultAction) {
  return { actionIdentifier, notification: { request: { content: { data } } } };
}

function deferred() {
  let finish!: (value: unknown) => void;
  const promise = new Promise<unknown>((resolve) => {
    finish = resolve;
  });
  return { promise, finish };
}

function fixture() {
  const startup = deferred();
  const unsubscribe = vi.fn();
  let receive: (response: unknown) => void = () => {};
  let active = true;
  let timestamp = now;
  const options = {
    source: {
      subscribe(next: typeof receive) {
        receive = next;
        return unsubscribe;
      },
      startup: () => startup.promise,
    },
    defaultAction,
    environment: "test" as const,
    handled: new Map<CallId, number>(),
    now: () => timestamp,
    isActive: () => active,
    read: vi.fn(async (_callId: CallId, _isCurrent: () => boolean): Promise<unknown> => ringing),
    open: vi.fn(),
  };
  return {
    ...options,
    start: () => listenForCallNotificationResponses(options),
    startup,
    unsubscribe,
    live: (value: unknown = tap()) => receive(value),
    lock: () => {
      active = false;
    },
    expire: () => {
      timestamp = payload.expiresAt;
    },
  };
}

async function settle() {
  await Promise.resolve();
  await Promise.resolve();
}

afterEach(() => vi.useRealTimers());

describe("call notification payload", () => {
  it("takes only the opaque call ID and expiry from a default action", () => {
    expect(parseCallNotificationResponse(tap(), defaultAction, "test", now)).toEqual({
      callId: payload.callId,
      expiresAt: payload.expiresAt,
    });
  });

  it.each([
    null,
    tap(null),
    tap(payload, "answer"),
    tap({ ...payload, kind: "story_reminder" }),
    tap({ ...payload, version: "1" }),
    tap({ ...payload, environment: "development" }),
    tap({ ...payload, environment: "production" }),
    tap({ ...payload, url: "storytime://call/incoming" }),
    tap({ ...payload, role: "recipient" }),
    tap({ ...payload, callId: "../call_1" }),
    tap({ ...payload, callId: "x".repeat(129) }),
    tap({ ...payload, expiresAt: now }),
    tap({ ...payload, expiresAt: String(payload.expiresAt) }),
    tap({ ...payload, expiresAt: Number.MAX_SAFE_INTEGER + 1 }),
  ])("rejects malformed or out-of-scope responses (%#)", (response) => {
    expect(parseCallNotificationResponse(response, defaultAction, "test", now)).toBeNull();
  });

  it("requires explicit development or test configuration", () => {
    expect(callNotificationEnvironment("development")).toBe("development");
    expect(callNotificationEnvironment("test")).toBe("test");
    for (const environment of [undefined, "production", "preview", ""]) {
      expect(callNotificationEnvironment(environment)).toBeNull();
    }
  });
});

describe("trusted incoming call notification responses", () => {
  it("deduplicates startup then live, including a remount in the same session", async () => {
    const f = fixture();
    const read = deferred();
    f.read.mockReturnValueOnce(read.promise);
    const stop = f.start();
    f.startup.finish(tap());
    await settle();
    f.live();
    expect(f.read).toHaveBeenCalledTimes(1);
    expect(f.open).not.toHaveBeenCalled();
    read.finish(ringing);
    await settle();
    expect(f.open.mock.calls).toEqual([[payload.callId]]);
    stop();
    const stopAgain = f.start();
    await settle();
    f.live();
    expect(f.read).toHaveBeenCalledTimes(1);
    expect(f.open).toHaveBeenCalledTimes(1);
    stopAgain();
  });

  it("prioritizes a live tap over an older startup response", async () => {
    const f = fixture();
    const stop = f.start();
    f.live();
    f.startup.finish(tap({ ...payload, callId: "call_old" }));
    await settle();
    expect(f.read).toHaveBeenCalledTimes(1);
    expect(f.open.mock.calls).toEqual([[payload.callId]]);
    stop();
  });

  it("ignores stale reads when a newer live tap supersedes them", async () => {
    const f = fixture();
    const older = deferred();
    const current = deferred();
    f.read.mockReturnValueOnce(older.promise).mockReturnValueOnce(current.promise);
    const stop = f.start();
    f.live(tap({ ...payload, callId: "call_old" }));
    f.live();
    expect(f.read.mock.calls[0]?.[1]()).toBe(false);
    older.finish({ ...ringing, callId: "call_old" });
    current.finish(ringing);
    await settle();
    expect(f.open.mock.calls).toEqual([[payload.callId]]);
    stop();
  });

  it.each([
    null,
    { ...ringing, role: "caller" },
    { ...ringing, callId: "different_call" },
    { ...ringing, status: "ACCEPTED" },
    { ...ringing, status: "CANCELLED" },
    { ...ringing, status: "MISSED" },
    { ...ringing, status: "DECLINED" },
    { ...ringing, expiresAt: now },
    { ...ringing, childSafetyRequested: true },
    { ...ringing, canAccept: false, canDecline: false },
    { ...ringing, canAccept: "true" },
  ])("does not route a denied, malformed, or ineligible read (%#)", async (view) => {
    const f = fixture();
    f.read.mockResolvedValueOnce(view);
    const stop = f.start();
    f.live();
    await settle();
    f.live();
    expect(f.read).toHaveBeenCalledTimes(1);
    expect(f.open).not.toHaveBeenCalled();
    stop();
  });

  it("can open an eligible notification still awaiting delivery acknowledgement", async () => {
    const f = fixture();
    f.read.mockResolvedValueOnce({
      ...ringing,
      status: "NOTIFYING",
      canAcknowledge: true,
      canAccept: false,
      canDecline: false,
    });
    const stop = f.start();
    f.live();
    await settle();
    expect(f.open.mock.calls).toEqual([[payload.callId]]);
    stop();
  });

  it.each(["boundary closed", "session teardown", "tap expired"])(
    "invalidates a pending result when %s",
    async (reason) => {
      const f = fixture();
      const pending = deferred();
      f.read.mockReturnValueOnce(pending.promise);
      const stop = f.start();
      f.live();
      if (reason === "boundary closed") f.lock();
      if (reason === "session teardown") stop();
      if (reason === "tap expired") f.expire();
      expect(f.read.mock.calls[0]?.[1]()).toBe(false);
      pending.finish(ringing);
      await settle();
      expect(f.open).not.toHaveBeenCalled();
      if (reason !== "session teardown") stop();
      expect(f.unsubscribe).toHaveBeenCalledTimes(1);
    },
  );

  it("leaves taps untouched while the adult boundary is closed", async () => {
    const f = fixture();
    f.lock();
    const stop = f.start();
    f.live();
    f.startup.finish(tap());
    await settle();
    expect(f.read).not.toHaveBeenCalled();
    expect(f.open).not.toHaveBeenCalled();
    stop();
  });

  it("discards a startup response that arrives after listener teardown", async () => {
    const f = fixture();
    const stop = f.start();
    stop();
    f.startup.finish(tap());
    await settle();
    expect(f.read).not.toHaveBeenCalled();
    expect(f.open).not.toHaveBeenCalled();
    expect(f.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("retries a transport failure with a fresh read and deduplicates during backoff", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.read.mockRejectedValueOnce(new Error("offline"));
    const stop = f.start();
    f.live();
    await settle();
    f.live();
    expect(f.read).toHaveBeenCalledTimes(1);
    expect(f.open).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(f.read).toHaveBeenCalledTimes(2);
    expect(f.open.mock.calls).toEqual([[payload.callId]]);
    stop();
  });

  it("bounds repeated transport failures", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.read.mockRejectedValue(new Error("offline"));
    const stop = f.start();
    f.live();
    await vi.runAllTimersAsync();
    expect(f.read).toHaveBeenCalledTimes(3);
    expect(f.open).not.toHaveBeenCalled();
    stop();
  });

  it.each(["expiry", "cleanup"])("skips retries after %s", async (reason) => {
    vi.useFakeTimers();
    const f = fixture();
    f.read.mockRejectedValueOnce(new Error("offline"));
    const stop = f.start();
    f.live();
    await settle();
    if (reason === "expiry") f.expire();
    if (reason === "cleanup") stop();
    f.startup.finish(tap());
    await vi.runAllTimersAsync();
    expect(f.read).toHaveBeenCalledTimes(1);
    expect(f.open).not.toHaveBeenCalled();
    if (reason === "expiry") stop();
    expect(f.unsubscribe).toHaveBeenCalledTimes(1);
  });
});
