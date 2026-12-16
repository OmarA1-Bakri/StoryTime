import { z } from "zod";
import { chapterPlaybackRequestSchema } from "./chapterVault";

const count = z.number().int().safe().nonnegative();

export const deliveryUsageSchema = z
  .object({
    tickets: count,
    providerAccepted: count,
    providerRejected: count,
    unregistered: count,
    unavailable: count,
    foregroundAcks: count,
    videoBytes: count,
    captionsBytes: count,
    thumbnailBytes: count,
  })
  .strict();

export type DeliveryUsage = z.infer<typeof deliveryUsageSchema>;

const responseId = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);

export const replayUsageCommandSchema = z.discriminatedUnion("kind", [
  chapterPlaybackRequestSchema.extend({ kind: z.literal("open"), responseId }),
  chapterPlaybackRequestSchema.omit({ grantId: true }).extend({
    kind: z.literal("checkpoint"),
    responseId,
    bytes: count,
    final: z.boolean(),
  }),
]);

export type ReplayUsageCommand = z.infer<typeof replayUsageCommandSchema>;
