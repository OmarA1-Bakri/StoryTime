import { z } from "zod";

export const PROVISIONAL_SLOT_VERSION = 1;

export const PROVISIONAL_SLOT_TTL_MS = 30 * 60 * 1000;

export const provisionalEligibilitySchema = z
  .object({
    jurisdiction: z
      .string()
      .length(2)
      .regex(/^[A-Z]{2}$/),
    ageBand: z.enum(["6-8", "9-10"]),
  })
  .strict();
