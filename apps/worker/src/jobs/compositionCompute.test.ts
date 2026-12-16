import { afterEach, describe, expect, it, vi } from "vitest";
import {
  compositionComputeActive,
  createCompositionCompute,
  observeCompositionChild,
} from "./compositionCompute";

function barrier() {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { reached, release };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("composition compute observations", () => {
  it("isolates concurrent claims and ignores calls outside or after a claim", async () => {
    const sendLeft = vi.fn(async () => true);
    const sendRight = vi.fn(async () => true);
    const left = createCompositionCompute(sendLeft);
    const right = createCompositionCompute(sendRight);
    const bothStarted = barrier();
    const leftReported = barrier();
    const leftClosed = barrier();
    expect(compositionComputeActive()).toBe(false);
    observeCompositionChild("render", 90);

    const leftTask = left.run(async () => {
      expect(compositionComputeActive()).toBe(true);
      await bothStarted.reached;
      observeCompositionChild("render", 101);
      leftReported.release();
      await leftClosed.reached;
      expect(compositionComputeActive()).toBe(false);
      observeCompositionChild("replayDecode", 91);
    });
    const rightTask = right.run(async () => {
      expect(compositionComputeActive()).toBe(true);
      bothStarted.release();
      await leftReported.reached;
      observeCompositionChild("thumbnail", 202);
    });
    await rightTask;
    await Promise.all([left.finish(), right.finish()]);
    leftClosed.release();
    await leftTask;

    expect(sendLeft).toHaveBeenLastCalledWith(
      [{ stage: "render", cpuMicros: 101 }],
      true,
      expect.any(AbortSignal),
    );
    expect(sendRight).toHaveBeenLastCalledWith(
      [{ stage: "thumbnail", cpuMicros: 202 }],
      true,
      expect.any(AbortSignal),
    );
  });

  it("coalesces close-order observations while one response is delayed", async () => {
    const firstSent = barrier();
    const acknowledge = barrier();
    const send = vi
      .fn(async () => true)
      .mockImplementationOnce(async () => {
        firstSent.release();
        await acknowledge.reached;
        return true;
      });
    const compute = createCompositionCompute(send);
    compute.run(() => observeCompositionChild("render", 10));
    await firstSent.reached;
    compute.run(() => {
      observeCompositionChild("thumbnail", 20);
      observeCompositionChild("replayProbe", null);
    });
    const finished = compute.finish();
    expect(send).toHaveBeenCalledTimes(1);
    acknowledge.release();
    await finished;

    const prefix = [{ stage: "render", cpuMicros: 10 }];
    expect(send).toHaveBeenNthCalledWith(1, prefix, false, expect.any(AbortSignal));
    expect(send).toHaveBeenNthCalledWith(
      2,
      [...prefix, { stage: "thumbnail", cpuMicros: 20 }, { stage: "replayProbe", cpuMicros: null }],
      true,
      expect.any(AbortSignal),
    );
  });

  it("retries the exact prefix once before advancing after lost responses", async () => {
    const firstSent = barrier();
    const loseAcknowledgement = barrier();
    const send = vi
      .fn(async () => true)
      .mockImplementationOnce(async () => {
        firstSent.release();
        await loseAcknowledgement.reached;
        throw new Error("synthetic lost response");
      })
      .mockRejectedValueOnce(new Error("synthetic lost retry"));
    const compute = createCompositionCompute(send);
    compute.run(() => observeCompositionChild("render", 12));
    await firstSent.reached;
    compute.run(() => observeCompositionChild("thumbnail", 14));
    const finished = compute.finish();
    loseAcknowledgement.release();
    await finished;

    const prefix = [{ stage: "render", cpuMicros: 12 }];
    expect(send).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenNthCalledWith(1, prefix, false, expect.any(AbortSignal));
    expect(send).toHaveBeenNthCalledWith(2, prefix, false, expect.any(AbortSignal));
    expect(send).toHaveBeenNthCalledWith(
      3,
      [...prefix, { stage: "thumbnail", cpuMicros: 14 }],
      true,
      expect.any(AbortSignal),
    );
    await compute.finish();
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("keeps missing or invalid measurements unknown and preserves measured zero", async () => {
    const send = vi.fn(async () => true);
    const compute = createCompositionCompute(send);
    compute.run(() => {
      observeCompositionChild("render", 0);
      observeCompositionChild("replayProbe", null);
      observeCompositionChild("replayDecode", 86_400_000_001);
      observeCompositionChild("thumbnailVerify", Number.NaN);
    });
    await compute.finish();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      [
        { stage: "render", cpuMicros: 0 },
        { stage: "replayProbe", cpuMicros: null },
        { stage: "replayDecode", cpuMicros: null },
        { stage: "thumbnailVerify", cpuMicros: null },
      ],
      true,
      expect.any(AbortSignal),
    );
  });

  it("does not send an empty report or seal a truncated prefix", async () => {
    const send = vi.fn(async () => true);
    await createCompositionCompute(send).finish();
    expect(send).not.toHaveBeenCalled();

    const compute = createCompositionCompute(send);
    compute.run(() => {
      for (let cpuMicros = 0; cpuMicros <= 128; cpuMicros++)
        observeCompositionChild("render", cpuMicros);
    });
    await compute.finish();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      Array.from({ length: 128 }, (_, cpuMicros) => ({ stage: "render", cpuMicros })),
      false,
      expect.any(AbortSignal),
    );
  });

  it("bounds an unresponsive transport and retries the same terminal payload once", async () => {
    vi.useFakeTimers();
    const send = vi.fn(
      (_observations: unknown, _sealed: boolean, _signal: AbortSignal) =>
        new Promise<boolean>(() => {}),
    );
    const compute = createCompositionCompute(send);
    compute.run(() => observeCompositionChild("render", null));
    const finished = compute.finish();
    const payload = [{ stage: "render", cpuMicros: null }];
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(payload, true, expect.any(AbortSignal));
    await vi.advanceTimersByTimeAsync(500);
    expect(send).toHaveBeenNthCalledWith(2, payload, true, expect.any(AbortSignal));
    expect(send.mock.calls[0]?.[2].aborted).toBe(true);
    expect(send.mock.calls[1]?.[2].aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(500);
    await finished;
    expect(send.mock.calls[1]?.[2].aborted).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("cancels a pending send when lease authority is lost", async () => {
    const authority = new AbortController();
    const firstSent = barrier();
    const send = vi.fn((_observations: unknown, _sealed: boolean, signal: AbortSignal) => {
      firstSent.release();
      return new Promise<boolean>((resolve) =>
        signal.addEventListener("abort", () => resolve(false), { once: true }),
      );
    });
    const compute = createCompositionCompute(send, authority.signal);
    compute.run(() => observeCompositionChild("render", 12));
    await firstSent.reached;
    authority.abort();
    compute.run(() => {
      expect(compositionComputeActive()).toBe(false);
      observeCompositionChild("replayDecode", 14);
    });
    await compute.finish();

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      [{ stage: "render", cpuMicros: 12 }],
      false,
      expect.any(AbortSignal),
    );
    expect(send.mock.calls[0]?.[2].aborted).toBe(true);
  });

  it("stops telemetry on an explicit rejection", async () => {
    const firstSent = barrier();
    const reject = barrier();
    const send = vi.fn(async () => {
      firstSent.release();
      await reject.reached;
      return false;
    });
    const compute = createCompositionCompute(send);
    compute.run(() => observeCompositionChild("render", 12));
    await firstSent.reached;
    compute.run(() => observeCompositionChild("thumbnail", 20));
    const finished = compute.finish();
    reject.release();
    await finished;
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      [{ stage: "render", cpuMicros: 12 }],
      false,
      expect.any(AbortSignal),
    );
  });
});
