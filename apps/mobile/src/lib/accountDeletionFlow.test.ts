import { describe, expect, it, vi } from "vitest";
import { createAccountDeletionTransport } from "./accountDeletion";
import { createAccountDeletionFlow, createAccountDeletionSession } from "./accountDeletionFlow";

const context = { userId: "user_fixture", sessionId: "sess_fixture" };
const requestId = "12345678-1234-4abc-8def-123456789abc";
const accepted = { kind: "accepted", receipt: { state: "quarantined", version: 1 } } as const;
const eligible = async () => ({ state: "eligible" }) as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function review(flow: ReturnType<typeof createAccountDeletionFlow>) {
  flow.resume();
  await flow.check(eligible);
  flow.review();
}

describe("Settings account removal flow", () => {
  it.each(["ownership_required", "membership_review", "unavailable"] as const)(
    "requires an eligible read and an explicit review before submission from %s",
    async (state) => {
      const flow = createAccountDeletionFlow();
      const read = vi.fn(async () => ({ state }));
      const send = vi.fn(async () => accepted);
      await flow.check(read);
      expect(read).not.toHaveBeenCalled();
      flow.resume();
      await flow.check(read);
      flow.review();
      await flow.submit(send);
      expect(flow.snapshot().view).toEqual({ kind: "eligibility", state });
      expect(send).not.toHaveBeenCalled();

      await flow.check(eligible);
      await flow.submit(send);
      expect(send).not.toHaveBeenCalled();
      flow.review();
      flow.cancel();
      await flow.submit(send);
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("ignores duplicate eligibility reads and stale responses after suspension", async () => {
    const flow = createAccountDeletionFlow();
    const pending = deferred<{ state: "eligible" }>();
    const read = vi.fn(() => pending.promise);
    flow.resume();
    const first = flow.check(read);
    expect(flow.snapshot().view.kind).toBe("checking");
    await flow.check(read);
    expect(read).toHaveBeenCalledTimes(1);
    flow.suspend();
    flow.resume();
    await flow.check(async () => ({ state: "membership_review" }));
    pending.resolve({ state: "eligible" });
    await first;
    expect(flow.snapshot().view).toEqual({ kind: "eligibility", state: "membership_review" });
  });

  it("leaves confirmation after verification cancellation and explains latest denial", async () => {
    const flow = createAccountDeletionFlow(() => requestId);
    await review(flow);
    await flow.submit(async () => ({ kind: "verification", message: "Verification unavailable." }));
    expect(flow.snapshot().view).toEqual({ kind: "confirm", message: "Verification unavailable." });
    await flow.submit(async () => ({ kind: "cancelled" }));
    expect(flow.snapshot().view).toEqual({ kind: "eligibility", state: "eligible" });
    flow.review();
    await flow.submit(async () => ({ kind: "denied" }));
    expect(flow.snapshot().view).toEqual({ kind: "denied" });
    await flow.check(async () => ({ state: "ownership_required" }));
    expect(flow.snapshot().view).toEqual({ kind: "eligibility", state: "ownership_required" });
  });

  it("invalidates a pending verification across background and rejects its late continuation", async () => {
    const flow = createAccountDeletionFlow(() => requestId);
    const verified = deferred<void>();
    const dispatch = vi.fn();
    await review(flow);
    const pending = flow.submit(async (_, operation) => {
      await verified.promise;
      if (!operation.isActive()) return null;
      operation.markDispatched();
      dispatch();
      return accepted;
    });
    flow.suspend();
    flow.resume();
    await flow.check(async () => ({ state: "unavailable" }));
    verified.resolve();
    await pending;
    expect(dispatch).not.toHaveBeenCalled();
    expect(flow.snapshot().view).toEqual({ kind: "eligibility", state: "unavailable" });
  });

  it("retains an interrupted dispatch for the same session and keeps the receipt after remount", async () => {
    const session = createAccountDeletionSession();
    const flow = session.select(context);
    const pending = deferred<typeof accepted>();
    await review(flow);
    const send = vi.fn<Parameters<typeof flow.submit>[0]>((_, operation) => {
      operation.markDispatched();
      return pending.promise;
    });
    const first = flow.submit(send);
    await flow.submit(send);
    expect(send).toHaveBeenCalledTimes(1);
    flow.suspend();
    expect(flow.snapshot()).toEqual({ active: false, view: { kind: "unconfirmed" } });
    pending.resolve(accepted);
    await first;
    expect(session.select({ ...context })).toBe(flow);
    flow.resume();
    const retry = vi.fn<Parameters<typeof flow.submit>[0]>(async () => accepted);
    await flow.submit(retry);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(retry.mock.calls[0]?.[0]).toBe(send.mock.calls[0]?.[0]);
    expect(flow.snapshot().view).toEqual({ kind: "received" });

    flow.suspend();
    expect(session.select(context).snapshot().view).toEqual({ kind: "received" });
    session.clear(context);
    expect(session.select(context).snapshot().view).toEqual({ kind: "idle" });
  });

  it("drops old work on a Clerk session switch and ignores late sign-out from the old session", async () => {
    const session = createAccountDeletionSession();
    const oldFlow = session.select(context);
    const pending = deferred<typeof accepted>();
    await review(oldFlow);
    const submit = oldFlow.submit((_, operation) => {
      operation.markDispatched();
      return pending.promise;
    });
    const other = { ...context, sessionId: "sess_other" };
    const newFlow = session.select(other);
    newFlow.resume();
    session.clear(context);
    pending.resolve(accepted);
    await submit;
    expect(session.select(other)).toBe(newFlow);
    expect(newFlow.snapshot()).toEqual({ active: true, view: { kind: "idle" } });
    expect(session.select(context).snapshot().view).toEqual({ kind: "idle" });
  });

  it("retries a lost transport response with the original UUID and fresh proof without another query", async () => {
    const newId = vi.fn(() => requestId);
    const flow = createAccountDeletionFlow(newId);
    const token = `e30.${Buffer.from(JSON.stringify({ sub: context.userId, sid: context.sessionId })).toString("base64url")}.sig`;
    const proof = (digit: string) =>
      `v1.1800000000000.1800000060000.${digit.repeat(32)}.${digit.repeat(64)}`;
    const success = (value: unknown) => Response.json({ status: "success", value });
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(success({ state: "eligible" }))
      .mockRejectedValueOnce(new Error("synthetic lost response"))
      .mockResolvedValueOnce(success(accepted.receipt));
    const freshProofs = [proof("a"), proof("b")];
    const verify = vi.fn<
      Parameters<ReturnType<typeof createAccountDeletionTransport>["createIntent"]>[0]
    >(async (_, send) => send(freshProofs.shift() ?? ""));
    function transport(isActive: () => boolean, markDispatched?: () => void) {
      return createAccountDeletionTransport({
        environment: "test",
        convexUrl: "https://storytime-fixture.convex.cloud",
        context,
        getContext: () => context,
        isActive,
        getToken: async () => token,
        usesConvexAudience: true,
        fetch: (url, init) => {
          markDispatched?.();
          return fetch(url, init);
        },
      });
    }
    const read = vi.fn<Parameters<typeof flow.check>[0]>(({ isActive }) =>
      transport(isActive).eligibility(),
    );
    const submit: Parameters<typeof flow.submit>[0] = (id, { isActive, markDispatched }) =>
      transport(isActive, markDispatched).createIntent(verify, () => id)();
    flow.resume();
    await flow.check(read);
    flow.review();
    await flow.submit(submit);
    expect(flow.snapshot().view).toEqual({ kind: "unconfirmed" });
    await flow.check(read);
    flow.cancel();
    await flow.submit(async () => ({ kind: "cancelled" }));
    expect(flow.snapshot().view).toEqual({ kind: "unconfirmed" });
    await flow.submit(submit);
    expect(flow.snapshot().view).toEqual({ kind: "received" });
    expect(read).toHaveBeenCalledTimes(1);
    expect(newId).toHaveBeenCalledTimes(1);
    expect(verify.mock.calls.map(([command]) => command)).toEqual(
      ["a", "b"].map(() => ({ action: "accountDeletion:request", payload: { requestId } })),
    );
    expect(
      fetch.mock.calls.slice(1).map(([, init]) => JSON.parse(String(init?.body)).args),
    ).toEqual(["a", "b"].map((digit) => [{ requestId, recentAuthProof: proof(digit) }]));
  });
});
