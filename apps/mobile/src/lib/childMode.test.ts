import { describe, expect, it, vi } from "vitest";
import type { CallId } from "./foregroundCalls";
import {
  createChildModeGate,
  createHandoffLobby,
  type ChildHandoffIntent,
  type ChildModeLock,
  type ChildSafetyRequest,
} from "./childMode";

const intent = { callId: "test_call" as CallId, requestId: "test_request" };
const adult = { state: "adult" };
const child: ChildModeLock = {
  state: "child",
  callId: intent.callId,
  lockId: "test_lock",
  revision: 1,
  canReturn: false,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function fixture(initial?: ChildHandoffIntent) {
  let pending = initial ?? null;
  const deps = {
    loadIntent: vi.fn(async () => pending),
    saveIntent: vi.fn(async (value: ChildHandoffIntent) => {
      pending = value;
    }),
    clearIntent: vi.fn(async () => {
      pending = null;
    }),
    pauseLobby: vi.fn(async (_value: ChildHandoffIntent) => {}),
    read: vi.fn<() => Promise<unknown>>(async () => adult),
    reconcile: vi.fn<(value: ChildHandoffIntent) => Promise<unknown>>(async () => child),
  };
  return { deps, gate: createChildModeGate(deps) };
}

describe("mobile child mode root", () => {
  it("requires a fresh server decision on cold start and after backgrounding", async () => {
    const { gate, deps } = fixture();
    expect(gate.snapshot().kind).toBe("checking");
    await gate.activate();
    expect(gate.snapshot().kind).toBe("adult");
    gate.suspend();
    expect(gate.snapshot().kind).toBe("checking");
    deps.read.mockResolvedValue(child);
    await gate.activate();
    expect(gate.snapshot()).toEqual({ kind: "child", lock: child });
  });

  it("holds pending through durable storage, lobby media pause, send and a fresh read", async () => {
    const { gate, deps } = fixture();
    const writing = deferred<void>();
    const pausing = deferred<void>();
    const paused = deferred<void>();
    const mutation = deferred<string>();
    const childStateRead = deferred<unknown>();
    const reading = deferred<void>();
    const sent = deferred<void>();
    const send = vi.fn(() => {
      sent.resolve();
      return mutation.promise;
    });
    const save = deps.saveIntent.getMockImplementation()!;
    deps.saveIntent.mockImplementationOnce(async (value) => {
      await writing.promise;
      await save(value);
    });
    deps.pauseLobby.mockImplementationOnce(() => {
      pausing.resolve();
      return paused.promise;
    });
    await gate.activate();
    const handoff = gate.handoff(intent, send);
    expect(gate.snapshot().kind).toBe("pending");
    expect(send).not.toHaveBeenCalled();
    await gate.check();
    expect(deps.read).toHaveBeenCalledTimes(1);
    writing.resolve();
    await pausing.promise;
    expect(gate.snapshot().kind).toBe("pending");
    expect(deps.pauseLobby).toHaveBeenCalledWith(intent);
    expect(send).not.toHaveBeenCalled();
    paused.resolve();
    await sent.promise;
    expect(gate.snapshot().kind).toBe("pending");
    expect(send).toHaveBeenCalledOnce();
    await expect(gate.handoff(intent, send)).rejects.toThrow();
    deps.read.mockImplementationOnce(() => {
      reading.resolve();
      return childStateRead.promise;
    });
    mutation.resolve("confirmed");
    await reading.promise;
    expect(gate.snapshot().kind).toBe("pending");
    childStateRead.resolve(child);
    await expect(handoff).resolves.toBe("confirmed");
    expect(deps.reconcile).not.toHaveBeenCalled();
    expect(gate.snapshot().kind).toBe("child");
  });

  it("keeps adult controls closed when the handoff committed but its response was lost", async () => {
    const { gate, deps } = fixture();
    await gate.activate();
    await expect(
      gate.handoff(intent, async () => {
        throw new Error("connection lost");
      }),
    ).rejects.toThrow("connection lost");
    expect(deps.reconcile).toHaveBeenCalledOnce();
    expect(deps.reconcile).toHaveBeenCalledWith(intent);
    expect(gate.snapshot()).toEqual({ kind: "child", lock: child });
  });

  it("recovers after termination via an atomic decision about the exact pending request", async () => {
    const { gate, deps } = fixture(intent);
    deps.reconcile.mockRejectedValueOnce(new Error("offline"));
    await gate.activate();
    expect(gate.snapshot().kind).toBe("unavailable");
    expect(deps.read).not.toHaveBeenCalled();
    expect(deps.clearIntent).not.toHaveBeenCalled();
    deps.reconcile.mockResolvedValueOnce(adult);
    await gate.check();
    expect(deps.reconcile).toHaveBeenLastCalledWith(intent);
    expect(deps.clearIntent).toHaveBeenCalledOnce();
    expect(gate.snapshot().kind).toBe("adult");
  });

  it("drops stale adult results when a newer server signal is being checked", async () => {
    const { gate, deps } = fixture();
    const old = deferred<unknown>();
    const next = deferred<unknown>();
    const started = deferred<void>();
    deps.read
      .mockImplementationOnce(() => {
        started.resolve();
        return old.promise;
      })
      .mockReturnValueOnce(next.promise);
    const first = gate.activate();
    await started.promise;
    const latest = gate.invalidate();
    old.resolve(adult);
    await first;
    expect(gate.snapshot().kind).toBe("checking");
    next.resolve(child);
    await latest;
    expect(gate.snapshot().kind).toBe("child");
  });

  it("keeps the gate closed on malformed state and interrupted intent persistence", async () => {
    const { gate, deps } = fixture();
    deps.read.mockResolvedValueOnce({ state: "child", callId: intent.callId });
    await gate.activate();
    expect(gate.snapshot().kind).toBe("unavailable");
    await gate.check();
    deps.saveIntent.mockRejectedValueOnce(new Error("storage unavailable"));
    const send = vi.fn();
    await expect(gate.handoff(intent, send)).rejects.toThrow("storage unavailable");
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects a reverification callback that returns after backgrounding", async () => {
    const { gate, deps } = fixture();
    deps.read.mockResolvedValue({ ...child, canReturn: true });
    await gate.activate();
    const proof = deferred<void>();
    const mutate = vi.fn(async (_lock: unknown) => {});
    const returning = gate.returnToAdult(async (lock, canSend) => {
      await proof.promise;
      canSend();
      await mutate(lock);
    });
    gate.suspend();
    await gate.activate();
    proof.resolve();
    await expect(returning).rejects.toThrow();
    expect(mutate).not.toHaveBeenCalled();
    expect(gate.snapshot().kind).toBe("child");
  });

  it("waits for authoritative adult state after return and tolerates a lost response", async () => {
    const { gate, deps } = fixture();
    const terminal = { ...child, canReturn: true };
    deps.read.mockResolvedValue(terminal);
    await gate.activate();
    await expect(
      gate.returnToAdult(async (_, canSend) => {
        canSend();
      }),
    ).rejects.toThrow();
    expect(gate.snapshot().kind).toBe("child");
    await gate.returnToAdult(async (lock, canSend) => {
      expect(lock).toEqual(terminal);
      canSend();
      deps.read.mockResolvedValue(adult);
      throw new Error("response lost");
    });
    expect(gate.snapshot()).toEqual({ kind: "adult", resetNavigation: true });
    gate.navigationReset();
    gate.suspend();
    await gate.activate();
    expect(gate.snapshot()).toEqual({ kind: "adult", resetNavigation: false });
  });

  it("does not request verification when the server has not cleared terminal teardown", async () => {
    const { gate, deps } = fixture();
    deps.read.mockResolvedValue(child);
    await gate.activate();
    const verify = vi.fn();
    await expect(gate.returnToAdult(verify)).rejects.toThrow();
    expect(verify).not.toHaveBeenCalled();
    expect(gate.snapshot().kind).toBe("child");
  });

  it("does not send a persisted but interrupted handoff after the phone backgrounds", async () => {
    const { gate, deps } = fixture();
    const writing = deferred<void>();
    const save = deps.saveIntent.getMockImplementation()!;
    deps.saveIntent.mockImplementationOnce(async (value) => {
      await writing.promise;
      await save(value);
    });
    await gate.activate();
    const send = vi.fn();
    const handoff = gate.handoff(intent, send);
    gate.suspend();
    await gate.activate();
    writing.resolve();
    await expect(handoff).rejects.toThrow("Handoff interrupted");
    expect(send).not.toHaveBeenCalled();
    expect(deps.reconcile).not.toHaveBeenCalled();
    expect(gate.snapshot().kind).toBe("adult");
  });

  it("keeps handoff unsent when the lobby media cannot be confirmed off", async () => {
    const { gate, deps } = fixture();
    deps.pauseLobby.mockRejectedValueOnce(new Error("media pause failed"));
    await gate.activate();
    const send = vi.fn();
    await expect(gate.handoff(intent, send)).rejects.toThrow("media pause failed");
    expect(send).not.toHaveBeenCalled();
    expect(deps.reconcile).not.toHaveBeenCalled();
    expect(deps.read).toHaveBeenCalledTimes(2);
    expect(gate.snapshot().kind).toBe("adult");
  });

  it("ignores a successful media pause from before a foreground interruption", async () => {
    const { gate, deps } = fixture();
    const pausing = deferred<void>();
    const paused = deferred<void>();
    deps.pauseLobby.mockImplementationOnce(() => {
      pausing.resolve();
      return paused.promise;
    });
    await gate.activate();
    const send = vi.fn();
    const handoff = gate.handoff(intent, send);
    await pausing.promise;
    gate.suspend();
    await gate.activate();
    paused.resolve();
    await expect(handoff).rejects.toThrow("Handoff interrupted");
    expect(send).not.toHaveBeenCalled();
    expect(gate.snapshot().kind).toBe("adult");
  });

  it("rejects a completed media pause for a replaced lobby registration", async () => {
    const { gate, deps } = fixture();
    const lobby = createHandoffLobby();
    const pausing = deferred<void>();
    const paused = deferred<void>();
    const unregister = lobby.registerPause(intent.callId, () => {
      pausing.resolve();
      return paused.promise;
    });
    deps.pauseLobby.mockImplementation(lobby.pauseLobby);
    await gate.activate();
    const send = vi.fn();
    const handoff = gate.handoff(intent, send);
    await pausing.promise;
    const replacement = vi.fn(async () => {});
    lobby.registerPause(intent.callId, replacement);
    unregister();
    paused.resolve();
    await expect(handoff).rejects.toThrow("The nearby lobby changed");
    expect(send).not.toHaveBeenCalled();
    await gate.handoff(intent, async () => {});
    expect(replacement).toHaveBeenCalledOnce();
  });

  it("keeps a late media pause from dispatching a timed-out handoff", async () => {
    vi.useFakeTimers();
    try {
      const { gate, deps } = fixture();
      const lobby = createHandoffLobby();
      const pausing = deferred<void>();
      const paused = deferred<void>();
      lobby.registerPause(intent.callId, () => {
        pausing.resolve();
        return paused.promise;
      });
      deps.pauseLobby.mockImplementation(lobby.pauseLobby);
      await gate.activate();
      const send = vi.fn();
      const rejection = expect(gate.handoff(intent, send)).rejects.toThrow(
        "The nearby lobby media could not be paused",
      );
      await pausing.promise;
      await vi.advanceTimersByTimeAsync(12_000);
      await rejection;
      paused.resolve();
      await paused.promise;
      expect(send).not.toHaveBeenCalled();
      expect(gate.snapshot().kind).toBe("adult");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["stop", "help"] as const)(
    "sends %s over the app connection without a media participant and keeps adult return locked",
    async (action) => {
      const { gate, deps } = fixture();
      deps.read.mockResolvedValue(child);
      await gate.activate();
      const result = deferred<unknown>();
      const send = vi.fn((request: ChildSafetyRequest, canSend: () => void) => {
        expect(Object.keys(request).sort()).toEqual([
          "action",
          "callId",
          "expectedRevision",
          "lockId",
          "requestId",
        ]);
        expect(request).toMatchObject({
          action,
          callId: child.callId,
          lockId: child.lockId,
          expectedRevision: child.revision,
          requestId: expect.stringMatching(
            /^[\da-f-]{14}4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i,
          ),
        });
        expect(gate.snapshot()).toMatchObject({ kind: "child", safety: { kind: "sending" } });
        canSend();
        return result.promise;
      });
      const request = gate.requestSafetyStop(child, action, send);
      await gate.requestSafetyStop(child, action, send);
      expect(send).toHaveBeenCalledOnce();
      result.resolve({ ok: true });
      await request;
      await gate.check();
      expect(gate.snapshot()).toMatchObject({
        kind: "child",
        lock: { canReturn: false },
        safety: { kind: "accepted" },
      });
      const verify = vi.fn();
      await expect(gate.returnToAdult(verify)).rejects.toThrow();
      expect(verify).not.toHaveBeenCalled();
      deps.read.mockResolvedValue({ ...child, canReturn: true });
      await gate.invalidate();
      expect(gate.snapshot()).toMatchObject({ kind: "child", lock: { canReturn: true } });
    },
  );

  it("keeps media suppressed while retrying an ambiguous request with its original ID", async () => {
    const { gate, deps } = fixture();
    deps.read.mockResolvedValue(child);
    await gate.activate();
    const send = vi.fn(async (_request: ChildSafetyRequest, canSend: () => void) => {
      canSend();
      return { ok: true, unexpected: "invalid response" };
    });
    await gate.requestSafetyStop(child, "help", send);
    expect(gate.snapshot()).toMatchObject({ kind: "child", safety: { kind: "failed" } });
    send.mockRejectedValueOnce(new Error("response lost"));
    await gate.requestSafetyStop(child, "help", send);
    expect(gate.snapshot()).toMatchObject({ kind: "child", safety: { kind: "failed" } });
    const retry = vi.fn(async (_request: ChildSafetyRequest, canSend: () => void) => {
      canSend();
      return { ok: true };
    });
    await gate.requestSafetyStop(child, "help", retry);
    expect(send.mock.calls[1]?.[0]).toEqual(send.mock.calls[0]?.[0]);
    expect(retry.mock.calls[0]?.[0]).toEqual(send.mock.calls[0]?.[0]);
    expect(gate.snapshot()).toMatchObject({ kind: "child", safety: { kind: "accepted" } });
  });

  it("cannot dispatch a safety request after the phone backgrounds or the chapter changes", async () => {
    const { gate, deps } = fixture();
    deps.read.mockResolvedValue(child);
    await gate.activate();
    const credential = deferred<void>();
    const mutate = vi.fn();
    const request = gate.requestSafetyStop(child, "stop", async (_request, canSend) => {
      await credential.promise;
      canSend();
      return mutate();
    });
    gate.suspend();
    const replacement = { ...child, callId: "next_call", lockId: "next_lock" };
    deps.read.mockResolvedValue(replacement);
    await gate.activate();
    credential.resolve();
    await request;
    await gate.requestSafetyStop(child, "stop", mutate);
    await gate.requestSafetyStop({ ...child, lockId: replacement.lockId }, "stop", mutate);
    expect(mutate).not.toHaveBeenCalled();
    expect(gate.snapshot()).toEqual({ kind: "child", lock: replacement });
  });

  it("offers a retry when credentials stall and fences the expired dispatch", async () => {
    vi.useFakeTimers();
    try {
      const { gate, deps } = fixture();
      deps.read.mockResolvedValue(child);
      await gate.activate();
      const credential = deferred<void>();
      const mutate = vi.fn(async (_request: ChildSafetyRequest) => ({ ok: true }));
      const blocked = vi.fn(async (request: ChildSafetyRequest, canSend: () => void) => {
        await credential.promise;
        canSend();
        return mutate(request);
      });
      const pending = gate.requestSafetyStop(child, "stop", blocked);
      await vi.advanceTimersByTimeAsync(12_000);
      await pending;
      expect(gate.snapshot()).toMatchObject({ kind: "child", safety: { kind: "failed" } });

      await gate.requestSafetyStop(child, "stop", (request, canSend) => {
        canSend();
        return mutate(request);
      });
      credential.resolve();
      await expect(blocked.mock.results[0]?.value).rejects.toThrow("Safety request expired");
      expect(mutate).toHaveBeenCalledOnce();
      expect(mutate).toHaveBeenCalledWith(blocked.mock.calls[0]?.[0]);
      expect(gate.snapshot()).toMatchObject({ kind: "child", safety: { kind: "accepted" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a late acknowledgment for an older revision of the same lock", async () => {
    const { gate, deps } = fixture();
    deps.read.mockResolvedValue(child);
    await gate.activate();
    const response = deferred<unknown>();
    const first = gate.requestSafetyStop(child, "stop", (_request, canSend) => {
      canSend();
      return response.promise;
    });
    const newer = { ...child, revision: 2 };
    deps.read.mockResolvedValue(newer);
    await gate.invalidate();
    response.resolve({ ok: true });
    await first;
    expect(gate.snapshot()).toMatchObject({ kind: "child", safety: { kind: "failed" } });
    const send = vi.fn(async (_request: ChildSafetyRequest, canSend: () => void) => {
      canSend();
      return { ok: true };
    });
    await gate.requestSafetyStop(newer, "stop", send);
    expect(send.mock.calls[0]?.[0]).toMatchObject({ expectedRevision: 2 });
    expect(gate.snapshot()).toMatchObject({ kind: "child", safety: { kind: "accepted" } });
  });

  it("uses the verified state of each session independently", async () => {
    const nearby = fixture();
    const otherAdult = fixture();
    nearby.deps.read.mockResolvedValue(child);
    await Promise.all([nearby.gate.activate(), otherAdult.gate.activate()]);
    expect(nearby.gate.snapshot().kind).toBe("child");
    expect(otherAdult.gate.snapshot().kind).toBe("adult");
  });
});
