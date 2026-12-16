import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SyntheticProcessorDeletionRecord } from "../providers/processorDeletion";

vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn() }));

const site = "https://fixture.convex.site";
const secret = "synthetic-processor-worker-credential";
const deletionId = "fixture-deletion";
const targetId = "fixture-target";
const targetDigest = "a".repeat(64);
const operationDigest = "b".repeat(64);
const base = "/internal/processor-deletion/";

function claim(attempt: number, phase: "request" | "verify" = "request") {
  return {
    lease: { deletionId, targetId, attempt },
    phase,
    task: { targetDigest, operationDigest, attempt, mode: "delete" },
  };
}

function fixture() {
  const record: SyntheticProcessorDeletionRecord = {
    targetDigest,
    mode: "delete",
    requestState: "executed",
    requested: false,
    absenceVerified: false,
  };
  const records = new Map([[operationDigest, record]]);
  return { record, processorDeletion: { deletionId, records } };
}

type Exchange = { operation: string; body: unknown; signal: AbortSignal | null | undefined };

function transport(respond: (exchange: Exchange) => unknown) {
  const exchanges: Exchange[] = [];
  const fetchRequest = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    const exchange = {
      operation: url.pathname.slice(base.length),
      body: JSON.parse(String(init?.body)) as unknown,
      signal: init?.signal,
    };
    exchanges.push(exchange);
    return Response.json(await respond(exchange));
  });
  return { exchanges, fetchRequest };
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const name of [
    "STORYTIME_WORKER_AUTOSTART",
    "STORYTIME_CALL_NOTIFICATIONS",
    "STORYTIME_CHAPTER_COMPOSITION",
    "STORYTIME_CHAPTER_CAPTURE_IMPORT",
    "STORYTIME_CHAPTER_RETENTION",
    "STORYTIME_CHAPTER_PURGE",
    "STORYTIME_REPLAY_ROOT",
    "CHAPTER_TURN_PROCESSING",
    "CALL_NOTIFICATION_WORKER_SECRET",
  ]) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv("STORYTIME_PROCESSOR_DELETION", "1");
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("AI_MODE", "live");
  vi.stubEnv("CONVEX_SITE_URL", site);
  vi.stubEnv("PROCESSOR_DELETION_WORKER_SECRET", secret);
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.reject(new Error("Uninjected fetch"))),
  );
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.useFakeTimers();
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

async function startWorker(fetchRequest: typeof fetch, { processorDeletion } = fixture()) {
  const { bootWorker } = await import("../index");
  const stop = new AbortController();
  const listeners = () => [process.listeners("SIGINT"), process.listeners("SIGTERM")];
  const baseline = listeners();
  const running = bootWorker({ processorDeletion, fetchRequest, signal: stop.signal });
  expect(running).toBeInstanceOf(Promise);
  return async () => {
    stop.abort();
    await running;
    expect(listeners()).toEqual(baseline);
    expect(vi.getTimerCount()).toBe(0);
  };
}

it.each([undefined, "0"])("leaves processor work disabled with flag %s", async (value) => {
  vi.stubEnv("STORYTIME_PROCESSOR_DELETION", value);
  vi.stubEnv("PROCESSOR_DELETION_WORKER_SECRET", undefined);
  vi.stubEnv("CONVEX_SITE_URL", undefined);
  const { bootWorker } = await import("../index");
  const { processorDeletion } = fixture();
  const fetchRequest = vi.fn<typeof fetch>();
  expect(bootWorker({ processorDeletion, fetchRequest })).toBeUndefined();
  expect(fetchRequest).not.toHaveBeenCalled();
  expect(delay).not.toHaveBeenCalled();
});

it.each([
  ["STORYTIME_PROCESSOR_DELETION", "true"],
  ["APP_ENV", "production"],
  ["APP_ENV", "preview"],
  ["APP_ENV", undefined],
  ["NODE_ENV", "production"],
  ["PROCESSOR_DELETION_WORKER_SECRET", undefined],
  ["PROCESSOR_DELETION_WORKER_SECRET", "short"],
  ["CONVEX_SITE_URL", undefined],
  ["CONVEX_SITE_URL", "https://invalid.example"],
] as const)("rejects invalid opt-in configuration for %s before polling", async (name, value) => {
  vi.stubEnv(name, value);
  const { bootWorker } = await import("../index");
  const { processorDeletion } = fixture();
  const fetchRequest = vi.fn<typeof fetch>();
  expect(() => bootWorker({ processorDeletion, fetchRequest })).toThrow(
    /processor_deletion_\w+_configuration_invalid/,
  );
  expect(fetchRequest).not.toHaveBeenCalled();
  expect(delay).not.toHaveBeenCalled();
});

it("requires explicit fixtures and validates the deletion ID before starting any loop", async () => {
  vi.stubEnv("STORYTIME_CALL_NOTIFICATIONS", "1");
  vi.stubEnv("CALL_NOTIFICATION_WORKER_SECRET", "synthetic-notification-worker-credential");
  const { bootWorker } = await import("../index");
  const { processorDeletion } = fixture();
  const fetchRequest = vi.fn<typeof fetch>();
  for (const invalid of [undefined, { ...processorDeletion, deletionId: "" }]) {
    const stop = new AbortController();
    let running: ReturnType<typeof bootWorker> = undefined;
    try {
      expect(() => {
        running = bootWorker({ processorDeletion: invalid, fetchRequest, signal: stop.signal });
      }).toThrow(/processor_deletion_\w+_configuration_invalid/);
    } finally {
      stop.abort();
      await running;
    }
  }
  await vi.advanceTimersByTimeAsync(0);
  expect(fetchRequest).not.toHaveBeenCalled();
  expect(delay).not.toHaveBeenCalled();
});

it("recovers an unsettled request across boots and replays an ambiguous commit", async () => {
  vi.stubEnv("APP_ENV", "development");
  vi.stubEnv("NODE_ENV", "development");
  const setup = fixture();
  const effect = vi.fn();
  let requested = false;
  Object.defineProperty(setup.record, "requested", {
    get: () => requested,
    set: (value: boolean) => {
      effect(value);
      requested = value;
    },
  });
  const first = claim(1);
  const request = transport(({ operation }) => {
    switch (operation) {
      case "claim":
        return first;
      case "authorize":
        return true;
      case "settle":
        throw new Error("synthetic unavailable settlement");
      default:
        throw new Error("Unexpected synthetic route");
    }
  });
  const shutdown = await startWorker(request.fetchRequest, setup);
  try {
    await vi.advanceTimersByTimeAsync(0);
    const settlement = { lease: first.lease, result: { ...first.task, state: "executed" } };
    expect(request.exchanges.map(({ operation, body }) => [operation, body])).toEqual([
      ["claim", { deletionId }],
      ["authorize", { lease: first.lease }],
      ["authorize", { lease: first.lease }],
      ["settle", settlement],
      ["settle", settlement],
    ]);
    expect(request.fetchRequest.mock.calls[0]).toEqual([
      new URL(base + "claim", site),
      expect.objectContaining({
        method: "POST",
        cache: "no-store",
        redirect: "error",
      }),
    ]);
    expect(new Headers(request.fetchRequest.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(
      `Bearer ${secret}`,
    );
    expect(effect.mock.calls).toEqual([[true]]);
  } finally {
    await shutdown();
  }

  const retry = claim(2);
  const verify = claim(3, "verify");
  const confirm = claim(4, "verify");
  const due = [retry, verify, confirm];
  let settlements = 0;
  const recovery = transport(({ operation }) => {
    switch (operation) {
      case "claim":
        return due.shift() ?? null;
      case "authorize":
        return true;
      case "settle":
        settlements++;
        if (settlements === 1) throw new Error("synthetic lost commit acknowledgement");
        if (settlements === 2) return "duplicate";
        return "committed";
      default:
        throw new Error("Unexpected synthetic route");
    }
  });
  const stopRecovery = await startWorker(recovery.fetchRequest, setup);
  const settlementBodies = () =>
    recovery.exchanges.filter(({ operation }) => operation === "settle").map(({ body }) => body);
  try {
    await vi.advanceTimersByTimeAsync(2_000);
    const replayed = { lease: retry.lease, result: { ...retry.task, state: "executed" } };
    expect(settlementBodies()).toEqual([
      replayed,
      replayed,
      { lease: verify.lease, result: { ...verify.task, state: "executed" } },
    ]);
    setup.record.absenceVerified = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(settlementBodies()[3]).toEqual({
      lease: confirm.lease,
      result: {
        ...confirm.task,
        state: "confirmed",
        evidenceDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    });
    expect(effect).toHaveBeenCalledTimes(1);
  } finally {
    await stopRecovery();
  }
});

it.each([false, true, "malformed"])(
  "handles heartbeat %s while authorization is pending, then stops without settling",
  async (heartbeat) => {
    const active = claim(1);
    const { exchanges, fetchRequest } = transport(async ({ operation, signal }) => {
      switch (operation) {
        case "claim":
          return active;
        case "authorize":
          await once(new EventTarget(), "never", { signal: signal ?? undefined });
          return true;
        case "heartbeat":
          return heartbeat;
        default:
          throw new Error("Unexpected synthetic route");
      }
    });
    const setup = fixture();
    const shutdown = await startWorker(fetchRequest, setup);
    try {
      await vi.advanceTimersByTimeAsync(15_000);
      expect(exchanges.map(({ operation, body }) => [operation, body])).toEqual([
        ["claim", { deletionId }],
        ["authorize", { lease: active.lease }],
        ["heartbeat", { lease: active.lease }],
      ]);
      expect(exchanges[1]?.signal?.aborted).toBe(heartbeat !== true);
      expect(setup.record.requested).toBe(false);
    } finally {
      await shutdown();
    }
    expect(exchanges[1]?.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(exchanges).toHaveLength(3);
    expect(console.warn).toHaveBeenCalledTimes(heartbeat === true ? 0 : 1);
  },
);
