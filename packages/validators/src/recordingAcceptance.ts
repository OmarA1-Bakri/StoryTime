import { z } from "zod";
import {
  consentAuthorityContextSchema,
  evaluateConsentAuthority,
  type ConsentAuthorityDecision,
} from "./consentGrant";

const identifier = z
  .string()
  .min(1)
  .refine((value) => value === value.trim());
const version = z.number().int().positive().safe();
const timestamp = z.number().int().nonnegative().safe();

const binding = z
  .object({
    familyId: identifier,
    childProfileId: identifier,
    chapterId: identifier,
    callId: identifier,
    noticeVersion: identifier,
    authorityRevision: version,
  })
  .strict();

const chapter = binding.extend({
  remoteAdultId: identifier,
  nearbyAdultId: identifier,
  state: z.enum([
    "ADULT_LOBBY",
    "ADULT_VERIFIED",
    "HANDOFF_CONFIRMED",
    "ACTIVE",
    "RECONNECTING",
    "ENDING",
    "ENDED",
  ]),
  accessCurrent: z.boolean(),
  deletionRequested: z.boolean(),
});

export type RecordingChapterContext = z.infer<typeof chapter>;
type ChapterBinding = z.infer<typeof binding>;

function sameBinding(left: ChapterBinding, right: ChapterBinding): boolean {
  return (
    left.familyId === right.familyId &&
    left.childProfileId === right.childProfileId &&
    left.chapterId === right.chapterId &&
    left.callId === right.callId &&
    left.noticeVersion === right.noticeVersion &&
    left.authorityRevision === right.authorityRevision
  );
}

const acceptance = binding.extend({
  schemaVersion: z.literal(1),
  adultId: identifier,
  acceptedAt: timestamp,
});

export const recordingAcceptanceSchema = z.discriminatedUnion("status", [
  acceptance.extend({ status: z.literal("ACCEPTED"), version: z.literal(1) }),
  acceptance.extend({
    status: z.literal("INVALIDATED"),
    version: z.literal(2),
    invalidatedAt: timestamp,
  }),
]);

export type RecordingAcceptance = z.infer<typeof recordingAcceptanceSchema>;

const command = z
  .object({
    commandVersion: z.literal(1),
    binding,
    adultId: identifier,
    requestId: identifier,
    requestPreviouslyApplied: z.boolean(),
    now: timestamp,
  })
  .strict();

const acceptanceCommand = z.discriminatedUnion("action", [
  command.extend({
    action: z.literal("accept"),
    expectedVersion: z.literal(0),
    authenticatedAdultId: identifier,
  }),
  command.extend({ action: z.literal("invalidate"), expectedVersion: z.literal(1) }),
]);

export type RecordingAcceptanceCommand = z.infer<typeof acceptanceCommand>;
export type RecordingAcceptanceDecision =
  | { ok: true; acceptance: RecordingAcceptance; requestId: string; authorityLost: boolean }
  | {
      ok: false;
      reason: "invalid_input" | "duplicate" | "stale" | "adult_mismatch" | "acceptance_closed";
    };

/** Use the server-resolved adult for accept. Invalidation is a trusted server command. The
 * persistence layer enforces one row per chapter/revision/adult and atomically writes the receipt. */
export function decideRecordingAcceptance(
  current: unknown,
  context: unknown,
  input: unknown,
): RecordingAcceptanceDecision {
  const parsedChapter = chapter.safeParse(context);
  const parsedCommand = acceptanceCommand.safeParse(input);
  if (!parsedChapter.success || !parsedCommand.success)
    return { ok: false, reason: "invalid_input" };
  const currentChapter = parsedChapter.data;
  const { binding, adultId, requestId, now, expectedVersion } = parsedCommand.data;
  const parsedCurrent = recordingAcceptanceSchema.nullish().safeParse(current);
  if (!parsedCurrent.success) return { ok: false, reason: "invalid_input" };
  const existing = parsedCurrent.data;

  if (!sameBinding(binding, currentChapter)) return { ok: false, reason: "stale" };
  if (parsedCommand.data.requestPreviouslyApplied) return { ok: false, reason: "duplicate" };
  if (
    (existing?.version ?? 0) !== expectedVersion ||
    (existing &&
      (!sameBinding(existing, binding) ||
        existing.adultId !== adultId ||
        existing.acceptedAt > now))
  ) {
    return { ok: false, reason: "stale" };
  }

  if (parsedCommand.data.action === "invalidate") {
    if (existing?.status !== "ACCEPTED") return { ok: false, reason: "stale" };
    return {
      ok: true,
      acceptance: { ...existing, status: "INVALIDATED", version: 2, invalidatedAt: now },
      requestId,
      authorityLost: true,
    };
  }

  if (
    currentChapter.remoteAdultId === currentChapter.nearbyAdultId ||
    (adultId !== currentChapter.remoteAdultId && adultId !== currentChapter.nearbyAdultId) ||
    parsedCommand.data.authenticatedAdultId !== adultId
  ) {
    return { ok: false, reason: "adult_mismatch" };
  }
  if (
    !currentChapter.accessCurrent ||
    currentChapter.deletionRequested ||
    (currentChapter.state !== "ADULT_LOBBY" && currentChapter.state !== "ADULT_VERIFIED")
  ) {
    return { ok: false, reason: "acceptance_closed" };
  }
  return {
    ok: true,
    acceptance: {
      ...binding,
      schemaVersion: 1,
      adultId,
      acceptedAt: now,
      status: "ACCEPTED",
      version: 1,
    },
    requestId,
    authorityLost: false,
  };
}

export const recordingHandoffSchema = binding.extend({
  grantId: identifier,
  grantVersion: version,
  nearbyAdultId: identifier,
  remoteAdultId: identifier,
  committedAt: timestamp,
  supervisorParticipantId: identifier,
});

const transport = z.object({
  binding,
  supervisorParticipantId: identifier,
  supervisorDepartedAt: timestamp,
  childParticipantId: identifier,
  childJoinedAt: timestamp.optional(),
});

const handoffAuthorityInput = z.object({
  chapter,
  now: timestamp,
  consentPolicy: consentAuthorityContextSchema.shape.policy,
  consentGrant: z.unknown(),
  acceptances: z.array(recordingAcceptanceSchema).length(2),
});

const recordingAuthorityInput = handoffAuthorityInput.extend({
  handoff: recordingHandoffSchema,
  transport,
});

export type RecordingAuthorityInput = z.infer<typeof recordingAuthorityInput>;
type RecordingAuthorityDenial = {
  allowed: false;
  reason:
    | "invalid_input"
    | "chapter_closed"
    | "consent_required"
    | "acceptance_required"
    | "handoff_required"
    | "supervisor_departure_required"
    | "child_join_required";
};

type HandoffAuthorityDecision =
  Extract<ConsentAuthorityDecision, { allowed: true }> | RecordingAuthorityDenial;
export type RecordingAuthorityDecision =
  | { allowed: true; grantId: string; grantVersion: number; childParticipantId: string }
  | RecordingAuthorityDenial;

/** Use before committing handoff with trusted caller verification and recent nearby-adult auth. */
export function evaluateRecordingHandoffAuthority(input: unknown): HandoffAuthorityDecision {
  const parsed = handoffAuthorityInput.safeParse(input);
  if (!parsed.success) return { allowed: false, reason: "invalid_input" };
  if (parsed.data.chapter.state !== "ADULT_VERIFIED")
    return { allowed: false, reason: "chapter_closed" };
  return evaluateConsentAndAcceptances(parsed.data, parsed.data.now);
}

/** Child media grants require a committed handoff and authoritative supervisor departure. The
 * child participant ID is allocated server-side. Current records must come from the server. */
export function evaluateChildMediaAuthority(input: unknown): RecordingAuthorityDecision {
  return evaluateLiveAuthority(input, false);
}

/** Capture requires the child-side transport to have reached ACTIVE or RECONNECTING. Track
 * selection, provider readiness, submitted-turn processing and replay access have their own gates. */
export function evaluateRecordingAuthority(input: unknown): RecordingAuthorityDecision {
  return evaluateLiveAuthority(input, true);
}

function evaluateLiveAuthority(input: unknown, capture: boolean): RecordingAuthorityDecision {
  const parsed = recordingAuthorityInput.safeParse(input);
  if (!parsed.success) return { allowed: false, reason: "invalid_input" };
  const { chapter, handoff, transport, now } = parsed.data;
  const { state, remoteAdultId, nearbyAdultId } = chapter;

  if (
    state !== "ACTIVE" &&
    state !== "RECONNECTING" &&
    (capture || state !== "HANDOFF_CONFIRMED")
  ) {
    return { allowed: false, reason: "chapter_closed" };
  }

  const consent = evaluateConsentAndAcceptances(parsed.data, handoff.committedAt);
  if (!consent.allowed) return consent;

  if (
    !sameBinding(handoff, chapter) ||
    handoff.nearbyAdultId !== nearbyAdultId ||
    handoff.remoteAdultId !== remoteAdultId ||
    handoff.committedAt > now ||
    handoff.committedAt < consent.verifiedAt ||
    handoff.grantId !== consent.grantId ||
    handoff.grantVersion !== consent.grantVersion
  ) {
    return { allowed: false, reason: "handoff_required" };
  }

  if (
    !sameBinding(transport.binding, chapter) ||
    transport.supervisorParticipantId !== handoff.supervisorParticipantId ||
    transport.childParticipantId === transport.supervisorParticipantId ||
    transport.supervisorDepartedAt < handoff.committedAt ||
    transport.supervisorDepartedAt > now
  ) {
    return { allowed: false, reason: "supervisor_departure_required" };
  }
  if (
    capture &&
    (transport.childJoinedAt === undefined ||
      transport.childJoinedAt < transport.supervisorDepartedAt ||
      transport.childJoinedAt > now)
  ) {
    return { allowed: false, reason: "child_join_required" };
  }
  return {
    allowed: true,
    grantId: consent.grantId,
    grantVersion: consent.grantVersion,
    childParticipantId: transport.childParticipantId,
  };
}

function evaluateConsentAndAcceptances(
  input: z.infer<typeof handoffAuthorityInput>,
  acceptanceDeadline: number,
): HandoffAuthorityDecision {
  const { chapter, consentPolicy, consentGrant, acceptances, now } = input;
  const { remoteAdultId, nearbyAdultId } = chapter;
  if (!chapter.accessCurrent || chapter.deletionRequested || nearbyAdultId === remoteAdultId) {
    return { allowed: false, reason: "chapter_closed" };
  }
  const consent = evaluateConsentAuthority(consentGrant, {
    familyId: chapter.familyId,
    childProfileId: chapter.childProfileId,
    policy: consentPolicy,
    now,
    requiredScopes: ["child_session", "chapter_capture"],
  });
  if (!consent.allowed) return { allowed: false, reason: "consent_required" };

  const adults = new Set(acceptances.map((item) => item.adultId));
  if (
    !adults.has(remoteAdultId) ||
    !adults.has(nearbyAdultId) ||
    !acceptances.every(
      (item) =>
        item.status === "ACCEPTED" &&
        sameBinding(item, chapter) &&
        item.acceptedAt <= acceptanceDeadline &&
        item.acceptedAt <= now,
    )
  ) {
    return { allowed: false, reason: "acceptance_required" };
  }
  return consent;
}
