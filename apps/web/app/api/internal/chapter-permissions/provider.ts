import { RoomServiceClient, TrackSource } from "livekit-server-sdk";
import {
  chapterRoomMaxParticipants,
  chapterRoomProviderDeadlineMs,
  isCanonicalChapterRoomName,
  readLiveKitChapterRoomConfig,
  type ChapterRoomEnvironment,
  type LiveKitChapterRoomConfig,
  type VerifiedChapterRoomBinding,
} from "../../livekit/chapter/provider";

/**
 * Bounded, server-only LiveKit adapter for per-connection chapter media permissions.
 *
 * Chapter join tokens are deliberately join-only: the adult and child connections enter the exact
 * chapter room with every publish, subscribe, data and metadata capability denied. Their token
 * cannot be upgraded after the fact. This module owns the separate provider mechanic that can
 * later enable or revoke camera, microphone and subscription capability on *already connected*
 * participants, per participant SID.
 *
 * There is intentionally no route, server action or scheduled activation in this package. A future
 * endpoint must authenticate, authorize and prove committed handoff authority before calling this
 * adapter; the adapter itself never derives authority, signs a token, creates/deletes a room,
 * starts egress, publishes media, or advances chapter state. It is development/test only and must
 * never validate in production.
 *
 * Safety contract:
 *  - activation requires the exact `VerifiedChapterRoomBinding` plus both exact current provider
 *    participant SIDs, and refuses a missing, replaced, duplicate, supervisor or unknown occupant;
 *  - activation grants only camera/microphone publish and subscription; data publish, recording,
 *    agent, metrics and metadata capability must already be denied;
 *  - revocation clears only those three media capabilities and never requires both participants to
 *    remain: a departed connection is reported, and a replacement connection under the same
 *    chapter identity is still de-escalated;
 *  - every write is followed by an independent provider read. A timed-out write is never assumed
 *    to have failed, because the provider may apply it after the response was lost;
 *  - a partially or uncertainly enabled cohort is compensated back to denied. If that denial
 *    cannot itself be confirmed the failure is `rollback_unconfirmed`, never a normal retryable
 *    error, so a caller cannot mistake a live grant for a safe state.
 */

const opaqueIdPattern = /^[A-Za-z0-9_-]{1,256}$/;
const roomSidPattern = /^[A-Za-z0-9_-]{1,256}$/;
const participantSidPattern = /^PA_[A-Za-z0-9_-]{1,253}$/;
const remoteParticipantPattern = /^chapter-remote-[0-9a-f]{40}$/;
const childParticipantPattern = /^chapter-child-[0-9a-f]{40}$/;
const supervisorParticipantPattern = /^nearby-[A-Za-z0-9_-]{1,400}$/;
const maxCredentialLength = 512;

/** Only these two publish sources are ever granted. An empty source list means every source. */
const allowedPublishSources: readonly TrackSource[] = [TrackSource.CAMERA, TrackSource.MICROPHONE];

export type ChapterPermissionRole = "remote" | "child";

/**
 * The complete LiveKit participant permission shape. The provider updates permissions atomically,
 * so every field is always sent, including unmanaged fields preserved from the observed baseline.
 */
export type ChapterParticipantPermission = {
  canSubscribe: boolean;
  canPublish: boolean;
  canPublishData: boolean;
  canPublishSources: TrackSource[];
  hidden: boolean;
  recorder: boolean;
  canUpdateMetadata: boolean;
  agent: boolean;
  canSubscribeMetrics: boolean;
  canManageAgentSession: boolean;
};

/** Structural subset of the provider room service consumed by the adapter. */
export type ChapterPermissionRoomSnapshot = {
  name?: string;
  sid?: string;
  maxParticipants?: number;
  numParticipants?: number;
  /** Observed but intentionally not gated: media may be enabled after the recording boundary. */
  activeRecording?: boolean;
};

export type ChapterPermissionParticipantSnapshot = {
  sid?: string;
  identity?: string;
  permission?: Partial<ChapterParticipantPermission>;
};

export type ChapterPermissionsRooms = {
  listRooms(names: string[]): Promise<ChapterPermissionRoomSnapshot[]>;
  listParticipants(roomName: string): Promise<ChapterPermissionParticipantSnapshot[]>;
  updateParticipant(
    roomName: string,
    identity: string,
    options: { permission: ChapterParticipantPermission },
  ): Promise<unknown>;
};

export type ChapterPermissionsRequest = {
  binding: VerifiedChapterRoomBinding;
  /** Exact current provider SID observed for the adult's chapter connection. */
  remoteParticipantSid: string;
  /** Exact current provider SID observed for the child's chapter connection. */
  childParticipantSid: string;
};

export type ActivatedChapterParticipant = {
  role: ChapterPermissionRole;
  identity: string;
  sid: string;
  permission: ChapterParticipantPermission;
  changed: boolean;
};

export type ActivatedChapterPermissions = {
  operation: "activate";
  chapterRoomName: string;
  roomSid: string;
  participants: ActivatedChapterParticipant[];
};

export type RevokedChapterParticipant = {
  role: ChapterPermissionRole;
  identity: string;
  sid: string | null;
  present: boolean;
  /** False when the connection was replaced after activation; it was still de-escalated. */
  sidMatched: boolean;
  changed: boolean;
  permission: ChapterParticipantPermission | null;
};

export type RevokedChapterPermissions = {
  operation: "revoke";
  chapterRoomName: string;
  roomSid: string;
  /** Absent is a confirmed terminal state: no connection can retain a grant without a room. */
  roomState: "active" | "absent";
  participants: RevokedChapterParticipant[];
};

export type ChapterPermissionsMedia = {
  activate(input: ChapterPermissionsRequest): Promise<ActivatedChapterPermissions>;
  revoke(input: ChapterPermissionsRequest): Promise<RevokedChapterPermissions>;
};

export type ChapterPermissionFailureCode =
  | "invalid"
  | "conflict"
  | "unavailable"
  /** Activation failed and the compensating denial could not be confirmed. */
  | "rollback_unconfirmed"
  /** Revocation's denial could not be confirmed; media may still be live. */
  | "revocation_unconfirmed";

export class ChapterPermissionProviderError extends Error {
  constructor(public readonly code: ChapterPermissionFailureCode) {
    super("chapter_permissions_provider_failure");
    this.name = "ChapterPermissionProviderError";
  }
}

function invalid(): never {
  throw new ChapterPermissionProviderError("invalid");
}

function conflict(): never {
  throw new ChapterPermissionProviderError("conflict");
}

function unavailable(): never {
  throw new ChapterPermissionProviderError("unavailable");
}

function isEnvironment(value: unknown): value is ChapterRoomEnvironment {
  return value === "development" || value === "test";
}

function readUrl(value: string | undefined): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "wss:" && url.protocol !== "ws:") return null;
    if (url.username || url.password || url.search || url.hash) return null;
    if (url.pathname !== "/" && url.pathname !== "") return null;
    if (!url.hostname) return null;
    if (url.protocol === "ws:") {
      const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
      if (!local) return null;
    }
    return `${url.protocol}//${url.host}`;
  } catch {
    return null;
  }
}

function readCredential(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxCredentialLength) return null;
  for (const character of trimmed) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f) return null;
  }
  return trimmed;
}

/** Reads provider configuration only for development/test; never logs or retains values. */
export function readLiveKitChapterPermissionsConfig(
  env: Record<string, string | undefined> = process.env,
): LiveKitChapterRoomConfig | null {
  return readLiveKitChapterRoomConfig(env);
}

function assertConfig(config: LiveKitChapterRoomConfig) {
  if (!config || typeof config !== "object" || !isEnvironment(config.environment)) invalid();
  if (
    !readUrl(config.serverUrl) ||
    !readCredential(config.apiKey) ||
    !readCredential(config.apiSecret)
  ) {
    invalid();
  }
}

function serviceHost(serverUrl: string): string {
  const url = new URL(serverUrl);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  return url.origin;
}

/**
 * Re-validates the exact persisted projection before any provider client is constructed. The room
 * SID is mandatory: activation and revocation never act on a caller-derived or provisional room.
 */
function assertVerifiedBinding(
  binding: VerifiedChapterRoomBinding,
  environment: ChapterRoomEnvironment,
) {
  if (!binding || typeof binding !== "object") invalid();
  if (!isEnvironment(binding.environment) || binding.environment !== environment) invalid();
  if (
    typeof binding.callId !== "string" ||
    !opaqueIdPattern.test(binding.callId) ||
    typeof binding.chapterId !== "string" ||
    !opaqueIdPattern.test(binding.chapterId)
  ) {
    invalid();
  }
  if (!Number.isSafeInteger(binding.authorityRevision) || binding.authorityRevision < 1) {
    invalid();
  }
  if (!isCanonicalChapterRoomName(binding.chapterRoomName)) invalid();
  if (!binding.chapterRoomName.startsWith(`st-chapter-${environment}-`)) invalid();
  if (typeof binding.roomSid !== "string" || !roomSidPattern.test(binding.roomSid)) invalid();
  if (
    typeof binding.remoteParticipantId !== "string" ||
    !remoteParticipantPattern.test(binding.remoteParticipantId) ||
    typeof binding.childParticipantId !== "string" ||
    !childParticipantPattern.test(binding.childParticipantId) ||
    typeof binding.supervisorParticipantId !== "string" ||
    !supervisorParticipantPattern.test(binding.supervisorParticipantId)
  ) {
    invalid();
  }
  if (
    binding.remoteParticipantId === binding.childParticipantId ||
    binding.remoteParticipantId === binding.supervisorParticipantId ||
    binding.childParticipantId === binding.supervisorParticipantId
  ) {
    invalid();
  }
}

function assertRequest(input: ChapterPermissionsRequest, environment: ChapterRoomEnvironment) {
  if (!input || typeof input !== "object") invalid();
  assertVerifiedBinding(input.binding, environment);
  if (
    typeof input.remoteParticipantSid !== "string" ||
    !participantSidPattern.test(input.remoteParticipantSid) ||
    typeof input.childParticipantSid !== "string" ||
    !participantSidPattern.test(input.childParticipantSid) ||
    input.remoteParticipantSid === input.childParticipantSid
  ) {
    invalid();
  }
}

function withDeadline<T>(work: () => Promise<T>, deadlineMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ChapterPermissionProviderError("unavailable")), deadlineMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  });
  const attempt = Promise.resolve()
    .then(work)
    .catch((error: unknown) => {
      // Normalize every provider/SDK rejection at this boundary: no raw provider text escapes.
      if (error instanceof ChapterPermissionProviderError) throw error;
      throw new ChapterPermissionProviderError("unavailable");
    });
  return Promise.race([attempt, deadline]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function toFailure(error: unknown): ChapterPermissionProviderError {
  if (error instanceof ChapterPermissionProviderError) return error;
  return new ChapterPermissionProviderError("unavailable");
}

function deniedPermission(): ChapterParticipantPermission {
  return {
    canSubscribe: false,
    canPublish: false,
    canPublishData: false,
    canPublishSources: [],
    hidden: false,
    recorder: false,
    canUpdateMetadata: false,
    agent: false,
    canSubscribeMetrics: false,
    canManageAgentSession: false,
  };
}

function clonePermission(permission: ChapterParticipantPermission): ChapterParticipantPermission {
  return { ...permission, canPublishSources: [...permission.canPublishSources] };
}

function activatedPermission(baseline: ChapterParticipantPermission): ChapterParticipantPermission {
  return {
    ...clonePermission(baseline),
    canPublish: true,
    canPublishSources: [...allowedPublishSources],
    canSubscribe: true,
  };
}

function revokedPermission(baseline: ChapterParticipantPermission): ChapterParticipantPermission {
  return {
    ...clonePermission(baseline),
    canPublish: false,
    canPublishSources: [],
    canSubscribe: false,
  };
}

function sameSources(left: readonly TrackSource[], right: readonly TrackSource[]): boolean {
  if (left.length !== right.length) return false;
  if (new Set(left).size !== left.length) return false;
  if (new Set(right).size !== right.length) return false;
  const sources = new Set(left);
  return right.every((source) => sources.has(source));
}

function samePermission(
  left: ChapterParticipantPermission,
  right: ChapterParticipantPermission,
): boolean {
  return (
    left.canSubscribe === right.canSubscribe &&
    left.canPublish === right.canPublish &&
    left.canPublishData === right.canPublishData &&
    left.canPublishSources.length === right.canPublishSources.length &&
    sameSources(left.canPublishSources, right.canPublishSources) &&
    left.hidden === right.hidden &&
    left.recorder === right.recorder &&
    left.canUpdateMetadata === right.canUpdateMetadata &&
    left.agent === right.agent &&
    left.canSubscribeMetrics === right.canSubscribeMetrics &&
    left.canManageAgentSession === right.canManageAgentSession
  );
}

type PermissionBooleanKey = {
  [Key in keyof ChapterParticipantPermission]: ChapterParticipantPermission[Key] extends boolean
    ? Key
    : never;
}[keyof ChapterParticipantPermission];

function readPermissionBoolean(
  value: Partial<ChapterParticipantPermission>,
  key: PermissionBooleanKey,
): boolean {
  const field = value[key];
  if (typeof field !== "boolean") unavailable();
  return field;
}

/**
 * Reads one provider permission snapshot without trusting its shape. Missing permission evidence
 * is the join-only denied baseline; malformed evidence is uncertain (503), never implicit consent.
 */
function parsePermission(
  value: Partial<ChapterParticipantPermission> | undefined,
): ChapterParticipantPermission {
  if (value === undefined) return deniedPermission();
  if (!value || typeof value !== "object" || Array.isArray(value)) unavailable();
  const sources = value.canPublishSources;
  if (!Array.isArray(sources)) unavailable();
  for (const source of sources) {
    if (!Number.isInteger(source) || source < TrackSource.UNKNOWN) unavailable();
    if (source > TrackSource.SCREEN_SHARE_AUDIO) unavailable();
  }
  return {
    canSubscribe: readPermissionBoolean(value, "canSubscribe"),
    canPublish: readPermissionBoolean(value, "canPublish"),
    canPublishData: readPermissionBoolean(value, "canPublishData"),
    canPublishSources: [...sources],
    hidden: readPermissionBoolean(value, "hidden"),
    recorder: readPermissionBoolean(value, "recorder"),
    canUpdateMetadata: readPermissionBoolean(value, "canUpdateMetadata"),
    agent: readPermissionBoolean(value, "agent"),
    canSubscribeMetrics: readPermissionBoolean(value, "canSubscribeMetrics"),
    canManageAgentSession: readPermissionBoolean(value, "canManageAgentSession"),
  };
}

/**
 * Activation is only a transition from the join-only baseline. A connection that already carries
 * data, recorder, agent, metrics or metadata capability is an external grant this adapter must not
 * silently preserve or broaden; it is a conflict requiring explicit review. Partially enabled
 * media is accepted so a stale retry can converge to the canonical active state.
 */
function assertJoinOnlyBaseline(permission: ChapterParticipantPermission) {
  if (
    permission.canPublishData ||
    permission.hidden ||
    permission.recorder ||
    permission.agent ||
    permission.canUpdateMetadata ||
    permission.canSubscribeMetrics ||
    permission.canManageAgentSession
  ) {
    conflict();
  }
  if (new Set(permission.canPublishSources).size !== permission.canPublishSources.length)
    conflict();
  for (const source of permission.canPublishSources) {
    if (!allowedPublishSources.includes(source)) conflict();
  }
  if (permission.canPublish) {
    // An empty source list means "every source" in LiveKit, including screen share.
    if (permission.canPublishSources.length === 0) conflict();
  } else if (permission.canPublishSources.length !== 0) {
    conflict();
  }
}

type ParsedParticipant = {
  identity: string;
  sid: string;
  permission: ChapterParticipantPermission;
};

type RoomRead =
  | { state: "absent" }
  | { state: "replaced" }
  | { state: "active"; room: ChapterPermissionRoomSnapshot };

type SnapshotRead =
  | { state: "absent" }
  | { state: "replaced" }
  | { state: "active"; participants: ParsedParticipant[] };

type SnapshotAttempt =
  { ok: true; snapshot: SnapshotRead } | { ok: false; error: ChapterPermissionProviderError };

type Target = {
  role: ChapterPermissionRole;
  identity: string;
  expectedSid: string;
};

type CohortParticipant = Target & {
  sid: string;
  permission: ChapterParticipantPermission;
};

type ActivationPlan = CohortParticipant & {
  desired: ChapterParticipantPermission;
  denial: ChapterParticipantPermission;
  changed: boolean;
};

type RevocationPlan = Target & {
  present: boolean;
  sid: string | null;
  sidMatched: boolean;
  changed: boolean;
  permission: ChapterParticipantPermission | null;
  desired: ChapterParticipantPermission | null;
};

function assertRoomPolicy(room: ChapterPermissionRoomSnapshot) {
  if (!room || typeof room !== "object") unavailable();
  if (room.maxParticipants !== undefined) {
    if (!Number.isSafeInteger(room.maxParticipants) || room.maxParticipants < 0) unavailable();
    if (room.maxParticipants !== chapterRoomMaxParticipants) conflict();
  }
  if (room.numParticipants !== undefined) {
    if (!Number.isSafeInteger(room.numParticipants) || room.numParticipants < 0) unavailable();
    if (room.numParticipants > chapterRoomMaxParticipants) conflict();
  }
}

function exactRoomSid(room: ChapterPermissionRoomSnapshot, chapterRoomName: string): string {
  if (
    !room ||
    typeof room !== "object" ||
    room.name !== chapterRoomName ||
    typeof room.sid !== "string" ||
    !roomSidPattern.test(room.sid)
  ) {
    unavailable();
  }
  return room.sid;
}

function expectedTargets(
  binding: VerifiedChapterRoomBinding,
  request: ChapterPermissionsRequest,
): [Target, Target] {
  return [
    {
      role: "remote",
      identity: binding.remoteParticipantId,
      expectedSid: request.remoteParticipantSid,
    },
    {
      role: "child",
      identity: binding.childParticipantId,
      expectedSid: request.childParticipantSid,
    },
  ];
}

function participantByIdentity(
  participants: readonly ParsedParticipant[],
  identity: string,
): ParsedParticipant | null {
  return participants.find((participant) => participant.identity === identity) ?? null;
}

function activationCohort(
  participants: readonly ParsedParticipant[],
  targets: readonly Target[],
  binding: VerifiedChapterRoomBinding,
): CohortParticipant[] {
  if (participants.length !== 2) conflict();
  for (const participant of participants) {
    if (participant.identity === binding.supervisorParticipantId) conflict();
    if (!targets.some((target) => target.identity === participant.identity)) conflict();
  }
  return targets.map((target) => {
    const participant = participantByIdentity(participants, target.identity);
    // A replaced connection is a different grant target: never activate a SID the server did not
    // verify, even when the provider identity is unchanged.
    if (!participant || participant.sid !== target.expectedSid) conflict();
    return { ...target, sid: participant.sid, permission: participant.permission };
  });
}

function revocationPlans(
  participants: readonly ParsedParticipant[],
  targets: readonly Target[],
): RevocationPlan[] {
  return targets.map((target) => {
    const participant = participantByIdentity(participants, target.identity);
    if (!participant) {
      return {
        ...target,
        present: false,
        sid: null,
        sidMatched: false,
        changed: false,
        permission: null,
        desired: null,
      };
    }
    const desired = revokedPermission(participant.permission);
    return {
      ...target,
      present: true,
      sid: participant.sid,
      sidMatched: participant.sid === target.expectedSid,
      changed: !samePermission(participant.permission, desired),
      permission: participant.permission,
      desired,
    };
  });
}

function revokedParticipant(
  plan: RevocationPlan,
  current: ParsedParticipant | null,
): RevokedChapterParticipant {
  if (!current) {
    return {
      role: plan.role,
      identity: plan.identity,
      sid: null,
      present: false,
      sidMatched: false,
      changed: plan.changed,
      permission: null,
    };
  }
  return {
    role: plan.role,
    identity: plan.identity,
    sid: current.sid,
    present: true,
    sidMatched: current.sid === plan.expectedSid,
    changed: plan.changed,
    permission: clonePermission(current.permission),
  };
}

function absentRevocation(target: Target): RevokedChapterParticipant {
  return {
    role: target.role,
    identity: target.identity,
    sid: null,
    present: false,
    sidMatched: false,
    changed: false,
    permission: null,
  };
}

function isActivationConfirmed(snapshot: SnapshotRead, plans: readonly ActivationPlan[]): boolean {
  if (snapshot.state !== "active" || snapshot.participants.length !== 2) return false;
  for (const plan of plans) {
    const current = participantByIdentity(snapshot.participants, plan.identity);
    if (!current || current.sid !== plan.sid) return false;
    if (!samePermission(current.permission, plan.desired)) return false;
  }
  return true;
}

function isDenialConfirmed(snapshot: SnapshotRead, plans: readonly ActivationPlan[]): boolean {
  // The bound room disappearing, or its name being reused, proves every old connection is gone.
  if (snapshot.state === "absent" || snapshot.state === "replaced") return true;
  for (const plan of plans) {
    const current = participantByIdentity(snapshot.participants, plan.identity);
    if (!current) continue;
    if (!samePermission(current.permission, plan.denial)) return false;
  }
  return true;
}

function isRevocationConfirmed(snapshot: SnapshotRead, plans: readonly RevocationPlan[]): boolean {
  if (snapshot.state === "absent") return true;
  if (snapshot.state !== "active") return false;
  for (const plan of plans) {
    const current = participantByIdentity(snapshot.participants, plan.identity);
    if (!current) continue;
    if (plan.desired === null) return false;
    if (!samePermission(current.permission, plan.desired)) return false;
  }
  return true;
}

function verificationFailure(attempt: SnapshotAttempt): ChapterPermissionProviderError {
  return attempt.ok ? new ChapterPermissionProviderError("conflict") : attempt.error;
}

export function createLiveKitChapterPermissionsProvider(
  config: LiveKitChapterRoomConfig,
  dependencies: {
    rooms?: ChapterPermissionsRooms;
    /** Test-only bound; never above the shared chapter-room provider deadline. */
    deadlineMs?: number;
  } = {},
): ChapterPermissionsMedia {
  assertConfig(config);
  const deadlineMs = dependencies.deadlineMs ?? chapterRoomProviderDeadlineMs;
  if (
    !Number.isSafeInteger(deadlineMs) ||
    deadlineMs < 1 ||
    deadlineMs > chapterRoomProviderDeadlineMs
  ) {
    invalid();
  }

  const rooms: ChapterPermissionsRooms =
    dependencies.rooms ??
    new RoomServiceClient(serviceHost(config.serverUrl), config.apiKey, config.apiSecret, {
      requestTimeout: chapterRoomProviderDeadlineMs / 1000,
      failover: false,
    });
  const environment = config.environment;

  async function readRoom(binding: VerifiedChapterRoomBinding): Promise<RoomRead> {
    const listed = await withDeadline(() => rooms.listRooms([binding.chapterRoomName]), deadlineMs);
    if (!Array.isArray(listed)) unavailable();
    const matches = listed.filter(
      (room) => typeof room === "object" && room !== null && room.name === binding.chapterRoomName,
    );
    if (matches.length > 1) conflict();
    if (matches.length === 0) return { state: "absent" };
    const room = matches[0];
    if (!room) unavailable();
    const roomSid = exactRoomSid(room, binding.chapterRoomName);
    // Name reuse is a different room. Never read participants from, or write to, that room.
    if (roomSid !== binding.roomSid) return { state: "replaced" };
    assertRoomPolicy(room);
    return { state: "active", room };
  }

  async function readParticipants(
    binding: VerifiedChapterRoomBinding,
  ): Promise<ParsedParticipant[]> {
    const listed = await withDeadline(
      () => rooms.listParticipants(binding.chapterRoomName),
      deadlineMs,
    );
    if (!Array.isArray(listed)) unavailable();
    const participants: ParsedParticipant[] = [];
    for (const participant of listed) {
      if (!participant || typeof participant !== "object") unavailable();
      if (
        typeof participant.identity !== "string" ||
        !opaqueIdPattern.test(participant.identity) ||
        typeof participant.sid !== "string" ||
        !participantSidPattern.test(participant.sid)
      ) {
        unavailable();
      }
      participants.push({
        identity: participant.identity,
        sid: participant.sid,
        permission: parsePermission(participant.permission),
      });
    }
    // A duplicate identity or SID is contradictory provider evidence, never a two-connection pair.
    if (
      new Set(participants.map((participant) => participant.identity)).size !== participants.length
    ) {
      conflict();
    }
    if (new Set(participants.map((participant) => participant.sid)).size !== participants.length) {
      conflict();
    }
    return participants;
  }

  async function readSnapshot(binding: VerifiedChapterRoomBinding): Promise<SnapshotRead> {
    const room = await readRoom(binding);
    if (room.state !== "active") return room;
    const participants = await readParticipants(binding);
    if (
      typeof room.room.numParticipants === "number" &&
      room.room.numParticipants !== participants.length
    ) {
      conflict();
    }
    return { state: "active", participants };
  }

  async function tryReadSnapshot(binding: VerifiedChapterRoomBinding): Promise<SnapshotAttempt> {
    try {
      return { ok: true, snapshot: await readSnapshot(binding) };
    } catch (error) {
      return { ok: false, error: toFailure(error) };
    }
  }

  async function writePermission(
    binding: VerifiedChapterRoomBinding,
    identity: string,
    permission: ChapterParticipantPermission,
  ): Promise<void> {
    await withDeadline(
      () =>
        rooms.updateParticipant(binding.chapterRoomName, identity, {
          permission: clonePermission(permission),
        }),
      deadlineMs,
    );
  }

  function activatedResult(
    binding: VerifiedChapterRoomBinding,
    plans: readonly ActivationPlan[],
  ): ActivatedChapterPermissions {
    return {
      operation: "activate",
      chapterRoomName: binding.chapterRoomName,
      roomSid: binding.roomSid,
      participants: plans.map((plan) => ({
        role: plan.role,
        identity: plan.identity,
        sid: plan.sid,
        permission: clonePermission(plan.desired),
        changed: plan.changed,
      })),
    };
  }

  function revokedResult(
    binding: VerifiedChapterRoomBinding,
    roomState: "active" | "absent",
    participants: RevokedChapterParticipant[],
  ): RevokedChapterPermissions {
    return {
      operation: "revoke",
      chapterRoomName: binding.chapterRoomName,
      roomSid: binding.roomSid,
      roomState,
      participants,
    };
  }

  /**
   * Compensates a failed or unconfirmable activation back to denied for every target, including a
   * target whose enable write was never attempted. A target that departed is gone and needs no
   * action; a replacement under the same identity is still de-escalated. Success requires a fresh
   * provider read, never the compensation write responses.
   */
  async function compensateActivation(
    binding: VerifiedChapterRoomBinding,
    plans: readonly ActivationPlan[],
  ): Promise<boolean> {
    for (const plan of plans) {
      try {
        await writePermission(binding, plan.identity, plan.denial);
      } catch {
        // The independent read below is the only evidence; a failed deny is not trusted.
      }
    }
    const final = await tryReadSnapshot(binding);
    return final.ok && isDenialConfirmed(final.snapshot, plans);
  }

  return {
    async activate(input) {
      assertRequest(input, environment);
      const binding = input.binding;
      const initial = await readSnapshot(binding);
      if (initial.state !== "active") conflict();

      const targets = expectedTargets(binding, input);
      const cohort = activationCohort(initial.participants, targets, binding);
      for (const participant of cohort) assertJoinOnlyBaseline(participant.permission);

      const plans: ActivationPlan[] = cohort.map((participant) => {
        const desired = activatedPermission(participant.permission);
        return {
          ...participant,
          desired,
          denial: revokedPermission(participant.permission),
          changed: !samePermission(participant.permission, desired),
        };
      });
      const pending = plans.filter((plan) => plan.changed);
      if (pending.length === 0) return activatedResult(binding, plans);

      let writeFailure: ChapterPermissionProviderError | null = null;
      for (const plan of pending) {
        try {
          await writePermission(binding, plan.identity, plan.desired);
        } catch (error) {
          writeFailure = toFailure(error);
          break;
        }
      }

      // A timed-out write may still have been applied by the provider. The fresh read decides.
      const verification = await tryReadSnapshot(binding);
      if (verification.ok && isActivationConfirmed(verification.snapshot, plans)) {
        return activatedResult(binding, plans);
      }

      const rollbackConfirmed = await compensateActivation(binding, plans);
      if (!rollbackConfirmed) {
        throw new ChapterPermissionProviderError("rollback_unconfirmed");
      }
      throw writeFailure ?? verificationFailure(verification);
    },

    async revoke(input) {
      assertRequest(input, environment);
      const binding = input.binding;
      const initial = await readSnapshot(binding);
      if (initial.state === "replaced") conflict();

      const targets = expectedTargets(binding, input);
      if (initial.state === "absent") {
        return revokedResult(binding, "absent", targets.map(absentRevocation));
      }

      const plans = revocationPlans(initial.participants, targets);
      const pending = plans.filter((plan) => plan.present && plan.changed);
      if (pending.length === 0) {
        return revokedResult(
          binding,
          "active",
          plans.map((plan) =>
            revokedParticipant(plan, participantByIdentity(initial.participants, plan.identity)),
          ),
        );
      }

      for (const plan of pending) {
        if (plan.desired === null) continue;
        try {
          await writePermission(binding, plan.identity, plan.desired);
        } catch {
          // A departed or failed connection must not block revoking the other participant. The
          // independent read below distinguishes a late effect from an unconfirmed revocation.
        }
      }

      const verification = await tryReadSnapshot(binding);
      if (!verification.ok) {
        throw new ChapterPermissionProviderError("revocation_unconfirmed");
      }
      const final = verification.snapshot;
      if (final.state === "replaced") conflict();
      if (final.state === "absent") {
        return revokedResult(
          binding,
          "absent",
          plans.map((plan) => revokedParticipant(plan, null)),
        );
      }
      if (!isRevocationConfirmed(final, plans)) {
        throw new ChapterPermissionProviderError("revocation_unconfirmed");
      }
      return revokedResult(
        binding,
        "active",
        plans.map((plan) =>
          revokedParticipant(plan, participantByIdentity(final.participants, plan.identity)),
        ),
      );
    },
  };
}
