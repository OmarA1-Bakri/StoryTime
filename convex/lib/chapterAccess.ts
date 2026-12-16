import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { adultBetaActorAllowed, adultBetaParticipantsAllowed } from "./adultBeta";
import { hasCanonicalLobby } from "./callShutdown";
import { prepareChapterMedia, type ChapterMediaView } from "./chapterMedia";
import { hasCurrentChapterAuthority, resolveRecordedChapterRoom } from "./chapterPresence";
import type { RecordedChapterRoom } from "./chapterPresence";
import type { VerifiedChapterRoomBinding } from "./chapterProvision";
import { readRecordingConnections } from "./chapterRecording";
import {
  knownRecordingEgressIds,
  reconnectStateMatches,
  recordingBindingMatchesRoom,
  type ChapterReconnectRole,
} from "./chapterRejoin";
import { requireChapterActingDevice } from "./childMode";

/**
 * Authenticated chapter launch authorization.
 *
 * The only client-supplied values are the call and the versions the caller believes are current.
 * The adult, trusted device, chapter participant role, participant identity, room, SID and
 * revision are all derived from persisted, server-authoritative evidence. The caller must be the
 * original caller device or the already-claimed nearby device; an active device on the same adult
 * account is not enough.
 *
 * Authorization is read-only. It reuses `prepareChapterMedia` for current authority (both adults,
 * current consent scopes, both acceptances, devices, entitlement, deletion precedence, recording
 * notice, closure and handoff), additionally requires exactly one already-persisted `PREPARED`
 * media binding and exactly one COMPLETED verified provision, and never repairs or creates
 * evidence. No token, grant, capture or chapter transition is produced here.
 */

type Call = Doc<"callSessions">;
type Chapter = Doc<"chapters">;
type Media = Doc<"chapterMedia">;
type Handoff = Doc<"recordingHandoffs">;
type Closure = Doc<"handoffClosureIntents">;
type Provision = Doc<"chapterProvisionIntents">;
type Device = Doc<"trustedDevices">;
type Recording = Doc<"chapterRecordings">;
type Lobby = NonNullable<Call["adultLobby"]>;

export type ChapterAccessRole = "remote" | "child";

/**
 * `waiting` is the original pre-entry HANDOFF_CONFIRMED check. `recorded` keeps the same exact
 * binding readable while an already recording call is ACTIVE. `rejoin` is the fixed recovery window
 * after one bound role loses its signed connection; it additionally requires that returning role to
 * be absent and derives the expected peer and persisted egress ownership for the read-only route.
 */
export type ChapterAccessMode = "waiting" | "recorded" | "rejoin";

export type ChapterRejoinEvidence = {
  deadlineAt: number;
  role: ChapterAccessRole;
  lostParticipantSid: string;
  peerSid: string | null;
  egressIds: string[];
};

export type ChapterAccessDenialCode =
  | "chapter_access_unavailable"
  | "chapter_access_version_invalid"
  | "chapter_access_denied"
  | "chapter_access_version_conflict"
  | "chapter_access_authority_changed"
  | "chapter_access_provision_pending"
  | "chapter_access_verification_conflict";

export type ChapterAccessArgs = {
  callId: Id<"callSessions">;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
};

export type ChapterAccessConfirmationArgs = ChapterAccessArgs & {
  verifiedRoomName: string;
  verifiedRoomSid: string;
};

/** Full server-derived binding returned by each fresh check. */
export type ChapterAccessCheck = {
  environment: Call["environment"];
  callId: Id<"callSessions">;
  chapterId: Id<"chapters">;
  chapterRoomName: string;
  roomSid: string;
  remoteParticipantId: string;
  childParticipantId: string;
  supervisorParticipantId: string;
  /** Committed handoff revision persisted on the provider binding, never the call revision. */
  handoffRevision: number;
  /** Current call command version and authority revision. */
  callVersion: number;
  callAuthorityRevision: number;
  role: ChapterAccessRole;
  identity: string;
  mode: ChapterAccessMode;
  /** Present only for `rejoin`; every value is derived from persisted current evidence. */
  rejoin: ChapterRejoinEvidence | null;
};

/** The exact minimal success value returned to the web server. */
export type ChapterAccess = {
  callId: string;
  version: number;
  authorityRevision: number;
  role: ChapterAccessRole;
  roomName: string;
  roomSid: string;
  identity: string;
};

const opaqueId = /^[A-Za-z0-9_-]{1,256}$/;
const chapterRoomNamePattern = /^st-chapter-(?:development|test)-[0-9a-f]{40}$/;
const remoteParticipantIdPattern = /^chapter-remote-[0-9a-f]{40}$/;
const childParticipantIdPattern = /^chapter-child-[0-9a-f]{40}$/;
const supervisorParticipantIdPattern = /^nearby-[A-Za-z0-9_-]{1,400}$/;
const participantSidPattern = /^PA_[A-Za-z0-9_-]{1,120}$/;
const liveRecordingPhases = new Set<Recording["phase"]>([
  "starting",
  "recording",
  "degraded",
  "recovering",
]);

export function chapterAccessDenied(code: ChapterAccessDenialCode): never {
  throw new ConvexError({ code });
}

function errorCode(error: unknown): string | null {
  if (!(error instanceof ConvexError)) return null;
  const data: unknown = error.data;
  if (typeof data !== "object" || data === null || !("code" in data)) return null;
  const code = (data as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

function sandboxEnvironment(): Call["environment"] {
  const environment = process.env.APP_ENV;
  if (environment !== "development" && environment !== "test") {
    chapterAccessDenied("chapter_access_unavailable");
  }
  return environment;
}

function requireArgs(args: ChapterAccessArgs) {
  if (
    !Number.isSafeInteger(args.expectedCallVersion) ||
    args.expectedCallVersion < 1 ||
    !Number.isSafeInteger(args.expectedAuthorityRevision) ||
    args.expectedAuthorityRevision < 1
  ) {
    chapterAccessDenied("chapter_access_version_invalid");
  }
}

/**
 * Resolves the authenticated adult and its trusted device from the verified session. Participant
 * selection is never accepted from arguments. Authentication and device problems collapse to one
 * chapter denial so this boundary does not disclose account or device state.
 */
async function requireActingDevice(
  ctx: MutationCtx,
  environment: Call["environment"],
  callId: Id<"callSessions">,
) {
  try {
    const actor = await requireChapterActingDevice(ctx, environment, callId);
    if (!(await adultBetaActorAllowed(ctx, actor.adult._id))) {
      chapterAccessDenied("chapter_access_denied");
    }
    return actor;
  } catch (error) {
    const code = errorCode(error);
    if (
      code === "authentication_required" ||
      code === "adult_not_registered" ||
      code === "call_device_unavailable"
    ) {
      chapterAccessDenied("chapter_access_denied");
    }
    throw error;
  }
}

/**
 * The two chapter media identities are sequential and distinct from the adult-lobby identities.
 * The original caller holds the remote identity; the already-claimed nearby device (the device
 * with the child) holds the child identity. No identity is accepted from the caller.
 */
function accessRole(call: Call, device: Device): ChapterAccessRole | null {
  if (call.callerAdultId === call.recipientAdultId) return null;
  if (call.recipientDeviceId === undefined || call.callerDeviceId === call.recipientDeviceId) {
    return null;
  }
  if (device.adultUserId === call.callerAdultId && device._id === call.callerDeviceId) {
    return "remote";
  }
  if (device.adultUserId === call.recipientAdultId && device._id === call.recipientDeviceId) {
    return "child";
  }
  return null;
}

function mediaMatches(
  media: Media,
  call: Call,
  chapter: Chapter,
  lobby: Lobby,
  timestamp: number,
): boolean {
  return (
    media.schemaVersion === 1 &&
    media.status === "PREPARED" &&
    media.version === 1 &&
    media.environment === call.environment &&
    media.familyId === call.familyId &&
    media.profileId === call.profileId &&
    media.callId === call._id &&
    media.chapterId === chapter._id &&
    media.callVersion === call.version &&
    media.authorityRevision + 1 === call.authorityRevision &&
    media.consentGrantId === call.consentGrantId &&
    media.consentGrantVersion === call.consentGrantVersion &&
    media.lobbyRoomName === lobby.roomName &&
    media.lobbyRoomSid === lobby.roomSid &&
    media.supervisorIdentity === lobby.nearby.identity &&
    remoteParticipantIdPattern.test(media.remoteParticipantId) &&
    childParticipantIdPattern.test(media.childParticipantId) &&
    supervisorParticipantIdPattern.test(media.supervisorIdentity) &&
    media.chapterRoomName !== lobby.roomName &&
    media.remoteParticipantId !== media.childParticipantId &&
    media.remoteParticipantId !== media.supervisorIdentity &&
    media.childParticipantId !== media.supervisorIdentity &&
    chapterRoomNamePattern.test(media.chapterRoomName) &&
    media.chapterRoomName.startsWith(`st-chapter-${call.environment}-`) &&
    Number.isSafeInteger(media.supervisorDepartedAt) &&
    Number.isSafeInteger(media.preparedAt) &&
    media.preparedAt >= media.supervisorDepartedAt &&
    media.preparedAt <= timestamp
  );
}

function handoffMatches(
  handoff: Handoff,
  call: Call,
  media: Media,
  lobby: Lobby,
  timestamp: number,
): boolean {
  return (
    handoff.schemaVersion === 1 &&
    handoff.status === "COMMITTED" &&
    handoff.version === 1 &&
    handoff.callId === call._id &&
    handoff.chapterId === call.chapterId &&
    handoff.familyId === call.familyId &&
    handoff.profileId === call.profileId &&
    handoff.remoteAdultId === call.callerAdultId &&
    handoff.nearbyAdultId === call.recipientAdultId &&
    handoff.supervisorDeviceId === call.recipientDeviceId &&
    handoff.consentGrantId === call.consentGrantId &&
    handoff.consentGrantVersion === call.consentGrantVersion &&
    handoff.authorityRevision === media.authorityRevision &&
    handoff.lobbyVerificationVersion === call.version - 1 &&
    handoff.callerConfirmed === true &&
    Number.isSafeInteger(handoff.committedAt) &&
    handoff.committedAt <= timestamp &&
    handoff.committedAt <= media.supervisorDepartedAt &&
    lobby.nearby.identity === media.supervisorIdentity
  );
}

function closureMatches(
  closure: Closure,
  call: Call,
  media: Media,
  handoff: Handoff,
  lobby: Lobby,
  timestamp: number,
): boolean {
  const departedAt = closure.roomAbsentConfirmedAt;
  return (
    closure.status === "COMPLETED" &&
    typeof departedAt === "number" &&
    Number.isSafeInteger(departedAt) &&
    departedAt >= handoff.committedAt &&
    departedAt <= timestamp &&
    closure.callId === call._id &&
    closure.chapterId === call.chapterId &&
    closure.handoffId === handoff._id &&
    closure.callVersion === call.version &&
    closure.authorityRevision === call.authorityRevision &&
    closure.originatingRevision === handoff.authorityRevision &&
    closure.roomName === lobby.roomName &&
    closure.roomSid === lobby.roomSid &&
    closure.supervisorIdentity === media.supervisorIdentity &&
    closure.createdAt === handoff.committedAt &&
    media.supervisorDepartedAt === departedAt
  );
}

function provisionMatches(
  provision: Provision,
  call: Call,
  chapter: Chapter,
  media: Media,
  handoff: Handoff,
  closure: Closure,
  timestamp: number,
): boolean {
  const departedAt = closure.roomAbsentConfirmedAt;
  if (typeof departedAt !== "number" || !Number.isSafeInteger(departedAt)) return false;
  return (
    provision.status === "COMPLETED" &&
    provision.operation === "verify" &&
    provision.environment === call.environment &&
    provision.closureIntentId === closure._id &&
    provision.callId === call._id &&
    provision.chapterId === chapter._id &&
    provision.handoffId === handoff._id &&
    provision.callVersion === call.version &&
    provision.authorityRevision === call.authorityRevision &&
    provision.handoffRevision === handoff.authorityRevision &&
    provision.handoffRevision === media.authorityRevision &&
    provision.consentGrantVersion === media.consentGrantVersion &&
    provision.supervisorIdentity === media.supervisorIdentity &&
    provision.supervisorParticipantId === media.supervisorIdentity &&
    provision.chapterRoomName === media.chapterRoomName &&
    provision.remoteParticipantId === media.remoteParticipantId &&
    provision.childParticipantId === media.childParticipantId &&
    typeof provision.roomSid === "string" &&
    opaqueId.test(provision.roomSid) &&
    provision.fenceReason === undefined &&
    provision.reconciledAt === undefined &&
    typeof provision.completedAt === "number" &&
    Number.isSafeInteger(provision.completedAt) &&
    provision.completedAt >= departedAt &&
    provision.completedAt <= timestamp
  );
}

function viewMatches(view: ChapterMediaView, media: Media, call: Call): boolean {
  return (
    view.status === "PREPARED" &&
    view.version === 1 &&
    view.environment === media.environment &&
    view.callId === media.callId &&
    view.chapterId === media.chapterId &&
    view.chapterRoomName === media.chapterRoomName &&
    view.remoteParticipantId === media.remoteParticipantId &&
    view.childParticipantId === media.childParticipantId &&
    view.supervisorParticipantId === media.supervisorIdentity &&
    view.callVersion === call.version &&
    view.authorityRevision === media.authorityRevision &&
    view.consentGrantVersion === media.consentGrantVersion &&
    view.preparedAt === media.preparedAt
  );
}

/**
 * One fresh check. Every dependency is re-read in this transaction, and `prepareChapterMedia`
 * re-evaluates current authority. A missing or stale media/provision/closure/handoff binding is a
 * denial, never an invitation to create or repair it.
 */
export async function probeWaitingChapterAccess(
  ctx: MutationCtx,
  args: ChapterAccessArgs,
): Promise<ChapterAccessCheck> {
  requireArgs(args);
  const environment = sandboxEnvironment();
  const timestamp = Date.now();

  const { device } = await requireActingDevice(ctx, environment, args.callId);
  const call = await ctx.db.get(args.callId);
  if (
    !call ||
    call.schemaVersion !== 1 ||
    call.environment !== environment ||
    !call.open ||
    call.status !== "HANDOFF_CONFIRMED" ||
    !adultBetaParticipantsAllowed(call, timestamp)
  ) {
    chapterAccessDenied("chapter_access_denied");
  }
  const role = accessRole(call, device);
  if (!role) chapterAccessDenied("chapter_access_denied");
  if (call.version !== args.expectedCallVersion) {
    chapterAccessDenied("chapter_access_version_conflict");
  }
  if (call.authorityRevision !== args.expectedAuthorityRevision) {
    chapterAccessDenied("chapter_access_authority_changed");
  }

  const chapter = await ctx.db.get(call.chapterId);
  if (
    !chapter ||
    chapter.schemaVersion !== 1 ||
    chapter.familyId !== call.familyId ||
    chapter.profileId !== call.profileId ||
    chapter.status !== "DRAFT"
  ) {
    chapterAccessDenied("chapter_access_denied");
  }

  const lobby = call.adultLobby;
  if (!lobby || !hasCanonicalLobby(call, lobby)) {
    chapterAccessDenied("chapter_access_denied");
  }

  const mediaRows = await ctx.db
    .query("chapterMedia")
    .withIndex("by_chapter", (q) => q.eq("chapterId", call.chapterId))
    .take(2);
  if (mediaRows.length !== 1) chapterAccessDenied("chapter_access_denied");
  const media = mediaRows[0];
  if (!mediaMatches(media, call, chapter, lobby, timestamp)) {
    chapterAccessDenied("chapter_access_denied");
  }

  const handoffs = await ctx.db
    .query("recordingHandoffs")
    .withIndex("by_call", (q) => q.eq("callId", call._id))
    .take(2);
  if (handoffs.length !== 1) chapterAccessDenied("chapter_access_denied");
  const handoff = handoffs[0];
  if (handoff._id !== media.handoffId || !handoffMatches(handoff, call, media, lobby, timestamp)) {
    chapterAccessDenied("chapter_access_denied");
  }

  const closures = await ctx.db
    .query("handoffClosureIntents")
    .withIndex("by_call", (q) => q.eq("callId", call._id))
    .take(2);
  if (closures.length !== 1) chapterAccessDenied("chapter_access_denied");
  const closure = closures[0];
  if (!closureMatches(closure, call, media, handoff, lobby, timestamp)) {
    chapterAccessDenied("chapter_access_denied");
  }

  const provisions = await ctx.db
    .query("chapterProvisionIntents")
    .withIndex("by_chapter", (q) => q.eq("chapterId", call.chapterId))
    .take(2);
  if (provisions.length !== 1) chapterAccessDenied("chapter_access_denied");
  const provision = provisions[0];
  if (provision.handoffId !== handoff._id || provision.closureIntentId !== closure._id) {
    chapterAccessDenied("chapter_access_denied");
  }
  if (provision.status === "PENDING" || provision.status === "RUNNING") {
    chapterAccessDenied("chapter_access_provision_pending");
  }
  if (provision.status !== "COMPLETED") chapterAccessDenied("chapter_access_denied");
  if (!provisionMatches(provision, call, chapter, media, handoff, closure, timestamp)) {
    chapterAccessDenied("chapter_access_denied");
  }
  const roomSid = provision.roomSid;
  if (roomSid === undefined) chapterAccessDenied("chapter_access_denied");

  // Reuse the canonical preparation validation: current consent, both acceptances, both devices,
  // entitlement, deletion precedence, notice version, closure, handoff and the persisted binding.
  // Because exactly one matching row already exists, this is an idempotent read and writes nothing.
  const view = await prepareChapterMedia(ctx, {
    callId: call._id,
    handoffId: handoff._id,
    expectedCallVersion: call.version,
    expectedAuthorityRevision: call.authorityRevision,
  });
  if (!viewMatches(view, media, call)) chapterAccessDenied("chapter_access_denied");

  return {
    environment,
    callId: call._id,
    chapterId: chapter._id,
    chapterRoomName: media.chapterRoomName,
    roomSid,
    remoteParticipantId: media.remoteParticipantId,
    childParticipantId: media.childParticipantId,
    supervisorParticipantId: media.supervisorIdentity,
    handoffRevision: media.authorityRevision,
    callVersion: call.version,
    callAuthorityRevision: call.authorityRevision,
    role,
    identity: role === "remote" ? media.remoteParticipantId : media.childParticipantId,
    mode: "waiting",
    rejoin: null,
  };
}

/**
 * A recording row is only usable as rejoin/recorded evidence when it still names the exact
 * persisted room incarnation, the current authority revision and two distinct live participant
 * SIDs. Stopping or stopped recordings are never treated as a live recovery target.
 */
function recordingAccessMatches(recording: Recording, room: RecordedChapterRoom): boolean {
  return (
    recording.schemaVersion === 1 &&
    recording.callId === room.call._id &&
    recording.chapterId === room.chapter._id &&
    recordingBindingMatchesRoom(recording.binding, room) &&
    liveRecordingPhases.has(recording.phase) &&
    Number.isSafeInteger(recording.version) &&
    recording.version >= 1 &&
    Number.isSafeInteger(recording.startCallVersion) &&
    recording.startCallVersion >= 1 &&
    recording.startCallVersion <= room.call.version &&
    Number.isSafeInteger(recording.startAuthorityRevision) &&
    recording.startAuthorityRevision === room.call.authorityRevision &&
    participantSidPattern.test(recording.remoteParticipantSid) &&
    participantSidPattern.test(recording.childParticipantSid) &&
    recording.remoteParticipantSid !== recording.childParticipantSid
  );
}

async function readRecordingRow(
  ctx: MutationCtx,
  callId: Id<"callSessions">,
): Promise<Recording | null> {
  const rows = await ctx.db
    .query("chapterRecordings")
    .withIndex("by_call", (q) => q.eq("callId", callId))
    .take(2);
  return rows.length === 1 ? rows[0] : null;
}

async function loadRecordedAccess(
  ctx: MutationCtx,
  call: Call,
  role: ChapterAccessRole,
  mode: "recorded" | "rejoin",
  timestamp: number,
): Promise<{ check: ChapterAccessCheck; recording: Recording; room: RecordedChapterRoom } | null> {
  if (!(await hasCurrentChapterAuthority(ctx, call, timestamp))) return null;
  const room = await resolveRecordedChapterRoom(ctx, call._id);
  if (
    !room ||
    room.call.version !== call.version ||
    room.call.authorityRevision !== call.authorityRevision
  ) {
    return null;
  }
  const recording = await readRecordingRow(ctx, call._id);
  if (!recording || !recordingAccessMatches(recording, room)) return null;
  const roomSid = room.provision.roomSid;
  if (typeof roomSid !== "string" || !opaqueId.test(roomSid)) return null;
  const check: ChapterAccessCheck = {
    environment: room.environment,
    callId: room.call._id,
    chapterId: room.chapter._id,
    chapterRoomName: room.media.chapterRoomName,
    roomSid,
    remoteParticipantId: room.media.remoteParticipantId,
    childParticipantId: room.media.childParticipantId,
    supervisorParticipantId: room.media.supervisorIdentity,
    handoffRevision: room.handoff.authorityRevision,
    callVersion: room.call.version,
    callAuthorityRevision: room.call.authorityRevision,
    role,
    identity: role === "remote" ? room.media.remoteParticipantId : room.media.childParticipantId,
    mode,
    rejoin: null,
  };
  return { check, recording, room };
}

async function probeRecordedChapterAccess(
  ctx: MutationCtx,
  call: Call,
  device: Device,
  args: ChapterAccessArgs,
  timestamp: number,
): Promise<ChapterAccessCheck> {
  const role = accessRole(call, device);
  if (!role) chapterAccessDenied("chapter_access_denied");
  if (call.version !== args.expectedCallVersion) {
    chapterAccessDenied("chapter_access_version_conflict");
  }
  if (call.authorityRevision !== args.expectedAuthorityRevision) {
    chapterAccessDenied("chapter_access_authority_changed");
  }
  const loaded = await loadRecordedAccess(ctx, call, role, "recorded", timestamp);
  if (!loaded) chapterAccessDenied("chapter_access_denied");
  return loaded.check;
}

/**
 * Fresh rejoin probe. The caller is the exact bound device for the role that lost its signed
 * connection; the returning identity must still be absent, the peer SID (when present) is the
 * current signed peer connection, and the known egress IDs are persisted single-track evidence.
 * Nothing here creates, renews or publishes anything.
 */
async function probeRejoinChapterAccess(
  ctx: MutationCtx,
  call: Call,
  device: Device,
  args: ChapterAccessArgs,
  timestamp: number,
): Promise<ChapterAccessCheck> {
  const role = accessRole(call, device);
  if (!role) chapterAccessDenied("chapter_access_denied");
  if (!reconnectStateMatches(call.reconnect, role, timestamp)) {
    chapterAccessDenied("chapter_access_denied");
  }
  if (call.version !== args.expectedCallVersion) {
    chapterAccessDenied("chapter_access_version_conflict");
  }
  if (call.authorityRevision !== args.expectedAuthorityRevision) {
    chapterAccessDenied("chapter_access_authority_changed");
  }
  const reconnect = call.reconnect;
  if (!reconnect) chapterAccessDenied("chapter_access_denied");

  const loaded = await loadRecordedAccess(ctx, call, role, "rejoin", timestamp);
  if (!loaded) chapterAccessDenied("chapter_access_denied");
  const { recording, room } = loaded;

  const lostSid =
    role === "remote" ? recording.remoteParticipantSid : recording.childParticipantSid;
  if (reconnect.lostParticipantSid !== lostSid) {
    // The live recording no longer names the lost session (a replacement was already adopted) or
    // the persisted evidence disagrees. Rejoin never republishes an old or uncertain SID.
    chapterAccessDenied("chapter_access_denied");
  }

  const connections = await readRecordingConnections(ctx, room, timestamp);
  if (!connections) chapterAccessDenied("chapter_access_denied");
  // The returning identity must already be absent; otherwise this is a duplicate session, not a
  // rejoin. The peer may be present or absent, but only its current signed SID may be published.
  if (connections[role] !== null) chapterAccessDenied("chapter_access_denied");
  const peerRole: ChapterReconnectRole = role === "remote" ? "child" : "remote";
  const peerSid = connections[peerRole];
  if (peerSid !== null && !participantSidPattern.test(peerSid)) {
    chapterAccessDenied("chapter_access_denied");
  }

  const egressIds = await knownRecordingEgressIds(ctx, recording);
  if (egressIds === null) chapterAccessDenied("chapter_access_denied");

  return {
    ...loaded.check,
    rejoin: {
      deadlineAt: reconnect.deadlineAt,
      role,
      lostParticipantSid: reconnect.lostParticipantSid,
      peerSid,
      egressIds,
    },
  };
}

/** The single authenticated probe entry point for waiting, active-recorded and rejoin states. */
export async function probeChapterAccess(
  ctx: MutationCtx,
  args: ChapterAccessArgs,
): Promise<ChapterAccessCheck> {
  requireArgs(args);
  const environment = sandboxEnvironment();
  const timestamp = Date.now();
  const { device } = await requireActingDevice(ctx, environment, args.callId);
  const call = await ctx.db.get(args.callId);
  if (
    !call ||
    call.schemaVersion !== 1 ||
    call.environment !== environment ||
    !call.open ||
    !adultBetaParticipantsAllowed(call, timestamp)
  ) {
    chapterAccessDenied("chapter_access_denied");
  }
  switch (call.status) {
    case "HANDOFF_CONFIRMED":
      return probeWaitingChapterAccess(ctx, args);
    case "ACTIVE":
      return probeRecordedChapterAccess(ctx, call, device, args, timestamp);
    case "RECONNECTING":
      return probeRejoinChapterAccess(ctx, call, device, args, timestamp);
    default:
      chapterAccessDenied("chapter_access_denied");
  }
}

/**
 * Second fresh check after the exact provider room was verified. It re-derives the whole binding
 * and additionally requires the provider result to name the exact persisted room and SID.
 */
export async function confirmChapterAccess(
  ctx: MutationCtx,
  args: ChapterAccessConfirmationArgs,
): Promise<ChapterAccessCheck> {
  const check = await probeChapterAccess(ctx, args);
  if (args.verifiedRoomName !== check.chapterRoomName || args.verifiedRoomSid !== check.roomSid) {
    chapterAccessDenied("chapter_access_verification_conflict");
  }
  return check;
}

/** The provider transport binding; it carries the committed handoff revision, not the call one. */
export function chapterAccessBinding(check: ChapterAccessCheck): VerifiedChapterRoomBinding {
  return {
    environment: check.environment,
    callId: check.callId,
    chapterId: check.chapterId,
    authorityRevision: check.handoffRevision,
    chapterRoomName: check.chapterRoomName,
    remoteParticipantId: check.remoteParticipantId,
    childParticipantId: check.childParticipantId,
    supervisorParticipantId: check.supervisorParticipantId,
    roomSid: check.roomSid,
  };
}

/** Exact comparison between the two fresh checks. Any change fails the launch closed. */
export function sameChapterAccessCheck(
  left: ChapterAccessCheck,
  right: ChapterAccessCheck,
): boolean {
  if (
    left.environment !== right.environment ||
    left.callId !== right.callId ||
    left.chapterId !== right.chapterId ||
    left.chapterRoomName !== right.chapterRoomName ||
    left.roomSid !== right.roomSid ||
    left.remoteParticipantId !== right.remoteParticipantId ||
    left.childParticipantId !== right.childParticipantId ||
    left.supervisorParticipantId !== right.supervisorParticipantId ||
    left.handoffRevision !== right.handoffRevision ||
    left.callVersion !== right.callVersion ||
    left.callAuthorityRevision !== right.callAuthorityRevision ||
    left.role !== right.role ||
    left.identity !== right.identity ||
    left.mode !== right.mode
  ) {
    return false;
  }
  if (left.rejoin === null || right.rejoin === null) {
    return left.rejoin === right.rejoin;
  }
  return (
    left.rejoin.deadlineAt === right.rejoin.deadlineAt &&
    left.rejoin.role === right.rejoin.role &&
    left.rejoin.lostParticipantSid === right.rejoin.lostParticipantSid &&
    left.rejoin.peerSid === right.rejoin.peerSid &&
    left.rejoin.egressIds.length === right.rejoin.egressIds.length &&
    left.rejoin.egressIds.every((id, index) => id === right.rejoin?.egressIds[index])
  );
}

/** Maps the internal binding to the exact minimal client-visible success value. */
export function chapterAccessResult(check: ChapterAccessCheck): ChapterAccess {
  return {
    callId: check.callId,
    version: check.callVersion,
    authorityRevision: check.callAuthorityRevision,
    role: check.role,
    roomName: check.chapterRoomName,
    roomSid: check.roomSid,
    identity: check.identity,
  };
}
