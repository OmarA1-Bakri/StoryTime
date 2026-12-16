import { z } from "zod";
import { opaqueIdSchema, requestIdSchema } from "../calls/model";

const chapterNumber = z.number().int().positive().safe();

export const continuationPreviewSchema = z
  .object({
    chapterNumber,
    nextChapterNumber: chapterNumber,
    title: z.string().min(1).max(64),
    summary: z.string().min(1).max(240),
  })
  .strict()
  .refine((value) => value.nextChapterNumber > value.chapterNumber);

export const continuationCommandSchema = z
  .object({
    chapterId: opaqueIdSchema,
    requestId: requestIdSchema,
    expectedChapterNumber: chapterNumber.min(2),
  })
  .strict();

export const continuationStartedSchema = z
  .object({ callId: opaqueIdSchema, chapterId: opaqueIdSchema, chapterNumber })
  .strict();

export type ContinuationPreview = z.infer<typeof continuationPreviewSchema>;
export type ContinuationCommand = z.infer<typeof continuationCommandSchema>;
export type ContinuationPreviewResult =
  { kind: "preview"; preview: ContinuationPreview } | { kind: "empty" | "denied" | "unavailable" };
export type ContinuationStartResult = {
  kind:
    "started" | "denied" | "stale" | "unavailable" | "conflict" | "request_conflict" | "invalid";
};
