import { z } from "zod";

const sha256 = z
  .string()
  .length(64)
  .regex(/^[0-9a-f]{64}$/);

export const processorDeletionTaskSchema = z
  .object({
    targetDigest: sha256,
    operationDigest: sha256,
    attempt: z.number().int().positive().safe(),
    mode: z.enum(["delete", "expiry"]),
  })
  .strict();

export const processorDeletionResultSchema = z.discriminatedUnion("state", [
  processorDeletionTaskSchema.extend({ state: z.literal("requested") }),
  processorDeletionTaskSchema.extend({ state: z.literal("executed") }),
  processorDeletionTaskSchema.extend({ state: z.literal("unsupported") }),
  processorDeletionTaskSchema.extend({ state: z.literal("expiry_pending") }),
  processorDeletionTaskSchema.extend({ state: z.literal("confirmed"), evidenceDigest: sha256 }),
  processorDeletionTaskSchema.extend({
    state: z.literal("expiry_confirmed"),
    evidenceDigest: sha256,
  }),
]);

export type ProcessorDeletionTask = z.infer<typeof processorDeletionTaskSchema>;
export type ProcessorDeletionResult = z.infer<typeof processorDeletionResultSchema>;
