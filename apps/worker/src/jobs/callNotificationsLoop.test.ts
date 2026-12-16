import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runCallNotificationCycle } from "../callNotificationRunner";
import { runCallReceiptCycle } from "../callReceiptRunner";
import { runCallNotificationLoop, runCallReceiptLoop } from "./callNotificationsLoop";

vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn() }));
vi.mock("../callNotificationRunner", () => ({ runCallNotificationCycle: vi.fn() }));
vi.mock("../callReceiptRunner", () => ({ runCallReceiptCycle: vi.fn() }));

const expo = { environment: "test", fetchRequest: vi.fn(), workerId: "fixture-worker" } as const;
const dispatch = {
  ...expo,
  queue: {
    listDue: vi.fn(),
    claim: vi.fn(),
    prepare: vi.fn(),
    heartbeat: vi.fn(),
    authorizeDispatch: vi.fn(),
    receipt: vi.fn(),
  },
  persistTicket: vi.fn(),
  resolveToken: vi.fn(),
  clearUnregisteredReference: vi.fn(),
};
const receipts = { ...expo, queue: { listDue: vi.fn(), claim: vi.fn(), finish: vi.fn() } };
const dispatchCycle = vi.mocked(runCallNotificationCycle);
const receiptCycle = vi.mocked(runCallReceiptCycle);
const success = { examined: 0, failed: 0 };

beforeEach(() => {
  vi.resetAllMocks();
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
  vi.useFakeTimers();
  dispatchCycle.mockResolvedValue(success);
  receiptCycle.mockResolvedValue(success);
});

afterEach(() => vi.useRealTimers());

it("paces each loop independently and waits for the previous cycle to finish", async () => {
  const stop = new AbortController();
  const report = vi.fn();
  const gate = new EventTarget();
  dispatchCycle.mockImplementationOnce(async () => {
    await once(gate, "release", { signal: stop.signal });
    return success;
  });
  const loops = Promise.all([
    runCallNotificationLoop(dispatch, stop.signal, report),
    runCallReceiptLoop(receipts, stop.signal, report),
  ]);
  try {
    await vi.advanceTimersByTimeAsync(29_999);
    expect(dispatchCycle.mock.calls).toEqual([[dispatch, stop.signal]]);
    expect(receiptCycle.mock.calls).toEqual([[receipts, stop.signal]]);
    await vi.advanceTimersByTimeAsync(1);
    expect(receiptCycle).toHaveBeenCalledTimes(2);
    expect(dispatchCycle).toHaveBeenCalledTimes(1);

    gate.dispatchEvent(new Event("release"));
    await vi.advanceTimersByTimeAsync(1_999);
    expect(dispatchCycle).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(dispatchCycle).toHaveBeenCalledTimes(2);
    expect(report).not.toHaveBeenCalled();
  } finally {
    stop.abort();
    await loops;
  }
  expect(vi.getTimerCount()).toBe(0);
});

it("reports only fixed event codes and recovers on the next paced batch", async () => {
  const stop = new AbortController();
  const report = vi.fn();
  dispatchCycle.mockRejectedValueOnce(new Error("sensitive fixture error"));
  receiptCycle.mockResolvedValueOnce({ examined: 2, failed: 2 });
  const loops = Promise.all([
    runCallNotificationLoop(dispatch, stop.signal, report),
    runCallReceiptLoop(receipts, stop.signal, report),
  ]);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(report.mock.calls).toEqual([["dispatch_unavailable"], ["receipt_unavailable"]]);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(dispatchCycle).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(dispatchCycle).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(28_000);
    expect(receiptCycle).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenCalledTimes(2);
  } finally {
    stop.abort();
    await loops;
  }
});

it("exits on in-flight cancellation and never starts with a pre-aborted signal", async () => {
  const stop = new AbortController();
  const report = vi.fn();
  dispatchCycle.mockImplementationOnce(async () => {
    await once(new EventTarget(), "never", { signal: stop.signal });
    return success;
  });
  const running = runCallNotificationLoop(dispatch, stop.signal, report);
  stop.abort();
  await running;
  await runCallReceiptLoop(receipts, stop.signal, report);
  expect(dispatchCycle).toHaveBeenCalledTimes(1);
  expect(receiptCycle).not.toHaveBeenCalled();
  expect(report).not.toHaveBeenCalled();
  expect(delay).not.toHaveBeenCalled();
});
