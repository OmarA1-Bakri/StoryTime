import { z } from "zod";

const opaqueId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const revision = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER - 1);

export const childModeStateSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("adult") }).strict(),
  z
    .object({
      state: z.literal("child"),
      lockId: opaqueId,
      revision,
      callId: opaqueId,
      canReturn: z.boolean(),
    })
    .strict(),
]);

// Convex derives the session identity and handoff time from trusted state.
export const childModeReturnPayloadSchema = z
  .object({ lockId: opaqueId, expectedRevision: revision, requestId: opaqueId })
  .strict();

export type ChildModeState = z.infer<typeof childModeStateSchema>;
export type ChildModeReturnPayload = z.infer<typeof childModeReturnPayloadSchema>;
