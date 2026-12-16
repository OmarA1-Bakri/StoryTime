import {
  chapterPlaybackRequestSchema,
  type ChapterVaultEntry,
} from "@storytime/validators/src/chapterVault";
import { z } from "zod";
import { callErrorCode, callErrorMessage, createCallRequestId } from "./foregroundCalls";

const chapterNumber = z.number().int().positive().safe();
const id = chapterPlaybackRequestSchema.shape.chapterId;
const previewSchema = z
  .object({
    chapterNumber,
    nextChapterNumber: chapterNumber,
    title: z.string().trim().min(1).max(120),
    summary: z.string().trim().min(1).max(600),
  })
  .strict()
  .refine((preview) => preview.nextChapterNumber > preview.chapterNumber);
const receiptSchema = z.object({ callId: id, chapterId: id, chapterNumber }).strict();

export function readContinuationPreview(value: unknown) {
  return previewSchema.nullable().parse(value);
}

export function canReviewContinuation(entry: Pick<ChapterVaultEntry, "status" | "replay">) {
  return entry.status === "READY" && entry.replay?.canPlay === true;
}

export type ContinuationRequest = {
  chapterId: string;
  expectedChapterNumber: number;
  requestId: string;
};

export function createContinuationRequests(uuid = createCallRequestId) {
  const pending = new Map<string, ContinuationRequest>();
  const running = new Set<string>();
  const conflicts = new Set<string>();

  return {
    pending(chapterId: string) {
      return pending.get(chapterId);
    },
    conflicted(chapterId: string) {
      return conflicts.has(chapterId);
    },
    async start(input: {
      chapterId: string;
      expectedChapterNumber: number;
      isActive: () => boolean;
      mutate: (request: ContinuationRequest) => Promise<unknown>;
    }) {
      const { chapterId, expectedChapterNumber } = input;
      if (!input.isActive() || running.has(chapterId)) return { kind: "ignored" } as const;
      if (conflicts.has(chapterId)) return { kind: "conflict" } as const;

      const prior = pending.get(chapterId);
      if (prior && prior.expectedChapterNumber !== expectedChapterNumber) {
        return { kind: "previous" } as const;
      }
      const request = prior ?? { chapterId, expectedChapterNumber, requestId: uuid() };
      pending.set(chapterId, request);
      running.add(chapterId);
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const response = await Promise.race([
          input.mutate(request),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => reject(new Error("chapter_continuation_timeout")), 12_000);
          }),
        ]);
        const receipt = receiptSchema.parse(response);
        if (receipt.chapterId === chapterId || receipt.chapterNumber !== expectedChapterNumber) {
          throw new Error("chapter_continuation_receipt_mismatch");
        }
        if (!input.isActive()) return { kind: "ignored" } as const;
        pending.delete(chapterId);
        return { kind: "started" } as const;
      } catch (error) {
        const code = callErrorCode(error);
        if (code === "call_version_conflict") {
          pending.delete(chapterId);
          return input.isActive() ? ({ kind: "stale" } as const) : ({ kind: "ignored" } as const);
        }
        if (code === "call_request_conflict") {
          conflicts.add(chapterId);
          return input.isActive()
            ? ({ kind: "conflict" } as const)
            : ({ kind: "ignored" } as const);
        }
        if (!input.isActive()) return { kind: "ignored" } as const;
        if (
          code === "call_access_denied" ||
          code === "call_chapter_unavailable" ||
          code === "call_consent_unavailable" ||
          code === "authentication_required" ||
          code === "device_session_required" ||
          code === "device_revoked"
        ) {
          // Keep the original intent in case an earlier attempt committed before access changed.
          return { kind: "denied", message: callErrorMessage(error) } as const;
        }
        return {
          kind: "retry",
          message: code
            ? callErrorMessage(error)
            : "The call request couldn’t be confirmed. Retry the same request or check Calls.",
        } as const;
      } finally {
        clearTimeout(timeout);
        running.delete(chapterId);
      }
    },
  };
}
