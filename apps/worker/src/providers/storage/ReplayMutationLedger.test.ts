import { describe, expect, it, vi } from "vitest";
import {
  ReplayMutationLedger,
  type ReplayMutationState,
  type ReplayMutationStore,
  type ReplayWriteAttempt,
} from "./ReplayMutationLedger";

const address = { namespace: "account-a:replays", key: "private/replay" };

function fixture() {
  const rows = new Map<string, ReplayMutationState>();
  const store: ReplayMutationStore = {
    async transact(address, transition) {
      const id = JSON.stringify([address.namespace, address.key]);
      const current = rows.get(id) ?? null;
      // Simulate a transaction backend rerunning the pure callback before durable commit.
      transition(current);
      const { result, next } = transition(current);
      if (next) rows.set(id, next);
      return result;
    },
  };
  return { store, open: () => new ReplayMutationLedger(store) };
}

describe("ReplayMutationLedger", () => {
  it("rejects a stale fence revision and never repeats provider launch on transaction retries", async () => {
    const { open } = fixture();
    const oldest = await open().read(address);
    const submit = vi.fn(async () => "receipt");
    await expect(open().runWrite(address, submit)).resolves.toEqual({
      status: "settled",
      receipt: "receipt",
    });
    expect(submit).toHaveBeenCalledOnce();
    await expect(open().fence(address, oldest.revision)).resolves.toBeNull();
    const updated = await open().read(address);
    expect(updated).toEqual({ revision: 2, fenced: false, pending: [] });
    const fenced = await open().fence(address, updated.revision);
    expect(fenced).toEqual({ revision: 3, fenced: true, pending: [] });
    await expect(open().fence(address, 3)).resolves.toEqual(fenced);
    await expect(open().runWrite(address, submit)).resolves.toEqual({ status: "fenced" });
    expect(submit).toHaveBeenCalledOnce();
  });

  it("retains an unknown write across restart and accepts only terminal evidence for its unique address", async () => {
    const { open } = fixture();
    let attempt!: ReplayWriteAttempt;
    await expect(
      open().runWrite(address, async (admitted) => {
        attempt = admitted;
        throw new Error("synthetic lost reply");
      }),
    ).rejects.toThrow(/^PRIVATE_REPLAY_STORAGE_ERROR$/);
    const restarted = open();
    const state = await restarted.read(address);
    expect(state.pending).toEqual([attempt.attemptId]);
    await expect(restarted.fence(address, state.revision)).resolves.toMatchObject({ fenced: true });
    const terminal = { ...attempt, outcome: "committed" as const };
    for (const evidence of [
      null,
      { ...terminal, key: "another/key" },
      { ...terminal, namespace: "other:replays" },
      { ...terminal, attemptId: "stale-attempt" },
    ]) {
      await expect(open().reconcileWrite(attempt, async () => evidence)).resolves.toBe(false);
    }
    await expect(
      restarted.reconcileWrite(attempt, async () => {
        throw new Error("provider details");
      }),
    ).rejects.toThrow(/^PRIVATE_REPLAY_STORAGE_ERROR$/);
    expect((await open().read(address)).pending).toEqual([attempt.attemptId]);
    const prove = vi.fn(async () => terminal);
    await expect(open().reconcileWrite(attempt, prove)).resolves.toBe(true);
    expect(prove).toHaveBeenCalledWith(attempt);
    await expect(open().reconcileWrite(attempt, prove)).resolves.toBe(false);
    expect(prove).toHaveBeenCalledOnce();
    expect(await open().read(address)).toMatchObject({ fenced: true, pending: [] });
  });

  it("bounds unresolved admissions and isolates namespace and key", async () => {
    const { open } = fixture();
    const submit = vi.fn(async () => {
      throw new Error("unknown");
    });
    const results = await Promise.allSettled(
      Array.from({ length: 33 }, () => open().runWrite(address, submit)),
    );
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(32);
    expect(results[32]).toEqual({ status: "fulfilled", value: { status: "busy" } });
    expect(submit).toHaveBeenCalledTimes(32);
    expect(new Set((await open().read(address)).pending).size).toBe(32);
    for (const other of [
      { ...address, namespace: "account-b:replays" },
      { ...address, key: "other" },
    ]) {
      await expect(open().runWrite(other, async () => 1)).resolves.toEqual({
        status: "settled",
        receipt: 1,
      });
      expect((await open().read(other)).pending).toEqual([]);
    }
  });

  it("cannot apply an earlier terminal proof to a subsequent rejected PUT", async () => {
    const { open } = fixture();
    const original = vi.fn(async (attempt: ReplayWriteAttempt) => attempt);
    await open().runWrite(address, original);
    const [oldAttempt] = original.mock.calls[0]!;
    const rejected = vi.fn(async (_attempt: ReplayWriteAttempt) => {
      throw new Error("synthetic rejected PUT with unknown effect");
    });
    await expect(open().runWrite(address, rejected)).rejects.toThrow(
      /^PRIVATE_REPLAY_STORAGE_ERROR$/,
    );
    const [nextAttempt] = rejected.mock.calls[0]!;
    expect(nextAttempt.attemptId).not.toBe(oldAttempt.attemptId);
    const restarted = open();
    const state = await restarted.read(address);
    await expect(restarted.fence(address, state.revision)).resolves.toMatchObject({
      fenced: true,
      pending: [nextAttempt.attemptId],
    });
    await expect(
      open().reconcileWrite(nextAttempt, async () => ({ ...oldAttempt, outcome: "committed" })),
    ).resolves.toBe(false);
    expect((await open().read(address)).pending).toEqual([nextAttempt.attemptId]);
    await expect(
      open().reconcileWrite(nextAttempt, async (attempt) => ({
        ...attempt,
        outcome: "not_committed",
      })),
    ).resolves.toBe(true);
    expect((await open().read(address)).pending).toEqual([]);
  });

  it("settles a locally cancelled admission only when it never launched", async () => {
    const { store, open } = fixture();
    const controller = new AbortController();
    const ledger = new ReplayMutationLedger({
      async transact(address, transition) {
        const result = await store.transact(address, transition);
        controller.abort(new Error("private abort reason"));
        return result;
      },
    });
    const submit = vi.fn();
    await expect(ledger.runWrite(address, submit, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
      message: "PRIVATE_REPLAY_ABORTED",
    });
    expect(submit).not.toHaveBeenCalled();
    expect(await open().read(address)).toEqual({ revision: 2, fenced: false, pending: [] });
  });

  it("does not launch after an unacknowledged admission transaction", async () => {
    const { store, open } = fixture();
    const ledger = new ReplayMutationLedger({
      async transact(address, transition) {
        await store.transact(address, transition);
        throw new Error("unknown admission receipt with private provider details");
      },
    });
    const submit = vi.fn();
    await expect(ledger.runWrite(address, submit)).rejects.toThrow(
      /^PRIVATE_REPLAY_STORAGE_ERROR$/,
    );
    expect(submit).not.toHaveBeenCalled();
    expect((await open().read(address)).pending).toHaveLength(1);
  });
});
