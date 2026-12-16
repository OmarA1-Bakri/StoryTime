import { describe, expect, it, vi } from "vitest";
import { createAdultSafetyAlerts, parseAdultSafetyAlerts } from "./adultSafetyAlerts";
import type { CallId } from "./foregroundCalls";

const first = "call_1" as CallId;
const second = "call_2" as CallId;
const alert = (callId: CallId) => ({ callId, childSafetyRequested: true as const });

function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("adult safety alerts", () => {
  it("allows only distinct, content-free notices with the authoritative marker", () => {
    expect(parseAdultSafetyAlerts([alert(first), alert(second)])).toEqual([
      alert(first),
      alert(second),
    ]);
    expect(parseAdultSafetyAlerts([])).toEqual([]);
    for (const payload of [
      null,
      [alert(first), alert(first)],
      [{ ...alert(first), childSafetyRequested: false }],
      [{ ...alert(first), childName: "Synthetic" }],
      [{ callId: "invalid id", childSafetyRequested: true }],
    ]) {
      expect(parseAdultSafetyAlerts(payload)).toBeNull();
    }
  });

  it("reads fresh notices on resume and ignores a response from a previous adult mount", async () => {
    const previous = deferred();
    const read = vi
      .fn()
      .mockReturnValueOnce(previous.promise)
      .mockResolvedValueOnce([alert(second)]);
    const alerts = createAdultSafetyAlerts({ read, acknowledge: vi.fn() });
    const stop = alerts.start();
    const stale = alerts.refresh();
    stop();
    const stopAgain = alerts.start();
    await alerts.refresh();
    previous.resolve([alert(first)]);
    await stale;
    expect(alerts.snapshot().notices).toEqual([alert(second)]);
    stopAgain();
    expect(alerts.snapshot().notices).toBeUndefined();
  });

  it("uses the newest live read even if a prior read resolves later", async () => {
    const prior = deferred();
    const read = vi
      .fn()
      .mockReturnValueOnce(prior.promise)
      .mockResolvedValueOnce([alert(first)]);
    const alerts = createAdultSafetyAlerts({ read, acknowledge: vi.fn() });
    alerts.start();
    const pending = alerts.refresh();
    await alerts.refresh();
    prior.resolve([]);
    await pending;
    expect(alerts.snapshot().notices).toEqual([alert(first)]);
  });

  it("keeps the notice on failure and dismisses only after explicit, confirmed acknowledgment", async () => {
    const inFlight = deferred();
    const read = vi
      .fn()
      .mockResolvedValueOnce([alert(first), alert(second)])
      .mockResolvedValueOnce([alert(second)]);
    const acknowledge = vi
      .fn()
      .mockReturnValueOnce(inFlight.promise)
      .mockResolvedValueOnce({ ok: true });
    const alerts = createAdultSafetyAlerts({ read, acknowledge });
    alerts.start();
    await alerts.refresh();
    expect(acknowledge).not.toHaveBeenCalled();
    await alerts.dismiss(second);
    const pending = alerts.dismiss(first);
    await alerts.dismiss(first);
    expect(acknowledge).toHaveBeenCalledTimes(1);
    expect(alerts.snapshot().notices).toEqual([alert(first), alert(second)]);
    inFlight.resolve({ ok: false });
    await pending;
    expect(alerts.snapshot()).toMatchObject({
      notices: [alert(first), alert(second)],
      dismissalFailed: first,
    });
    await alerts.dismiss(first);
    expect(acknowledge.mock.calls).toEqual([[first], [first]]);
    expect(alerts.snapshot().notices).toEqual([alert(second)]);
  });

  it("recovers from a failed read and ignores late dismissals after the adult mount closes", async () => {
    const inFlight = deferred();
    const read = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue([alert(first)]);
    const alerts = createAdultSafetyAlerts({ read, acknowledge: vi.fn(() => inFlight.promise) });
    const stop = alerts.start();
    await alerts.refresh();
    expect(alerts.snapshot()).toMatchObject({ readFailed: true, notices: undefined });
    await alerts.refresh();
    expect(alerts.snapshot()).toMatchObject({ readFailed: false, notices: [alert(first)] });
    const pending = alerts.dismiss(first);
    stop();
    inFlight.resolve({ ok: true });
    await pending;
    expect(read).toHaveBeenCalledTimes(2);
    expect(alerts.snapshot().notices).toBeUndefined();
  });
});
