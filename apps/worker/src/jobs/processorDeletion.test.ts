import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProcessorDeletionTask } from "../../../../packages/validators/src/processorDeletion";
import {
  createSyntheticProcessorDeletionAdapter,
  type ProcessorDeletionAdapter,
  type SyntheticProcessorDeletionRecord,
} from "../providers/processorDeletion";
import {
  runProcessorDeletionCycle,
  type ProcessorDeletionClaim,
  type ProcessorDeletionQueue,
} from "./processorDeletion";

const task = {
  targetDigest: "a".repeat(64),
  operationDigest: "b".repeat(64),
  attempt: 1,
  mode: "delete",
} satisfies ProcessorDeletionTask;
const evidenceDigest = "c".repeat(64);

function setup(
  submittedTask: ProcessorDeletionTask = task,
  phase: ProcessorDeletionClaim<string>["phase"] = "request",
) {
  const signal = new AbortController().signal;
  const queue = {
    claim: vi.fn<ProcessorDeletionQueue<string>["claim"]>().mockResolvedValue({
      lease: "lease",
      phase,
      task: submittedTask,
    }),
    authorize: vi.fn<ProcessorDeletionQueue<string>["authorize"]>().mockResolvedValue(true),
    settle: vi.fn<ProcessorDeletionQueue<string>["settle"]>().mockResolvedValue("committed"),
  };
  const adapter = {
    lookupRequest: vi.fn<ProcessorDeletionAdapter["lookupRequest"]>().mockResolvedValue(null),
    request: vi.fn<ProcessorDeletionAdapter["request"]>().mockResolvedValue({
      ...submittedTask,
      state: "executed",
    }),
    verify: vi.fn<ProcessorDeletionAdapter["verify"]>().mockResolvedValue({
      ...submittedTask,
      state: "confirmed",
      evidenceDigest,
    }),
  };
  return {
    queue,
    adapter,
    signal,
    run: () => runProcessorDeletionCycle({ queue, adapter }, signal),
  };
}

beforeEach(() => {
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("NODE_ENV", "test");
});

afterEach(() => vi.unstubAllEnvs());

describe("leased processor deletion", () => {
  it.each(["production", "preview", "", undefined])(
    "refuses APP_ENV %s before claiming",
    async (env) => {
      vi.stubEnv("APP_ENV", env);
      const { run, queue } = setup();
      await expect(run()).rejects.toThrow("processor_deletion_sandbox_disabled");
      expect(queue.claim).not.toHaveBeenCalled();
      expect(() => createSyntheticProcessorDeletionAdapter(new Map())).toThrow(
        "processor_deletion_sandbox_disabled",
      );
    },
  );

  it("refuses production NODE_ENV even with test APP_ENV", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const { run, queue } = setup();
    await expect(run()).rejects.toThrow("processor_deletion_sandbox_disabled");
    expect(queue.claim).not.toHaveBeenCalled();
  });

  it("does no processor work with an empty queue", async () => {
    const { run, queue, adapter } = setup();
    queue.claim.mockResolvedValue(null);
    await expect(run()).resolves.toBe("idle");
    expect(queue.authorize).not.toHaveBeenCalled();
    expect(adapter.lookupRequest).not.toHaveBeenCalled();
  });

  it("rejects a malformed task before any processor call", async () => {
    const { run, queue, adapter } = setup({ ...task, attempt: 0 });
    await expect(run()).resolves.toBe("invalid_claim");
    expect(queue.authorize).not.toHaveBeenCalled();
    expect(adapter.lookupRequest).not.toHaveBeenCalled();
    expect(queue.settle).not.toHaveBeenCalled();
  });

  it("checks the fence again before performing a new effect", async () => {
    const { run, queue, adapter } = setup();
    queue.authorize.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(run()).resolves.toBe("lease_lost");
    expect(adapter.lookupRequest).toHaveBeenCalledOnce();
    expect(adapter.request).not.toHaveBeenCalled();
    expect(queue.settle).not.toHaveBeenCalled();
  });

  it("performs an authorized request and settles execution without proof", async () => {
    const { run, queue, adapter, signal } = setup();
    await expect(run()).resolves.toBe("settled");
    expect(adapter.request).toHaveBeenCalledWith(task, signal);
    expect(adapter.verify).not.toHaveBeenCalled();
    expect(queue.settle).toHaveBeenCalledWith("lease", { ...task, state: "executed" }, signal);
  });

  it("stops when lookup fails ambiguously", async () => {
    const { run, queue, adapter } = setup();
    adapter.lookupRequest.mockRejectedValueOnce(new Error("synthetic ambiguous lookup"));
    await expect(run()).resolves.toBe("retryable");
    expect(adapter.request).not.toHaveBeenCalled();
    expect(queue.settle).not.toHaveBeenCalled();
  });

  it("requires a current lease to poll for processor confirmation", async () => {
    const { run, queue, adapter } = setup(task, "verify");
    queue.authorize.mockResolvedValueOnce(false);
    await expect(run()).resolves.toBe("lease_lost");
    expect(adapter.verify).not.toHaveBeenCalled();
    expect(queue.settle).not.toHaveBeenCalled();
  });

  it.each([
    { ...task, state: "executed", attempt: 2 },
    { ...task, state: "executed", targetDigest: "d".repeat(64) },
    { ...task, state: "executed", operationDigest: "d".repeat(64) },
    { ...task, state: "expiry_pending" },
    { ...task, state: "executed", mode: "expiry" },
    { ...task, state: "confirmed", evidenceDigest },
    { ...task, state: "executed", evidenceDigest },
    { ...task, state: "provider_final" },
  ])("rejects mismatched or untrusted request lookup receipt %#", async (receipt) => {
    const { run, queue, adapter } = setup();
    adapter.lookupRequest.mockResolvedValueOnce(receipt);
    await expect(run()).resolves.toBe("invalid_receipt");
    expect(adapter.request).not.toHaveBeenCalled();
    expect(queue.settle).not.toHaveBeenCalled();
  });

  it("requires evidence from the verification stage", async () => {
    const { run, queue, adapter, signal } = setup(task, "verify");
    adapter.verify.mockResolvedValueOnce({ ...task, state: "confirmed" });
    await expect(run()).resolves.toBe("invalid_receipt");
    expect(queue.settle).not.toHaveBeenCalled();
    await expect(run()).resolves.toBe("settled");
    expect(adapter.request).not.toHaveBeenCalled();
    expect(queue.settle).toHaveBeenCalledWith(
      "lease",
      { ...task, state: "confirmed", evidenceDigest },
      signal,
    );
  });

  it("retries a lost settlement response with the exact receipt", async () => {
    const { run, queue, adapter } = setup();
    queue.settle.mockRejectedValueOnce(new Error("synthetic lost receipt response"));
    queue.settle.mockResolvedValueOnce("duplicate");
    await expect(run()).resolves.toBe("settled");
    expect(adapter.request).toHaveBeenCalledOnce();
    expect(queue.settle.mock.calls[0]).toEqual(queue.settle.mock.calls[1]);
  });

  it("leaves stale settlement fenced out", async () => {
    const { run, queue, adapter } = setup();
    queue.settle.mockResolvedValueOnce("stale");
    await expect(run()).resolves.toBe("lease_lost");
    expect(adapter.request).toHaveBeenCalledOnce();
    expect(queue.settle).toHaveBeenCalledOnce();
  });

  it("never retries the processor effect after repeated settlement failure", async () => {
    const { run, queue, adapter } = setup();
    queue.settle.mockRejectedValue(new Error("synthetic unavailable settlement"));
    await expect(run()).resolves.toBe("retryable");
    expect(adapter.request).toHaveBeenCalledOnce();
    expect(queue.settle).toHaveBeenCalledTimes(2);
  });

  it("does not settle an operation after cancellation", async () => {
    const { queue, adapter } = setup();
    const controller = new AbortController();
    adapter.request.mockImplementationOnce(async () => {
      controller.abort();
      return { ...task, state: "executed" };
    });
    await expect(
      runProcessorDeletionCycle({ queue, adapter }, controller.signal),
    ).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(queue.settle).not.toHaveBeenCalled();
  });
});

describe("synthetic processor deletion", () => {
  function fixture(
    state: SyntheticProcessorDeletionRecord["requestState"],
    input: ProcessorDeletionTask = task,
  ) {
    const record = {
      targetDigest: input.targetDigest,
      mode: input.mode,
      requestState: state,
      requested: false,
      absenceVerified: false,
    } satisfies SyntheticProcessorDeletionRecord;
    const records = new Map<string, SyntheticProcessorDeletionRecord>([
      [input.operationDigest, record],
    ]);
    return { record, records };
  }

  it("recovers an ambiguous provider effect after worker and adapter recreation", async () => {
    const { records, record } = fixture("executed");
    const first = setup();
    const processor = createSyntheticProcessorDeletionAdapter(records);
    const request = vi
      .fn<ProcessorDeletionAdapter["request"]>()
      .mockImplementation(async (input, signal) => {
        await processor.request(input, signal);
        throw new Error("synthetic lost request response");
      });
    await expect(
      runProcessorDeletionCycle(
        { queue: first.queue, adapter: { ...processor, request } },
        first.signal,
      ),
    ).resolves.toBe("retryable");
    expect(first.queue.settle).not.toHaveBeenCalled();
    expect(record.requested).toBe(true);

    const nextTask = { ...task, attempt: 2 };
    const next = setup(nextTask);
    const restarted = createSyntheticProcessorDeletionAdapter(records);
    const restartedRequest = vi.spyOn(restarted, "request");
    await expect(
      runProcessorDeletionCycle({ queue: next.queue, adapter: restarted }, next.signal),
    ).resolves.toBe("settled");
    expect(request).toHaveBeenCalledOnce();
    expect(restartedRequest).not.toHaveBeenCalled();
    expect(next.queue.settle).toHaveBeenCalledWith(
      "lease",
      { ...nextTask, state: "executed" },
      next.signal,
    );
  });

  it.each([
    ["delete", "requested", "confirmed"],
    ["expiry", "expiry_pending", "expiry_confirmed"],
  ] as const)(
    "requires separate synthetic absence evidence for %s",
    async (mode, pending, confirmed) => {
      const input = { ...task, mode };
      const { record, records } = fixture(pending, input);
      const adapter = createSyntheticProcessorDeletionAdapter(records);
      const request = setup(input);
      await expect(adapter.verify(input, request.signal)).resolves.toBeNull();
      await expect(
        runProcessorDeletionCycle({ queue: request.queue, adapter }, request.signal),
      ).resolves.toBe("settled");
      expect(request.queue.settle).toHaveBeenCalledWith(
        "lease",
        { ...input, state: pending },
        request.signal,
      );

      const nextTask = { ...input, attempt: 2 };
      const verify = setup(nextTask, "verify");
      await expect(
        runProcessorDeletionCycle({ queue: verify.queue, adapter }, verify.signal),
      ).resolves.toBe("settled");
      expect(verify.queue.settle).toHaveBeenLastCalledWith(
        "lease",
        { ...nextTask, state: pending },
        verify.signal,
      );

      records.set(input.operationDigest, { ...record, absenceVerified: true });
      const proof = await adapter.verify(input, verify.signal);
      expect(proof).toMatchObject({ ...input, state: confirmed });
      const evidence =
        proof && typeof proof === "object" && "evidenceDigest" in proof
          ? proof.evidenceDigest
          : undefined;
      expect(evidence).toMatch(/^[a-f0-9]{64}$/);
      await expect(
        runProcessorDeletionCycle({ queue: verify.queue, adapter }, verify.signal),
      ).resolves.toBe("settled");
      expect(verify.queue.settle).toHaveBeenLastCalledWith(
        "lease",
        { ...nextTask, state: confirmed, evidenceDigest: evidence },
        verify.signal,
      );
    },
  );

  it("never confirms unsupported operations even when the fixture has absence evidence", async () => {
    const { records, record } = fixture("unsupported");
    records.set(task.operationDigest, { ...record, absenceVerified: true });
    const adapter = createSyntheticProcessorDeletionAdapter(records);
    const signal = new AbortController().signal;
    await expect(adapter.request(task, signal)).resolves.toEqual({ ...task, state: "unsupported" });
    await expect(adapter.verify(task, signal)).resolves.toEqual({ ...task, state: "unsupported" });
  });

  it("checks that a synthetic operation belongs to the requested target", async () => {
    const { record, records } = fixture("executed");
    const adapter = createSyntheticProcessorDeletionAdapter(records);
    await expect(
      adapter.request({ ...task, targetDigest: "e".repeat(64) }, new AbortController().signal),
    ).rejects.toThrow("synthetic_processor_operation_mismatch");
    expect(record.requested).toBe(false);
  });
});
