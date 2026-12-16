import {
  type ProcessorDeletionResult,
  type ProcessorDeletionTask,
  processorDeletionResultSchema,
  processorDeletionTaskSchema,
} from "../../../../packages/validators/src/processorDeletion";
import {
  assertProcessorDeletionSandbox,
  type ProcessorDeletionAdapter,
} from "../providers/processorDeletion";

export type ProcessorDeletionClaim<Lease> = {
  lease: Lease;
  phase: "request" | "verify";
  task: ProcessorDeletionTask;
};

export type ProcessorDeletionQueue<Lease> = {
  claim(signal: AbortSignal): Promise<ProcessorDeletionClaim<Lease> | null>;
  authorize(lease: Lease, signal: AbortSignal): Promise<boolean>;
  // The server checks the lease and result atomically. Retrying this exact command is idempotent.
  settle(
    lease: Lease,
    result: ProcessorDeletionResult,
    signal: AbortSignal,
  ): Promise<"committed" | "duplicate" | "stale">;
};

type CycleOutcome =
  "idle" | "settled" | "lease_lost" | "invalid_claim" | "invalid_receipt" | "retryable";

function resultMatches(
  result: ProcessorDeletionResult,
  task: ProcessorDeletionTask,
  phase: ProcessorDeletionClaim<unknown>["phase"],
) {
  if (
    result.targetDigest !== task.targetDigest ||
    result.operationDigest !== task.operationDigest ||
    result.attempt !== task.attempt ||
    result.mode !== task.mode
  ) {
    return false;
  }
  switch (result.state) {
    case "requested":
    case "executed":
      return task.mode === "delete";
    case "unsupported":
      return true;
    case "expiry_pending":
      return task.mode === "expiry";
    case "confirmed":
      return task.mode === "delete" && phase === "verify";
    case "expiry_confirmed":
      return task.mode === "expiry" && phase === "verify";
  }
}

export async function runProcessorDeletionCycle<Lease>(
  { queue, adapter }: { queue: ProcessorDeletionQueue<Lease>; adapter: ProcessorDeletionAdapter },
  signal: AbortSignal,
): Promise<CycleOutcome> {
  assertProcessorDeletionSandbox();
  signal.throwIfAborted();

  try {
    const claim = await queue.claim(signal);
    signal.throwIfAborted();
    if (claim === null) return "idle";

    const { lease, phase } = claim;
    const task = processorDeletionTaskSchema.safeParse(claim.task);
    if (!task.success || (phase !== "request" && phase !== "verify")) return "invalid_claim";

    async function authorize() {
      signal.throwIfAborted();
      const allowed = await queue.authorize(lease, signal);
      signal.throwIfAborted();
      return allowed === true;
    }

    if (!(await authorize())) return "lease_lost";
    let receipt: unknown;
    if (phase === "request") {
      receipt = await adapter.lookupRequest(task.data, signal);
      if (receipt === null) {
        if (!(await authorize())) return "lease_lost";
        receipt = await adapter.request(task.data, signal);
      }
    } else {
      receipt = await adapter.verify(task.data, signal);
    }
    signal.throwIfAborted();
    if (phase === "verify" && receipt === null) return "retryable";

    const result = processorDeletionResultSchema.safeParse(receipt);
    if (!result.success || !resultMatches(result.data, task.data, phase)) return "invalid_receipt";

    let disposition;
    try {
      disposition = await queue.settle(lease, result.data, signal);
    } catch {
      signal.throwIfAborted();
      disposition = await queue.settle(lease, result.data, signal);
    }
    signal.throwIfAborted();
    if (disposition === "stale") return "lease_lost";
    return disposition === "committed" || disposition === "duplicate" ? "settled" : "retryable";
  } catch {
    signal.throwIfAborted();
    return "retryable";
  }
}
