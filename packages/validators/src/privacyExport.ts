import { z } from "zod";

const familyId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const requestId = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);

export const privacyExportCommandSchema = z.object({ familyId, requestId }).strict();
export const privacyExportLatestSchema = z.object({ familyId }).strict();
export const privacyExportStatusValues = [
  "queued",
  "processing",
  "ready",
  "failed",
  "expired",
] as const;

export const privacyExportStatusSchema = z
  .object({
    requestId,
    status: z.enum(privacyExportStatusValues),
    updatedAt: z.number().int().nonnegative().safe(),
  })
  .strict();
