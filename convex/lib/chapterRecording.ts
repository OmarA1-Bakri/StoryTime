import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { vaultStorageState } from "../../packages/validators/src/chapterVault";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import {
  boundaryRoundBindsRoom,
  boundaryRoundIsLive,
  hasFreshRecordingAuthority,
  readChapterConnections,
  readLatestBoundaryRound,
  type BoundaryConnections,
} from "./chapterBoundary";
import {
  chapterPresenceReadLimit,
  hasCurrentChapterAuthority,
  resolveCompletedChapterRoom,
  resolveRecordedChapterRoom,
  type RecordedChapterRoom,
} from "./chapterPresence";
import { enqueueChapterShutdownForCall, wakeChapterFinalization } from "./chapterShutdown";
import { reserveChapterCredit } from "./chapterCredits";
import { readFamilyVaultStorage } from "./chapterVault";
import { actingAdultDevice, allowedChapterStatuses } from "./calls";
import { readActiveChildModeLock, requireChapterActingDevice } from "./childMode";
import { recordChildSafetyAlert } from "./childSafetyAlerts";
import { readProfileConsentAuthority } from "./consentGrants";
import { DomainError } from "./errors";
import { currentRecordingNoticeVersion } from "./recordingDecisions";
import { segmentSummary, stopSegments } from "./chapterSegments";
import { chapterHardLimitMs } from "./chapterSetupTables";
import { interruptChapterTurns, lockTurnsAtHardEnd, resumeChapterTurns } from "./chapterTurns";
import { persistedBinding, type VerifiedChapterRoomBinding } from "./chapterProvision";

type Call = Doc<"callSessions">;
type Chapter = Doc<"chapters">;
type Recording = Doc<"chapterRecordings">;
type Receipt = Doc<"chapterRecordingReceipts">;
type Context = QueryCtx | MutationCtx;
type Role = "remote" | "child";
type Failure = "invalid" | "conflict" | "unavailable";
type RunningPhase = Extract<
  ChapterRecordingPhase,
  "starting" | "recording" | "degraded" | "recovering"
>;

export type ChapterRecordingPhase =
  "off" | "starting" | "recording" | "degraded" | "recovering" | "stopping" | "stopped";

/**
 * The exact client-visible recording projection. It contains no room name, room SID, participant
 * identity, profile, family, adult or device. `boundaryVersion` is the acknowledged announcement
 * round the recording was authorized by; `activeStreams` counts provider-confirmed active egress
 * streams, never requested ones.
 */
export type ChapterRecordingView = {
  callId: Id<"callSessions">;
  version: number;
  authorityRevision: number;
  boundaryVersion: number;
  role: Role;
  phase: ChapterRecordingPhase;
  canPublish: boolean;
  canStart: boolean;
  canStop: boolean;
  activeStreams: number;
};

export type ChapterRecordingReadArgs = {
  callId: Id<"callSessions">;
  participantSid: string;
};

export type ChapterRecordingCommandArgs = {
  callId: Id<"callSessions">;
  participantSid: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  expectedBoundaryVersion: number;
  requestId: string;
  command: "start" | "stop" | "help";
};

export type ActivationLease = {
  recordingId: Id<"chapterRecordings">;
  attempt: number;
  requestId: string;
  binding: VerifiedChapterRoomBinding;
  remoteParticipantSid: string;
  childParticipantSid: string;
};

export type RecordingProviderOutcome = { kind: "confirmed" } | { kind: "failed"; reason: Failure };

export const chapterRecordingReadLimit = 65;
export const recordingActivationMaxAttempts = 4;
export const recordingActivationLeaseMs = 30_000;
export const recordingProviderTimeoutMs = 5_000;
export const recordingSetupTimeoutMs = 90_000;
export const recordingGraceMs = 60_000;

const runningRecordingPhases = ["starting", "recording", "degraded", "recovering"] as const;
const timedChapterStatuses = new Set<Chapter["status"]>([
  "RECORDING_STARTING",
  "SETUP_IN_PROGRESS",
  "SEED_LOCKED",
  "STORY_ACTIVE",
  "CHECKPOINT",
]);

const participantSidPattern = /^PA_[A-Za-z0-9_-]{1,120}$/;
const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const opaqueIdPattern = /^[A-Za-z0-9_-]{1,256}$/;
const roomSidPattern = /^[A-Za-z0-9_-]{1,256}$/;
const chapterRoomNamePattern = /^st-chapter-(?:development|test)-[0-9a-f]{40}$/;
const remoteParticipantPattern = /^chapter-remote-[0-9a-f]{40}$/;
const childParticipantPattern = /^chapter-child-[0-9a-f]{40}$/;
const supervisorParticipantPattern = /^nearby-[A-Za-z0-9_-]{1,400}$/;
const serviceSecretPattern = /^[!-~]{32,256}$/;
const maxResponseBytes = 8_192;

/** Chapter states a participant may still observe after the call has become terminal. */
const terminalChapterStatuses = new Set<Chapter["status"]>([
  "FINALIZING",
  "RECOVERING",
  "STOPPED",
  "COMPOSING",
  "READY",
]);

const refreshRef = makeFunctionReference<"mutation", { recordingId: Id<"chapterRecordings"> }>(
  "chapterRecording:refresh",
);
const activateRef = makeFunctionReference<"action", { recordingId: Id<"chapterRecordings"> }>(
  "chapterRecording:activate",
);
const revokeRef = makeFunctionReference<"action", { recordingId: Id<"chapterRecordings"> }>(
  "chapterRecording:revoke",
);
const expireRef = makeFunctionReference<"mutation", { recordingId: Id<"chapterRecordings"> }>(
  "chapterRecording:expire",
);
const hardEndRef = makeFunctionReference<"mutation", { recordingId: Id<"chapterRecordings"> }>(
  "chapterTurns:hardEnd",
);

function sandboxEnvironment(): Call["environment"] | null {
  const environment = process.env.APP_ENV;
  return environment === "development" || environment === "test" ? environment : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** RFC 4122 v4 request IDs from the sandbox-safe Web Crypto random source. */
function newRequestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function validVersion(value: number, minimum: number) {
  return Number.isSafeInteger(value) && value >= minimum;
}

function validParticipantSid(value: string) {
  return participantSidPattern.test(value);
}

function validCommandArgs(args: ChapterRecordingCommandArgs) {
  return (
    requestIdPattern.test(args.requestId) &&
    validParticipantSid(args.participantSid) &&
    validVersion(args.expectedCallVersion, 1) &&
    validVersion(args.expectedAuthorityRevision, 1) &&
    validVersion(args.expectedBoundaryVersion, 0) &&
    (args.command === "start" || args.command === "stop" || args.command === "help")
  );
}

function roleFor(call: Call, device: Doc<"trustedDevices">): Role | null {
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

function roleSid(recording: Recording, role: Role) {
  return role === "remote" ? recording.remoteParticipantSid : recording.childParticipantSid;
}

function roleIdentity(room: RecordedChapterRoom, role: Role) {
  return role === "remote" ? room.media.remoteParticipantId : room.media.childParticipantId;
}

async function authenticated(
  ctx: Context,
  callId: Id<"callSessions">,
): Promise<{
  environment: Call["environment"];
  adult: Doc<"users">;
  device: Doc<"trustedDevices">;
} | null> {
  const environment = sandboxEnvironment();
  if (!environment) return null;
  try {
    return { environment, ...(await requireChapterActingDevice(ctx, environment, callId)) };
  } catch (error) {
    if (error instanceof DomainError || error instanceof ConvexError) return null;
    throw error;
  }
}

function bindingMatchesRoom(binding: Recording["binding"], room: RecordedChapterRoom) {
  const expected = room.binding;
  return (
    binding.environment === expected.environment &&
    binding.callId === expected.callId &&
    binding.chapterId === expected.chapterId &&
    binding.authorityRevision === expected.authorityRevision &&
    binding.chapterRoomName === expected.chapterRoomName &&
    binding.roomSid === expected.roomSid &&
    binding.remoteParticipantId === expected.remoteParticipantId &&
    binding.childParticipantId === expected.childParticipantId &&
    binding.supervisorParticipantId === expected.supervisorParticipantId
  );
}

function recordingMatchesChain(recording: Recording, room: RecordedChapterRoom) {
  return (
    recording.schemaVersion === 1 &&
    recording.callId === room.call._id &&
    recording.chapterId === room.chapter._id &&
    bindingMatchesRoom(recording.binding, room) &&
    validVersion(recording.boundaryVersion, 1) &&
    validVersion(recording.startCallVersion, 1) &&
    validVersion(recording.startAuthorityRevision, 1) &&
    recording.startCallVersion <= room.call.version &&
    recording.startAuthorityRevision <= room.call.authorityRevision &&
    validVersion(recording.version, 1) &&
    validParticipantSid(recording.remoteParticipantSid) &&
    validParticipantSid(recording.childParticipantSid) &&
    recording.remoteParticipantSid !== recording.childParticipantSid
  );
}

async function readRecordingRows(ctx: Context, callId: Id<"callSessions">) {
  const rows = await ctx.db
    .query("chapterRecordings")
    .withIndex("by_call", (q) => q.eq("callId", callId))
    .take(2);
  return rows.length === 1 ? rows[0] : null;
}

/**
 * Reads the latest signed connection per chapter participant for a call that has already advanced
 * into recording. Evidence from before the transition remains valid if it names the same room,
 * participant identity and current authority revision; the latest event per connection decides
 * presence. Ambiguous evidence fails closed.
 */
export async function readRecordingConnections(
  ctx: Context,
  room: RecordedChapterRoom,
  timestamp: number,
): Promise<BoundaryConnections | null> {
  const rows = await ctx.db
    .query("chapterPresence")
    .withIndex("by_call", (q) => q.eq("callId", room.call._id))
    .take(chapterPresenceReadLimit);
  if (rows.length >= chapterPresenceReadLimit) return null;
  const latest = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    const identity = roleIdentity(room, row.role);
    if (
      row.schemaVersion !== 1 ||
      row.environment !== room.environment ||
      row.callId !== room.call._id ||
      row.chapterId !== room.chapter._id ||
      row.provisionIntentId !== room.provision._id ||
      row.roomName !== room.media.chapterRoomName ||
      row.roomSid !== room.provision.roomSid ||
      row.callVersion > room.call.version ||
      row.authorityRevision !== room.call.authorityRevision ||
      row.identity !== identity ||
      !validParticipantSid(row.connectionId) ||
      !Number.isSafeInteger(row.occurredAt) ||
      row.occurredAt > timestamp
    ) {
      return null;
    }
    const previous = latest.get(row.connectionId);
    if (
      !previous ||
      row.occurredAt > previous.occurredAt ||
      (row.occurredAt === previous.occurredAt && row.kind === "left")
    ) {
      latest.set(row.connectionId, row);
    }
  }
  const joined: Record<Role, Set<string>> = { remote: new Set(), child: new Set() };
  for (const row of latest.values()) {
    if (row.kind === "joined") joined[row.role].add(row.connectionId);
  }
  if (joined.remote.size > 1 || joined.child.size > 1) return null;
  return { remote: [...joined.remote][0] ?? null, child: [...joined.child][0] ?? null };
}

async function currentAcknowledgedRound(
  ctx: Context,
  room: Awaited<ReturnType<typeof resolveCompletedChapterRoom>>,
  connections: BoundaryConnections,
  timestamp: number,
) {
  if (!room) return null;
  const latest = await readLatestBoundaryRound(ctx, room.call._id);
  const round = latest.round;
  if (latest.invalid || !round) return null;
  if (round.phase !== "ACKNOWLEDGED") return null;
  if (!boundaryRoundBindsRoom(round, room)) return null;
  if (!boundaryRoundIsLive(round, connections, timestamp)) return null;
  if (round.callVersion !== room.call.version) return null;
  if (round.authorityRevision !== room.call.authorityRevision) return null;
  return round;
}

async function activeStreamsFor(ctx: Context, recording: Recording | null) {
  if (!recording) return 0;
  return (await segmentSummary(ctx, recording._id)).activeStreams;
}

function recordingPhase(recording: Recording | null): ChapterRecordingPhase {
  return recording?.phase ?? "off";
}

function canPublishFor(
  call: Call,
  recording: Recording | null,
  role: Role,
  connections: BoundaryConnections | null,
) {
  if (!recording) return false;
  if (call.status !== "ACTIVE" && call.status !== "RECONNECTING") return false;
  if (!["starting", "recording", "degraded", "recovering"].includes(recording.phase)) return false;
  if (recording.activation.status !== "confirmed") return false;
  if (recording.activation.remoteParticipantSid !== recording.remoteParticipantSid) return false;
  if (recording.activation.childParticipantSid !== recording.childParticipantSid) return false;
  return connections?.[role] === roleSid(recording, role);
}

function canStopFor(
  call: Call,
  recording: Recording | null,
  role: Role,
  connections: BoundaryConnections | null,
) {
  if (!recording) return false;
  if (call.status !== "ACTIVE" && call.status !== "RECONNECTING") return false;
  if (!["starting", "recording", "degraded", "recovering"].includes(recording.phase)) return false;
  return connections?.[role] === roleSid(recording, role);
}

async function viewFor(
  ctx: Context,
  call: Call,
  recording: Recording | null,
  role: Role,
  boundaryVersion: number,
  connections: BoundaryConnections | null,
  canStart: boolean,
): Promise<ChapterRecordingView> {
  const activeStreams = await activeStreamsFor(ctx, recording);
  return {
    callId: call._id,
    version: call.version,
    authorityRevision: call.authorityRevision,
    boundaryVersion,
    role,
    phase: recordingPhase(recording),
    canPublish: canPublishFor(call, recording, role, connections),
    canStart,
    canStop: canStopFor(call, recording, role, connections),
    activeStreams,
  };
}

async function stoppedBindingStillExact(
  ctx: Context,
  recording: Recording,
  call: Call,
  chapter: Chapter,
) {
  const provisions = await ctx.db
    .query("chapterProvisionIntents")
    .withIndex("by_chapter", (q) => q.eq("chapterId", chapter._id))
    .take(2);
  if (provisions.length !== 1) return false;
  const provision = provisions[0];
  if (
    provision.status !== "COMPLETED" ||
    provision.operation !== "verify" ||
    provision.callId !== call._id ||
    provision.chapterId !== chapter._id ||
    provision.fenceReason !== undefined ||
    provision.reconciledAt !== undefined
  ) {
    return false;
  }
  const binding = persistedBinding(provision);
  if (!binding) return false;
  return (
    binding.environment === recording.binding.environment &&
    binding.callId === recording.binding.callId &&
    binding.chapterId === recording.binding.chapterId &&
    binding.authorityRevision === recording.binding.authorityRevision &&
    binding.chapterRoomName === recording.binding.chapterRoomName &&
    binding.roomSid === recording.binding.roomSid &&
    binding.remoteParticipantId === recording.binding.remoteParticipantId &&
    binding.childParticipantId === recording.binding.childParticipantId &&
    binding.supervisorParticipantId === recording.binding.supervisorParticipantId
  );
}

/**
 * Authenticated read. It returns null for any denial, stale/ambiguous evidence or an impossible
 * recording binding; it never repairs or creates state. `off` is returned for an eligible
 * handoff-confirmed call before the remote adult starts recording. A stopping/stopped recording
 * remains observable to its original device after the call becomes terminal, using the persisted
 * room binding and role SID; it grants no media, start or stop capability.
 */
export async function readChapterRecording(
  ctx: Context,
  args: ChapterRecordingReadArgs,
): Promise<ChapterRecordingView | null> {
  const auth = await authenticated(ctx, args.callId);
  if (!auth || !validParticipantSid(args.participantSid)) return null;
  const timestamp = Date.now();

  const call = await ctx.db.get(args.callId);
  if (
    !call ||
    call.schemaVersion !== 1 ||
    call.environment !== auth.environment ||
    (call.status !== "HANDOFF_CONFIRMED" &&
      call.status !== "ACTIVE" &&
      call.status !== "RECONNECTING" &&
      call.status !== "ENDING" &&
      call.status !== "ENDED" &&
      call.status !== "CANCELLED" &&
      call.status !== "FAILED")
  ) {
    return null;
  }
  const role = roleFor(call, auth.device);
  if (!role) return null;
  const chapter = await ctx.db.get(call.chapterId);
  if (
    !chapter ||
    chapter.schemaVersion !== 1 ||
    chapter.familyId !== call.familyId ||
    chapter.profileId !== call.profileId ||
    (call.status === "ENDED" || call.status === "CANCELLED" || call.status === "FAILED"
      ? !terminalChapterStatuses.has(chapter.status)
      : !allowedChapterStatuses(call).includes(chapter.status))
  ) {
    return null;
  }
  const recording = await readRecordingRows(ctx, call._id);

  if (!call.open) {
    if (
      !recording ||
      (recording.phase !== "stopping" && recording.phase !== "stopped") ||
      args.participantSid !== roleSid(recording, role) ||
      !(await stoppedBindingStillExact(ctx, recording, call, chapter))
    ) {
      return null;
    }
    return viewFor(ctx, call, recording, role, recording.boundaryVersion, null, false);
  }
  if (call.status === "ENDED" || call.status === "CANCELLED" || call.status === "FAILED") {
    return null;
  }

  if (recording) {
    const room = await resolveRecordedChapterRoom(ctx, call._id);
    const settled = recording.phase === "stopping" || recording.phase === "stopped";
    if (!room) {
      if (
        !settled ||
        args.participantSid !== roleSid(recording, role) ||
        !(await stoppedBindingStillExact(ctx, recording, call, chapter))
      ) {
        return null;
      }
      return viewFor(ctx, call, recording, role, recording.boundaryVersion, null, false);
    }
    if (!recordingMatchesChain(recording, room)) return null;
    const connections = await readRecordingConnections(ctx, room, timestamp);
    const own = connections?.[role] ?? null;
    if (
      own !== args.participantSid &&
      !(settled && roleSid(recording, role) === args.participantSid)
    ) {
      return null;
    }
    return viewFor(ctx, call, recording, role, recording.boundaryVersion, connections, false);
  }

  if (call.status !== "HANDOFF_CONFIRMED") return null;
  const room = await resolveCompletedChapterRoom(ctx, { callId: call._id });
  if (!room) return null;
  const connections = await readChapterConnections(ctx, room, timestamp);
  if (!connections || connections[role] !== args.participantSid) return null;
  const round = await currentAcknowledgedRound(ctx, room, connections, timestamp);
  const canStart =
    role === "remote" &&
    round !== null &&
    connections.remote !== null &&
    connections.child !== null &&
    (await hasFreshRecordingAuthority(ctx, room, timestamp));
  return viewFor(ctx, call, null, role, round?.boundaryVersion ?? 0, connections, canStart);
}

function receiptMatches(
  receipt: Receipt,
  args: ChapterRecordingCommandArgs,
  adultId: Id<"users">,
  deviceId: Id<"trustedDevices">,
) {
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

async function readReceipts(
  ctx: Context,
  callId: Id<"callSessions">,
  deviceId: Id<"trustedDevices">,
  requestId: string,
) {
  const rows = await ctx.db
    .query("chapterRecordingReceipts")
    .withIndex("by_call_device_request", (q) =>
      q.eq("callId", callId).eq("deviceId", deviceId).eq("requestId", requestId),
    )
    .take(2);
  return rows.length === 1 ? rows[0] : null;
}

async function writeReceipt(
  ctx: MutationCtx,
  args: ChapterRecordingCommandArgs,
  adultId: Id<"users">,
  deviceId: Id<"trustedDevices">,
  result: Pick<
    ChapterRecordingView,
    "version" | "authorityRevision" | "boundaryVersion" | "phase" | "activeStreams"
  >,
  timestamp: number,
) {
  await ctx.db.insert("chapterRecordingReceipts", {
    callId: args.callId,
    adultId,
    deviceId,
    participantSid: args.participantSid,
    requestId: args.requestId,
    command: args.command,
    expectedCallVersion: args.expectedCallVersion,
    expectedAuthorityRevision: args.expectedAuthorityRevision,
    expectedBoundaryVersion: args.expectedBoundaryVersion,
    resultCallVersion: result.version,
    resultAuthorityRevision: result.authorityRevision,
    resultBoundaryVersion: result.boundaryVersion,
    resultPhase: result.phase,
    resultActiveStreams: result.activeStreams,
    createdAt: timestamp,
  });
}

async function auditRecording(
  ctx: MutationCtx,
  actorUserId: Id<"users"> | undefined,
  action:
    | "chapter_recording.started"
    | "chapter_recording.hard_end"
    | "chapter_recording.stopping"
    | "chapter_recording.stopped"
    | "chapter_recording.degraded"
    | "chapter_recording.reconnected"
    | "chapter_recording.activated"
    | "chapter_recording.activation_failed"
    | "chapter_recording.revoked"
    | "chapter_recording.revocation_failed",
  recordingId: Id<"chapterRecordings">,
  metadata: Record<string, string | number | boolean | undefined>,
  timestamp: number,
) {
  await ctx.db.insert("auditLogs", {
    actorUserId,
    action,
    targetType: "chapter_recording",
    targetId: recordingId,
    metadata,
    createdAt: timestamp,
  });
}

function activationDue(attempt: number, now: number) {
  return now + Math.min(1_000 * 2 ** Math.max(0, attempt - 1), 15_000);
}

async function scheduleActivation(
  ctx: MutationCtx,
  recordingId: Id<"chapterRecordings">,
  at: number,
) {
  await ctx.scheduler.runAt(at, activateRef, { recordingId });
}

async function scheduleRevocation(
  ctx: MutationCtx,
  recordingId: Id<"chapterRecordings">,
  at: number,
) {
  await ctx.scheduler.runAt(at, revokeRef, { recordingId });
}

async function scheduleRefresh(ctx: MutationCtx, recordingId: Id<"chapterRecordings">, at: number) {
  await ctx.scheduler.runAt(at, refreshRef, { recordingId });
}

function revokedIntent(now: number) {
  return {
    requestId: newRequestId(),
    status: "pending" as const,
    attempt: 0,
    dueAt: now,
  };
}

/**
 * Shared stop transition for explicit stop/help, recorded authority loss and missed recovery.
 * It blocks new work by moving the call to ENDING, finalizes the chapter, stops every open segment,
 * queues a provider permission revocation and enqueues exact room teardown. It is idempotent once
 * the recording is stopping/stopped.
 */
async function beginStop(
  ctx: MutationCtx,
  call: Call,
  chapter: Chapter,
  recording: Recording,
  now: number,
  trigger: "stop" | "recovery" | "device",
  actor: {
    adultId?: Id<"users">;
    deviceId?: Id<"trustedDevices">;
    revokedDeviceId?: Id<"trustedDevices">;
  } = {},
) {
  await interruptChapterTurns(ctx, call, recording, now, true);
  if (recording.phase === "stopping" || recording.phase === "stopped") {
    await stopSegments(ctx, recording._id, now);
    return { call, chapter, recording };
  }
  const activation =
    recording.activation.status === "pending" || recording.activation.status === "failed"
      ? {
          ...recording.activation,
          status: "failed" as const,
          failedAt: recording.activation.failedAt ?? now,
          leaseUntil: undefined,
          dueAt: now,
        }
      : recording.activation;
  // Never revoke before an in-flight activation can no longer grant permissions. The revocation
  // becomes eligible one second after the activation lease expires, or immediately once there is
  // no running activation.
  const revokeNotBefore =
    activation.status === "running" ? (activation.leaseUntil ?? now) + 1_000 : now;
  const revocation =
    recording.revocation?.status === "pending" || recording.revocation?.status === "running"
      ? { ...recording.revocation, dueAt: Math.max(recording.revocation.dueAt, revokeNotBefore) }
      : { ...revokedIntent(now), dueAt: revokeNotBefore };
  const nextRecording: Recording = {
    ...recording,
    phase: "stopping",
    stopRequestedAt: now,
    degradedAt: undefined,
    version: recording.version + 1,
    activation,
    revocation,
  };
  await ctx.db.patch(recording._id, {
    phase: "stopping",
    stopRequestedAt: now,
    version: recording.version + 1,
    activation,
    revocation,
  });
  const nextCall: Call = {
    ...call,
    status: "ENDING",
    open: true,
    version: call.version + 1,
    authorityRevision: call.authorityRevision + 1,
    reconnect: undefined,
    updatedAt: now,
  };
  await ctx.db.patch(call._id, {
    status: "ENDING",
    open: true,
    version: nextCall.version,
    authorityRevision: nextCall.authorityRevision,
    reconnect: undefined,
    updatedAt: now,
  });
  const nextChapter: Chapter =
    chapter.status === "FINALIZING" || chapter.status === "RECOVERING"
      ? { ...chapter, updatedAt: now }
      : {
          ...chapter,
          status: "FINALIZING",
          version: chapter.version + 1,
          updatedAt: now,
        };
  if (nextChapter.version !== chapter.version) {
    await ctx.db.patch(chapter._id, {
      status: nextChapter.status,
      version: nextChapter.version,
      updatedAt: now,
    });
  }
  await stopSegments(ctx, recording._id, now);
  await enqueueChapterShutdownForCall(
    ctx,
    nextCall,
    trigger,
    { adultId: actor.adultId, deviceId: actor.deviceId, revokedDeviceId: actor.revokedDeviceId },
    nextCall.version,
    nextCall.authorityRevision,
    now,
  );
  await scheduleRevocation(ctx, recording._id, revokeNotBefore);
  await wakeChapterFinalization(ctx, recording._id, now);
  await auditRecording(
    ctx,
    actor.adultId,
    "chapter_recording.stopping",
    recording._id,
    { phase: "stopping", boundaryVersion: recording.boundaryVersion, trigger },
    now,
  );
  return { call: nextCall, chapter: nextChapter, recording: nextRecording };
}

/** Called only after verification of the exact active child-mode lock and committed handoff. */
export async function stopRecordingForLockedChild(
  ctx: MutationCtx,
  recording: Recording,
  now: number,
  actor: { adultId: Id<"users">; deviceId: Id<"trustedDevices"> },
): Promise<boolean> {
  const room = await resolveRecordedChapterRoom(ctx, recording.callId);
  if (!room || !recordingMatchesChain(recording, room)) return false;
  const { call, chapter } = room;
  if (call.recipientAdultId !== actor.adultId || call.recipientDeviceId !== actor.deviceId) {
    return false;
  }
  if (recording.phase === "stopping" || recording.phase === "stopped") {
    return call.status === "ENDING";
  }
  const childInitiated = call.status === "ACTIVE" || call.status === "RECONNECTING";
  await beginStop(ctx, call, chapter, recording, now, "stop", actor);
  if (childInitiated) await recordChildSafetyAlert(ctx, call);
  return true;
}

export async function closeTimedRecording(
  ctx: MutationCtx,
  call: Call,
  chapter: Chapter,
  recording: Recording,
  now: number,
  status: "PAUSING" | "ENDING",
  actor?: { adultId: Id<"users">; deviceId: Id<"trustedDevices"> },
) {
  const closing: Chapter = { ...chapter, status, version: chapter.version + 1, updatedAt: now };
  await ctx.db.patch(chapter._id, {
    status,
    version: closing.version,
    updatedAt: now,
  });
  return beginStop(ctx, call, closing, recording, now, actor ? "stop" : "recovery", actor);
}

export async function stopChapterAtHardEnd(ctx: MutationCtx, recording: Recording, now: number) {
  if (
    now < recording.startedAt + chapterHardLimitMs ||
    recording.phase === "stopping" ||
    recording.phase === "stopped"
  ) {
    return false;
  }
  const call = await ctx.db.get(recording.callId);
  const chapter = await ctx.db.get(recording.chapterId);
  if (
    !call?.open ||
    call.environment !== sandboxEnvironment() ||
    call.environment !== recording.binding.environment ||
    (call.status !== "ACTIVE" && call.status !== "RECONNECTING") ||
    !chapter ||
    call.chapterId !== chapter._id ||
    call.familyId !== chapter.familyId ||
    call.profileId !== chapter.profileId ||
    !timedChapterStatuses.has(chapter.status)
  ) {
    return false;
  }
  await lockTurnsAtHardEnd(ctx, call, chapter, recording, now);
  await closeTimedRecording(ctx, call, chapter, recording, now, "ENDING");
  await auditRecording(
    ctx,
    undefined,
    "chapter_recording.hard_end",
    recording._id,
    { phase: "stopping", boundaryVersion: recording.boundaryVersion },
    now,
  );
  return true;
}

/**
 * Immediate device-loss compensation. The revoked bound device makes the current chapter authority
 * invalid at once, so the live recording stops inside the same mutation instead of waiting for a
 * provider webhook or the connection grace period. The canonical stop transition still owns the
 * segment stop, permission revocation and exact room teardown.
 */
export async function stopRecordingForDeviceLoss(
  ctx: MutationCtx,
  call: Call,
  chapter: Chapter,
  recording: Recording,
  now: number,
  actor: {
    adultId?: Id<"users">;
    deviceId?: Id<"trustedDevices">;
    revokedDeviceId?: Id<"trustedDevices">;
  },
): Promise<boolean> {
  if (!call.open || (call.status !== "ACTIVE" && call.status !== "RECONNECTING")) return false;
  if (recording.phase === "stopping" || recording.phase === "stopped") return false;
  await beginStop(ctx, call, chapter, recording, now, "device", actor);
  return true;
}

/**
 * Returns a reconnecting call to ACTIVE only after both roles have current signed connections and
 * the replacement connection SIDs have confirmed renewed permissions. A still-degraded recording,
 * a pending activation or the old (lost) SID never restores the call, and the fixed reconnect
 * deadline is enforced by the caller.
 */
export async function restoreReconnectedCall(
  ctx: MutationCtx,
  call: Call,
  recording: Recording,
  connections: BoundaryConnections,
  now: number,
): Promise<Call | null> {
  const reconnect = call.reconnect;
  if (call.status !== "RECONNECTING" || !reconnect || reconnect.deadlineAt <= now) return null;
  if (recording.activation.status !== "confirmed") return null;
  if (recording.activation.remoteParticipantSid !== recording.remoteParticipantSid) return null;
  if (recording.activation.childParticipantSid !== recording.childParticipantSid) return null;
  if (connections.remote !== recording.remoteParticipantSid) return null;
  if (connections.child !== recording.childParticipantSid) return null;

  await interruptChapterTurns(ctx, call, recording, now, false);
  const version = call.version + 1;
  await ctx.db.patch(call._id, {
    status: "ACTIVE",
    version,
    reconnect: undefined,
    updatedAt: now,
  });
  await ctx.db.insert("auditLogs", {
    action: "chapter.reconnect.restored",
    targetType: "call_session",
    targetId: call._id,
    metadata: { callVersion: version, role: reconnect.role },
    createdAt: now,
  });
  return { ...call, status: "ACTIVE", version, reconnect: undefined, updatedAt: now };
}

/** Command handler for start/stop/help. Returns the exact view or null; duplicate requests replay. */
export async function commandChapterRecording(
  ctx: MutationCtx,
  args: ChapterRecordingCommandArgs,
): Promise<ChapterRecordingView | null> {
  if (!validCommandArgs(args)) return null;
  const environment = sandboxEnvironment();
  if (!environment) return null;
  const timestamp = Date.now();

  let adult: Doc<"users">;
  let device: Doc<"trustedDevices">;
  try {
    ({ adult, device } =
      args.command === "start"
        ? await actingAdultDevice(ctx, environment)
        : await requireChapterActingDevice(ctx, environment, args.callId));
  } catch (error) {
    if (error instanceof DomainError || error instanceof ConvexError) return null;
    throw error;
  }

  const call = await ctx.db.get(args.callId);
  if (!call || call.schemaVersion !== 1 || call.environment !== environment || !call.open) {
    return null;
  }
  const role = roleFor(call, device);
  if (!role) return null;

  // A repeated delivery of the exact command replays the current view even after the command
  // advanced the call version; a different request ID or changed expectations is refused.
  const receipt = await readReceipts(ctx, call._id, device._id, args.requestId);
  if (receipt) {
    if (!receiptMatches(receipt, args, adult._id, device._id)) return null;
    return readChapterRecording(ctx, { callId: call._id, participantSid: args.participantSid });
  }
  if (
    call.version !== args.expectedCallVersion ||
    call.authorityRevision !== args.expectedAuthorityRevision
  ) {
    return null;
  }

  const chapter = await ctx.db.get(call.chapterId);
  if (
    !chapter ||
    chapter.schemaVersion !== 1 ||
    chapter.familyId !== call.familyId ||
    chapter.profileId !== call.profileId
  ) {
    return null;
  }

  if (args.command === "start")
    return startRecording(ctx, call, chapter, role, adult, device, args, timestamp);

  // Both attached roles may stop the recording. Child attribution requires the exact active lock.
  if (call.status !== "ACTIVE" && call.status !== "RECONNECTING") {
    return null;
  }
  const recording = await readRecordingRows(ctx, call._id);
  if (!recording) return null;
  const room = await resolveRecordedChapterRoom(ctx, call._id);
  if (!room || !recordingMatchesChain(recording, room)) return null;
  const connections = await readRecordingConnections(ctx, room, timestamp);
  if (connections?.[role] !== args.participantSid) return null;
  if (recording.boundaryVersion !== args.expectedBoundaryVersion) return null;

  const beforeStopVersion = call.version;
  const next = await beginStop(ctx, call, chapter, recording, timestamp, "stop", {
    adultId: adult._id,
    deviceId: device._id,
  });
  if (role === "child" && next.call.version > beforeStopVersion) {
    const lock = await readActiveChildModeLock(ctx);
    if (
      lock?.callId === call._id &&
      lock.userId === adult._id &&
      lock.deviceId === device._id &&
      lock.handedOffAt === room.handoff.committedAt
    ) {
      await recordChildSafetyAlert(ctx, call);
    }
  }
  const view = await viewFor(
    ctx,
    next.call,
    next.recording,
    role,
    next.recording.boundaryVersion,
    connections,
    false,
  );
  await writeReceipt(ctx, args, adult._id, device._id, view, timestamp);
  return view;
}

async function startRecording(
  ctx: MutationCtx,
  call: Call,
  chapter: Chapter,
  role: Role,
  adult: Doc<"users">,
  device: Doc<"trustedDevices">,
  args: ChapterRecordingCommandArgs,
  timestamp: number,
): Promise<ChapterRecordingView | null> {
  if (role !== "remote") return null;
  if (call.status !== "HANDOFF_CONFIRMED" || chapter.status !== "DRAFT") return null;
  if (await readRecordingRows(ctx, call._id)) return null;

  const room = await resolveCompletedChapterRoom(ctx, { callId: call._id });
  if (!room) return null;
  if (!(await hasFreshRecordingAuthority(ctx, room, timestamp))) return null;
  const connections = await readChapterConnections(ctx, room, timestamp);
  if (!connections || connections.remote !== args.participantSid) return null;
  if (connections.child === null) return null;
  const round = await currentAcknowledgedRound(ctx, room, connections, timestamp);
  if (!round || round.boundaryVersion !== args.expectedBoundaryVersion) return null;
  const binding = room.provision;
  if (
    binding.handoffRevision !== room.handoff.authorityRevision ||
    typeof binding.roomSid !== "string" ||
    !roomSidPattern.test(binding.roomSid) ||
    typeof binding.chapterRoomName !== "string" ||
    !chapterRoomNamePattern.test(binding.chapterRoomName) ||
    binding.chapterRoomName !== room.media.chapterRoomName ||
    binding.remoteParticipantId !== room.media.remoteParticipantId ||
    binding.childParticipantId !== room.media.childParticipantId ||
    binding.supervisorParticipantId !== room.media.supervisorIdentity
  ) {
    return null;
  }
  const verifiedBinding: VerifiedChapterRoomBinding = {
    environment: room.environment,
    callId: call._id,
    chapterId: chapter._id,
    authorityRevision: binding.handoffRevision,
    chapterRoomName: binding.chapterRoomName,
    roomSid: binding.roomSid,
    remoteParticipantId: binding.remoteParticipantId,
    childParticipantId: binding.childParticipantId,
    supervisorParticipantId: binding.supervisorParticipantId,
  };
  if (
    !remoteParticipantPattern.test(verifiedBinding.remoteParticipantId) ||
    !childParticipantPattern.test(verifiedBinding.childParticipantId) ||
    !supervisorParticipantPattern.test(verifiedBinding.supervisorParticipantId)
  ) {
    return null;
  }

  const family = await ctx.db.get(call.familyId);
  if (family?.status !== "active") return null;
  const storage = vaultStorageState(
    await readFamilyVaultStorage(ctx, family, call.environment, timestamp),
  );
  if (storage === "full" || storage === "unavailable") return null;

  // The final credit is held atomically in this same mutation, after every authority and boundary
  // check and immediately before the accepted start writes. A denial writes nothing; once the hold
  // exists there is no remaining branch that can return without committing the start.
  if (!(await reserveChapterCredit(ctx, call, timestamp))) return null;

  const recordingId = await ctx.db.insert("chapterRecordings", {
    schemaVersion: 1,
    callId: call._id,
    chapterId: chapter._id,
    boundaryVersion: round.boundaryVersion,
    phase: "starting",
    remoteParticipantSid: connections.remote,
    childParticipantSid: connections.child,
    binding: verifiedBinding,
    startedAt: timestamp,
    startCallVersion: call.version + 1,
    startAuthorityRevision: call.authorityRevision,
    version: 1,
    activation: {
      requestId: newRequestId(),
      status: "pending",
      attempt: 0,
      dueAt: timestamp,
    },
  });
  const nextCall: Call = {
    ...call,
    status: "ACTIVE",
    version: call.version + 1,
    updatedAt: timestamp,
  };
  await ctx.db.patch(call._id, {
    status: "ACTIVE",
    version: nextCall.version,
    updatedAt: timestamp,
  });
  const nextChapter: Chapter = {
    ...chapter,
    status: "RECORDING_STARTING",
    version: chapter.version + 1,
    updatedAt: timestamp,
  };
  await ctx.db.patch(chapter._id, {
    status: "RECORDING_STARTING",
    version: nextChapter.version,
    updatedAt: timestamp,
  });
  await auditRecording(
    ctx,
    adult._id,
    "chapter_recording.started",
    recordingId,
    { phase: "starting", boundaryVersion: round.boundaryVersion, role },
    timestamp,
  );
  const recording = (await ctx.db.get(recordingId))!;
  const view = await viewFor(
    ctx,
    nextCall,
    recording,
    role,
    recording.boundaryVersion,
    connections,
    false,
  );
  await writeReceipt(ctx, args, adult._id, device._id, view, timestamp);
  await scheduleActivation(ctx, recordingId, timestamp);
  await ctx.scheduler.runAt(timestamp + chapterHardLimitMs, hardEndRef, { recordingId });
  // A start that never produces four confirmed streams must become visibly degraded, never a
  // silent "setup" success.
  await scheduleRefresh(ctx, recordingId, timestamp + recordingSetupTimeoutMs);
  return view;
}

function acceptanceMatches(
  row: Doc<"recordingAcceptances">,
  role: "remote" | "nearby",
  call: Call,
  room: RecordedChapterRoom,
) {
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
    row.noticeVersion === room.handoff.noticeVersion &&
    row.authorityRevision === room.handoff.authorityRevision &&
    row.lobbyOpenedFromVersion === room.lobby.openedFromVersion &&
    typeof acceptedAt === "number" &&
    Number.isSafeInteger(acceptedAt) &&
    acceptedAt >= room.lobby.openedAt &&
    acceptedAt <= room.handoff.committedAt &&
    row.refusedAt === undefined &&
    row.invalidatedAt === undefined
  );
}

async function hasCurrentRecordingAuthority(
  ctx: Context,
  recording: Recording,
  room: RecordedChapterRoom,
  timestamp: number,
): Promise<boolean> {
  const { call } = room;
  if (call.status !== "ACTIVE" && call.status !== "RECONNECTING") return false;
  if (recording.startAuthorityRevision !== call.authorityRevision) return false;
  if (room.handoff.noticeVersion !== currentRecordingNoticeVersion()) return false;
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
    consent.grantId !== room.handoff.consentGrantId ||
    consent.grantVersion !== room.handoff.consentGrantVersion
  ) {
    return false;
  }
  if (recording.activation.status !== "confirmed") return false;
  if (recording.activation.remoteParticipantSid !== recording.remoteParticipantSid) return false;
  if (recording.activation.childParticipantSid !== recording.childParticipantSid) return false;
  const connections = await readRecordingConnections(ctx, room, timestamp);
  if (!connections) return false;
  if (connections.remote !== recording.remoteParticipantSid) return false;
  if (connections.child !== recording.childParticipantSid) return false;
  const acceptances = await ctx.db
    .query("recordingAcceptances")
    .withIndex("by_call", (q) => q.eq("callId", call._id))
    .take(3);
  if (acceptances.length !== 2) return false;
  const remote = acceptances.find((row) => row.role === "remote");
  const nearby = acceptances.find((row) => row.role === "nearby");
  return (
    remote !== undefined &&
    nearby !== undefined &&
    acceptanceMatches(remote, "remote", call, room) &&
    acceptanceMatches(nearby, "nearby", call, room)
  );
}

/**
 * The recording authority gate for every new track/start attempt. It requires current eligibility
 * (call, chapter, both adults, devices, consent, entitlement, deletion), a current recording notice
 * and both current acceptances, provider-confirmed permissions for the exact current participant
 * SIDs, and both exact signed connections. It is side-effect free.
 */
export async function checkRecordingAuthority(
  ctx: QueryCtx | MutationCtx,
  recordingId: Id<"chapterRecordings">,
  now: number,
  observeHardEnd = false,
): Promise<boolean> {
  const recording = await ctx.db.get(recordingId);
  if (!recording) return false;
  if (!observeHardEnd && now >= recording.startedAt + chapterHardLimitMs) return false;
  if (!["starting", "recording", "degraded", "recovering"].includes(recording.phase)) return false;
  const room = await resolveRecordedChapterRoom(ctx, recording.callId);
  if (!room || !recordingMatchesChain(recording, room)) return false;
  return hasCurrentRecordingAuthority(ctx, recording, room, now);
}

/** Stop capture after the caller's transaction has fenced call authority. */
export async function stopRecordingForBlockedCall(
  ctx: MutationCtx,
  call: Call,
  recording: Recording,
  now: number,
  actorUserId?: Id<"users">,
) {
  if (recording.phase === "stopping" || recording.phase === "stopped") return;
  await interruptChapterTurns(ctx, call, recording, now, true);
  const activation =
    recording.activation.status === "pending" || recording.activation.status === "failed"
      ? {
          ...recording.activation,
          status: "failed" as const,
          failedAt: recording.activation.failedAt ?? now,
          leaseUntil: undefined,
          dueAt: now,
        }
      : recording.activation;
  const revokeNotBefore =
    activation.status === "running" ? (activation.leaseUntil ?? now) + 1_000 : now;
  const revocation =
    recording.revocation?.status === "pending" || recording.revocation?.status === "running"
      ? { ...recording.revocation, dueAt: Math.max(recording.revocation.dueAt, revokeNotBefore) }
      : { ...revokedIntent(now), dueAt: revokeNotBefore };
  await ctx.db.patch(recording._id, {
    phase: "stopping",
    stopRequestedAt: recording.stopRequestedAt ?? now,
    version: recording.version + 1,
    activation,
    revocation,
  });
  await stopSegments(ctx, recording._id, now);
  await auditRecording(
    ctx,
    actorUserId,
    "chapter_recording.stopping",
    recording._id,
    {
      phase: "stopping",
      boundaryVersion: recording.boundaryVersion,
      trigger: actorUserId ? "membership" : "authority_loss",
    },
    now,
  );
  await scheduleRevocation(ctx, recording._id, revokeNotBefore);
  await wakeChapterFinalization(ctx, recording._id, now);
}

/**
 * Reconciles one recording after a segment, presence or permission change. It advances
 * starting -> recording only when all four provider-confirmed streams are active, exposes
 * degraded on loss, drives stopping -> stopped once every open segment is terminal, and applies
 * the authority-loss stop path. It never claims a setup or recording state that the evidence does
 * not support.
 */
export async function refreshRecording(
  ctx: MutationCtx,
  recordingId: Id<"chapterRecordings">,
  now: number,
): Promise<void> {
  const recording = await ctx.db.get(recordingId);
  if (!recording) return;
  let call = await ctx.db.get(recording.callId);
  const chapter = await ctx.db.get(recording.chapterId);
  if (!call || !chapter) return;
  if (await stopChapterAtHardEnd(ctx, recording, now)) return;

  if (recording.phase === "stopping" || recording.phase === "stopped") {
    await stopSegments(ctx, recording._id, now);
    const summary = await segmentSummary(ctx, recording._id);
    if (recording.phase === "stopping" && summary.allStopped) {
      await ctx.db.patch(recording._id, {
        phase: "stopped",
        stoppedAt: now,
        version: recording.version + 1,
      });
      await auditRecording(
        ctx,
        undefined,
        "chapter_recording.stopped",
        recording._id,
        { phase: "stopped", activeStreams: summary.activeStreams },
        now,
      );
      await wakeChapterFinalization(ctx, recordingId, now);
    }
    await recoverStoppingRevocation(ctx, recording, now);
    return;
  }

  if (call.status === "RECONNECTING" && (!call.reconnect || call.reconnect.deadlineAt <= now)) {
    // The fixed window is over, or the persisted window is missing/corrupt. Never extend it: the
    // canonical recovery stop path blocks new work and compensates the provider.
    await beginStop(ctx, call, chapter, recording, now, "recovery");
    return;
  }

  if (call.status !== "ACTIVE" && call.status !== "RECONNECTING") {
    // Another authority-loss path already blocked the call and enqueued exact room teardown. The
    // recording must still stop egress and revoke provider permissions, without advancing the
    // call/chapter versions a second time.
    await stopRecordingForBlockedCall(ctx, call, recording, now);
    return;
  }

  const room = await resolveRecordedChapterRoom(ctx, recording.callId);
  if (!room || !recordingMatchesChain(recording, room)) {
    await beginStop(ctx, call, chapter, recording, now, "recovery");
    return;
  }
  const connections = await readRecordingConnections(ctx, room, now);
  if (!connections) {
    await interruptChapterTurns(ctx, call, recording, now, false);
    // A replacement connection can transiently appear while the previous connection's departure
    // is still in flight. Do not stop on that ambiguity: block new tracks, show degraded and let
    // the grace mutation decide after the signed evidence settles.
    if (recording.phase !== "degraded") {
      await ctx.db.patch(recording._id, {
        phase: "degraded",
        degradedAt: now,
        version: recording.version + 1,
      });
      await auditRecording(
        ctx,
        undefined,
        "chapter_recording.degraded",
        recording._id,
        { phase: "degraded", ambiguousConnections: true },
        now,
      );
    }
    await ctx.scheduler.runAt(now + recordingGraceMs, expireRef, { recordingId: recording._id });
    return;
  }
  const missing = connections.remote === null || connections.child === null;
  if (missing) {
    await interruptChapterTurns(ctx, call, recording, now, false);
    if (recording.phase !== "degraded") {
      await ctx.db.patch(recording._id, {
        phase: "degraded",
        degradedAt: now,
        version: recording.version + 1,
      });
      await auditRecording(
        ctx,
        undefined,
        "chapter_recording.degraded",
        recording._id,
        {
          phase: "degraded",
          missingRemote: connections.remote === null,
          missingChild: connections.child === null,
        },
        now,
      );
    }
    await ctx.scheduler.runAt(now + recordingGraceMs, expireRef, { recordingId: recording._id });
    return;
  }
  const remoteConnection = connections.remote;
  const childConnection = connections.child;
  if (remoteConnection === null || childConnection === null) return;

  const active = await hasCurrentChapterAuthority(ctx, call, now);
  if (!active) {
    await beginStop(ctx, call, chapter, recording, now, "recovery");
    return;
  }

  if (
    remoteConnection !== recording.remoteParticipantSid ||
    childConnection !== recording.childParticipantSid
  ) {
    await interruptChapterTurns(ctx, call, recording, now, false);
    // A reconnect allocates new provider connection SIDs under the same original participant
    // identities. New tracks are blocked until permissions are confirmed for the new SIDs.
    const activation = {
      requestId: newRequestId(),
      status: "pending" as const,
      attempt: 0,
      dueAt: now,
    };
    await ctx.db.patch(recording._id, {
      remoteParticipantSid: remoteConnection,
      childParticipantSid: childConnection,
      phase: "degraded",
      degradedAt: now,
      activation,
      version: recording.version + 1,
    });
    await auditRecording(
      ctx,
      undefined,
      "chapter_recording.reconnected",
      recording._id,
      { phase: "degraded" },
      now,
    );
    await scheduleActivation(ctx, recording._id, now);
    return;
  }

  if (recording.activation.status === "pending" && recording.activation.dueAt <= now) {
    await scheduleActivation(ctx, recording._id, recording.activation.dueAt);
  }
  if (recording.activation.status === "failed") {
    if (recording.phase !== "degraded") {
      await ctx.db.patch(recording._id, {
        phase: "degraded",
        degradedAt: now,
        version: recording.version + 1,
      });
    }
    if (recording.revocation?.status !== "confirmed") {
      await scheduleRevocation(ctx, recording._id, recording.revocation?.dueAt ?? now);
    }
    return;
  }
  if (recording.activation.status !== "confirmed") return;

  if (call.status === "RECONNECTING") {
    const restored = await restoreReconnectedCall(ctx, call, recording, connections, now);
    if (restored) call = restored;
  }

  const summary = await segmentSummary(ctx, recording._id);
  if (summary.activeStreams !== 4 && chapter.status === "STORY_ACTIVE") {
    await interruptChapterTurns(ctx, call, recording, now, false);
  }
  if (
    recording.phase === "starting" ||
    recording.phase === "degraded" ||
    recording.phase === "recovering"
  ) {
    if (summary.activeStreams === 4) {
      await ctx.db.patch(recording._id, {
        phase: "recording",
        degradedAt: undefined,
        version: recording.version + 1,
      });
      if (chapter.status === "RECORDING_STARTING") {
        await ctx.db.patch(chapter._id, {
          status: "SETUP_IN_PROGRESS",
          version: chapter.version + 1,
          updatedAt: now,
        });
        await ctx.db.insert("auditLogs", {
          action: "chapter_recording.confirmed",
          targetType: "chapter_recording",
          targetId: recording._id,
          metadata: { phase: "recording", activeStreams: summary.activeStreams },
          createdAt: now,
        });
      }
      if (chapter.status === "STORY_ACTIVE") await resumeChapterTurns(ctx, call, now);
    } else if (
      now >= recording.startedAt + recordingSetupTimeoutMs &&
      recording.phase !== "degraded"
    ) {
      await ctx.db.patch(recording._id, {
        phase: "degraded",
        degradedAt: now,
        version: recording.version + 1,
      });
      await auditRecording(
        ctx,
        undefined,
        "chapter_recording.degraded",
        recording._id,
        { phase: "degraded", activeStreams: summary.activeStreams },
        now,
      );
    }
    return;
  }

  if (recording.phase === "recording" && summary.activeStreams < 4) {
    await ctx.db.patch(recording._id, {
      phase: "degraded",
      degradedAt: now,
      version: recording.version + 1,
    });
    await auditRecording(
      ctx,
      undefined,
      "chapter_recording.degraded",
      recording._id,
      { phase: "degraded", activeStreams: summary.activeStreams },
      now,
    );
  }
  if (chapter.status === "STORY_ACTIVE" && summary.activeStreams === 4) {
    await resumeChapterTurns(ctx, call, now);
  }
}

/**
 * Grace and reconnect expiry. A healthy recorded call remains a no-op. A call inside its fixed
 * reconnect window never stops early; at the persisted deadline it either restores only with both
 * current signed connections and renewed permissions, or takes the canonical recovery stop path.
 */
export async function expireRecording(
  ctx: MutationCtx,
  recordingId: Id<"chapterRecordings">,
  now: number,
): Promise<void> {
  const recording = await ctx.db.get(recordingId);
  if (!recording) return;
  if (recording.phase === "stopping" || recording.phase === "stopped") return;
  if (await stopChapterAtHardEnd(ctx, recording, now)) return;

  const call = await ctx.db.get(recording.callId);
  if (!call) return;

  if (call.status === "RECONNECTING") {
    // One fixed persisted deadline. A missing/corrupt window and every instant at or after the
    // deadline fail closed through the canonical stop path; the window is never re-derived.
    const reconnect = call.reconnect;
    if (!reconnect) {
      const chapter = await ctx.db.get(recording.chapterId);
      if (chapter) await beginStop(ctx, call, chapter, recording, now, "recovery");
      return;
    }
    if (reconnect.deadlineAt > now) return;
    const room = await resolveRecordedChapterRoom(ctx, recording.callId);
    if (room) {
      const connections = await readRecordingConnections(ctx, room, now);
      if (connections && connections.remote !== null && connections.child !== null) {
        const restored = await restoreReconnectedCall(ctx, room.call, recording, connections, now);
        if (restored) return;
      }
      await beginStop(ctx, room.call, room.chapter, recording, now, "recovery");
      return;
    }
    const chapter = await ctx.db.get(recording.chapterId);
    if (chapter) await beginStop(ctx, call, chapter, recording, now, "recovery");
    return;
  }

  const room = await resolveRecordedChapterRoom(ctx, recording.callId);
  if (!room) return;
  const connections = await readRecordingConnections(ctx, room, now);
  // A healthy recovered call is a no-op. Corrupt or ambiguous signed evidence is not healthy: it
  // must not keep a recording alive forever.
  if (connections && connections.remote !== null && connections.child !== null) return;
  await beginStop(ctx, room.call, room.chapter, recording, now, "recovery");
}

async function activationEligible(
  ctx: MutationCtx,
  recording: Recording,
  now: number,
): Promise<boolean> {
  if (now >= recording.startedAt + chapterHardLimitMs) return false;
  const room = await resolveRecordedChapterRoom(ctx, recording.callId);
  if (!room || !recordingMatchesChain(recording, room)) return false;
  if (room.call.status !== "ACTIVE" && room.call.status !== "RECONNECTING") return false;
  if (recording.startAuthorityRevision !== room.call.authorityRevision) return false;
  if (!(await hasCurrentChapterAuthority(ctx, room.call, now))) return false;
  const connections = await readRecordingConnections(ctx, room, now);
  return (
    connections !== null &&
    connections.remote === recording.remoteParticipantSid &&
    connections.child === recording.childParticipantSid
  );
}

export async function claimActivation(
  ctx: MutationCtx,
  recordingId: Id<"chapterRecordings">,
  now = Date.now(),
): Promise<ActivationLease | null> {
  const recording = await ctx.db.get(recordingId);
  if (!recording) return null;
  if (!["starting", "degraded", "recovering"].includes(recording.phase)) return null;
  const activation = recording.activation;
  if (activation.status !== "pending" && activation.status !== "failed") return null;
  if (activation.attempt >= recordingActivationMaxAttempts) return null;
  if (activation.dueAt > now) return null;
  if ((activation.leaseUntil ?? 0) > now) return null;
  if (!(await activationEligible(ctx, recording, now))) return null;
  const attempt = activation.attempt + 1;
  await ctx.db.patch(recordingId, {
    activation: {
      ...activation,
      status: "running",
      attempt,
      dueAt: now + recordingActivationLeaseMs,
      leaseUntil: now + recordingActivationLeaseMs,
      lastFailure: undefined,
    },
  });
  return {
    recordingId,
    attempt,
    requestId: activation.requestId,
    binding: recording.binding,
    remoteParticipantSid: recording.remoteParticipantSid,
    childParticipantSid: recording.childParticipantSid,
  };
}

export type ActivationSettleArgs = {
  recordingId: Id<"chapterRecordings">;
  attempt: number;
  requestId: string;
  outcome: RecordingProviderOutcome;
};

export async function settleActivation(
  ctx: MutationCtx,
  args: ActivationSettleArgs,
  now = Date.now(),
): Promise<void> {
  const recording = await ctx.db.get(args.recordingId);
  if (!recording) return;
  const activation = recording.activation;
  const closing = recording.phase === "stopping" || recording.phase === "stopped";
  if (
    activation.status !== "running" ||
    activation.attempt !== args.attempt ||
    activation.requestId !== args.requestId
  ) {
    return;
  }
  if (args.outcome.kind === "confirmed") {
    await ctx.db.patch(recording._id, {
      activation: {
        ...activation,
        status: "confirmed",
        confirmedAt: now,
        leaseUntil: undefined,
        lastFailure: undefined,
        remoteParticipantSid: recording.remoteParticipantSid,
        childParticipantSid: recording.childParticipantSid,
      },
    });
    await auditRecording(
      ctx,
      undefined,
      "chapter_recording.activated",
      recording._id,
      { phase: recording.phase, attempt: args.attempt },
      now,
    );
    if (closing) {
      await scheduleRevocation(
        ctx,
        recording._id,
        Math.max(now, recording.revocation?.dueAt ?? now),
      );
    } else {
      await scheduleRefresh(ctx, recording._id, now);
    }
    return;
  }

  const retryable =
    !closing &&
    args.outcome.reason === "unavailable" &&
    args.attempt < recordingActivationMaxAttempts;
  if (retryable) {
    const dueAt = activationDue(args.attempt, now);
    await ctx.db.patch(recording._id, {
      activation: {
        ...activation,
        status: "pending",
        dueAt,
        leaseUntil: undefined,
        lastFailure: args.outcome.reason,
      },
    });
    await scheduleActivation(ctx, recording._id, dueAt);
    return;
  }

  // An unknown or failed activation may still have applied a partial grant. Degrade visibly and
  // compensate by revoking; never advance the chapter to setup.
  await ctx.db.patch(recording._id, {
    activation: {
      ...activation,
      status: "failed",
      failedAt: now,
      leaseUntil: undefined,
      dueAt: now,
      lastFailure: args.outcome.reason,
    },
    phase: closing ? recording.phase : "degraded",
    degradedAt: closing ? undefined : now,
    version: recording.version + 1,
    revocation:
      recording.revocation && recording.revocation.status !== "failed"
        ? recording.revocation
        : revokedIntent(now),
  });
  await auditRecording(
    ctx,
    undefined,
    "chapter_recording.activation_failed",
    recording._id,
    {
      phase: closing ? recording.phase : "degraded",
      attempt: args.attempt,
      reason: args.outcome.reason,
    },
    now,
  );
  await scheduleRevocation(ctx, recording._id, closing ? now : now + 1_000);
}

async function recoverStoppingRevocation(ctx: MutationCtx, recording: Recording, now: number) {
  const { activation, revocation } = recording;
  if (!revocation) return;
  if (activation.status === "running") {
    const revokeAfter = (activation.leaseUntil ?? activation.dueAt) + 1_000;
    if (now < revokeAfter) return;
    // The provider request has a shorter timeout than the activation lease. Fence the expired
    // attempt before reissuing compensating revocation. Exact room absence remains independent.
    await ctx.db.patch(recording._id, {
      activation: {
        ...activation,
        status: "failed",
        failedAt: now,
        leaseUntil: undefined,
        lastFailure: "unavailable",
      },
    });
  }
  if (revocation.status === "pending") {
    await scheduleRevocation(ctx, recording._id, Math.max(now, revocation.dueAt));
  } else if (
    revocation.status === "running" &&
    (revocation.leaseUntil ?? revocation.dueAt) <= now
  ) {
    const retry = revocation.attempt < recordingActivationMaxAttempts;
    await ctx.db.patch(recording._id, {
      revocation: {
        ...revocation,
        status: retry ? "pending" : "failed",
        failedAt: retry ? undefined : now,
        dueAt: now,
        leaseUntil: undefined,
        lastFailure: "unavailable",
      },
    });
    if (retry) await scheduleRevocation(ctx, recording._id, now);
  }
}

export async function claimRevocation(
  ctx: MutationCtx,
  recordingId: Id<"chapterRecordings">,
  now = Date.now(),
): Promise<ActivationLease | null> {
  const recording = await ctx.db.get(recordingId);
  if (!recording) return null;
  const revocation = recording.revocation;
  if (!revocation) return null;
  if (revocation.status !== "pending" && revocation.status !== "failed") return null;
  if (revocation.attempt >= recordingActivationMaxAttempts) return null;
  if (revocation.dueAt > now) return null;
  if ((revocation.leaseUntil ?? 0) > now) return null;
  if (recording.activation.status === "running") {
    await ctx.db.patch(recordingId, {
      revocation: {
        ...revocation,
        dueAt: (recording.activation.leaseUntil ?? now) + 1_000,
      },
    });
    return null;
  }
  const attempt = revocation.attempt + 1;
  await ctx.db.patch(recordingId, {
    revocation: {
      ...revocation,
      status: "running",
      attempt,
      dueAt: now + recordingActivationLeaseMs,
      leaseUntil: now + recordingActivationLeaseMs,
      lastFailure: undefined,
    },
  });
  return {
    recordingId,
    attempt,
    requestId: revocation.requestId,
    binding: recording.binding,
    remoteParticipantSid: recording.remoteParticipantSid,
    childParticipantSid: recording.childParticipantSid,
  };
}

export type RevocationSettleArgs = ActivationSettleArgs;

export async function settleRevocation(
  ctx: MutationCtx,
  args: RevocationSettleArgs,
  now = Date.now(),
): Promise<void> {
  const recording = await ctx.db.get(args.recordingId);
  if (!recording) return;
  const revocation = recording.revocation;
  if (
    !revocation ||
    revocation.status !== "running" ||
    revocation.attempt !== args.attempt ||
    revocation.requestId !== args.requestId
  ) {
    return;
  }
  if (args.outcome.kind === "confirmed") {
    await ctx.db.patch(recording._id, {
      revocation: {
        ...revocation,
        status: "confirmed",
        confirmedAt: now,
        leaseUntil: undefined,
        lastFailure: undefined,
      },
    });
    await auditRecording(
      ctx,
      undefined,
      "chapter_recording.revoked",
      recording._id,
      { phase: recording.phase, attempt: args.attempt },
      now,
    );
    if (recording.phase === "stopping" || recording.phase === "stopped") {
      await wakeChapterFinalization(ctx, recording._id, now);
    }
    return;
  }
  const retryable =
    args.outcome.reason === "unavailable" && args.attempt < recordingActivationMaxAttempts;
  if (retryable) {
    const dueAt = activationDue(args.attempt, now);
    await ctx.db.patch(recording._id, {
      revocation: {
        ...revocation,
        status: "pending",
        dueAt,
        leaseUntil: undefined,
        lastFailure: args.outcome.reason,
      },
    });
    await scheduleRevocation(ctx, recording._id, dueAt);
    return;
  }
  await ctx.db.patch(recording._id, {
    revocation: {
      ...revocation,
      status: "failed",
      failedAt: now,
      leaseUntil: undefined,
      lastFailure: args.outcome.reason,
    },
  });
  await auditRecording(
    ctx,
    undefined,
    "chapter_recording.revocation_failed",
    recording._id,
    { phase: recording.phase, attempt: args.attempt, reason: args.outcome.reason },
    now,
  );
}

export const recordingRecoveryBatchSize = 25;

export async function recoverRecordingHardEnds(ctx: MutationCtx, now: number) {
  if (!sandboxEnvironment()) return;
  for (const phase of runningRecordingPhases) {
    const rows = await ctx.db
      .query("chapterRecordings")
      .withIndex("by_phase_start", (q) =>
        q.eq("phase", phase).lte("startedAt", now - chapterHardLimitMs),
      )
      .take(recordingRecoveryBatchSize);
    for (const recording of rows) {
      await stopChapterAtHardEnd(ctx, recording, now);
    }
  }
}

/**
 * Cron recovery for leased permission work interrupted after claim and before settlement. It
 * re-arms only the exact persisted activation/revocation intent, bounded per run, and never
 * confirms a provider effect. A running attempt whose lease expired is safe to re-claim because the
 * provider operations are idempotent for one binding/SID set.
 */
export async function recoverRecordingPermissions(
  ctx: MutationCtx,
  now = Date.now(),
): Promise<number> {
  const phases = ["starting", "recording", "degraded", "recovering", "stopping"] as const;
  const rows = (
    await Promise.all(
      phases.map((phase) =>
        ctx.db
          .query("chapterRecordings")
          .withIndex("by_phase", (q) => q.eq("phase", phase))
          .take(recordingRecoveryBatchSize),
      ),
    )
  ).flat();
  const unique = new Map(rows.map((recording) => [recording._id, recording]));

  let count = 0;
  for (const recording of unique.values()) {
    // The scheduled reconnect expiry can be lost with a process interruption; the same bounded
    // recovery that re-arms permission intents also enforces the fixed reconnect deadline.
    const call = await ctx.db.get(recording.callId);
    if (
      call?.status === "ENDING" &&
      call.open &&
      call.environment === sandboxEnvironment() &&
      call.environment === recording.binding.environment &&
      call.chapterId === recording.chapterId &&
      recording.phase !== "stopping"
    ) {
      await refreshRecording(ctx, recording._id, now);
      count += 1;
      continue;
    }
    if (
      call?.status === "RECONNECTING" &&
      call.reconnect !== undefined &&
      call.reconnect.deadlineAt <= now
    ) {
      await expireRecording(ctx, recording._id, now);
      count += 1;
      continue;
    }
    // A revoked or missing bound device is authority loss even if the transactional device-loss
    // invocation was interrupted. The cron applies the same immediate stop compensation.
    if (call && call.open && (call.status === "ACTIVE" || call.status === "RECONNECTING")) {
      const chapter = await ctx.db.get(recording.chapterId);
      const [callerDevice, recipientDevice] = await Promise.all([
        ctx.db.get(call.callerDeviceId),
        call.recipientDeviceId === undefined
          ? Promise.resolve(null)
          : ctx.db.get(call.recipientDeviceId),
      ]);
      const matches = (
        device: Doc<"trustedDevices"> | null,
        adultId: Id<"users">,
      ): device is Doc<"trustedDevices"> =>
        device !== null &&
        device.status === "active" &&
        device.adultUserId === adultId &&
        device.environment === call.environment;
      const badCaller = !matches(callerDevice, call.callerAdultId);
      const badRecipient = !matches(recipientDevice, call.recipientAdultId);
      if (chapter && (badCaller || badRecipient)) {
        const revoked = badCaller ? callerDevice : recipientDevice;
        const actor =
          revoked === null
            ? {}
            : {
                adultId: revoked.adultUserId,
                deviceId: revoked._id,
                revokedDeviceId: revoked._id,
              };
        if (await stopRecordingForDeviceLoss(ctx, call, chapter, recording, now, actor)) {
          count += 1;
          continue;
        }
      }
    }
    const activation = recording.activation;
    const activationDue =
      activation.status === "running"
        ? (activation.leaseUntil ?? activation.dueAt) <= now
        : activation.status === "pending" && activation.dueAt <= now;
    const revocation = recording.revocation;
    const revocationDue =
      revocation !== undefined &&
      (revocation.status === "running"
        ? (revocation.leaseUntil ?? revocation.dueAt) <= now
        : revocation.status === "pending" && revocation.dueAt <= now);

    if (activationDue) {
      if (recording.phase === "stopping" || recording.phase === "stopped") {
        if (revocation?.status === "pending") {
          await scheduleRevocation(ctx, recording._id, now);
          count += 1;
        }
      } else if (activation.attempt >= recordingActivationMaxAttempts) {
        const nextRevocation = revocation?.status === "pending" ? revocation : revokedIntent(now);
        await ctx.db.patch(recording._id, {
          phase: "degraded",
          degradedAt: recording.degradedAt ?? now,
          version: recording.version + 1,
          activation: {
            ...activation,
            status: "failed",
            failedAt: activation.failedAt ?? now,
            leaseUntil: undefined,
            dueAt: now,
            lastFailure: activation.lastFailure ?? "unavailable",
          },
          revocation: nextRevocation,
        });
        await scheduleRevocation(ctx, recording._id, now);
        count += 1;
      } else {
        if (activation.status === "running") {
          await ctx.db.patch(recording._id, {
            activation: {
              ...activation,
              status: "pending",
              dueAt: now,
              leaseUntil: undefined,
            },
          });
        }
        await scheduleActivation(ctx, recording._id, now);
        count += 1;
      }
    }

    if (!revocationDue || revocation === undefined) continue;
    if (activation.status === "running") {
      // Activation keeps its own lease; revocation becomes due one second after it expires. The
      // activation recovery above re-arms that lease, and this row is revisited then.
      await ctx.db.patch(recording._id, {
        revocation: {
          ...revocation,
          dueAt: (activation.leaseUntil ?? now) + 1_000,
        },
      });
      continue;
    }
    if (revocation.attempt >= recordingActivationMaxAttempts) {
      await ctx.db.patch(recording._id, {
        revocation: {
          ...revocation,
          status: "failed",
          failedAt: revocation.failedAt ?? now,
          leaseUntil: undefined,
          lastFailure: revocation.lastFailure ?? "unavailable",
        },
      });
      continue;
    }
    if (revocation.status === "running") {
      await ctx.db.patch(recording._id, {
        revocation: {
          ...revocation,
          status: "pending",
          dueAt: now,
          leaseUntil: undefined,
        },
      });
    }
    await scheduleRevocation(ctx, recording._id, now);
    count += 1;
  }

  return count;
}

// ---------------------------------------------------------------------------------------------
// Service transport to the isolated chapter-media route
// ---------------------------------------------------------------------------------------------

type MediaConfig = { origin: URL; secret: string };

/** Reads the sandbox-only same-origin service credential. Never logs or returns values. */
export function readChapterMediaConfig(
  environment: Call["environment"],
  env: Record<string, string | undefined> = process.env,
): MediaConfig | null {
  if (env.APP_ENV !== environment) return null;
  const secret = env.STORYTIME_CHAPTER_MEDIA_SECRET;
  const originValue = env.STORYTIME_WEB_ORIGIN;
  if (!secret || !serviceSecretPattern.test(secret) || !originValue) return null;
  try {
    const url = new URL(originValue);
    const loopback =
      url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return null;
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (url.pathname !== "/" && url.pathname !== "") ||
      url.origin !== originValue.replace(/\/$/, "")
    ) {
      return null;
    }
    return { origin: new URL(url.origin), secret };
  } catch {
    return null;
  }
}

function failure(reason: Failure): RecordingProviderOutcome {
  return { kind: "failed", reason };
}

function normalizeStatus(status: number): RecordingProviderOutcome {
  if (status === 400 || status === 413 || status === 415) return failure("invalid");
  if (status === 409) return failure("conflict");
  return failure("unavailable");
}

async function readBoundedJson(response: Response): Promise<unknown> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let text = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      size += value.byteLength;
      if (size > maxResponseBytes) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

function wireBinding(binding: VerifiedChapterRoomBinding) {
  return {
    environment: binding.environment,
    callId: binding.callId,
    chapterId: binding.chapterId,
    authorityRevision: binding.authorityRevision,
    chapterRoomName: binding.chapterRoomName,
    roomSid: binding.roomSid,
    remoteParticipantId: binding.remoteParticipantId,
    childParticipantId: binding.childParticipantId,
    supervisorParticipantId: binding.supervisorParticipantId,
  };
}

function readActivatedResult(body: unknown, lease: ActivationLease): RecordingProviderOutcome {
  if (!isRecord(body) || body.operation !== "activate" || !isRecord(body.result)) {
    return failure("unavailable");
  }
  const result = body.result;
  if (result.chapterRoomName !== lease.binding.chapterRoomName) return failure("conflict");
  if (result.roomSid !== lease.binding.roomSid) return failure("conflict");
  const participants = result.participants;
  if (!Array.isArray(participants) || participants.length !== 2) return failure("unavailable");
  const seen = new Set<string>();
  for (const participant of participants) {
    if (!isRecord(participant)) return failure("unavailable");
    const role = participant.role;
    if (role !== "remote" && role !== "child") return failure("unavailable");
    if (seen.has(role)) return failure("unavailable");
    seen.add(role);
    const expected = role === "remote" ? lease.remoteParticipantSid : lease.childParticipantSid;
    if (participant.sid !== expected) return failure("conflict");
    if (participant.canPublish !== true || participant.canSubscribe !== true) {
      return failure("unavailable");
    }
    const sources = participant.canPublishSources;
    if (
      !Array.isArray(sources) ||
      sources.length !== 2 ||
      !sources.includes("camera") ||
      !sources.includes("microphone")
    ) {
      return failure("unavailable");
    }
  }
  return seen.size === 2 ? { kind: "confirmed" } : failure("unavailable");
}

function readRevokedResult(body: unknown, lease: ActivationLease): RecordingProviderOutcome {
  if (!isRecord(body) || body.operation !== "revoke" || !isRecord(body.result)) {
    return failure("unavailable");
  }
  const result = body.result;
  if (result.chapterRoomName !== lease.binding.chapterRoomName) return failure("conflict");
  if (result.roomSid !== lease.binding.roomSid) return failure("conflict");
  if (result.roomState !== "active" && result.roomState !== "absent") {
    return failure("unavailable");
  }
  const participants = result.participants;
  if (!Array.isArray(participants) || participants.length !== 2) return failure("unavailable");
  const seen = new Set<string>();
  for (const participant of participants) {
    if (!isRecord(participant)) return failure("unavailable");
    const role = participant.role;
    if (role !== "remote" && role !== "child") return failure("unavailable");
    if (seen.has(role)) return failure("unavailable");
    seen.add(role);
    if (typeof participant.present !== "boolean") return failure("unavailable");
    if (participant.present) {
      const expected = role === "remote" ? lease.remoteParticipantSid : lease.childParticipantSid;
      if (participant.sid !== expected || participant.sidMatched !== true) {
        return failure("conflict");
      }
    } else if (participant.sid !== null || participant.sidMatched !== false) {
      return failure("unavailable");
    }
  }
  return seen.size === 2 ? { kind: "confirmed" } : failure("unavailable");
}

async function requestPermissions(
  lease: ActivationLease,
  operation: "activate" | "revoke",
): Promise<RecordingProviderOutcome> {
  const config = readChapterMediaConfig(lease.binding.environment);
  if (!config) return failure("unavailable");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), recordingProviderTimeoutMs);
  try {
    const response = await fetch(new URL("/api/internal/chapter-media", config.origin), {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.secret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        operation,
        input: {
          binding: wireBinding(lease.binding),
          remoteParticipantSid: lease.remoteParticipantSid,
          childParticipantSid: lease.childParticipantSid,
        },
      }),
      redirect: "error",
      signal: controller.signal,
    });
    if (response.redirected) {
      void response.body?.cancel().catch(() => undefined);
      return failure("unavailable");
    }
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => undefined);
      return normalizeStatus(response.status);
    }
    const body = await readBoundedJson(response);
    return operation === "activate"
      ? readActivatedResult(body, lease)
      : readRevokedResult(body, lease);
  } catch {
    // A timed-out or broken request is uncertain, never confirmed. The caller retries the exact
    // idempotent activation or compensates with revocation.
    return failure("unavailable");
  } finally {
    clearTimeout(timer);
  }
}

export function requestRecordingActivation(lease: ActivationLease) {
  return requestPermissions(lease, "activate");
}

export function requestRecordingRevocation(lease: ActivationLease) {
  return requestPermissions(lease, "revoke");
}

export const validParticipantSidForTest = validParticipantSid;
