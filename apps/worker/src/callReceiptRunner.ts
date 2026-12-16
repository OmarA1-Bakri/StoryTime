import {
  createExpoCallNotifications,
  type CallPromptReceiptResult,
} from "./providers/callNotifications";

type DueReceipt = { receiptId: string; version: number };
type ReceiptFence = DueReceipt & { workerId: string };
type ReceiptLease = ReceiptFence & { leaseExpiresAt: number; ticketId: string };

export interface CallReceiptQueue {
  listDue(signal: AbortSignal): Promise<readonly DueReceipt[]>;
  claim(fence: ReceiptFence, signal: AbortSignal): Promise<ReceiptLease | null>;
  finish(fence: ReceiptFence & CallPromptReceiptResult, signal: AbortSignal): Promise<null>;
}

type ExpoDependencies = Parameters<typeof createExpoCallNotifications>[0];
type Dependencies = Pick<
  ExpoDependencies,
  "environment" | "fetchRequest" | "now" | "deadlineSignal"
> & {
  queue: CallReceiptQueue;
  workerId: string;
};

export const CALL_RECEIPT_BATCH_LIMIT = 16;
const MAX_TIMER_MS = 2_147_483_647;

/** Run one receipt-only batch with deadline-bounded queue operations. */
export async function runCallReceiptCycle(
  { queue, workerId, now = Date.now, ...expo }: Dependencies,
  signal: AbortSignal,
): Promise<{ examined: number; failed: number }> {
  const { getReceipt } = createExpoCallNotifications({
    ...expo,
    resolveToken: async () => null,
    confirmDispatch: async () => false,
  });
  const summary = { examined: 0, failed: 0 };
  if (signal.aborted) return summary;

  let candidates: readonly DueReceipt[];
  try {
    candidates = await queue.listDue(signal);
  } catch {
    if (signal.aborted) return summary;
    throw new Error("call_receipt_list_failed");
  }

  const seen = new Set<string>();
  for (const candidate of candidates.slice(0, CALL_RECEIPT_BATCH_LIMIT)) {
    if (signal.aborted) break;
    if (seen.has(candidate.receiptId)) continue;
    seen.add(candidate.receiptId);
    summary.examined++;

    try {
      const lease = await queue.claim({ ...candidate, workerId }, signal);
      if (!lease || signal.aborted) continue;
      const { receiptId, version, leaseExpiresAt, ticketId } = lease;
      const remainingMs = leaseExpiresAt - now();
      if (remainingMs <= 0) continue;

      const active = AbortSignal.any([
        signal,
        AbortSignal.timeout(Math.min(remainingMs, MAX_TIMER_MS)),
      ]);
      const result = await getReceipt(ticketId, active);
      if (active.aborted || now() >= leaseExpiresAt) continue;

      await queue.finish({ receiptId, version, workerId, outcome: result.outcome }, active);
    } catch {
      if (!signal.aborted) summary.failed++;
    }
  }
  return summary;
}
