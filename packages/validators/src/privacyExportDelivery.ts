import { z } from "zod";

const epochMs = z.number().int().nonnegative().safe();

export const privacyExportSnapshotSchema = z
  .object({
    schemaVersion: z.literal(1),
    policy: z.literal("synthetic_v1"),
    requestedAt: epochMs,
    ownerMembership: z.object({ role: z.literal("owner"), createdAt: epochMs }).strict(),
  })
  .strict();
