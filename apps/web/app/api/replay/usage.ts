import { randomUUID } from "node:crypto";
import type { ReplayUsageCommand } from "../../../../../packages/validators/src/deliveryUsage";

type OpenCommand = Extract<ReplayUsageCommand, { kind: "open" }>;

export function createReplayUsage(
  { chapterId, resource, grantId }: Omit<OpenCommand, "kind" | "responseId">,
  send: (command: ReplayUsageCommand) => Promise<void>,
) {
  const scope = { chapterId, resource, responseId: randomUUID() };
  async function sendWithRetry(command: ReplayUsageCommand) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await send(command);
        return true;
      } catch {
        // Retry the same command because the previous attempt may have committed.
      }
    }
    return false;
  }

  const opened = sendWithRetry({ ...scope, kind: "open", grantId });
  let bytes = 0;
  let attemptedBytes = 0;
  let final = false;
  let pending: Promise<void> | undefined;
  let completion: Promise<void> | undefined;

  async function flush() {
    try {
      if (!(await opened)) return;
      // Keep one command in flight and coalesce new enqueues into the next checkpoint.
      while (bytes > attemptedBytes || final) {
        const checkpoint = { ...scope, kind: "checkpoint", bytes, final } as const;
        await sendWithRetry(checkpoint);
        attemptedBytes = checkpoint.bytes;
        if (checkpoint.final) return;
      }
    } finally {
      pending = undefined;
    }
  }

  return {
    enqueued(length: number) {
      bytes += length;
      pending ??= flush();
    },
    finish() {
      final = true;
      return (completion ??= pending ??= flush());
    },
  };
}
