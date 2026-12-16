import { setTimeout as delay } from "node:timers/promises";
import {
  assertProcessorDeletionSandbox,
  type ProcessorDeletionAdapter,
} from "../providers/processorDeletion";
import { runProcessorDeletionCycle, type ProcessorDeletionQueue } from "./processorDeletion";

const POLL_MS = 2_000;
const HEARTBEAT_MS = 15_000;

type Queue<Lease> = ProcessorDeletionQueue<Lease> & {
  heartbeat(lease: Lease, signal: AbortSignal): Promise<boolean>;
};
type Event = Exclude<Awaited<ReturnType<typeof runProcessorDeletionCycle>>, "idle" | "settled">;

async function maintainLease<Lease>(
  queue: Queue<Lease>,
  lease: Lease,
  signal: AbortSignal,
  lifetime: AbortController,
): Promise<void> {
  try {
    while (!signal.aborted) {
      await delay(HEARTBEAT_MS, undefined, { signal });
      signal.throwIfAborted();
      if ((await queue.heartbeat(lease, signal)) !== true) break;
    }
  } catch {
    // An unconfirmed heartbeat ends lease-scoped work. The server schedules recovery.
  } finally {
    lifetime.abort();
  }
}

export async function runProcessorDeletionLoop<Lease>(
  { queue, adapter }: { queue: Queue<Lease>; adapter: ProcessorDeletionAdapter },
  stop: AbortSignal,
  report: (event: Event) => void,
): Promise<void> {
  assertProcessorDeletionSandbox();
  while (!stop.aborted) {
    const lifetime = new AbortController();
    const signal = AbortSignal.any([stop, lifetime.signal]);
    let heartbeat: Promise<void> | undefined;
    const activeQueue: ProcessorDeletionQueue<Lease> = {
      async claim(signal) {
        const claim = await queue.claim(signal);
        signal.throwIfAborted();
        if (claim) heartbeat = maintainLease(queue, claim.lease, signal, lifetime);
        return claim;
      },
      authorize: (lease, signal) => queue.authorize(lease, signal),
      settle: (lease, result, signal) => queue.settle(lease, result, signal),
    };
    try {
      const outcome = await runProcessorDeletionCycle({ queue: activeQueue, adapter }, signal);
      if (!stop.aborted && outcome !== "idle" && outcome !== "settled") report(outcome);
    } catch {
      if (!stop.aborted) report(lifetime.signal.aborted ? "lease_lost" : "retryable");
    } finally {
      lifetime.abort();
      await heartbeat;
    }
    if (!stop.aborted) await delay(POLL_MS, undefined, { signal: stop }).catch(() => undefined);
  }
}
