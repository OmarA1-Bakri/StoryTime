import {
  consentGrantSchema,
  consentScopeSchema,
  evaluateChildMediaAuthority,
  recordingAcceptanceSchema,
  type ConsentGrant,
  type RecordingAcceptance,
} from "@storytime/validators";
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { adultLobbyVerification } from "./adultLobby";
import { hasCanonicalLobby } from "./callShutdown";
import { requireCurrentAuthority } from "./calls";
import { readProfileConsentAuthority } from "./consentGrants";
import { currentRecordingNoticeVersion } from "./recordingDecisions";

type Call = Doc<"callSessions">;
type Chapter = Doc<"chapters">;
type Handoff = Doc<"recordingHandoffs">;
type Closure = Doc<"handoffClosureIntents">;
type Lobby = NonNullable<Call["adultLobby"]>;
type Prepared = Doc<"chapterMedia">;
type Provision = Doc<"chapterProvisionIntents">;
type Role = "remote" | "nearby";

export type ChapterMediaArgs = {
  callId: Id<"callSessions">;
  handoffId: Id<"recordingHandoffs">;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
};

/**
 * The persisted preparation result. It deliberately exposes no token, participant grant, egress
 * configuration or playback authority: those are later, separately gated transitions.
 */
export type ChapterMediaView = {
  environment: "development" | "test";
  callId: Id<"callSessions">;
  chapterId: Id<"chapters">;
  chapterRoomName: string;
  remoteParticipantId: string;
  childParticipantId: string;
  supervisorParticipantId: string;
  callVersion: number;
  authorityRevision: number;
  consentGrantVersion: number;
  preparedAt: number;
  status: "PREPARED";
  version: 1;
};

const opaque = /^[A-Za-z0-9_-]{1,256}$/;
/** `requireCurrentAuthority` speaks the canonical call vocabulary; map it to this boundary. */
const callDenials: Record<string, string> = {
  call_access_denied: "chapter_media_access_denied",
  call_authority_changed: "chapter_media_authority_changed",
  call_consent_unavailable: "chapter_media_consent_unavailable",
  call_device_unavailable: "chapter_media_device_unavailable",
  call_entitlement_unavailable: "chapter_media_entitlement_unavailable",
};

function deny(code: string): never {
  throw new ConvexError({ code });
}

function mapCallDenial(error: unknown): never {
  if (error instanceof ConvexError) {
    const data: unknown = error.data;
    if (typeof data === "object" && data !== null && "code" in data) {
      const code = (data as { code?: unknown }).code;
      if (typeof code === "string" && callDenials[code]) deny(callDenials[code]);
    }
  }
  throw error;
}

function sandboxEnvironment(): "development" | "test" {
  const environment = process.env.APP_ENV;
  if (environment !== "development" && environment !== "test") deny("chapter_media_unavailable");
  return environment;
}

function requireArgs(args: ChapterMediaArgs) {
  if (
    !Number.isSafeInteger(args.expectedCallVersion) ||
    args.expectedCallVersion < 1 ||
    !Number.isSafeInteger(args.expectedAuthorityRevision) ||
    args.expectedAuthorityRevision < 1
  ) {
    deny("chapter_media_version_invalid");
  }
}

async function digest(parts: readonly string[]): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(parts));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function generationAttempt(intent: Provision, generation: string): number | null {
  const prefix = `${intent._id}-`;
  if (!opaque.test(generation) || !generation.startsWith(prefix)) return null;
  const attempt = Number(generation.slice(prefix.length));
  return Number.isSafeInteger(attempt) && attempt > 0 && generation === `${prefix}${attempt}`
    ? attempt
    : null;
}

async function roomNameFor(
  environment: Prepared["environment"],
  seed: readonly string[],
  generation: string | undefined,
) {
  const parts = generation === undefined ? [...seed, "room"] : [...seed, "room", generation];
  return `st-chapter-${environment}-${(await digest(parts)).slice(0, 40)}`;
}

function toConsentGrant(row: Doc<"consentGrants">): ConsentGrant | null {
  const { _id, _creationTime, profileId, slotId, environment, ...record } = row;
  const parsed = consentGrantSchema.safeParse({
    ...record,
    grantId: _id,
    childProfileId: profileId ?? slotId,
  });
  return parsed.success ? parsed.data : null;
}

function acceptanceFor(
  row: Doc<"recordingAcceptances">,
  role: Role,
  call: Call,
  handoff: Handoff,
  lobby: Lobby,
): RecordingAcceptance | null {
  const expectedAdultId = role === "remote" ? call.callerAdultId : call.recipientAdultId;
  const expectedDeviceId = role === "remote" ? call.callerDeviceId : call.recipientDeviceId;
  const { acceptedAt } = row;
  if (
    expectedDeviceId === undefined ||
    row.status !== "ACCEPTED" ||
    row.version !== 1 ||
    row.role !== role ||
    row.adultId !== expectedAdultId ||
    row.deviceId !== expectedDeviceId ||
    row.familyId !== call.familyId ||
    row.profileId !== call.profileId ||
    row.chapterId !== call.chapterId ||
    row.callId !== call._id ||
    row.noticeVersion !== handoff.noticeVersion ||
    row.authorityRevision !== handoff.authorityRevision ||
    row.lobbyOpenedFromVersion !== lobby.openedFromVersion ||
    typeof acceptedAt !== "number" ||
    !Number.isSafeInteger(acceptedAt) ||
    acceptedAt < lobby.openedAt ||
    acceptedAt > handoff.committedAt
  ) {
    return null;
  }
  const parsed = recordingAcceptanceSchema.safeParse({
    familyId: row.familyId,
    childProfileId: row.profileId,
    chapterId: row.chapterId,
    callId: row.callId,
    noticeVersion: row.noticeVersion,
    authorityRevision: row.authorityRevision,
    schemaVersion: 1,
    adultId: row.adultId,
    acceptedAt,
    status: "ACCEPTED",
    version: 1,
  });
  return parsed.success ? parsed.data : null;
}

function view(row: Prepared): ChapterMediaView {
  return {
    environment: row.environment,
    callId: row.callId,
    chapterId: row.chapterId,
    chapterRoomName: row.chapterRoomName,
    remoteParticipantId: row.remoteParticipantId,
    childParticipantId: row.childParticipantId,
    supervisorParticipantId: row.supervisorIdentity,
    callVersion: row.callVersion,
    authorityRevision: row.authorityRevision,
    consentGrantVersion: row.consentGrantVersion,
    preparedAt: row.preparedAt,
    status: row.status,
    version: row.version,
  };
}

function samePreparedBinding(
  row: Prepared,
  context: {
    environment: "development" | "test";
    call: Call;
    chapter: Chapter;
    handoff: Handoff;
    closure: Closure;
    lobby: Lobby;
    supervisorDepartedAt: number;
    remoteParticipantId: string;
    childParticipantId: string;
    chapterRoomName: string;
    roomGeneration: string | undefined;
  },
): boolean {
  const { environment, call, chapter, handoff, closure, lobby } = context;
  return (
    row.schemaVersion === 1 &&
    row.environment === environment &&
    row.familyId === call.familyId &&
    row.profileId === call.profileId &&
    row.callId === call._id &&
    row.chapterId === chapter._id &&
    row.handoffId === handoff._id &&
    row.closureIntentId === closure._id &&
    row.consentGrantId === handoff.consentGrantId &&
    row.consentGrantVersion === handoff.consentGrantVersion &&
    row.callVersion === call.version &&
    row.authorityRevision === handoff.authorityRevision &&
    row.lobbyRoomName === lobby.roomName &&
    row.lobbyRoomSid === lobby.roomSid &&
    row.supervisorIdentity === lobby.nearby.identity &&
    row.supervisorDepartedAt === context.supervisorDepartedAt &&
    row.remoteParticipantId === context.remoteParticipantId &&
    row.childParticipantId === context.childParticipantId &&
    row.chapterRoomName === context.chapterRoomName &&
    row.roomGeneration === context.roomGeneration &&
    row.status === "PREPARED" &&
    row.version === 1 &&
    Number.isSafeInteger(row.preparedAt)
  );
}

/**
 * Internal, idempotent preparation for a chapter attempt after the exact adult lobby has been
 * removed.
 *
 * The server derives every identity and the chapter room name from persisted state. A caller can
 * only name the call, handoff and the versions it believes are current; it can never supply an
 * adult, child, device, participant identity, room name or token. This transaction writes the
 * binding and a content-free audit event only. It does not issue a token, join a room, activate a
 * chapter, start recording, or alter the call, chapter or handoff receipt.
 *
 * Every invocation re-evaluates current authority from the database: consent (both required
 * scopes), both per-session acceptances, device and family membership, entitlement, recording
 * notice, consent expiry, deletion precedence, and the committed handoff's lobby verification.
 * `evaluateChildMediaAuthority` then independently requires the committed handoff, the
 * authoritative supervisor departure, and a distinct server-allocated child participant identity.
 *
 * One row per chapter binds the current room generation. A matching retry returns the stored
 * result without writing again. A new prepare lease can replace that row only with durable
 * retirement evidence for the previous generation and current handoff authority.
 */
export async function prepareChapterMedia(
  ctx: MutationCtx,
  args: ChapterMediaArgs,
): Promise<ChapterMediaView> {
  requireArgs(args);
  const environment = sandboxEnvironment();
  const timestamp = Date.now();

  const call = await ctx.db.get(args.callId);
  if (!call || call.environment !== environment) deny("chapter_media_unavailable");
  if (!call.open || call.status !== "HANDOFF_CONFIRMED") deny("chapter_media_closed");

  if (call.version !== args.expectedCallVersion) deny("chapter_media_version_conflict");
  if (call.authorityRevision !== args.expectedAuthorityRevision) {
    deny("chapter_media_authority_changed");
  }

  const chapter = await ctx.db.get(call.chapterId);
  if (
    !chapter ||
    chapter.familyId !== call.familyId ||
    chapter.profileId !== call.profileId ||
    chapter.status !== "DRAFT"
  ) {
    deny(chapter?.status === "DRAFT" ? "chapter_media_chapter_invalid" : "chapter_media_closed");
  }

  const lobby = call.adultLobby;
  if (!lobby || !hasCanonicalLobby(call, lobby)) deny("chapter_media_handoff_invalid");
  const verification = adultLobbyVerification(call, args.expectedAuthorityRevision - 1);
  if (
    !verification ||
    verification.version !== call.version - 1 ||
    verification.verifiedAt > timestamp ||
    lobby.nearby.identity !== `nearby-${call.recipientAdultId}-${call.recipientDeviceId}`
  ) {
    deny("chapter_media_handoff_invalid");
  }

  const handoffs = await ctx.db
    .query("recordingHandoffs")
    .withIndex("by_call", (q) => q.eq("callId", call._id))
    .take(2);
  if (
    handoffs.length !== 1 ||
    handoffs[0]._id !== args.handoffId ||
    handoffs[0].status !== "COMMITTED" ||
    handoffs[0].version !== 1
  ) {
    deny("chapter_media_handoff_invalid");
  }
  const handoff = handoffs[0];
  if (
    handoff.callId !== call._id ||
    handoff.chapterId !== call.chapterId ||
    handoff.familyId !== call.familyId ||
    handoff.profileId !== call.profileId ||
    handoff.remoteAdultId !== call.callerAdultId ||
    handoff.nearbyAdultId !== call.recipientAdultId ||
    handoff.supervisorDeviceId !== call.recipientDeviceId ||
    handoff.consentGrantId !== call.consentGrantId ||
    handoff.consentGrantVersion !== call.consentGrantVersion ||
    handoff.lobbyVerificationVersion !== verification.version ||
    verification.verifiedAt > handoff.committedAt ||
    handoff.committedAt > timestamp ||
    handoff.authorityRevision + 1 !== call.authorityRevision ||
    !handoff.callerConfirmed
  ) {
    deny("chapter_media_handoff_invalid");
  }

  const closures = await ctx.db
    .query("handoffClosureIntents")
    .withIndex("by_call", (q) => q.eq("callId", call._id))
    .take(2);
  if (
    closures.length !== 1 ||
    closures[0].handoffId !== handoff._id ||
    closures[0].status !== "COMPLETED" ||
    closures[0].roomAbsentConfirmedAt === undefined
  ) {
    deny("chapter_media_closure_pending");
  }
  const closure = closures[0];
  const supervisorDepartedAt = closure.roomAbsentConfirmedAt;
  if (
    typeof supervisorDepartedAt !== "number" ||
    !Number.isSafeInteger(supervisorDepartedAt) ||
    closure.callId !== call._id ||
    closure.chapterId !== call.chapterId ||
    closure.callVersion !== call.version ||
    closure.authorityRevision !== call.authorityRevision ||
    closure.originatingRevision !== handoff.authorityRevision ||
    closure.roomName !== lobby.roomName ||
    closure.roomSid !== lobby.roomSid ||
    closure.supervisorIdentity !== lobby.nearby.identity ||
    closure.createdAt !== handoff.committedAt ||
    supervisorDepartedAt < handoff.committedAt ||
    supervisorDepartedAt > timestamp
  ) {
    deny("chapter_media_closure_unconfirmed");
  }

  try {
    await requireCurrentAuthority(
      ctx,
      call,
      timestamp,
      undefined,
      "chapter_media_deletion_pending",
    );
  } catch (error) {
    mapCallDenial(error);
  }

  const consent = await readProfileConsentAuthority(
    ctx,
    { familyId: call.familyId, profileId: call.profileId },
    ["child_session", "chapter_capture"],
    timestamp,
  );
  if (!consent.allowed) deny("chapter_media_consent_unavailable");
  if (
    consent.grantId !== call.consentGrantId ||
    consent.grantVersion !== call.consentGrantVersion ||
    consent.grantId !== handoff.consentGrantId ||
    consent.grantVersion !== handoff.consentGrantVersion
  ) {
    deny("chapter_media_authority_changed");
  }

  const grantRow = await ctx.db.get(handoff.consentGrantId);
  if (
    !grantRow ||
    grantRow.status !== "VERIFIED" ||
    grantRow.familyId !== call.familyId ||
    grantRow.profileId !== call.profileId ||
    grantRow.version !== handoff.consentGrantVersion
  ) {
    deny("chapter_media_consent_unavailable");
  }
  const grant = toConsentGrant(grantRow);
  if (!grant || grant.status !== "VERIFIED") deny("chapter_media_consent_unavailable");

  // `readProfileConsentAuthority` already proved the stored grant matches the current sandbox
  // policy. Reconstruct that same policy for the pure authority evaluator.
  const consentPolicy = {
    ...grant.configuration,
    environment: "development" as const,
    allowedScopes: [...consentScopeSchema.options],
  };

  if (handoff.noticeVersion !== currentRecordingNoticeVersion()) {
    deny("chapter_media_notice_stale");
  }

  const acceptances = await ctx.db
    .query("recordingAcceptances")
    .withIndex("by_call", (q) => q.eq("callId", call._id))
    .take(3);
  if (acceptances.length !== 2) deny("chapter_media_acceptance_required");
  const remoteRow = acceptances.find((row) => row.adultId === call.callerAdultId);
  const nearbyRow = acceptances.find((row) => row.adultId === call.recipientAdultId);
  if (!remoteRow || !nearbyRow || remoteRow._id === nearbyRow._id) {
    deny("chapter_media_acceptance_required");
  }
  const remoteAcceptance = acceptanceFor(remoteRow, "remote", call, handoff, lobby);
  const nearbyAcceptance = acceptanceFor(nearbyRow, "nearby", call, handoff, lobby);
  if (!remoteAcceptance || !nearbyAcceptance) deny("chapter_media_acceptance_required");

  const provisions = await ctx.db
    .query("chapterProvisionIntents")
    .withIndex("by_chapter", (q) => q.eq("chapterId", chapter._id))
    .take(2);
  if (provisions.length > 1) deny("chapter_media_conflict");
  const provision = provisions[0];
  const roomGeneration = provision?.roomGeneration;
  if (
    provision &&
    (provision.environment !== environment ||
      provision.callId !== call._id ||
      provision.chapterId !== chapter._id ||
      provision.handoffId !== handoff._id ||
      provision.closureIntentId !== closure._id ||
      provision.callVersion !== call.version ||
      provision.authorityRevision !== call.authorityRevision ||
      provision.handoffRevision !== handoff.authorityRevision ||
      provision.consentGrantVersion !== handoff.consentGrantVersion ||
      provision.supervisorIdentity !== lobby.nearby.identity)
  ) {
    deny("chapter_media_binding_stale");
  }
  const currentGenerationAttempt =
    provision && roomGeneration !== undefined ? generationAttempt(provision, roomGeneration) : null;
  if (
    provision &&
    roomGeneration !== undefined &&
    (currentGenerationAttempt === null ||
      currentGenerationAttempt > provision.attempt ||
      (provision.operation === "prepare" && currentGenerationAttempt !== provision.attempt))
  ) {
    deny("chapter_media_binding_stale");
  }

  // Distinct sequential transport identities: neither the adult lobby identities nor the
  // supervisor identity are reusable in the chapter room. The values are deterministic so a
  // retry produces the same persisted binding, and are opaque hashes of server state only.
  const seed = [
    "storytime-chapter-media-v1",
    call._id,
    call.chapterId,
    handoff._id,
    closure._id,
    String(handoff.authorityRevision),
    String(supervisorDepartedAt),
  ] as const;
  const [remoteDigest, childDigest, chapterRoomName] = await Promise.all([
    digest([...seed, "remote"]),
    digest([...seed, "child"]),
    roomNameFor(environment, seed, roomGeneration),
  ]);
  const remoteParticipantId = `chapter-remote-${remoteDigest.slice(0, 40)}`;
  const childParticipantId = `chapter-child-${childDigest.slice(0, 40)}`;
  if (
    !opaque.test(remoteParticipantId) ||
    !opaque.test(childParticipantId) ||
    !opaque.test(chapterRoomName) ||
    remoteParticipantId === childParticipantId ||
    remoteParticipantId === lobby.nearby.identity ||
    childParticipantId === lobby.nearby.identity ||
    chapterRoomName === lobby.roomName
  ) {
    deny("chapter_media_unavailable");
  }

  const binding = {
    familyId: call.familyId,
    childProfileId: call.profileId,
    chapterId: call.chapterId,
    callId: call._id,
    noticeVersion: handoff.noticeVersion,
    authorityRevision: handoff.authorityRevision,
  };
  const decision = evaluateChildMediaAuthority({
    chapter: {
      ...binding,
      remoteAdultId: call.callerAdultId,
      nearbyAdultId: call.recipientAdultId,
      state: "HANDOFF_CONFIRMED" as const,
      accessCurrent: true,
      deletionRequested: false,
    },
    now: timestamp,
    consentPolicy,
    consentGrant: grant,
    acceptances: [remoteAcceptance, nearbyAcceptance],
    handoff: {
      ...binding,
      grantId: handoff.consentGrantId,
      grantVersion: handoff.consentGrantVersion,
      nearbyAdultId: handoff.nearbyAdultId,
      remoteAdultId: handoff.remoteAdultId,
      committedAt: handoff.committedAt,
      supervisorParticipantId: lobby.nearby.identity,
    },
    transport: {
      binding,
      supervisorParticipantId: lobby.nearby.identity,
      // Provider-confirmed removal of the exact lobby room is the authoritative departure
      // evidence for the supervisor identity bound to that room.
      supervisorDepartedAt,
      childParticipantId,
    },
  });
  if (!decision.allowed) {
    const denialCodes: Record<string, string> = {
      invalid_input: "chapter_media_unavailable",
      chapter_closed: "chapter_media_closed",
      consent_required: "chapter_media_consent_unavailable",
      acceptance_required: "chapter_media_acceptance_required",
      handoff_required: "chapter_media_handoff_invalid",
      supervisor_departure_required: "chapter_media_closure_unconfirmed",
      child_join_required: "chapter_media_child_join_required",
    };
    deny(denialCodes[decision.reason] ?? "chapter_media_unavailable");
  }
  if (
    decision.grantId !== call.consentGrantId ||
    decision.grantVersion !== call.consentGrantVersion ||
    decision.childParticipantId !== childParticipantId
  ) {
    deny("chapter_media_authority_changed");
  }

  const existingRows = await ctx.db
    .query("chapterMedia")
    .withIndex("by_chapter", (q) => q.eq("chapterId", call.chapterId))
    .take(2);
  if (existingRows.length > 1) deny("chapter_media_conflict");
  const existing = existingRows[0];
  const expected = {
    environment,
    call,
    chapter,
    handoff,
    closure,
    lobby,
    supervisorDepartedAt,
    remoteParticipantId,
    childParticipantId,
    chapterRoomName,
    roomGeneration,
  };
  if (existing && samePreparedBinding(existing, expected)) return view(existing);

  const canWriteGeneration =
    provision &&
    roomGeneration !== undefined &&
    provision.status === "RUNNING" &&
    provision.operation === "prepare" &&
    (provision.leaseExpiresAt ?? 0) > timestamp &&
    provision.prepareAdmission === undefined &&
    provision.roomSid === undefined &&
    provision.fenceReason === undefined;
  if (roomGeneration !== undefined && !canWriteGeneration) deny("chapter_media_binding_stale");

  if (existing) {
    const previous = existing.roomGeneration;
    const previousAttempt =
      provision && previous !== undefined ? generationAttempt(provision, previous) : null;
    const retired = provision?.retiredRoomGenerations?.some(
      (entry) =>
        entry.roomGeneration === (previous ?? "legacy") &&
        (entry.reason === "FENCED" || entry.reason === "DISCARDED"),
    );
    if (
      !canWriteGeneration ||
      !retired ||
      previous === roomGeneration ||
      (previous !== undefined &&
        (previousAttempt === null ||
          currentGenerationAttempt === null ||
          previousAttempt >= currentGenerationAttempt)) ||
      !samePreparedBinding(existing, {
        ...expected,
        chapterRoomName: await roomNameFor(environment, seed, previous),
        roomGeneration: previous,
      })
    ) {
      deny("chapter_media_binding_stale");
    }
  }
  if (
    roomGeneration !== undefined &&
    (await ctx.db
      .query("chapterRecordings")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .first())
  ) {
    deny("chapter_media_binding_stale");
  }

  const preparedAt = timestamp;
  let id: Id<"chapterMedia">;
  if (existing) {
    id = existing._id;
    await ctx.db.patch(id, { chapterRoomName, roomGeneration, preparedAt });
  } else {
    id = await ctx.db.insert("chapterMedia", {
      schemaVersion: 1,
      environment,
      familyId: call.familyId,
      profileId: call.profileId,
      callId: call._id,
      chapterId: call.chapterId,
      handoffId: handoff._id,
      closureIntentId: closure._id,
      consentGrantId: handoff.consentGrantId,
      consentGrantVersion: handoff.consentGrantVersion,
      callVersion: call.version,
      authorityRevision: handoff.authorityRevision,
      lobbyRoomName: lobby.roomName,
      lobbyRoomSid: lobby.roomSid,
      supervisorIdentity: lobby.nearby.identity,
      supervisorDepartedAt,
      remoteParticipantId,
      childParticipantId,
      chapterRoomName,
      ...(roomGeneration === undefined ? {} : { roomGeneration }),
      status: "PREPARED",
      version: 1,
      preparedAt,
    });
  }
  await ctx.db.insert("auditLogs", {
    action: "chapter.media.prepared",
    targetType: "chapter_media",
    targetId: id,
    metadata: {
      callVersion: call.version,
      authorityRevision: handoff.authorityRevision,
      consentGrantVersion: handoff.consentGrantVersion,
    },
    createdAt: timestamp,
  });

  return {
    environment,
    callId: call._id,
    chapterId: call.chapterId,
    chapterRoomName,
    remoteParticipantId,
    childParticipantId,
    supervisorParticipantId: lobby.nearby.identity,
    callVersion: call.version,
    authorityRevision: handoff.authorityRevision,
    consentGrantVersion: handoff.consentGrantVersion,
    preparedAt,
    status: "PREPARED",
    version: 1,
  };
}
