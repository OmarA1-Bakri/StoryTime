import { z } from "zod";
import type { Id } from "../_generated/dataModel";

const environment = z
  .enum(["development", "test"])
  .refine((value) => value === process.env.APP_ENV);
const envelope = z.object({ environment }).strict();
const fence = envelope.extend({
  jobId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,256}$/)
    .transform((id) => id as Id<"jobs">),
  version: z.number().int().positive().safe(),
  workerId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
});

function withoutEnvironment<T extends { environment: string }>({ environment: _, ...args }: T) {
  return args;
}

export const callNotificationRequests = {
  listDue: envelope,
  fence: fence.transform(withoutEnvironment),
  receipt: fence
    .extend({ outcome: z.enum(["accepted", "unknown", "retryable"]) })
    .transform(withoutEnvironment),
  privateTarget: envelope.extend({ pushTokenRef: z.string().regex(/^pushref_[a-f0-9]{32}$/) }),
};
