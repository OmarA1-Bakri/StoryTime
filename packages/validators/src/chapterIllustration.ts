import { z } from "zod";
import {
  chapterIllustrationReference,
  chapterTurnProcessingRequests,
} from "./chapterTurnProcessing";

const keyPrefix = "private/illustrations/v1/";
const keyExtension = ".webp";

export function chapterIllustrationKey(scopeDigest: string): string {
  return `${keyPrefix}${scopeDigest}${keyExtension}`;
}

const { sha256, version } = chapterIllustrationReference.shape;
export const chapterIllustrationKeySchema = z
  .string()
  .refine(
    (key) =>
      key.startsWith(keyPrefix) &&
      key.endsWith(keyExtension) &&
      sha256.safeParse(key.slice(keyPrefix.length, -keyExtension.length)).success,
  );

export const chapterIllustrationLocalStoreIdSchema = z
  .string()
  .length(36)
  .regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);

const image = z
  .object({
    key: chapterIllustrationKeySchema,
    sha256,
    byteLength: z
      .number()
      .int()
      .min(1)
      .max(4 * 1024 * 1024),
    width: z.number().int().min(1).max(2048),
    height: z.number().int().min(1).max(2048),
    contentType: z.literal("image/webp"),
  })
  .strict();

const fence = chapterTurnProcessingRequests.heartbeat.extend({
  localStoreId: chapterIllustrationLocalStoreIdSchema.optional(),
});

export const chapterIllustrationRequests = {
  reserve: fence.extend({ image }),
  confirm: fence.extend({ image: image.extend({ version }) }),
};
