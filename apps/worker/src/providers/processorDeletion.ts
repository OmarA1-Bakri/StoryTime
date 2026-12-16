import { createHash } from "node:crypto";
import type {
  ProcessorDeletionResult,
  ProcessorDeletionTask,
} from "../../../../packages/validators/src/processorDeletion";

export type ProcessorDeletionAdapter = {
  // Only null denotes known absence of a request. Ambiguous lookups must reject.
  lookupRequest(task: ProcessorDeletionTask, signal: AbortSignal): Promise<unknown>;
  // The operation digest is the idempotency key, including across lease attempts.
  request(task: ProcessorDeletionTask, signal: AbortSignal): Promise<unknown>;
  // Verification independently checks absence. It never initiates a deletion.
  verify(task: ProcessorDeletionTask, signal: AbortSignal): Promise<unknown>;
};

export type SyntheticProcessorDeletionRecord = {
  targetDigest: string;
  mode: ProcessorDeletionTask["mode"];
  requestState: "requested" | "executed" | "unsupported" | "expiry_pending";
  requested: boolean;
  absenceVerified: boolean;
};

export function assertProcessorDeletionSandbox() {
  const { APP_ENV, NODE_ENV } = process.env;
  if (
    (APP_ENV !== "development" && APP_ENV !== "test") ||
    (NODE_ENV !== "development" && NODE_ENV !== "test")
  ) {
    throw new Error("processor_deletion_sandbox_disabled");
  }
}

// The caller owns the synthetic processor's state independently of the worker and adapter.
export function createSyntheticProcessorDeletionAdapter(
  records: ReadonlyMap<string, SyntheticProcessorDeletionRecord>,
): ProcessorDeletionAdapter {
  assertProcessorDeletionSandbox();

  function readRecord(task: ProcessorDeletionTask, signal: AbortSignal) {
    assertProcessorDeletionSandbox();
    signal.throwIfAborted();
    const record = records.get(task.operationDigest);
    if (!record || record.targetDigest !== task.targetDigest || record.mode !== task.mode) {
      throw new Error("synthetic_processor_operation_mismatch");
    }
    return record;
  }

  return {
    async lookupRequest(task, signal): Promise<ProcessorDeletionResult | null> {
      const record = readRecord(task, signal);
      return record.requested ? { ...task, state: record.requestState } : null;
    },
    async request(task, signal): Promise<ProcessorDeletionResult> {
      const record = readRecord(task, signal);
      if (!record.requested) record.requested = true;
      return { ...task, state: record.requestState };
    },
    async verify(task, signal): Promise<ProcessorDeletionResult | null> {
      const record = readRecord(task, signal);
      if (!record.requested) return null;
      if (!record.absenceVerified || record.requestState === "unsupported") {
        return { ...task, state: record.requestState };
      }
      const state = task.mode === "delete" ? "confirmed" : "expiry_confirmed";
      const evidenceDigest = createHash("sha256")
        .update(
          `storytime:synthetic-processor-deletion:v1:${task.operationDigest}:${task.targetDigest}:${state}`,
        )
        .digest("hex");
      return { ...task, state, evidenceDigest };
    },
  };
}
