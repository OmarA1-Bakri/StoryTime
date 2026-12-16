import { randomUUID } from "node:crypto";

export type ReplayMutationAddress = Readonly<{ namespace: string; key: string }>;
export type ReplayWriteAttempt = ReplayMutationAddress & Readonly<{ attemptId: string }>;

export type ReplayMutationState = Readonly<{
  revision: number;
  fenced: boolean;
  pending: readonly string[];
}>;

/**
 * All clients of a physical namespace must share this store. Transactions must be linearizable
 * per address, isolated from aborts, and acknowledged only after durable commit. The backend may
 * rerun the synchronous transition on contention. An omitted next state means no write.
 * Keep fences through cleanup, restarts and restore. Older snapshots must not reopen a key.
 */
export interface ReplayMutationStore {
  transact<T>(
    address: ReplayMutationAddress,
    transition: (current: ReplayMutationState | null) => { result: T; next?: ReplayMutationState },
  ): Promise<T>;
}

export type ReplayWriteEvidenceSource = (
  attempt: ReplayWriteAttempt,
) => Promise<(ReplayWriteAttempt & { outcome: "committed" | "not_committed" }) | null>;

const empty: ReplayMutationState = Object.freeze({
  revision: 0,
  fenced: false,
  pending: Object.freeze([]),
});
const maxPendingWrites = 32;

export function requireReplayMutationNamespace(namespace: string): void {
  if (
    typeof namespace !== "string" ||
    !namespace ||
    namespace.length > 256 ||
    /[^A-Za-z0-9_.:-]/.test(namespace)
  ) {
    throw new Error("PRIVATE_REPLAY_INVALID_NAMESPACE");
  }
}

export function requireReplayMutationAddress({ namespace, key }: ReplayMutationAddress): void {
  requireReplayMutationNamespace(namespace);
  if (
    typeof key !== "string" ||
    !key ||
    key.length > 1024 ||
    /[^A-Za-z0-9_./-]/.test(key) ||
    key.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error("PRIVATE_REPLAY_INVALID_KEY");
  }
}

export function checkReplayMutationAbort(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const error = new Error("PRIVATE_REPLAY_ABORTED");
  error.name = "AbortError";
  throw error;
}

type Transition<T> = (current: ReplayMutationState) => { result: T; next?: ReplayMutationState };

export class ReplayMutationLedger {
  constructor(private readonly store: ReplayMutationStore) {}

  private async transact<T>(address: ReplayMutationAddress, transition: Transition<T>): Promise<T> {
    requireReplayMutationAddress(address);
    const { namespace, key } = address;
    try {
      return await this.store.transact({ namespace, key }, (saved) => transition(saved ?? empty));
    } catch {
      throw new Error("PRIVATE_REPLAY_STORAGE_ERROR");
    }
  }

  read(address: ReplayMutationAddress): Promise<ReplayMutationState> {
    return this.transact(address, (current) => ({ result: current }));
  }

  /** Compare the state observed before HEAD and authorization with the state at fence commit. */
  fence(address: ReplayMutationAddress, revision: number): Promise<ReplayMutationState | null> {
    return this.transact<ReplayMutationState | null>(address, (current) => {
      if (current.revision !== revision) return { result: null };
      if (current.fenced) return { result: current };
      const next = { ...current, revision: current.revision + 1, fenced: true };
      return { result: next, next };
    });
  }

  /**
   * Submit exactly once after admission. Fulfillment must mean a definitive terminal PUT reply.
   * Rejection may mean the reply was lost. Keep the admission in that case, independent of abort.
   */
  async runWrite<T>(
    address: ReplayMutationAddress,
    submit: (attempt: ReplayWriteAttempt) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<{ status: "settled"; receipt: T } | { status: "fenced" } | { status: "busy" }> {
    checkReplayMutationAbort(signal);
    const attempt = { ...address, attemptId: randomUUID() };
    type Admission = "admitted" | "fenced" | "busy";
    const status = await this.transact<Admission>(attempt, (current) => {
      if (current.fenced) return { result: "fenced" };
      if (current.pending.length >= maxPendingWrites) return { result: "busy" };
      return {
        result: "admitted",
        next: {
          ...current,
          revision: current.revision + 1,
          pending: [...current.pending, attempt.attemptId],
        },
      };
    });
    if (status !== "admitted") return { status };
    if (signal?.aborted) {
      await this.settle(attempt);
      checkReplayMutationAbort(signal);
    }
    let receipt;
    try {
      receipt = await submit({ ...attempt });
    } catch {
      throw new Error("PRIVATE_REPLAY_STORAGE_ERROR");
    }
    await this.settle(attempt);
    return { status: "settled", receipt };
  }

  /**
   * Trusted operations only. Evidence must exclude every later submission or effect for this
   * attempt, including from an owner paused between admission and physical PUT. A HEAD result,
   * elapsed time, abort, and process restart alone cannot prove that.
   */
  async reconcileWrite(
    attempt: ReplayWriteAttempt,
    prove: ReplayWriteEvidenceSource,
  ): Promise<boolean> {
    const { namespace, key, attemptId } = attempt;
    const address = { namespace, key };
    const current = await this.read(address);
    if (!current.pending.includes(attemptId)) return false;
    let evidence;
    try {
      evidence = await prove({ ...address, attemptId });
    } catch {
      throw new Error("PRIVATE_REPLAY_STORAGE_ERROR");
    }
    if (
      evidence?.namespace !== namespace ||
      evidence.key !== key ||
      evidence.attemptId !== attemptId ||
      (evidence.outcome !== "committed" && evidence.outcome !== "not_committed")
    ) {
      return false;
    }
    return this.settle({ ...address, attemptId });
  }

  private settle(attempt: ReplayWriteAttempt): Promise<boolean> {
    return this.transact(attempt, (current) => {
      if (!current.pending.includes(attempt.attemptId)) return { result: false };
      return {
        result: true,
        next: {
          ...current,
          revision: current.revision + 1,
          pending: current.pending.filter((id) => id !== attempt.attemptId),
        },
      };
    });
  }
}
