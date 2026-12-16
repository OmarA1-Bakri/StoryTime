import { describe, expect, it, vi } from "vitest";
import {
  accountDeletionEnabled,
  createAccountDeletionTransport,
  createAccountStatusCheck,
} from "./accountDeletion";
import { createAccountDeletionSession } from "./accountDeletionFlow";
import { createChildModeGate } from "./childMode";
import type { CallId } from "./foregroundCalls";

const account = { userId: "user_fixture", sessionId: "sess_fixture" };
const replacement = { ...account, sessionId: "sess_replacement" };
const convexUrl = "https://fixture.convex.cloud";
const verificationUrl = "https://fixture.example";
const active = { state: "active" } as const;
const unavailable = { state: "unavailable" } as const;
const receipt = { state: "quarantined", version: 1 } as const;
const review = { state: "review_required", version: 1 } as const;
type StatusGuard = Parameters<Parameters<typeof createAccountStatusCheck>[0]>[0];

function token(context = account) {
  return `e30.${Buffer.from(
    JSON.stringify({ sub: context.userId, sid: context.sessionId }),
  ).toString("base64url")}.sig`;
}

function ok(value: unknown) {
  return Response.json({ status: "success", value });
}

function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture(environment = "test") {
  let current = account;
  const fetch = vi.fn<typeof globalThis.fetch>();
  const getToken = vi.fn(async () => token());
  const read = (isActive: StatusGuard) =>
    createAccountDeletionTransport({
      environment,
      convexUrl,
      context: account,
      getContext: () => current,
      getToken,
      isActive,
      usesConvexAudience: false,
      fetch,
    }).status();
  const calls = () => fetch.mock.calls.map(([url, init]) => [url, JSON.parse(String(init?.body))]);
  return { fetch, getToken, read, calls, replace: () => (current = replacement) };
}

const query = [
  `${convexUrl}/api/query`,
  expect.objectContaining({ path: "accountDeletion:status", args: [{}] }),
];
const bootstrap = [
  `${convexUrl}/api/mutation`,
  expect.objectContaining({ path: "users:ensureCurrentAdult", args: [{}] }),
];

describe("mobile account status boundary", () => {
  it("admits the cold adult route only after a fresh status read", async () => {
    const { fetch, read, calls, getToken } = fixture();
    const reply = deferred<Response>();
    fetch.mockReturnValueOnce(reply.promise);
    const gate = createAccountStatusCheck(read, () => true);
    const check = gate.check();
    expect(gate.snapshot()).toEqual({ state: "checking" });
    const duplicate = gate.check();
    reply.resolve(ok(active));
    await Promise.all([check, duplicate]);
    expect(gate.snapshot()).toEqual(active);
    expect(calls()).toEqual([query]);
    expect(getToken).toHaveBeenCalledWith({ skipCache: true, template: "convex" });
    const init = fetch.mock.calls[0]?.[1];
    expect(init?.cache).toBe("no-store");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token()}`);
  });

  it("bootstraps a new adult and requires subsequent active status", async () => {
    const { fetch, read, calls } = fixture();
    fetch
      .mockResolvedValueOnce(ok(unavailable))
      .mockResolvedValueOnce(ok("new_adult_fixture"))
      .mockResolvedValueOnce(ok(active));
    expect(await read(() => true)).toEqual(active);
    expect(calls()).toEqual([query, bootstrap, query]);
  });

  it("keeps an unconfirmed account hidden and supports a status retry", async () => {
    const { fetch, read, calls } = fixture();
    fetch
      .mockResolvedValueOnce(ok(unavailable))
      .mockResolvedValueOnce(ok("adult_fixture"))
      .mockResolvedValueOnce(ok(unavailable))
      .mockResolvedValueOnce(ok(receipt));
    const gate = createAccountStatusCheck(read, () => true);
    const endSession = vi.fn(async () => {});
    await gate.check();
    expect(gate.snapshot()).toEqual(unavailable);
    await expect(gate.signOut(endSession)).rejects.toThrow("Account status changed");
    expect(endSession).not.toHaveBeenCalled();
    await gate.check();
    expect(gate.snapshot()).toEqual(receipt);
    expect(calls()).toEqual([query, bootstrap, query, query]);
  });

  it("keeps a disabled adult hidden when bootstrap is denied", async () => {
    const { fetch, read, calls } = fixture();
    fetch
      .mockResolvedValueOnce(ok(unavailable))
      .mockResolvedValueOnce(Response.json({ status: "error", errorMessage: "inactive" }));
    const gate = createAccountStatusCheck(read, () => true);
    await gate.check();
    expect(gate.snapshot()).toEqual(unavailable);
    expect(calls()).toEqual([query, bootstrap]);
  });

  it.each([
    { state: "quarantined", version: 2 },
    { state: "quarantined", version: 1, extra: true },
    { state: "review_required" },
    { state: "review_required", version: 2 },
    { state: "review_required", version: 1, extra: true },
    { state: "active", version: 1 },
    { state: "deleted" },
    null,
  ])("rejects malformed or unknown status %j without bootstrapping", async (value) => {
    const { fetch, read, calls } = fixture();
    fetch.mockResolvedValueOnce(ok(value));
    expect(await read(() => true)).toEqual(unavailable);
    expect(calls()).toEqual([query]);
  });

  it.each([receipt, review])(
    "recovers %j after restart and retries exact-session sign-out",
    async (recovered) => {
      const runtime = createAccountDeletionSession();
      const localFlow = runtime.select(account);
      localFlow.resume();
      await localFlow.check(async () => ({ state: "eligible" }));
      localFlow.review();
      const { fetch, read, calls } = fixture();
      let committed = false;
      await localFlow.submit(async (_, operation) => {
        operation.markDispatched();
        committed = true;
        return { kind: "unconfirmed" };
      });
      expect(localFlow.snapshot().view).toEqual({ kind: "unconfirmed" });
      expect(createAccountDeletionSession().select(account).snapshot().view).toEqual({
        kind: "idle",
      });

      fetch.mockImplementation(async () => ok(committed ? recovered : active));
      const restartedGate = createAccountStatusCheck(read, () => true);
      await restartedGate.check();
      expect(restartedGate.snapshot()).toEqual(recovered);
      const clerkSignOut = vi.fn<(target: { sessionId: string }) => Promise<void>>();
      clerkSignOut.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(undefined);
      const endSession = () => clerkSignOut({ sessionId: account.sessionId });
      await expect(restartedGate.signOut(endSession)).rejects.toThrow("offline");
      await expect(restartedGate.signOut(endSession)).resolves.toBeUndefined();
      expect(clerkSignOut.mock.calls).toEqual([
        [{ sessionId: account.sessionId }],
        [{ sessionId: account.sessionId }],
      ]);
      expect(calls()).toEqual([query]);
    },
  );

  it("keeps the workspace hidden during review and makes every refresh query-only", async () => {
    const { fetch, read, calls, getToken } = fixture();
    const reply = deferred<Response>();
    fetch
      .mockResolvedValueOnce(ok(review))
      .mockReturnValueOnce(reply.promise)
      .mockResolvedValueOnce(ok({ ...review, extra: true }))
      .mockResolvedValueOnce(ok(active))
      .mockResolvedValueOnce(ok(review))
      .mockResolvedValueOnce(ok(receipt));
    const gate = createAccountStatusCheck(read, () => true);
    expect(gate.snapshot()).toEqual({ state: "checking" });
    const states: string[] = [];
    gate.subscribe(() => states.push(gate.snapshot().state));

    await gate.check();
    expect(gate.snapshot()).toEqual(review);
    const refresh = gate.check();
    expect(gate.snapshot()).toEqual({ ...review, refresh: "checking" });
    await gate.check();
    reply.resolve(ok(unavailable));
    await refresh;
    expect(gate.snapshot()).toEqual({ ...review, refresh: "unavailable" });
    await gate.check();
    expect(gate.snapshot()).toEqual({ ...review, refresh: "unavailable" });
    await gate.check();
    expect(gate.snapshot()).toEqual({ ...review, refresh: "unavailable" });
    await gate.check();
    expect(gate.snapshot()).toEqual(review);
    await gate.check();
    expect(gate.snapshot()).toEqual(receipt);
    expect(states).toEqual(["checking", ...Array(10).fill("review_required"), "quarantined"]);
    expect(calls()).toEqual(Array(6).fill(query));
    expect(getToken).toHaveBeenCalledTimes(6);
  });

  it("drops a stale refresh after suspension and keeps the newer receipt", async () => {
    const { fetch, read, calls } = fixture();
    const started = deferred<void>();
    const reply = deferred<Response>();
    fetch
      .mockResolvedValueOnce(ok(review))
      .mockImplementationOnce(() => {
        started.resolve();
        return reply.promise;
      })
      .mockResolvedValueOnce(ok(receipt));
    const gate = createAccountStatusCheck(read, () => true);
    await gate.check();
    const refresh = gate.check();
    await started.promise;
    gate.suspend();
    expect(gate.snapshot()).toEqual({ state: "checking" });
    await gate.check();
    reply.resolve(ok(review));
    await refresh;
    expect(gate.snapshot()).toEqual(receipt);
    expect(calls()).toEqual([query, query, query]);
  });

  it("drops an old reply after backgrounding, even after a new foreground response", async () => {
    const firstReply = deferred<Response>();
    const started = deferred<void>();
    const { fetch, read } = fixture();
    fetch
      .mockImplementationOnce(() => {
        started.resolve();
        return firstReply.promise;
      })
      .mockResolvedValueOnce(ok(active));
    const gate = createAccountStatusCheck(read, () => true);
    const oldRead = gate.check();
    await started.promise;
    gate.suspend();
    await gate.check();
    firstReply.resolve(ok(receipt));
    await oldRead;
    expect(gate.snapshot()).toEqual(active);
  });

  it("rejects a replacement token before sending a status request", async () => {
    const { read, getToken, fetch } = fixture();
    getToken.mockResolvedValueOnce(token(replacement));
    expect(await read(() => true)).toEqual(unavailable);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects a previous session's reply after replacement", async () => {
    const reply = deferred<Response>();
    const started = deferred<void>();
    const { fetch, read, replace, calls } = fixture();
    fetch.mockImplementationOnce(() => {
      started.resolve();
      return reply.promise;
    });
    const check = read(() => true);
    await started.promise;
    replace();
    reply.resolve(ok(receipt));
    expect(await check).toEqual(unavailable);
    expect(calls()).toEqual([query]);
  });

  it("lets a foreground retry proceed after a bounded check and ignores its late result", async () => {
    vi.useFakeTimers();
    try {
      const late = deferred<typeof receipt>();
      const read = vi
        .fn<() => Promise<typeof active | typeof receipt>>()
        .mockReturnValueOnce(late.promise)
        .mockResolvedValueOnce(active);
      const gate = createAccountStatusCheck(read, () => true);
      const first = gate.check();
      await vi.advanceTimersByTimeAsync(12_000);
      await first;
      expect(gate.snapshot()).toEqual(unavailable);
      await gate.check();
      late.resolve(receipt);
      expect(gate.snapshot()).toEqual(active);
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([receipt, review])(
    "gives the verified child lock priority over %j",
    async (recovered) => {
      let mode: unknown = { state: "adult" };
      const child = createChildModeGate({
        loadIntent: async () => null,
        saveIntent: async () => {},
        clearIntent: async () => {},
        pauseLobby: async () => {},
        read: async () => mode,
        reconcile: async () => mode,
      });
      const read = vi.fn(async () => recovered);
      const gate = createAccountStatusCheck(read, () => child.snapshot().kind === "adult");
      await child.activate();
      await gate.check();
      expect(gate.snapshot()).toEqual(recovered);
      mode = {
        state: "child",
        lockId: "fixture_lock",
        callId: "fixture_call",
        revision: 1,
        canReturn: false,
      };
      await child.invalidate();
      expect(child.snapshot().kind).toBe("child");
      await gate.check();
      const endSession = vi.fn(async () => {});
      await expect(gate.signOut(endSession)).rejects.toThrow("Account status changed");
      expect(endSession).not.toHaveBeenCalled();
      expect(read).toHaveBeenCalledTimes(1);
      gate.suspend();
      expect(gate.snapshot()).toEqual({ state: "checking" });
    },
  );

  it("defers account status while a pending handoff is reconciled", async () => {
    const reconciliation = deferred<{ state: "adult" }>();
    const child = createChildModeGate({
      loadIntent: async () => ({ callId: "fixture_call" as CallId, requestId: "fixture_request" }),
      saveIntent: async () => {},
      clearIntent: async () => {},
      pauseLobby: async () => {},
      read: async () => ({ state: "adult" }),
      reconcile: () => reconciliation.promise,
    });
    const read = vi.fn(async () => active);
    const gate = createAccountStatusCheck(read, () => child.snapshot().kind === "adult");
    const activate = child.activate();
    await gate.check();
    expect(read).not.toHaveBeenCalled();
    reconciliation.resolve({ state: "adult" });
    await activate;
    await gate.check();
    expect(gate.snapshot()).toEqual(active);
  });

  it.each(["preview", "production", undefined])(
    "skips status in build environment %j",
    async (env) => {
      expect(accountDeletionEnabled(env, "ios", convexUrl, verificationUrl)).toBe(false);
      const { fetch, getToken, read } = fixture(env ?? "");
      expect(await read(() => true)).toEqual(unavailable);
      expect(getToken).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("preserves the normal adult boundary for unsupported app configuration", () => {
    expect(accountDeletionEnabled("test", "web", convexUrl, verificationUrl)).toBe(false);
    expect(accountDeletionEnabled("test", "android", convexUrl, undefined)).toBe(false);
    expect(accountDeletionEnabled("test", "android", undefined, verificationUrl)).toBe(false);
    expect(accountDeletionEnabled("test", "android", convexUrl, verificationUrl)).toBe(true);
    expect(accountDeletionEnabled("development", "ios", convexUrl, verificationUrl)).toBe(true);
  });
});
