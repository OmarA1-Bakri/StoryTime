import { setTimeout as delay } from "node:timers/promises";
import {
  runCallNotificationCycle,
  type CallNotificationRunnerDependencies,
} from "../callNotificationRunner";
import { runCallReceiptCycle } from "../callReceiptRunner";

const DISPATCH_POLL_MS = 2_000;
const RECEIPT_POLL_MS = 30_000;

type Reporter = (event: "dispatch_unavailable" | "receipt_unavailable") => void;

async function poll(
  cycle: () => Promise<{ failed: number }>,
  intervalMs: number,
  signal: AbortSignal,
  report: () => void,
): Promise<void> {
  while (!signal.aborted) {
    let failed: boolean;
    try {
      failed = (await cycle()).failed > 0;
    } catch {
      failed = true;
    }
    if (signal.aborted) return;
    if (failed) report();
    await delay(intervalMs, undefined, { signal }).catch(() => undefined);
  }
}

export function runCallNotificationLoop<JobId extends string>(
  dependencies: CallNotificationRunnerDependencies<JobId>,
  signal: AbortSignal,
  report: Reporter,
): Promise<void> {
  return poll(
    () => runCallNotificationCycle(dependencies, signal),
    DISPATCH_POLL_MS,
    signal,
    () => report("dispatch_unavailable"),
  );
}

export function runCallReceiptLoop(
  dependencies: Parameters<typeof runCallReceiptCycle>[0],
  signal: AbortSignal,
  report: Reporter,
): Promise<void> {
  return poll(
    () => runCallReceiptCycle(dependencies, signal),
    RECEIPT_POLL_MS,
    signal,
    () => report("receipt_unavailable"),
  );
}
