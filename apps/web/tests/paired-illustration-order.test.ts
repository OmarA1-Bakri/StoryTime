import { EventEmitter } from "node:events";
import type { Response } from "@playwright/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { observeIllustrations } from "./e2e/paired-chapter/illustration";

function response(sceneVersion: number, method = "POST", path = "/api/chapter-illustration") {
  return {
    url: () => `http://localhost${path}`,
    request: () => ({ method: () => method, postDataJSON: () => ({ sceneVersion }) }),
  } as Response;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("paired chapter illustration response window", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("retains an early response while the worker runs longer than the browser deadline", async () => {
    const remote = new EventEmitter();
    const nearby = new EventEmitter();
    const processed = deferred();
    const early = response(1);
    const afterRefresh = response(1);
    const refresh = vi.fn(async () => {
      nearby.emit("response", afterRefresh);
    });
    const replies = observeIllustrations(
      [remote, nearby],
      1,
      () => {
        remote.emit("response", early);
        return processed.promise;
      },
      refresh,
    );

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(refresh).not.toHaveBeenCalled();
    expect(remote.listenerCount("response")).toBe(1);
    expect(nearby.listenerCount("response")).toBe(1);
    processed.resolve();

    await expect(replies).resolves.toEqual([early, afterRefresh]);
    expect(refresh).toHaveBeenCalledOnce();
    expect(remote.listenerCount("response")).toBe(0);
    expect(nearby.listenerCount("response")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("requires a matching POST response from each browser within 5000ms after processing", async () => {
    const remote = new EventEmitter();
    const nearby = new EventEmitter();
    const processed = deferred();
    const refreshed = deferred();
    const replies = observeIllustrations(
      [remote, nearby],
      2,
      () => processed.promise,
      async () => {
        remote.emit("response", response(2));
        nearby.emit("response", response(1));
        nearby.emit("response", response(2, "GET"));
        nearby.emit("response", response(2, "POST", "/api/other"));
        refreshed.resolve();
      },
    );
    const failure = expect(replies).rejects.toThrow(
      "Illustration scene 2 did not respond on both browsers within 5000ms",
    );

    await vi.advanceTimersByTimeAsync(6_000);
    processed.resolve();
    await refreshed.promise;
    await vi.advanceTimersByTimeAsync(4_999);
    expect(nearby.listenerCount("response")).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await failure;
    expect(remote.listenerCount("response")).toBe(0);
    expect(nearby.listenerCount("response")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["processing", "refresh"])(
    "cleans up listeners and timers after %s fails",
    async (phase) => {
      const remote = new EventEmitter();
      const nearby = new EventEmitter();
      const error = new Error("fixture failed");
      const processTurn = vi.fn(async () => {
        if (phase === "processing") throw error;
      });
      const refresh = vi.fn(async () => {
        throw error;
      });

      await expect(observeIllustrations([remote, nearby], 1, processTurn, refresh)).rejects.toBe(
        error,
      );
      expect(refresh).toHaveBeenCalledTimes(phase === "processing" ? 0 : 1);
      expect(remote.listenerCount("response")).toBe(0);
      expect(nearby.listenerCount("response")).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
