import { createExpoCallNotifications, type CallPrompt } from "./providers/callNotifications";

type DuePrompt<JobId extends string> = { jobId: JobId; version: number };
type WorkerFence<JobId extends string> = DuePrompt<JobId> & { workerId: string };
type Lease<JobId extends string> = WorkerFence<JobId> & { leaseExpiresAt: number };
type PreparedPrompt<JobId extends string> = Lease<JobId> & {
  idempotencyKey: string;
  pushTokenRef: string;
  notification: {
    title: string;
    body: string;
    data: Omit<CallPrompt, "environment"> & { environment: string };
  };
};

export interface CallNotificationQueue<JobId extends string> {
  listDue(args: Record<string, never>): Promise<readonly DuePrompt<JobId>[]>;
  claim(fence: WorkerFence<JobId>): Promise<Lease<JobId> | null>;
  heartbeat(fence: WorkerFence<JobId>): Promise<Lease<JobId> | null>;
  prepare(fence: WorkerFence<JobId>): Promise<PreparedPrompt<JobId> | null>;
  authorizeDispatch(fence: WorkerFence<JobId>): Promise<Lease<JobId> | null>;
  receipt(
    fence: WorkerFence<JobId> & {
      outcome: "accepted" | "unknown" | "retryable";
    },
  ): Promise<unknown>;
}

type ExpoDependencies = Parameters<typeof createExpoCallNotifications>[0];
type PrivateTarget = { environment: CallPrompt["environment"]; pushTokenRef: string };

export type CallNotificationRunnerDependencies<JobId extends string> = Omit<
  ExpoDependencies,
  "confirmDispatch"
> & {
  queue: CallNotificationQueue<JobId>;
  workerId: string;
  /** Persist privately and idempotently for separate receipt polling and retention. */
  persistTicket(
    ticket: PrivateTarget & {
      jobId: JobId;
      dispatchKey: string;
      ticketId: string;
      expiresAt: number;
    },
  ): Promise<void>;
  /** Clear only a current binding that still matches this exact opaque reference. */
  clearUnregisteredReference(target: PrivateTarget): Promise<void>;
};

const MAX_DUE_PER_CYCLE = 16;

function fence<JobId extends string>({
  jobId,
  version,
  workerId,
}: Lease<JobId>): WorkerFence<JobId> {
  return { jobId, version, workerId };
}

function isCurrentSuccessor<JobId extends string>(
  next: Lease<JobId> | null,
  previous: Lease<JobId>,
  now: number,
  promptExpiresAt: number,
): next is Lease<JobId> {
  return (
    !!next &&
    next.jobId === previous.jobId &&
    next.workerId === previous.workerId &&
    Number.isSafeInteger(next.version) &&
    next.version === previous.version + 1 &&
    Number.isSafeInteger(next.leaseExpiresAt) &&
    next.leaseExpiresAt > now &&
    next.leaseExpiresAt <= promptExpiresAt
  );
}

async function runPrompt<JobId extends string>(
  candidate: DuePrompt<JobId>,
  {
    queue,
    workerId,
    persistTicket,
    clearUnregisteredReference,
    now = Date.now,
    ...expo
  }: CallNotificationRunnerDependencies<JobId>,
  signal: AbortSignal,
): Promise<void> {
  const lease = await queue.claim({ ...candidate, workerId });
  if (!lease || signal.aborted) return;
  const prepared = await queue.prepare(fence(lease));
  if (!prepared || signal.aborted || prepared.leaseExpiresAt <= now()) return;

  const dispatch: { refreshed?: Lease<JobId> } = {};
  const adapter = createExpoCallNotifications({
    ...expo,
    now,
    async confirmDispatch({ notification }, active) {
      active.throwIfAborted();
      const authorized = await queue.authorizeDispatch(fence(prepared));
      if (
        active.aborted ||
        !isCurrentSuccessor(authorized, prepared, now(), notification.expiresAt)
      )
        return false;

      // Authorization may have committed before cancellation while its reply was in flight.
      const refreshed = await queue.heartbeat(fence(authorized));
      if (
        active.aborted ||
        !isCurrentSuccessor(refreshed, authorized, now(), notification.expiresAt)
      )
        return false;
      dispatch.refreshed = refreshed;
      return true;
    },
  });
  const target = { environment: expo.environment, pushTokenRef: prepared.pushTokenRef };
  const result = await adapter.send(
    {
      pushTokenRef: target.pushTokenRef,
      dispatchKey: prepared.idempotencyKey,
      notification: prepared.notification.data,
    },
    signal,
  );

  // Without a send attempt, the queue reconciles lease expiry according to its durable phase.
  if (!dispatch.refreshed || result.outcome === "skipped") return;
  const outcome =
    result.outcome === "accepted"
      ? "accepted"
      : result.outcome === "retryable" && result.reason === "rate_limited"
        ? "retryable"
        : "unknown";
  try {
    if (result.outcome === "accepted") {
      const ticket = {
        ...target,
        jobId: prepared.jobId,
        dispatchKey: prepared.idempotencyKey,
        ticketId: result.ticketId,
        expiresAt: prepared.notification.data.expiresAt,
      };
      try {
        await persistTicket(ticket);
      } catch (error) {
        // A failed response may follow a commit. Replay only the idempotent private write.
        const retryUntil = Math.min(dispatch.refreshed.leaseExpiresAt, ticket.expiresAt);
        if (signal.aborted || now() >= retryUntil) throw error;
        await persistTicket(ticket);
      }
    } else if (result.outcome === "unregistered") {
      await clearUnregisteredReference(target);
    }
  } finally {
    await queue.receipt({ ...fence(dispatch.refreshed), outcome });
  }
}

/** Run one bounded batch. The caller supplies deadline-bounded queue and private-store operations. */
export async function runCallNotificationCycle<JobId extends string>(
  dependencies: CallNotificationRunnerDependencies<JobId>,
  signal: AbortSignal,
): Promise<{ examined: number; failed: number }> {
  const { environment, queue } = dependencies;
  if (environment !== "test" && environment !== "development") {
    throw new Error("call_notification_environment_invalid");
  }
  const summary = { examined: 0, failed: 0 };
  if (signal.aborted) return summary;

  const seen = new Set<JobId>();
  for (const candidate of (await queue.listDue({})).slice(0, MAX_DUE_PER_CYCLE)) {
    if (signal.aborted) break;
    if (seen.has(candidate.jobId)) continue;
    seen.add(candidate.jobId);
    summary.examined++;
    try {
      await runPrompt(candidate, dependencies, signal);
    } catch {
      // Never log raw queue, resolver, or provider errors, and let other due jobs proceed.
      summary.failed++;
    }
  }
  return summary;
}
