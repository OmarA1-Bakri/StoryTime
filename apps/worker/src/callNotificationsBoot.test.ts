import { once } from "node:events";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn() }));

const site = "https://fixture.convex.site";
const secret = "synthetic-notification-worker-credential";
const notificationPath = "/internal/call-notification/";
const receiptPath = "/internal/call-receipt/";
const sendPath = "/--/api/v2/push/send";
const getReceiptsPath = "/--/api/v2/push/getReceipts";
const start = 1_800_000_000_000;
const receiptDelay = 15 * 60_000;
const tokenRef = "pushref_" + "a".repeat(32);
const token = "ExpoPushToken[fixture_only]";
const ticketId = "d89ed6cc-0ef7-4dcc-9e69-734d10206de9";
const jobId = "fixture-job";
const receiptId = "fixture-receipt";
const dispatchKey = "fixture:dispatch";
const notification = {
  kind: "incoming_call",
  version: 1,
  environment: "test",
  callId: "fixture-call",
  expiresAt: start + 45_000,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("STORYTIME_WORKER_AUTOSTART", undefined);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("AI_MODE", "mock");
  vi.stubEnv("R2_BUCKET_PRIVATE", undefined);
  vi.stubEnv("STORYTIME_CALL_NOTIFICATIONS", "1");
  vi.stubEnv("CONVEX_SITE_URL", site);
  vi.stubEnv("CALL_NOTIFICATION_WORKER_SECRET", secret);
  vi.stubEnv("STORYTIME_REPLAY_ROOT", undefined);
  vi.stubEnv("STORYTIME_CHAPTER_COMPOSITION", undefined);
  vi.stubEnv("STORYTIME_CHAPTER_CAPTURE_IMPORT", undefined);
  vi.stubEnv("STORYTIME_CHAPTER_RETENTION", undefined);
  vi.stubEnv("STORYTIME_CHAPTER_PURGE", undefined);
  vi.stubEnv("CHAPTER_TURN_PROCESSING", undefined);
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.reject(new Error("Uninjected fetch"))),
  );
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.useFakeTimers();
  vi.setSystemTime(start);
  vi.mocked(delay).mockImplementation(async (ms, value, options) => {
    const clock = new EventTarget();
    const timer = setTimeout(() => clock.dispatchEvent(new Event("tick")), ms);
    try {
      await once(clock, "tick", options);
      return value;
    } finally {
      clearTimeout(timer);
    }
  });
});

afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Exchange = {
  url: URL;
  body: Record<string, unknown>;
  authorization: string | null;
  signal: AbortSignal | null | undefined;
};

function transport(respond: (exchange: Exchange) => Promise<unknown> | unknown) {
  const requests: Exchange[] = [];
  const fetchRequest = vi.fn<typeof fetch>(async (input, init) => {
    const exchange: Exchange = {
      url: new URL(String(input)),
      body: JSON.parse(String(init?.body)) as Exchange["body"],
      authorization: new Headers(init?.headers).get("authorization"),
      signal: init?.signal,
    };
    requests.push(exchange);
    return Response.json(await respond(exchange));
  });
  const matching = (path: string) => requests.filter(({ url }) => url.pathname === path);
  return { requests, fetchRequest, matching };
}

function dispatchTransport(
  mode:
    | "accepted"
    | "unregistered"
    | "send-lost"
    | "authorize-lost"
    | "heartbeat-lost"
    | "persist-lost",
) {
  let authorized = false;
  let receiptDueAt: number | undefined;
  return transport(({ url, body }) => {
    const lease = {
      jobId,
      workerId: body.workerId,
      version: Number(body.version) + 1,
      leaseExpiresAt: notification.expiresAt,
    };
    switch (url.pathname) {
      case notificationPath + "list-due":
        // Repeat the candidate to exercise the durable fence after ambiguous outcomes.
        return [{ jobId, version: 1 }];
      case notificationPath + "claim":
        return authorized ? null : lease;
      case notificationPath + "prepare":
        return {
          ...lease,
          idempotencyKey: dispatchKey,
          pushTokenRef: tokenRef,
          notification: {
            title: "StoryTime",
            body: "You have an incoming call.",
            data: notification,
          },
        };
      case notificationPath + "resolve":
        return { environment: "test", token };
      case notificationPath + "authorize-dispatch":
        authorized = true;
        if (mode === "authorize-lost") throw new Error(token);
        return lease;
      case notificationPath + "heartbeat":
        if (mode === "heartbeat-lost") throw new Error(token);
        return authorized && body.version === 4 ? lease : null;
      case sendPath:
        if (mode === "send-lost") throw new Error(token);
        return {
          data:
            mode === "unregistered"
              ? { status: "error", details: { error: "DeviceNotRegistered" } }
              : { status: "ok", id: ticketId },
        };
      case notificationPath + "compare-clear":
        return true;
      case receiptPath + "persist":
        if (mode === "persist-lost") throw new Error(ticketId);
        receiptDueAt = Date.now() + receiptDelay;
        return null;
      case receiptPath + "list-due":
        return receiptDueAt !== undefined && receiptDueAt <= Date.now()
          ? [{ receiptId, version: 1 }]
          : [];
      case receiptPath + "claim":
        return {
          receiptId,
          version: 2,
          workerId: body.workerId,
          leaseExpiresAt: Date.now() + 5_000,
          ticketId,
        };
      case getReceiptsPath:
        return { data: { [ticketId]: { status: "ok" } } };
      case receiptPath + "finish":
        receiptDueAt = undefined;
        return null;
      case notificationPath + "receipt":
        return null;
      default:
        throw new Error("Unexpected synthetic route");
    }
  });
}

async function startWorker(
  fetchRequest: typeof fetch,
  options: Pick<
    NonNullable<Parameters<typeof import("./index").bootWorker>[0]>,
    "submittedTurnSource"
  > = {},
) {
  const { bootWorker } = await import("./index");
  const listeners = () => [process.listeners("SIGINT"), process.listeners("SIGTERM")];
  const baseline = listeners();
  const stop = new AbortController();
  const running = bootWorker({ fetchRequest, signal: stop.signal, ...options });
  expect(running).toBeInstanceOf(Promise);
  return async () => {
    stop.abort();
    await running;
    expect(listeners()).toEqual(baseline);
    expect(vi.getTimerCount()).toBe(0);
  };
}

it.each([undefined, "0"])("makes no requests with the opt-in set to %s", async (flag) => {
  vi.stubEnv("STORYTIME_CALL_NOTIFICATIONS", flag);
  vi.stubEnv("CALL_NOTIFICATION_WORKER_SECRET", undefined);
  const { bootWorker } = await import("./index");
  const fetchRequest = vi.fn<typeof fetch>();
  expect(bootWorker({ fetchRequest })).toBeUndefined();
  expect(fetchRequest).not.toHaveBeenCalled();
});

it.each([
  ["STORYTIME_CALL_NOTIFICATIONS", "true"],
  ["APP_ENV", "production"],
  ["APP_ENV", "preview"],
  ["APP_ENV", undefined],
  ["NODE_ENV", "production"],
  ["CALL_NOTIFICATION_WORKER_SECRET", undefined],
  ["CALL_NOTIFICATION_WORKER_SECRET", "short"],
  ["CONVEX_SITE_URL", undefined],
  ["CONVEX_SITE_URL", "https://invalid.example"],
] as const)("rejects invalid opt-in configuration for %s before network", async (name, value) => {
  vi.stubEnv("AI_MODE", "live");
  vi.stubEnv(name, value);
  const { bootWorker } = await import("./index");
  const fetchRequest = vi.fn<typeof fetch>();
  expect(() => bootWorker({ fetchRequest })).toThrow(/call_notification_\w*_configuration_invalid/);
  expect(fetchRequest).not.toHaveBeenCalled();
  expect(delay).not.toHaveBeenCalled();
});

it.each([
  ["R2_BUCKET_PRIVATE", "fixture-bucket"],
  ["STORYTIME_REPLAY_ROOT", undefined],
] as const)(
  "preserves the chapter sandbox guard for %s before any loop starts",
  async (name, value) => {
    vi.stubEnv("STORYTIME_CHAPTER_PURGE", "1");
    vi.stubEnv("CHAPTER_PURGE_WORKER_SECRET", "synthetic-purge-worker-credential-only");
    vi.stubEnv("STORYTIME_REPLAY_ROOT", resolve("synthetic-unused-replay-root"));
    vi.stubEnv(name, value);
    const { bootWorker } = await import("./index");
    const fetchRequest = vi.fn<typeof fetch>();
    expect(() => bootWorker({ fetchRequest })).toThrow(
      "chapter_worker_sandbox_configuration_invalid",
    );
    expect(fetchRequest).not.toHaveBeenCalled();
    expect(delay).not.toHaveBeenCalled();
  },
);

it("boots without media configuration, sends one minimal prompt, and later polls the persisted ticket", async () => {
  const { fetchRequest, matching, requests } = dispatchTransport("accepted");
  const shutdown = await startWorker(fetchRequest);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(
      requests.map(({ url }) => url.pathname).filter((path) => path !== receiptPath + "list-due"),
    ).toEqual(
      ["list-due", "claim", "prepare", "resolve", "authorize-dispatch", "heartbeat"]
        .map((path) => notificationPath + path)
        .concat([sendPath, receiptPath + "persist", notificationPath + "receipt"]),
    );
    expect(matching(notificationPath + "resolve").map(({ body }) => body)).toEqual([
      { environment: "test", pushTokenRef: tokenRef },
    ]);
    expect(matching(sendPath)).toEqual([
      expect.objectContaining({
        authorization: null,
        body: {
          to: token,
          title: "StoryTime",
          body: "You have an incoming call.",
          expiration: notification.expiresAt / 1_000,
          data: notification,
        },
      }),
    ]);
    expect(matching(receiptPath + "persist").map(({ body }) => body)).toEqual([
      {
        environment: "test",
        pushTokenRef: tokenRef,
        jobId,
        dispatchKey,
        ticketId,
        expiresAt: notification.expiresAt,
      },
    ]);
    expect(matching(notificationPath + "heartbeat").map(({ body }) => body)).toEqual([
      { environment: "test", jobId, version: 4, workerId: expect.any(String) },
    ]);
    expect(matching(notificationPath + "receipt").map(({ body }) => body)).toEqual([
      { ...matching(notificationPath + "heartbeat")[0]!.body, version: 5, outcome: "accepted" },
    ]);
    expect(matching(getReceiptsPath)).toHaveLength(0);

    vi.setSystemTime(start + receiptDelay - 30_000);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(matching(getReceiptsPath)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(
      matching(getReceiptsPath).map(({ authorization, body }) => ({ authorization, body })),
    ).toEqual([{ authorization: null, body: { ids: [ticketId] } }]);
    expect(matching(receiptPath + "finish").map(({ body }) => body)).toEqual([
      {
        environment: "test",
        receiptId,
        version: 2,
        workerId: expect.any(String),
        outcome: "provider_accepted",
      },
    ]);
    expect(matching(sendPath)).toHaveLength(1);
    expect(
      requests
        .filter(({ url }) => url.origin === site)
        .every(
          ({ authorization, body }) =>
            authorization === `Bearer ${secret}` && body.environment === "test",
        ),
    ).toBe(true);
    expect(console.warn).not.toHaveBeenCalled();
  } finally {
    await shutdown();
  }
});

it.each([
  ["authorize-lost", 0, []],
  ["heartbeat-lost", 0, []],
  ["send-lost", 1, ["unknown"]],
  ["persist-lost", 1, ["accepted"]],
] as const)(
  "does not resend after %s when the next batch redelivers the candidate",
  async (mode, sends, outcomes) => {
    const { fetchRequest, matching } = dispatchTransport(mode);
    const shutdown = await startWorker(fetchRequest);
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      expect(matching(notificationPath + "claim")).toHaveLength(2);
      expect(matching(notificationPath + "authorize-dispatch")).toHaveLength(1);
      expect(matching(notificationPath + "heartbeat")).toHaveLength(
        mode === "authorize-lost" ? 0 : 1,
      );
      expect(matching(sendPath)).toHaveLength(sends);
      if (sends === 0) expect(matching(receiptPath + "persist")).toHaveLength(0);
      expect(matching(notificationPath + "receipt").map(({ body }) => body.outcome)).toEqual(
        outcomes,
      );
      expect(vi.mocked(console.warn).mock.calls).toEqual(
        mode === "persist-lost"
          ? [
              [
                JSON.stringify({
                  level: "warn",
                  message: "Call notification worker",
                  event: "dispatch_unavailable",
                }),
              ],
            ]
          : [],
      );
    } finally {
      await shutdown();
    }
  },
);

it("compare-clears only the resolved reference on an unregistered send", async () => {
  const { fetchRequest, matching } = dispatchTransport("unregistered");
  const shutdown = await startWorker(fetchRequest);
  try {
    await vi.advanceTimersByTimeAsync(2_000);
    expect(matching(notificationPath + "compare-clear").map(({ body }) => body)).toEqual([
      { environment: "test", pushTokenRef: tokenRef },
    ]);
    expect(matching(receiptPath + "persist")).toHaveLength(0);
    expect(matching(sendPath)).toHaveLength(1);
  } finally {
    await shutdown();
  }
});

it("aborts both in-flight requests, removes shutdown listeners, and schedules no more work", async () => {
  const { fetchRequest, requests } = transport(async ({ signal }) => {
    await once(new EventTarget(), "never", { signal: signal ?? undefined });
  });
  const shutdown = await startWorker(fetchRequest);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(requests.map(({ url }) => url.pathname)).toEqual([
      notificationPath + "list-due",
      receiptPath + "list-due",
    ]);
  } finally {
    await shutdown();
  }
  expect(requests.every(({ signal }) => signal?.aborted)).toBe(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(requests).toHaveLength(2);
  expect(console.warn).not.toHaveBeenCalled();
});

it("runs both loops alongside the synthetic turn and media workers with one shutdown", async () => {
  vi.stubEnv("APP_ENV", "development");
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("STORYTIME_CHAPTER_PURGE", "1");
  vi.stubEnv("STORYTIME_REPLAY_ROOT", resolve("synthetic-unused-replay-root"));
  vi.stubEnv("CHAPTER_PURGE_WORKER_SECRET", "synthetic-purge-worker-credential-only");
  vi.stubEnv("CHAPTER_TURN_PROCESSING", "synthetic");
  vi.stubEnv("CHAPTER_TURN_WORKER_SECRET", "synthetic-turn-worker-credential-only");
  const { fetchRequest, requests } = transport(({ url }) =>
    url.pathname === "/internal/chapter-turn/list-ready" ? { jobIds: [] } : [],
  );
  const shutdown = await startWorker(fetchRequest, { submittedTurnSource: vi.fn() });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(requests.map(({ url }) => url.pathname)).toEqual([
      notificationPath + "list-due",
      receiptPath + "list-due",
      "/internal/chapter-turn/list-ready",
      "/internal/chapter-purge/list-ready",
    ]);
    expect(requests.slice(0, 2).map(({ body }) => body.environment)).toEqual([
      "development",
      "development",
    ]);
    expect(console.warn).not.toHaveBeenCalled();
  } finally {
    await shutdown();
  }
});
