import { z } from "zod";
import type { Id } from "../_generated/dataModel";
import { callNotificationRequests } from "./callNotificationHttp";

const opaqueId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const fence = callNotificationRequests.listDue.extend({
  receiptId: opaqueId.transform((id) => id as Id<"callNotificationReceipts">),
  version: z.number().int().positive().safe(),
  workerId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
});

export const callReceiptRequests = {
  persist: callNotificationRequests.privateTarget.extend({
    jobId: opaqueId.transform((id) => id as Id<"jobs">),
    dispatchKey: z.string().regex(/^[A-Za-z0-9_:-]{1,256}$/),
    ticketId: z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i),
    expiresAt: z.number().int().positive().safe(),
  }),
  listDue: callNotificationRequests.listDue,
  claim: fence,
  finish: fence.extend({
    outcome: z.enum([
      "pending",
      "provider_accepted",
      "provider_rejected",
      "unregistered",
      "unavailable",
    ]),
  }),
};
