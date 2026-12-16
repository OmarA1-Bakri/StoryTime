import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { actingAdultDevice } from "./calls";
import { requireChapterActingDevice } from "./childMode";
import {
  chapterPresenceReadLimit,
  hasCurrentChapterAuthority,
  resolveCompletedChapterRoom,
  type ChapterRole,
  type CompletedChapterRoom,
} from "./chapterPresence";
import { readProfileConsentAuthority } from "./consentGrants";
import { DomainError } from "./errors";
import { currentRecordingNoticeVersion } from "./recordingDecisions";

/**
 * Chapter recording-notice announcement rounds.
 *
 * This is the deliberately small step between two authenticated adults being connected to the
 * restricted chapter room and any recording authority. It records that the remote adult started an
 * announcement round, that each role explicitly acknowledged the visible and spoken/assistive
 * notice from its exact signed connection, or that either role cancelled. It never grants media,
 * starts recording or egress, activates the chapter, provisions anything or changes the call
 * version or authority revision.
 *
 * Every read and command re-derives the whole chain from persisted, server-authoritative evidence:
 *
 * - the authenticated adult and trusted device, and therefore the chapter role, come from the
 *   verified session; the caller only supplies its opaque LiveKit participant SID;
 * - the exact completed chapter room must still resolve (one PREPARED media binding, one committed
 *   handoff, one completed lobby closure and one completed provider verification);
 * - current consent, both current recording acceptances, both active devices, family assignment,
 *   entitlement, deletion precedence and the current recording notice must all still hold;
 * - exactly one signed current connection per role must exist, and the caller's participant SID
 *   must be the signed connection for its own role.
 *
 * Rounds are append-only: `boundaryVersion` is monotonic, 0 before the first announcement and
 * stable across both acknowledgements of one round. Cancellation, expiry, connection replacement or
 * departure terminates the current round as `RECOVERING` and leaves its evidence intact; a fresh
 * round always starts from the previous maximum plus one and requires fresh acknowledgements.
 * Expiry also applies to acknowledged evidence, and every read fails closed once a round is no
 * longer live even before the scheduled mutation persists the recovery.
 *
 * Denials are `null`: the public boundary exposes nothing about why a call, device, room or
 * connection was unavailable.
 */

type Call = Doc<"callSessions">;
type Round = Doc<"chapterBoundaryRounds">;
type Receipt = Doc<"chapterBoundaryReceipts">;
type Presence = Doc<"chapterPresence">;
type Handoff = Doc<"recordingHandoffs">;
type Lobby = NonNullable<Call["adultLobby"]>;
type Acceptance = Doc<"recordingAcceptances">;
type Context = QueryCtx | MutationCtx;

export type ChapterBoundaryRole = ChapterRole;
export type ChapterBoundaryPhase =
  "waiting" | "available" | "announcing" | "acknowledged" | "recovering";
export type ChapterBoundaryCommand = "begin" | "acknowledge" | "cancel";
export type ChapterBoundaryRoundPhase = Round["phase"];

export type ChapterBoundaryView = {
  callId: Id<"callSessions">;
  version: number;
  authorityRevision: number;
  role: ChapterBoundaryRole;
  phase: ChapterBoundaryPhase;
  boundaryVersion: number;
  acknowledgedByMe: boolean;
  acknowledgedByPeer: boolean;
  expiresAt: number | null;
};

export type ChapterBoundaryReadArgs = {
  callId: Id<"callSessions">;
  participantSid: string;
};

export type ChapterBoundaryCommandArgs = {
  callId: Id<"callSessions">;
  participantSid: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  expectedBoundaryVersion: number;
  requestId: string;
  command: ChapterBoundaryCommand;
};

export type ChapterBoundaryExpiryArgs = { callId: Id<"callSessions"> };

/** Announcement rounds are short-lived so stale acknowledgement evidence cannot be reused. */
export const chapterBoundaryRoundTtlMs = 60_000;
/** Two roles plus refused/corrupt evidence; a larger round history fails closed. */
export const chapterBoundaryRoundReadLimit = 33;

const participantSidPattern = /^PA_[A-Za-z0-9_-]{1,253}$/;
const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const expireMutation = makeFunctionReference<"mutation", ChapterBoundaryExpiryArgs, boolean>(
  "chapterBoundary:expire",
);

type Connections = { remote: string | null; child: string | null };
export type BoundaryConnections = Connections;
type LatestRound = { round: Round | null; invalid: boolean };
export type LatestBoundaryRound = LatestRound;
type BoundaryState = {
  environment: Call["environment"];
  call: Call;
  room: CompletedChapterRoom;
  role: ChapterBoundaryRole;
  connections: Connections;
  latest: Round | null;
};

function sandboxEnvironment(): Call["environment"] | null {
  const environment = process.env.APP_ENV;
  return environment === "development" || environment === "test" ? environment : null;
}

function validVersion(value: number, minimum: number): boolean {
  return Number.isSafeInteger(value) && value >= minimum;
}

function validParticipantSid(participantSid: string): boolean {
  return participantSidPattern.test(participantSid);
}

function validRequestId(requestId: string): boolean {
  return requestIdPattern.test(requestId);
}

function validCommandArgs(args: ChapterBoundaryCommandArgs): boolean {
  return (
    validParticipantSid(args.participantSid) &&
    validRequestId(args.requestId) &&
    validVersion(args.expectedCallVersion, 1) &&
    validVersion(args.expectedAuthorityRevision, 1) &&
    validVersion(args.expectedBoundaryVersion, 0) &&
    (args.command === "begin" || args.command === "acknowledge" || args.command === "cancel")
  );
}

function roleFor(call: Call, device: Doc<"trustedDevices">): ChapterBoundaryRole | null {
  if (call.callerAdultId === call.recipientAdultId) return null;
  if (!call.recipientDeviceId || call.callerDeviceId === call.recipientDeviceId) return null;
  if (device._id === call.callerDeviceId && device.adultUserId === call.callerAdultId) {
    return "remote";
  }
  if (device._id === call.recipientDeviceId && device.adultUserId === call.recipientAdultId) {
    return "child";
  }
  return null;
}

function chapterIdentity(room: CompletedChapterRoom, role: ChapterBoundaryRole): string {
  return role === "remote" ? room.media.remoteParticipantId : room.media.childParticipantId;
}

/**
 * Reads the provider-backed connection state for both roles.
 *
 * Every retained row must name this exact room incarnation, call version, authority revision and
 * role identity. More than one current `joined` row for one role is ambiguous and fails closed;
 * `left` rows are retained history and never count as presence.
 */
export async function readChapterConnections(
  ctx: Context,
  room: CompletedChapterRoom,
  timestamp: number,
): Promise<Connections | null> {
  const rows = await ctx.db
    .query("chapterPresence")
    .withIndex("by_call", (q) => q.eq("callId", room.call._id))
    .take(chapterPresenceReadLimit);
  if (rows.length >= chapterPresenceReadLimit) return null;

  const joined: Record<ChapterBoundaryRole, Set<string>> = {
    remote: new Set<string>(),
    child: new Set<string>(),
  };
  for (const row of rows) {
    if (!presenceMatches(row, room, timestamp)) return null;
    if (row.kind === "joined") joined[row.role].add(row.connectionId);
  }
  if (joined.remote.size > 1 || joined.child.size > 1) return null;
  return {
    remote: [...joined.remote][0] ?? null,
    child: [...joined.child][0] ?? null,
  };
}

function presenceMatches(row: Presence, room: CompletedChapterRoom, timestamp: number): boolean {
  const { call, chapter, environment, media, provision } = room;
  return (
    row.schemaVersion === 1 &&
    row.environment === environment &&
    row.callId === call._id &&
    row.chapterId === chapter._id &&
    row.provisionIntentId === provision._id &&
    row.roomName === media.chapterRoomName &&
    row.roomSid === provision.roomSid &&
    row.callVersion === call.version &&
    row.authorityRevision === call.authorityRevision &&
    row.identity === chapterIdentity(room, row.role) &&
    participantSidPattern.test(row.connectionId) &&
    Number.isSafeInteger(row.occurredAt) &&
    row.occurredAt <= timestamp
  );
}

/** The exact current recording authority, including both per-session acceptances. */
function acceptanceMatches(
  row: Acceptance,
  role: "remote" | "nearby",
  call: Call,
  handoff: Handoff,
  lobby: Lobby,
  timestamp: number,
): boolean {
  const expectedAdultId = role === "remote" ? call.callerAdultId : call.recipientAdultId;
  const expectedDeviceId = role === "remote" ? call.callerDeviceId : call.recipientDeviceId;
  const acceptedAt = row.acceptedAt;
  return (
    expectedDeviceId !== undefined &&
    row.status === "ACCEPTED" &&
    row.version === 1 &&
    row.role === role &&
    row.adultId === expectedAdultId &&
    row.deviceId === expectedDeviceId &&
    row.familyId === call.familyId &&
    row.profileId === call.profileId &&
    row.chapterId === call.chapterId &&
    row.callId === call._id &&
    row.noticeVersion === handoff.noticeVersion &&
    row.authorityRevision === handoff.authorityRevision &&
    row.lobbyOpenedFromVersion === lobby.openedFromVersion &&
    typeof acceptedAt === "number" &&
    Number.isSafeInteger(acceptedAt) &&
    acceptedAt >= lobby.openedAt &&
    acceptedAt <= handoff.committedAt &&
    acceptedAt <= timestamp &&
    row.refusedAt === undefined &&
    row.invalidatedAt === undefined
  );
}

export async function hasFreshRecordingAuthority(
  ctx: Context,
  room: CompletedChapterRoom,
  timestamp: number,
): Promise<boolean> {
  const { call, handoff, lobby } = room;
  if (handoff.noticeVersion !== currentRecordingNoticeVersion()) return false;
  if (!(await hasCurrentChapterAuthority(ctx, call, timestamp))) return false;

  const consent = await readProfileConsentAuthority(
    ctx,
    { familyId: call.familyId, profileId: call.profileId },
    ["child_session", "chapter_capture"],
    timestamp,
  );
  if (
    !consent.allowed ||
    consent.grantId !== call.consentGrantId ||
    consent.grantVersion !== call.consentGrantVersion ||
    consent.grantId !== handoff.consentGrantId ||
    consent.grantVersion !== handoff.consentGrantVersion
  ) {
    return false;
  }

  const acceptances = await ctx.db
    .query("recordingAcceptances")
    .withIndex("by_call", (q) => q.eq("callId", call._id))
    .take(3);
  if (acceptances.length !== 2) return false;
  const remote = acceptances.find((row) => row.adultId === call.callerAdultId);
  const nearby = acceptances.find((row) => row.adultId === call.recipientAdultId);
  if (!remote || !nearby || remote._id === nearby._id) return false;
  return (
    acceptanceMatches(remote, "remote", call, handoff, lobby, timestamp) &&
    acceptanceMatches(nearby, "nearby", call, handoff, lobby, timestamp)
  );
}

/**
 * Reads the maximum durable round. Versions must be unique safe integers; the cap and any
 * ambiguity fail closed instead of selecting a plausible row.
 */
export async function readLatestBoundaryRound(
  ctx: Context,
  callId: Id<"callSessions">,
): Promise<LatestRound> {
  const rows = await ctx.db
    .query("chapterBoundaryRounds")
    .withIndex("by_call", (q) => q.eq("callId", callId))
    .take(chapterBoundaryRoundReadLimit);
  if (rows.length >= chapterBoundaryRoundReadLimit) return { round: null, invalid: true };

  const versions = new Set<number>();
  let latest: Round | null = null;
  for (const row of rows) {
    if (
      row.schemaVersion !== 1 ||
      row.callId !== callId ||
      !validVersion(row.boundaryVersion, 1) ||
      versions.has(row.boundaryVersion)
    ) {
      return { round: null, invalid: true };
    }
    versions.add(row.boundaryVersion);
    if (!latest || row.boundaryVersion > latest.boundaryVersion) latest = row;
  }
  return { round: latest, invalid: false };
}

function usableTimestamp(value: number | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function acknowledgementMatches(round: Round): boolean {
  const remoteOk =
    (round.remoteAcknowledgedAt === undefined && round.remoteAckConnectionId === undefined) ||
    (usableTimestamp(round.remoteAcknowledgedAt) &&
      round.remoteAcknowledgedAt >= round.createdAt &&
      round.remoteAcknowledgedAt <= round.updatedAt &&
      round.remoteAckConnectionId === round.remoteConnectionId);
  if (!remoteOk) return false;
  const childOk =
    (round.childAcknowledgedAt === undefined && round.childAckConnectionId === undefined) ||
    (usableTimestamp(round.childAcknowledgedAt) &&
      round.childAcknowledgedAt >= round.createdAt &&
      round.childAcknowledgedAt <= round.updatedAt &&
      round.childAckConnectionId === round.childConnectionId);
  if (!childOk) return false;

  if (round.phase === "ACKNOWLEDGED") {
    return (
      usableTimestamp(round.remoteAcknowledgedAt) &&
      usableTimestamp(round.childAcknowledgedAt) &&
      usableTimestamp(round.acknowledgedAt) &&
      round.acknowledgedAt === round.updatedAt &&
      round.acknowledgedAt >= round.remoteAcknowledgedAt &&
      round.acknowledgedAt >= round.childAcknowledgedAt &&
      round.terminalAt === undefined &&
      round.terminalReason === undefined
    );
  }
  if (round.phase === "ANNOUNCING") {
    return (
      round.acknowledgedAt === undefined &&
      round.terminalAt === undefined &&
      round.terminalReason === undefined
    );
  }
  return (
    usableTimestamp(round.terminalAt) &&
    round.terminalAt >= round.createdAt &&
    round.terminalAt <= round.updatedAt &&
    round.terminalReason !== undefined &&
    (round.terminalReason === "cancelled"
      ? round.cancelledByRole !== undefined && round.cancelledByAdultId !== undefined
      : round.cancelledByRole === undefined && round.cancelledByAdultId === undefined)
  );
}

export type BoundaryRound = Round;

function roundBindingMatches(round: Round, room: CompletedChapterRoom): boolean {
  const { call, chapter, environment, handoff, media, provision } = room;
  return (
    round.schemaVersion === 1 &&
    round.environment === environment &&
    round.callId === call._id &&
    round.chapterId === chapter._id &&
    round.handoffId === handoff._id &&
    round.mediaId === media._id &&
    round.provisionIntentId === provision._id &&
    round.noticeVersion === handoff.noticeVersion &&
    round.callVersion === call.version &&
    round.authorityRevision === call.authorityRevision &&
    round.announcedByRole === "remote" &&
    round.announcedByAdultId === call.callerAdultId &&
    round.announcedByDeviceId === call.callerDeviceId &&
    validVersion(round.boundaryVersion, 1) &&
    usableTimestamp(round.createdAt) &&
    usableTimestamp(round.updatedAt) &&
    round.updatedAt >= round.createdAt &&
    usableTimestamp(round.expiresAt) &&
    round.expiresAt > round.createdAt &&
    participantSidPattern.test(round.remoteConnectionId) &&
    participantSidPattern.test(round.childConnectionId) &&
    round.remoteConnectionId !== round.childConnectionId &&
    acknowledgementMatches(round)
  );
}

function roundIsLive(round: Round, connections: Connections, timestamp: number): boolean {
  return (
    (round.phase === "ANNOUNCING" || round.phase === "ACKNOWLEDGED") &&
    timestamp < round.expiresAt &&
    connections.remote !== null &&
    connections.child !== null &&
    round.remoteConnectionId === connections.remote &&
    round.childConnectionId === connections.child
  );
}

/** Exported only for the recording start gate: the exact same binding/liveness proof. */
export function boundaryRoundBindsRoom(round: BoundaryRound, room: CompletedChapterRoom): boolean {
  return roundBindingMatches(round, room);
}

/** Exported only for the recording start gate: both current connections and an unexpired round. */
export function boundaryRoundIsLive(
  round: BoundaryRound,
  connections: BoundaryConnections,
  timestamp: number,
): boolean {
  return roundIsLive(round, connections, timestamp);
}

function baseView(state: BoundaryState) {
  return {
    callId: state.call._id,
    version: state.call.version,
    authorityRevision: state.call.authorityRevision,
    role: state.role,
  } as const;
}

/**
 * The exact client-visible projection. `participantSid` must be the one signed current connection
 * for the caller's server-derived role; anything else is unavailable.
 */
function boundaryView(
  state: BoundaryState,
  participantSid: string,
  timestamp: number,
): ChapterBoundaryView | null {
  const own = state.role === "remote" ? state.connections.remote : state.connections.child;
  const peer = state.role === "remote" ? state.connections.child : state.connections.remote;
  if (own === null || own !== participantSid) return null;

  const latest = state.latest;
  if (latest && !roundBindingMatches(latest, state.room)) return null;
  if (peer === null) {
    return {
      ...baseView(state),
      phase: "waiting",
      boundaryVersion: latest?.boundaryVersion ?? 0,
      acknowledgedByMe: false,
      acknowledgedByPeer: false,
      expiresAt: null,
    };
  }
  if (!latest) {
    return {
      ...baseView(state),
      phase: "available",
      boundaryVersion: 0,
      acknowledgedByMe: false,
      acknowledgedByPeer: false,
      expiresAt: null,
    };
  }

  const live = roundIsLive(latest, state.connections, timestamp);
  const mine =
    state.role === "remote"
      ? latest.remoteAcknowledgedAt !== undefined
      : latest.childAcknowledgedAt !== undefined;
  const theirs =
    state.role === "remote"
      ? latest.childAcknowledgedAt !== undefined
      : latest.remoteAcknowledgedAt !== undefined;
  if (latest.phase === "ANNOUNCING" && live) {
    return {
      ...baseView(state),
      phase: "announcing",
      boundaryVersion: latest.boundaryVersion,
      acknowledgedByMe: mine,
      acknowledgedByPeer: theirs,
      expiresAt: latest.expiresAt,
    };
  }
  if (latest.phase === "ACKNOWLEDGED" && live) {
    return {
      ...baseView(state),
      phase: "acknowledged",
      boundaryVersion: latest.boundaryVersion,
      acknowledgedByMe: true,
      acknowledgedByPeer: true,
      expiresAt: latest.expiresAt,
    };
  }
  return {
    ...baseView(state),
    phase: "recovering",
    boundaryVersion: latest.boundaryVersion,
    acknowledgedByMe: false,
    acknowledgedByPeer: false,
    expiresAt: null,
  };
}

/**
 * Resolves the authenticated participant and the whole current recording boundary. Every
 * dependency is re-read in this transaction; nothing is repaired or created.
 */
async function loadBoundaryState(
  ctx: Context,
  environment: Call["environment"],
  device: Doc<"trustedDevices">,
  callId: Id<"callSessions">,
  timestamp: number,
): Promise<BoundaryState | null> {
  const call = await ctx.db.get(callId);
  if (
    !call ||
    call.schemaVersion !== 1 ||
    call.environment !== environment ||
    !call.open ||
    call.status !== "HANDOFF_CONFIRMED" ||
    !validVersion(call.version, 1) ||
    !validVersion(call.authorityRevision, 1)
  ) {
    return null;
  }
  const role = roleFor(call, device);
  if (!role) return null;

  const room = await resolveCompletedChapterRoom(ctx, { callId: call._id });
  if (!room) return null;
  if (!(await hasFreshRecordingAuthority(ctx, room, timestamp))) return null;

  const connections = await readChapterConnections(ctx, room, timestamp);
  if (!connections) return null;
  const latest = await readLatestBoundaryRound(ctx, call._id);
  if (latest.invalid) return null;
  return { environment, call: room.call, room, role, connections, latest: latest.round };
}

type TerminalReason = Exclude<Round["terminalReason"], undefined>;

function terminalReasonFor(
  round: Round,
  connections: Connections,
  timestamp: number,
): TerminalReason {
  if (timestamp >= round.expiresAt) return "expired";
  if (connections.remote === null || connections.child === null) return "connection_lost";
  return "connection_replaced";
}

async function audit(
  ctx: MutationCtx,
  actorUserId: Id<"users"> | undefined,
  action: "begin" | "acknowledge" | "cancel" | "recover" | "expire",
  roundId: Id<"chapterBoundaryRounds">,
  metadata: {
    callId: Id<"callSessions">;
    boundaryVersion: number;
    phase: ChapterBoundaryPhase;
    role?: ChapterBoundaryRole;
    reason?: Round["terminalReason"];
  },
  timestamp: number,
) {
  await ctx.db.insert("auditLogs", {
    actorUserId,
    action: `chapter_boundary.${action}`,
    targetType: "chapter_boundary_round",
    targetId: roundId,
    metadata,
    createdAt: timestamp,
  });
}

async function scheduleExpiry(ctx: MutationCtx, callId: Id<"callSessions">, expiresAt: number) {
  await ctx.scheduler.runAt(expiresAt, expireMutation, { callId });
}

async function writeReceipt(
  ctx: MutationCtx,
  args: ChapterBoundaryCommandArgs,
  adultId: Id<"users">,
  deviceId: Id<"trustedDevices">,
  resultBoundaryVersion: number,
  resultPhase: ChapterBoundaryPhase,
  timestamp: number,
) {
  await ctx.db.insert("chapterBoundaryReceipts", {
    callId: args.callId,
    adultId,
    deviceId,
    participantSid: args.participantSid,
    requestId: args.requestId,
    command: args.command,
    expectedCallVersion: args.expectedCallVersion,
    expectedAuthorityRevision: args.expectedAuthorityRevision,
    expectedBoundaryVersion: args.expectedBoundaryVersion,
    resultCallVersion: args.expectedCallVersion,
    resultAuthorityRevision: args.expectedAuthorityRevision,
    resultBoundaryVersion,
    resultPhase,
    createdAt: timestamp,
  });
}

function receiptMatches(
  receipt: Receipt,
  args: ChapterBoundaryCommandArgs,
  adultId: Id<"users">,
  deviceId: Id<"trustedDevices">,
): boolean {
  return (
    receipt.adultId === adultId &&
    receipt.deviceId === deviceId &&
    receipt.participantSid === args.participantSid &&
    receipt.requestId === args.requestId &&
    receipt.command === args.command &&
    receipt.expectedCallVersion === args.expectedCallVersion &&
    receipt.expectedAuthorityRevision === args.expectedAuthorityRevision &&
    receipt.expectedBoundaryVersion === args.expectedBoundaryVersion
  );
}

/**
 * Terminally invalidates a stored round that is no longer live. The acknowledgement evidence is
 * retained; only the phase and terminal reason change.
 */
async function invalidateRound(
  ctx: MutationCtx,
  round: Round,
  reason: TerminalReason,
  timestamp: number,
) {
  if (round.phase === "RECOVERING") return;
  await ctx.db.patch(round._id, {
    phase: "RECOVERING",
    terminalAt: timestamp,
    terminalReason: reason,
    updatedAt: timestamp,
  });
  await audit(
    ctx,
    undefined,
    "recover",
    round._id,
    {
      callId: round.callId,
      boundaryVersion: round.boundaryVersion,
      phase: "recovering",
      reason,
    },
    timestamp,
  );
}

/** Authenticated read. Unavailable, stale, ambiguous or expired evidence returns `null`. */
export async function readChapterBoundary(
  ctx: QueryCtx,
  args: ChapterBoundaryReadArgs,
): Promise<ChapterBoundaryView | null> {
  const environment = sandboxEnvironment();
  if (!environment || !validParticipantSid(args.participantSid)) return null;
  const timestamp = Date.now();

  let device: Doc<"trustedDevices">;
  try {
    ({ device } = await requireChapterActingDevice(ctx, environment, args.callId));
  } catch (error) {
    if (error instanceof DomainError || error instanceof ConvexError) return null;
    throw error;
  }

  const state = await loadBoundaryState(ctx, environment, device, args.callId, timestamp);
  if (!state) return null;
  return boundaryView(state, args.participantSid, timestamp);
}

export async function commandChapterBoundary(
  ctx: MutationCtx,
  args: ChapterBoundaryCommandArgs,
): Promise<ChapterBoundaryView | null> {
  const environment = sandboxEnvironment();
  if (!environment || !validCommandArgs(args)) return null;
  const timestamp = Date.now();

  let adult: Doc<"users">;
  let device: Doc<"trustedDevices">;
  try {
    ({ adult, device } =
      args.command === "begin"
        ? await actingAdultDevice(ctx, environment)
        : await requireChapterActingDevice(ctx, environment, args.callId));
  } catch (error) {
    if (error instanceof DomainError || error instanceof ConvexError) return null;
    throw error;
  }

  const call = await ctx.db.get(args.callId);
  if (
    !call ||
    call.schemaVersion !== 1 ||
    call.environment !== environment ||
    !call.open ||
    call.status !== "HANDOFF_CONFIRMED" ||
    call.version !== args.expectedCallVersion ||
    call.authorityRevision !== args.expectedAuthorityRevision
  ) {
    return null;
  }
  if (!roleFor(call, device)) return null;

  const receipts = await ctx.db
    .query("chapterBoundaryReceipts")
    .withIndex("by_call_device_request", (q) =>
      q.eq("callId", call._id).eq("deviceId", device._id).eq("requestId", args.requestId),
    )
    .take(2);
  if (receipts.length > 1) return null;
  const receipt = receipts[0];
  if (receipt) {
    if (!receiptMatches(receipt, args, adult._id, device._id)) return null;
    if (
      receipt.resultCallVersion !== call.version ||
      receipt.resultAuthorityRevision !== call.authorityRevision
    ) {
      return null;
    }
    const state = await loadBoundaryState(ctx, environment, device, call._id, timestamp);
    if (!state) return null;
    const view = boundaryView(state, args.participantSid, timestamp);
    if (!view || view.boundaryVersion !== receipt.resultBoundaryVersion) return null;
    return view;
  }

  const state = await loadBoundaryState(ctx, environment, device, call._id, timestamp);
  if (!state) return null;
  const current = boundaryView(state, args.participantSid, timestamp);
  if (!current) return null;
  if (current.boundaryVersion !== args.expectedBoundaryVersion) return null;
  if (current.phase === "waiting") return null;

  switch (args.command) {
    case "begin": {
      if (state.role !== "remote") return null;
      if (current.phase !== "available" && current.phase !== "recovering") return null;
      if (state.connections.remote === null || state.connections.child === null) return null;

      const latest = state.latest;
      if (latest && latest.phase !== "RECOVERING") {
        await invalidateRound(
          ctx,
          latest,
          terminalReasonFor(latest, state.connections, timestamp),
          timestamp,
        );
      }
      const boundaryVersion = (latest?.boundaryVersion ?? 0) + 1;
      const expiresAt = timestamp + chapterBoundaryRoundTtlMs;
      const roundId = await ctx.db.insert("chapterBoundaryRounds", {
        schemaVersion: 1,
        environment: state.environment,
        callId: state.call._id,
        chapterId: state.room.chapter._id,
        handoffId: state.room.handoff._id,
        mediaId: state.room.media._id,
        provisionIntentId: state.room.provision._id,
        boundaryVersion,
        callVersion: state.call.version,
        authorityRevision: state.call.authorityRevision,
        noticeVersion: state.room.handoff.noticeVersion,
        phase: "ANNOUNCING",
        announcedByRole: "remote",
        announcedByAdultId: state.call.callerAdultId,
        announcedByDeviceId: state.call.callerDeviceId,
        remoteConnectionId: state.connections.remote,
        childConnectionId: state.connections.child,
        expiresAt,
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      await scheduleExpiry(ctx, state.call._id, expiresAt);
      await audit(
        ctx,
        adult._id,
        "begin",
        roundId,
        {
          callId: state.call._id,
          boundaryVersion,
          phase: "announcing",
          role: "remote",
        },
        timestamp,
      );
      await writeReceipt(
        ctx,
        args,
        adult._id,
        device._id,
        boundaryVersion,
        "announcing",
        timestamp,
      );
      return {
        ...baseView(state),
        phase: "announcing",
        boundaryVersion,
        acknowledgedByMe: false,
        acknowledgedByPeer: false,
        expiresAt,
      };
    }

    case "acknowledge": {
      if (current.phase !== "announcing" && current.phase !== "acknowledged") return null;
      const round = state.latest;
      if (!round) return null;
      const mineAlready =
        state.role === "remote"
          ? round.remoteAcknowledgedAt !== undefined
          : round.childAcknowledgedAt !== undefined;
      if (current.phase === "acknowledged") {
        if (!mineAlready) return null;
        await writeReceipt(
          ctx,
          args,
          adult._id,
          device._id,
          round.boundaryVersion,
          "acknowledged",
          timestamp,
        );
        return current;
      }
      if (mineAlready) {
        await writeReceipt(
          ctx,
          args,
          adult._id,
          device._id,
          round.boundaryVersion,
          "announcing",
          timestamp,
        );
        return current;
      }

      const peerAlready =
        state.role === "remote"
          ? round.childAcknowledgedAt !== undefined
          : round.remoteAcknowledgedAt !== undefined;
      const acknowledged = peerAlready;
      const patch =
        state.role === "remote"
          ? {
              remoteAcknowledgedAt: timestamp,
              remoteAckConnectionId: args.participantSid,
              updatedAt: timestamp,
              ...(acknowledged
                ? { phase: "ACKNOWLEDGED" as const, acknowledgedAt: timestamp }
                : {}),
            }
          : {
              childAcknowledgedAt: timestamp,
              childAckConnectionId: args.participantSid,
              updatedAt: timestamp,
              ...(acknowledged
                ? { phase: "ACKNOWLEDGED" as const, acknowledgedAt: timestamp }
                : {}),
            };
      await ctx.db.patch(round._id, patch);
      await audit(
        ctx,
        adult._id,
        "acknowledge",
        round._id,
        {
          callId: state.call._id,
          boundaryVersion: round.boundaryVersion,
          phase: acknowledged ? "acknowledged" : "announcing",
          role: state.role,
        },
        timestamp,
      );
      await writeReceipt(
        ctx,
        args,
        adult._id,
        device._id,
        round.boundaryVersion,
        acknowledged ? "acknowledged" : "announcing",
        timestamp,
      );
      return {
        ...baseView(state),
        phase: acknowledged ? "acknowledged" : "announcing",
        boundaryVersion: round.boundaryVersion,
        acknowledgedByMe: true,
        acknowledgedByPeer: acknowledged,
        expiresAt: round.expiresAt,
      };
    }

    case "cancel": {
      if (
        current.phase !== "announcing" &&
        current.phase !== "acknowledged" &&
        current.phase !== "recovering"
      ) {
        return null;
      }
      const round = state.latest;
      if (!round) return null;
      if (current.phase === "recovering") {
        if (round.phase !== "RECOVERING") {
          await invalidateRound(
            ctx,
            round,
            terminalReasonFor(round, state.connections, timestamp),
            timestamp,
          );
        }
        await writeReceipt(
          ctx,
          args,
          adult._id,
          device._id,
          round.boundaryVersion,
          "recovering",
          timestamp,
        );
        return current;
      }

      await ctx.db.patch(round._id, {
        phase: "RECOVERING",
        terminalAt: timestamp,
        terminalReason: "cancelled",
        cancelledByRole: state.role,
        cancelledByAdultId: adult._id,
        updatedAt: timestamp,
      });
      await audit(
        ctx,
        adult._id,
        "cancel",
        round._id,
        {
          callId: state.call._id,
          boundaryVersion: round.boundaryVersion,
          phase: "recovering",
          role: state.role,
          reason: "cancelled",
        },
        timestamp,
      );
      await writeReceipt(
        ctx,
        args,
        adult._id,
        device._id,
        round.boundaryVersion,
        "recovering",
        timestamp,
      );
      return {
        ...baseView(state),
        phase: "recovering",
        boundaryVersion: round.boundaryVersion,
        acknowledgedByMe: false,
        acknowledgedByPeer: false,
        expiresAt: null,
      };
    }

    default:
      return null;
  }
}

/**
 * Scheduled expiry. It only transitions a current round whose server-recorded deadline has passed,
 * accepts no caller identity or content, and is safe if an older schedule fires after a newer round
 * began.
 */
export async function expireChapterBoundary(
  ctx: MutationCtx,
  args: ChapterBoundaryExpiryArgs,
): Promise<boolean> {
  const environment = sandboxEnvironment();
  if (!environment) return false;
  const timestamp = Date.now();
  const call = await ctx.db.get(args.callId);
  if (!call || call.schemaVersion !== 1 || call.environment !== environment) return false;

  const latest = await readLatestBoundaryRound(ctx, args.callId);
  const round = latest.round;
  if (latest.invalid || !round) return false;
  if (round.environment !== environment || round.callId !== call._id) return false;
  if (round.phase !== "ANNOUNCING" && round.phase !== "ACKNOWLEDGED") return false;
  if (!usableTimestamp(round.expiresAt) || timestamp < round.expiresAt) return false;

  await ctx.db.patch(round._id, {
    phase: "RECOVERING",
    terminalAt: timestamp,
    terminalReason: "expired",
    updatedAt: timestamp,
  });
  await audit(
    ctx,
    undefined,
    "expire",
    round._id,
    {
      callId: round.callId,
      boundaryVersion: round.boundaryVersion,
      phase: "recovering",
      reason: "expired",
    },
    timestamp,
  );
  return true;
}
