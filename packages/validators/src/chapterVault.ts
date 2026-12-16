import { z } from "zod";

const opaqueId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const count = z.number().int().safe().nonnegative();
const timestamp = count;

export const CHAPTER_PLAYBACK_TTL_MS = 5 * 60 * 1000;
export const CHAPTER_VAULT_MAX_PAGE_SIZE = 25;
export const BETA_VAULT_LIMIT_BYTES = 10_000_000_000;

export const chapterVaultScopeSchema = z
  .object({ familyId: opaqueId, profileId: opaqueId.optional() })
  .strict();
export const chapterVaultScopesSchema = z.array(chapterVaultScopeSchema);

const entryFields = {
  chapterId: opaqueId,
  profileId: opaqueId,
  createdAt: timestamp,
  updatedAt: timestamp,
};
const replaySchema = z
  .object({
    durationMs: count.positive(),
    captionCueCount: count,
    sizeBytes: count.positive(),
    canPlay: z.boolean(),
  })
  .strict();

export const chapterVaultEntrySchema = z.discriminatedUnion("status", [
  z.object({ ...entryFields, status: z.literal("PROCESSING"), replay: z.null() }).strict(),
  z.object({ ...entryFields, status: z.literal("RECOVERABLE_FAILURE"), replay: z.null() }).strict(),
  z.object({ ...entryFields, status: z.literal("DELETING"), replay: z.null() }).strict(),
  z.object({ ...entryFields, status: z.literal("READY"), replay: replaySchema }).strict(),
]);

export const chapterVaultPageSchema = z
  .object({
    page: z.array(chapterVaultEntrySchema).max(CHAPTER_VAULT_MAX_PAGE_SIZE),
    continueCursor: z.string(),
    isDone: z.boolean(),
  })
  .strict();

export const chapterVaultStorageSchema = z
  .object({
    usedBytes: count.nullable(),
    limitBytes: count.nullable(),
    calculatedAt: timestamp.nullable(),
  })
  .strict();

export const chapterPlaybackGrantSchema = z
  .object({ grantId: opaqueId, expiresAt: timestamp })
  .strict();

export const chapterPlaybackResourceSchema = z.enum(["video", "captions", "thumbnail"]);

export const chapterPlaybackRequestSchema = z
  .object({ chapterId: opaqueId, grantId: opaqueId, resource: chapterPlaybackResourceSchema })
  .strict();

// Gateway service response. Vault entries and grants never include this projection.
export const chapterPlaybackObjectSchema = z
  .object({
    key: z.string().min(1).max(1024),
    version: z.string().min(1).max(1024),
    byteLength: count.positive(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export type ChapterVaultEntry = z.infer<typeof chapterVaultEntrySchema>;
export type ChapterVaultPage = z.infer<typeof chapterVaultPageSchema>;
export type ChapterVaultScope = z.infer<typeof chapterVaultScopeSchema>;
export type ChapterVaultStorage = z.infer<typeof chapterVaultStorageSchema>;

export function vaultStorageState(
  storage: ChapterVaultStorage,
): "unavailable" | "available" | "warning" | "full" {
  const snapshot = chapterVaultStorageSchema.safeParse(storage);
  if (!snapshot.success) return "unavailable";

  const { usedBytes, limitBytes, calculatedAt } = snapshot.data;
  if (usedBytes === null || limitBytes === null || limitBytes === 0 || calculatedAt === null) {
    return "unavailable";
  }
  if (usedBytes >= limitBytes) return "full";

  // ceil(90% of the limit) = limit - floor(10% of the limit).
  const warningBytes = limitBytes - Math.floor(limitBytes / 10);
  return usedBytes >= warningBytes ? "warning" : "available";
}

export type ChapterPlaybackGrant = z.infer<typeof chapterPlaybackGrantSchema>;
export type ChapterPlaybackRequest = z.infer<typeof chapterPlaybackRequestSchema>;
export type ChapterPlaybackObject = z.infer<typeof chapterPlaybackObjectSchema>;
