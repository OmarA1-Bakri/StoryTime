import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { hasCanonicalLobby } from "./callShutdown";
import { allowedChapterStatuses, requireCurrentAuthority } from "./calls";
import { beginChapterReconnect } from "./chapterRejoin";
import { persistedBinding, type VerifiedChapterRoomBinding } from "./chapterProvision";
import { DomainError } from "./errors";

/**
 * Provider-backed chapter-room presence.
 *
 * The chapter room exists only after a committed handoff, a provider-confirmed exact adult-lobby
 * closure and a completed provider verification of the exact chapter room SID. Presence therefore
 * accepts nothing unless it resolves to that same chain: one PREPARED media binding, one COMMITTED
 * handoff, one COMPLETED closure and exactly one COMPLETED `verify` provisioning intent whose SID
 * matches the event. No identity, role, call version or room is ever taken from the provider body
 * beyond the opaque LiveKit values needed for an exact match.
 *
 * Two tables keep the concepts separate:
 * - `chapterPresenceEvents` is immutable, versioned evidence: every accepted event is retained with
 *   the call version and authority revision under which it was observed, and its event ID is
 *   indexed so duplicate or replayed deliveries are detectable across connections and roles.
 * - `chapterPresence` is the current connection state, one row per LiveKit connection. A connection
 *   that has left keeps its row, so a delayed or replayed join can never resurrect it.
 *
 * Ingest never patches the call, chapter, handoff, media or provisioning rows. Presence is evidence,
 * not authority: it cannot open restricted entry, produce a token, start recording or advance a
 * chapter.
 */

type Call = Doc<"callSessions">;
type Chapter = Doc<"chapters">;
type Media = Doc<"chapterMedia">;
type Handoff = Doc<"recordingHandoffs">;
type Closure = Doc<"handoffClosureIntents">;
type Provision = Doc<"chapterProvisionIntents">;
type Lobby = NonNullable<Call["adultLobby"]>;
type PresenceEvent = Doc<"chapterPresenceEvents">;
type Context = QueryCtx | MutationCtx;

export type ChapterRole = "remote" | "child";

/** The exact seven normalized fields forwarded by the verified web ingress. */
export type ChapterRoomPresenceArgs = {
  roomName: string;
  roomSid: string;
  identity: string;
  connectionId: string;
  eventId: string;
  kind: "joined" | "left";
  occurredAt: number;
};

/** The resolved, fully verified chapter-room authority chain. Internal only; never returned. */
export type CompletedChapterRoom = {
  environment: Call["environment"];
  call: Call;
  chapter: Chapter;
  media: Media;
  handoff: Handoff;
  closure: Closure;
  provision: Provision;
  lobby: Lobby;
  supervisorDepartedAt: number;
};

/** Two participants plus historical reconnects; a larger set is ambiguous and fails closed. */
export const chapterPresenceReadLimit = 65;

const refreshRecordingRef = makeFunctionReference<
  "mutation",
  { recordingId: Id<"chapterRecordings"> }
>("chapterRecording:refresh");

const opaqueId = /^[A-Za-z0-9_-]{1,256}$/;
const chapterRoomNamePattern = /^st-chapter-(development|test)-[0-9a-f]{40}$/;
const remoteParticipantIdPattern = /^chapter-remote-[0-9a-f]{40}$/;
const childParticipantIdPattern = /^chapter-child-[0-9a-f]{40}$/;
const supervisorIdentityPattern = /^nearby-[A-Za-z0-9_-]{1,400}$/;

function sandboxEnvironment(): Call["environment"] | null {
  const environment = process.env.APP_ENV;
  return environment === "development" || environment === "test" ? environment : null;
}

function lobbyIdentity(
  role: "remote" | "nearby",
  adultId: Id<"users">,
  deviceId: Id<"trustedDevices">,
) {
  return `${role}-${adultId}-${deviceId}`;
}

/**
 * The persisted lobby binding must describe the same two distinct adults and devices that created
 * the call. Presence is never derived from a lobby that merely has a plausible room name.
 */
export function lobbyParticipantsMatch(call: Call, lobby: Lobby): boolean {
  const nearbyDeviceId = call.recipientDeviceId;
  return (
    nearbyDeviceId !== undefined &&
    call.callerAdultId !== call.recipientAdultId &&
    call.callerDeviceId !== nearbyDeviceId &&
    lobby.remote.adultId === call.callerAdultId &&
    lobby.remote.deviceId === call.callerDeviceId &&
    lobby.remote.identity === lobbyIdentity("remote", call.callerAdultId, call.callerDeviceId) &&
    lobby.nearby.adultId === call.recipientAdultId &&
    lobby.nearby.deviceId === nearbyDeviceId &&
    lobby.nearby.identity === lobbyIdentity("nearby", call.recipientAdultId, nearbyDeviceId)
  );
}

/** The committed handoff must describe this exact call, pair, lobby verification and device. */
export function committedHandoffMatches(
  handoff: Handoff,
  call: Call,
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
    handoff.authorityRevision + 1 === call.authorityRevision &&
    handoff.lobbyVerificationVersion === call.version - 1 &&
    handoff.callerConfirmed === true &&
    Number.isSafeInteger(handoff.committedAt) &&
    handoff.committedAt <= timestamp &&
    lobby.nearby.identity ===
      lobbyIdentity("nearby", call.recipientAdultId, handoff.supervisorDeviceId)
  );
}

/** A pending, running or completed closure must still name this exact call, handoff and lobby. */
export function closureReferencesMatch(
  closure: Closure,
  call: Call,
  handoff: Handoff,
  lobby: Lobby,
): boolean {
  return (
    closure.callId === call._id &&
    closure.chapterId === call.chapterId &&
    closure.handoffId === handoff._id &&
    closure.callVersion === call.version &&
    closure.authorityRevision === call.authorityRevision &&
    closure.originatingRevision === handoff.authorityRevision &&
    closure.roomName === lobby.roomName &&
    closure.roomSid === lobby.roomSid &&
    closure.supervisorIdentity === lobby.nearby.identity &&
    closure.createdAt === handoff.committedAt
  );
}

function closureMatches(
  closure: Closure,
  call: Call,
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
    closureReferencesMatch(closure, call, handoff, lobby)
  );
}

function mediaMatches(
  media: Media,
  call: Call,
  chapter: Chapter,
  handoff: Handoff,
  closure: Closure,
  lobby: Lobby,
  timestamp: number,
): boolean {
  const departedAt = closure.roomAbsentConfirmedAt;
  return (
    media.schemaVersion === 1 &&
    media.status === "PREPARED" &&
    media.version === 1 &&
    media.environment === call.environment &&
    media.familyId === call.familyId &&
    media.profileId === call.profileId &&
    media.callId === call._id &&
    media.chapterId === chapter._id &&
    media.handoffId === handoff._id &&
    media.closureIntentId === closure._id &&
    media.consentGrantId === call.consentGrantId &&
    media.consentGrantVersion === call.consentGrantVersion &&
    media.consentGrantVersion === handoff.consentGrantVersion &&
    media.callVersion === call.version &&
    media.authorityRevision === handoff.authorityRevision &&
    media.authorityRevision + 1 === call.authorityRevision &&
    media.lobbyRoomName === lobby.roomName &&
    media.lobbyRoomSid === lobby.roomSid &&
    media.supervisorIdentity === lobby.nearby.identity &&
    remoteParticipantIdPattern.test(media.remoteParticipantId) &&
    childParticipantIdPattern.test(media.childParticipantId) &&
    supervisorIdentityPattern.test(media.supervisorIdentity) &&
    media.remoteParticipantId !== media.childParticipantId &&
    media.remoteParticipantId !== media.supervisorIdentity &&
    media.childParticipantId !== media.supervisorIdentity &&
    chapterRoomNamePattern.test(media.chapterRoomName) &&
    media.chapterRoomName.startsWith(`st-chapter-${call.environment}-`) &&
    media.chapterRoomName !== lobby.roomName &&
    typeof departedAt === "number" &&
    Number.isSafeInteger(departedAt) &&
    Number.isSafeInteger(media.supervisorDepartedAt) &&
    media.supervisorDepartedAt === departedAt &&
    Number.isSafeInteger(media.preparedAt) &&
    media.preparedAt >= departedAt &&
    media.preparedAt <= timestamp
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
  expectedRoomSid?: string,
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
    (expectedRoomSid === undefined || provision.roomSid === expectedRoomSid) &&
    provision.fenceReason === undefined &&
    provision.reconciledAt === undefined &&
    typeof provision.completedAt === "number" &&
    Number.isSafeInteger(provision.completedAt) &&
    provision.completedAt >= departedAt &&
    provision.completedAt <= timestamp
  );
}

/**
 * A completed chapter room for a call that has legitimately moved past the pre-entry handoff.
 *
 * The handoff, closure, media and provisioning rows remain immutable evidence of the provider room
 * incarnation. Once recording starts (and again when it stops) the call version/authority revision
 * advance, so the strict pre-entry binding equality no longer describes a waiting grant. This reader
 * therefore requires the whole persisted chain to still agree with itself and the media/provision
 * provider SID, while allowing the call to have advanced to ACTIVE, RECONNECTING or ENDING. It never
 * accepts a changed room, participant identity, provider SID or missing row.
 */
export type RecordedChapterRoom = CompletedChapterRoom & {
  binding: VerifiedChapterRoomBinding;
};

export async function resolveRecordedChapterRoom(
  ctx: Context,
  callId: Id<"callSessions">,
): Promise<RecordedChapterRoom | null> {
  const environment = sandboxEnvironment();
  if (!environment) return null;
  const timestamp = Date.now();

  const call = await ctx.db.get(callId);
  if (
    !call ||
    call.schemaVersion !== 1 ||
    call.environment !== environment ||
    !call.open ||
    (call.status !== "ACTIVE" && call.status !== "RECONNECTING" && call.status !== "ENDING")
  ) {
    return null;
  }
  const lobby = call.adultLobby;
  if (!lobby || !hasCanonicalLobby(call, lobby) || !lobbyParticipantsMatch(call, lobby))
    return null;

  const chapter = await ctx.db.get(call.chapterId);
  if (
    !chapter ||
    chapter.schemaVersion !== 1 ||
    chapter.familyId !== call.familyId ||
    chapter.profileId !== call.profileId ||
    !allowedChapterStatuses(call).includes(chapter.status)
  ) {
    return null;
  }

  const [handoffs, closures, mediaRows, provisions] = await Promise.all([
    ctx.db
      .query("recordingHandoffs")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .take(2),
    ctx.db
      .query("handoffClosureIntents")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .take(2),
    ctx.db
      .query("chapterMedia")
      .withIndex("by_chapter", (q) => q.eq("chapterId", call.chapterId))
      .take(2),
    ctx.db
      .query("chapterProvisionIntents")
      .withIndex("by_chapter", (q) => q.eq("chapterId", call.chapterId))
      .take(2),
  ]);
  if (
    handoffs.length !== 1 ||
    closures.length !== 1 ||
    mediaRows.length !== 1 ||
    provisions.length !== 1
  ) {
    return null;
  }
  const handoff = handoffs[0];
  const closure = closures[0];
  const media = mediaRows[0];
  const provision = provisions[0];

  const departedAt = closure.roomAbsentConfirmedAt;
  if (
    handoff.schemaVersion !== 1 ||
    handoff.status !== "COMMITTED" ||
    handoff.version !== 1 ||
    handoff.callId !== call._id ||
    handoff.chapterId !== chapter._id ||
    handoff.familyId !== call.familyId ||
    handoff.profileId !== call.profileId ||
    handoff.remoteAdultId !== call.callerAdultId ||
    handoff.nearbyAdultId !== call.recipientAdultId ||
    handoff.supervisorDeviceId !== call.recipientDeviceId ||
    handoff.consentGrantId !== call.consentGrantId ||
    handoff.consentGrantVersion !== call.consentGrantVersion ||
    !Number.isSafeInteger(handoff.authorityRevision) ||
    handoff.authorityRevision < 1 ||
    handoff.authorityRevision > call.authorityRevision ||
    handoff.callerConfirmed !== true ||
    !Number.isSafeInteger(handoff.committedAt) ||
    handoff.committedAt > timestamp ||
    lobby.nearby.identity !==
      lobbyIdentity("nearby", call.recipientAdultId, handoff.supervisorDeviceId) ||
    closure.status !== "COMPLETED" ||
    typeof departedAt !== "number" ||
    !Number.isSafeInteger(departedAt) ||
    departedAt < handoff.committedAt ||
    departedAt > timestamp ||
    closure.callId !== call._id ||
    closure.chapterId !== chapter._id ||
    closure.handoffId !== handoff._id ||
    // The recorded call may have advanced legitimately after start (stop) and through a fixed
    // reconnect window (ACTIVE -> RECONNECTING -> ACTIVE). Every recorded state still requires the
    // call to be at least one authorized transition past the pre-entry closure version.
    call.version < closure.callVersion + 1 ||
    (call.status === "ENDING"
      ? closure.authorityRevision > call.authorityRevision
      : closure.authorityRevision !== call.authorityRevision) ||
    closure.originatingRevision !== handoff.authorityRevision ||
    closure.roomName !== lobby.roomName ||
    closure.roomSid !== lobby.roomSid ||
    closure.supervisorIdentity !== lobby.nearby.identity
  ) {
    return null;
  }

  if (
    media.schemaVersion !== 1 ||
    media.status !== "PREPARED" ||
    media.version !== 1 ||
    media.environment !== call.environment ||
    media.familyId !== call.familyId ||
    media.profileId !== call.profileId ||
    media.callId !== call._id ||
    media.chapterId !== chapter._id ||
    media.handoffId !== handoff._id ||
    media.closureIntentId !== closure._id ||
    media.consentGrantId !== call.consentGrantId ||
    media.consentGrantVersion !== call.consentGrantVersion ||
    media.consentGrantVersion !== handoff.consentGrantVersion ||
    media.callVersion > call.version ||
    media.authorityRevision !== handoff.authorityRevision ||
    media.authorityRevision + 1 > call.authorityRevision ||
    media.lobbyRoomName !== lobby.roomName ||
    media.lobbyRoomSid !== lobby.roomSid ||
    media.supervisorIdentity !== lobby.nearby.identity ||
    !remoteParticipantIdPattern.test(media.remoteParticipantId) ||
    !childParticipantIdPattern.test(media.childParticipantId) ||
    !supervisorIdentityPattern.test(media.supervisorIdentity) ||
    media.remoteParticipantId === media.childParticipantId ||
    media.remoteParticipantId === media.supervisorIdentity ||
    media.childParticipantId === media.supervisorIdentity ||
    !chapterRoomNamePattern.test(media.chapterRoomName) ||
    !media.chapterRoomName.startsWith(`st-chapter-${call.environment}-`) ||
    media.chapterRoomName === lobby.roomName ||
    !Number.isSafeInteger(media.supervisorDepartedAt) ||
    media.supervisorDepartedAt !== departedAt ||
    !Number.isSafeInteger(media.preparedAt) ||
    media.preparedAt < departedAt ||
    media.preparedAt > timestamp
  ) {
    return null;
  }

  if (
    provision.status !== "COMPLETED" ||
    provision.operation !== "verify" ||
    provision.environment !== call.environment ||
    provision.closureIntentId !== closure._id ||
    provision.callId !== call._id ||
    provision.chapterId !== chapter._id ||
    provision.handoffId !== handoff._id ||
    provision.callVersion !== media.callVersion ||
    provision.callVersion > call.version ||
    provision.authorityRevision !== media.authorityRevision + 1 ||
    provision.authorityRevision > call.authorityRevision ||
    closure.authorityRevision !== provision.authorityRevision ||
    provision.handoffRevision !== handoff.authorityRevision ||
    provision.consentGrantVersion !== media.consentGrantVersion ||
    provision.supervisorIdentity !== media.supervisorIdentity ||
    provision.supervisorParticipantId !== media.supervisorIdentity ||
    provision.chapterRoomName !== media.chapterRoomName ||
    provision.remoteParticipantId !== media.remoteParticipantId ||
    provision.childParticipantId !== media.childParticipantId ||
    typeof provision.roomSid !== "string" ||
    !opaqueId.test(provision.roomSid) ||
    provision.fenceReason !== undefined ||
    provision.reconciledAt !== undefined ||
    typeof provision.completedAt !== "number" ||
    !Number.isSafeInteger(provision.completedAt) ||
    provision.completedAt < departedAt ||
    provision.completedAt < media.preparedAt ||
    provision.completedAt > timestamp
  ) {
    return null;
  }

  const binding = persistedBinding(provision);
  if (
    !binding ||
    binding.environment !== environment ||
    binding.callId !== call._id ||
    binding.chapterId !== chapter._id ||
    binding.authorityRevision !== handoff.authorityRevision ||
    binding.chapterRoomName !== media.chapterRoomName ||
    binding.remoteParticipantId !== media.remoteParticipantId ||
    binding.childParticipantId !== media.childParticipantId ||
    binding.supervisorParticipantId !== media.supervisorIdentity
  ) {
    return null;
  }

  return {
    environment,
    call,
    chapter,
    media,
    handoff,
    closure,
    provision,
    lobby,
    supervisorDepartedAt: departedAt,
    binding,
  };
}

/**
 * Resolves the exact completed chapter room from a call ID (authenticated read) or from the opaque
 * room name/SID pair carried by a signed provider event. Every dependency is required and must
 * agree exactly; anything missing, duplicated, stale or terminal returns `null` and the caller
 * fails closed. This is a read; it never creates, repairs or advances evidence.
 */
export async function resolveCompletedChapterRoom(
  ctx: Context,
  lookup: { callId: Id<"callSessions"> } | { roomName: string; roomSid: string },
): Promise<CompletedChapterRoom | null> {
  const environment = sandboxEnvironment();
  if (!environment) return null;
  const timestamp = Date.now();

  let callId: Id<"callSessions">;
  if ("callId" in lookup) {
    callId = lookup.callId;
  } else {
    const room = chapterRoomNamePattern.exec(lookup.roomName);
    if (!room || room[1] !== environment || !opaqueId.test(lookup.roomSid)) return null;
    const byRoom = await ctx.db
      .query("chapterMedia")
      .withIndex("by_room_name", (q) => q.eq("chapterRoomName", lookup.roomName))
      .take(2);
    if (byRoom.length !== 1) return null;
    callId = byRoom[0].callId;
  }

  const call = await ctx.db.get(callId);
  if (
    !call ||
    call.schemaVersion !== 1 ||
    call.environment !== environment ||
    !call.open ||
    call.status !== "HANDOFF_CONFIRMED"
  ) {
    return null;
  }
  const lobby = call.adultLobby;
  if (!lobby || !hasCanonicalLobby(call, lobby) || !lobbyParticipantsMatch(call, lobby))
    return null;

  const chapter = await ctx.db.get(call.chapterId);
  if (
    !chapter ||
    chapter.schemaVersion !== 1 ||
    chapter.familyId !== call.familyId ||
    chapter.profileId !== call.profileId ||
    chapter.status !== "DRAFT"
  ) {
    return null;
  }

  const handoffs = await ctx.db
    .query("recordingHandoffs")
    .withIndex("by_call", (q) => q.eq("callId", call._id))
    .take(2);
  if (handoffs.length !== 1) return null;
  const handoff = handoffs[0];
  if (!committedHandoffMatches(handoff, call, lobby, timestamp)) return null;

  const closures = await ctx.db
    .query("handoffClosureIntents")
    .withIndex("by_call", (q) => q.eq("callId", call._id))
    .take(2);
  if (closures.length !== 1) return null;
  const closure = closures[0];
  if (!closureMatches(closure, call, handoff, lobby, timestamp)) return null;

  const mediaRows = await ctx.db
    .query("chapterMedia")
    .withIndex("by_chapter", (q) => q.eq("chapterId", call.chapterId))
    .take(2);
  if (mediaRows.length !== 1) return null;
  const media = mediaRows[0];
  if (!mediaMatches(media, call, chapter, handoff, closure, lobby, timestamp)) return null;

  const provisions = await ctx.db
    .query("chapterProvisionIntents")
    .withIndex("by_chapter", (q) => q.eq("chapterId", call.chapterId))
    .take(2);
  if (provisions.length !== 1) return null;
  const provision = provisions[0];
  const expectedRoomSid = "roomSid" in lookup ? lookup.roomSid : undefined;
  if (
    !provisionMatches(provision, call, chapter, media, handoff, closure, timestamp, expectedRoomSid)
  ) {
    return null;
  }
  const supervisorDepartedAt = closure.roomAbsentConfirmedAt;
  if (typeof supervisorDepartedAt !== "number") return null;

  return {
    environment,
    call,
    chapter,
    media,
    handoff,
    closure,
    provision,
    lobby,
    supervisorDepartedAt,
  };
}

/**
 * The same live authority every chapter command requires: both adults' current membership and
 * profile assignment, current consent bound to the call, an active entitlement, both active trusted
 * devices, a DRAFT chapter and no pending profile deletion. A read never repairs a denial.
 */
export async function hasCurrentChapterAuthority(
  ctx: Context,
  call: Call,
  timestamp: number,
): Promise<boolean> {
  try {
    await requireCurrentAuthority(ctx, call, timestamp);
  } catch (error) {
    if (error instanceof DomainError || error instanceof ConvexError) return false;
    throw error;
  }
  for (const status of ["requested", "processing"] as const) {
    const pending = await ctx.db
      .query("dataRemovalRequests")
      .withIndex("by_profile_status", (q) => q.eq("profileId", call.profileId).eq("status", status))
      .first();
    if (pending) return false;
  }
  return true;
}

/** Maps a persisted chapter participant identity to its role; the supervisor is never a peer. */
export function chapterRoomRole(media: Media, identity: string): ChapterRole | null {
  if (identity === media.remoteParticipantId) return "remote";
  if (identity === media.childParticipantId) return "child";
  return null;
}

function eventMatches(
  row: PresenceEvent,
  environment: Call["environment"],
  room: CompletedChapterRoom,
  role: ChapterRole,
  args: ChapterRoomPresenceArgs,
): boolean {
  return (
    row.schemaVersion === 1 &&
    row.environment === environment &&
    row.callId === room.call._id &&
    row.chapterId === room.chapter._id &&
    row.provisionIntentId === room.provision._id &&
    row.roomName === args.roomName &&
    row.roomSid === args.roomSid &&
    row.callVersion === room.call.version &&
    row.authorityRevision === room.call.authorityRevision &&
    row.role === role &&
    row.identity === args.identity &&
    row.connectionId === args.connectionId &&
    row.eventId === args.eventId &&
    row.kind === args.kind &&
    row.occurredAt === args.occurredAt
  );
}

/**
 * Records one signed participant event against the exact completed chapter room.
 *
 * Returns `true` only when the event is authentic, belongs to the current authority and was applied
 * (an exact duplicate is an idempotent `true`). It returns `false` for anything else: wrong
 * environment, room, SID, identity, role, supervisor, connection, stale/future/out-of-order time,
 * cancelled/revoked/deleted authority, a duplicate that conflicts with stored evidence, or a join
 * for a connection that has already departed. The call version is never changed.
 */
export async function ingestChapterPresence(
  ctx: MutationCtx,
  args: ChapterRoomPresenceArgs,
): Promise<boolean> {
  let room = await resolveCompletedChapterRoom(ctx, {
    roomName: args.roomName,
    roomSid: args.roomSid,
  });
  if (!room) {
    // Once recording has started the call/chapter have advanced beyond the pre-entry handoff, but
    // provider connection evidence is still required for the same immutable room incarnation.
    const byRoom = await ctx.db
      .query("chapterMedia")
      .withIndex("by_room_name", (q) => q.eq("chapterRoomName", args.roomName))
      .take(2);
    if (byRoom.length === 1) {
      const recorded = await resolveRecordedChapterRoom(ctx, byRoom[0].callId);
      if (recorded && recorded.provision.roomSid === args.roomSid) room = recorded;
    }
  }
  if (!room) return false;
  const { environment, call, chapter, media, provision } = room;

  const role = chapterRoomRole(media, args.identity);
  if (!role) return false;
  if (!opaqueId.test(args.connectionId) || !opaqueId.test(args.eventId)) return false;

  const timestamp = Date.now();
  if (!Number.isSafeInteger(args.occurredAt) || args.occurredAt > timestamp) return false;
  // LiveKit timestamps have second precision. The room cannot exist before media preparation, so a
  // second-truncated preparation time is the earliest possible connection evidence.
  if (args.occurredAt < Math.floor(media.preparedAt / 1000) * 1000) return false;
  if (!(await hasCurrentChapterAuthority(ctx, call, timestamp))) return false;

  const events = await ctx.db
    .query("chapterPresenceEvents")
    .withIndex("by_event", (q) => q.eq("eventId", args.eventId))
    .take(2);
  if (events.length > 1) return false;
  const duplicate = events[0];
  if (duplicate) return eventMatches(duplicate, environment, room, role, args);

  const connections = await ctx.db
    .query("chapterPresence")
    .withIndex("by_room_connection", (q) =>
      q.eq("roomName", args.roomName).eq("connectionId", args.connectionId),
    )
    .take(2);
  if (connections.length > 1) return false;
  const previous = connections[0];
  if (previous) {
    if (
      previous.schemaVersion !== 1 ||
      previous.environment !== environment ||
      previous.callId !== call._id ||
      previous.chapterId !== chapter._id ||
      previous.provisionIntentId !== provision._id ||
      previous.roomName !== args.roomName ||
      previous.roomSid !== args.roomSid ||
      previous.callVersion > call.version ||
      previous.authorityRevision !== call.authorityRevision ||
      previous.role !== role ||
      previous.identity !== args.identity
    ) {
      return false;
    }
    // A connection belongs to exactly one participant; it can never be replayed for the other role.
    if (previous.eventId === args.eventId) {
      return previous.kind === args.kind && previous.occurredAt === args.occurredAt;
    }
    // A departure is terminal for one connection incarnation. A later join for the same connection
    // is replayed evidence, not a reconnection: LiveKit allocates a new connection ID on rejoin.
    if (args.kind === "joined" && previous.kind === "left") return false;
    if (args.occurredAt < previous.occurredAt) return false;
    // A departure wins equal-time evidence, matching the adult-lobby ordering rule. This rejects a
    // same-second joined event after a left without resurrecting the departed connection.
    if (
      args.occurredAt === previous.occurredAt &&
      (args.kind === "joined" || previous.kind === "left")
    ) {
      return false;
    }
  }

  const evidence = {
    schemaVersion: 1 as const,
    environment,
    callId: call._id,
    chapterId: chapter._id,
    provisionIntentId: provision._id,
    roomName: args.roomName,
    roomSid: args.roomSid,
    callVersion: call.version,
    authorityRevision: call.authorityRevision,
    role,
    identity: args.identity,
    connectionId: args.connectionId,
    eventId: args.eventId,
    kind: args.kind,
    occurredAt: args.occurredAt,
  };
  if (previous) {
    await ctx.db.patch(previous._id, { ...evidence, updatedAt: timestamp });
  } else {
    await ctx.db.insert("chapterPresence", {
      ...evidence,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  }
  await ctx.db.insert("chapterPresenceEvents", { ...evidence, createdAt: timestamp });
  // Presence is still evidence, not authority. A recording, if one exists, reconciles its degraded
  // or recovered phase in a separate scheduled mutation; this ingest never advances a chapter.
  const recordings = await ctx.db
    .query("chapterRecordings")
    .withIndex("by_call", (q) => q.eq("callId", call._id))
    .take(2);
  if (recordings.length === 1) {
    await ctx.scheduler.runAt(timestamp, refreshRecordingRef, { recordingId: recordings[0]._id });
  }
  // A signed departure that leaves one required role with no live connection starts the fixed
  // reconnect window. It only applies to an already recording call and revalidates presence in its
  // own transaction read; a transient old+new pair or a stale row never opens it.
  if (args.kind === "left" && room.call.status === "ACTIVE") {
    await beginChapterReconnect(ctx, room, role, args.connectionId, timestamp);
  }
  return true;
}
