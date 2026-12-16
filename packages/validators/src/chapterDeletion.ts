import { z } from "zod";

const opaqueId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

export const chapterDeletionCommandSchema = z
  .object({ chapterId: opaqueId, requestId: opaqueId })
  .strict();

export const chapterDeletionStatusSchema = z
  .object({
    status: z.enum(["quarantined", "purging", "partial", "completed"]),
    updatedAt: z.number().int().nonnegative().safe(),
  })
  .strict();

export type ChapterDeletionStatus = z.infer<typeof chapterDeletionStatusSchema>;
