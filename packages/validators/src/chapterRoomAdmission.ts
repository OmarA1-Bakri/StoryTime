import { z } from "zod";

const opaqueId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const positiveRevision = z.number().int().positive().safe();
const bindingSchema = z
  .object({
    environment: z.enum(["development", "test"]),
    callId: opaqueId,
    chapterId: opaqueId,
    authorityRevision: positiveRevision,
    chapterRoomName: z.string().regex(/^st-chapter-(?:development|test)-[0-9a-f]{40}$/),
    remoteParticipantId: z.string().regex(/^chapter-remote-[0-9a-f]{40}$/),
    childParticipantId: z.string().regex(/^chapter-child-[0-9a-f]{40}$/),
    supervisorParticipantId: z.string().regex(/^nearby-[A-Za-z0-9_-]{1,400}$/),
  })
  .strict();

function sameEnvironment(binding: z.infer<typeof bindingSchema>) {
  return binding.chapterRoomName.startsWith(`st-chapter-${binding.environment}-`);
}

const admissionFields = {
  intentId: opaqueId,
  attempt: positiveRevision,
  roomGeneration: opaqueId,
  binding: bindingSchema.refine(sameEnvironment),
};

export const chapterRoomAdmissionRequestSchema = z.object(admissionFields).strict();
export const chapterRoomAdmissionResponseSchema = z.object({ admitted: z.boolean() }).strict();
export const chapterRoomSettlementRequestSchema = chapterRoomAdmissionRequestSchema.extend({
  roomSid: opaqueId,
});
export const chapterRoomSettlementResponseSchema = z.object({ settled: z.literal(true) }).strict();

const knownSidBinding = bindingSchema.extend({ roomSid: opaqueId }).refine(sameEnvironment);

export const chapterRoomOperationRequestSchema = z.discriminatedUnion("operation", [
  chapterRoomAdmissionRequestSchema.extend({ operation: z.literal("prepare") }),
  z.object({ operation: z.literal("verify"), binding: knownSidBinding }).strict(),
  z.object({ operation: z.literal("discard"), binding: knownSidBinding }).strict(),
]);

export type ChapterRoomAdmissionRequest = z.infer<typeof chapterRoomAdmissionRequestSchema>;
export type ChapterRoomSettlementRequest = z.infer<typeof chapterRoomSettlementRequestSchema>;
export type ChapterRoomOperationRequest = z.infer<typeof chapterRoomOperationRequestSchema>;
