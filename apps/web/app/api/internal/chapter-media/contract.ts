import { z } from "zod";
import type { ChapterEgressPhase, ChapterEgressSegmentBinding } from "../chapter-egress/provider";
import type { ChapterPermissionsRequest } from "../chapter-permissions/provider";
import type {
  ChapterRoomEnvironment,
  VerifiedChapterRoomBinding,
} from "../../livekit/chapter/provider";

/**
 * Strict, server-only contract for the chapter media operations boundary.
 *
 * This module owns request validation and the independent validation/projection of provider
 * results returned by the isolated chapter permissions and track egress adapters. It derives no
 * authority, evaluates no consent, signs no token, persists no state, constructs no provider client
 * and imports no provider SDK. The route is its only caller.
 *
 * A provider result is untrusted even when it comes from our own adapter: every field is
 * re-validated against the request binding before it can appear in a 200 response. A mismatch is a
 * contract violation, never a partially trusted result.
 */

const opaqueIdPattern = /^[A-Za-z0-9_-]{1,256}$/;
const roomSidPattern = /^[A-Za-z0-9_-]{1,256}$/;
/** Provider track-egress participant SID bound used by the egress adapter. */
const egressParticipantSidPattern = /^PA_[A-Za-z0-9_-]{1,120}$/;
/** The permissions adapter accepts a wider provider SID bound. */
const permissionParticipantSidPattern = /^PA_[A-Za-z0-9_-]{1,253}$/;
const trackSidPattern = /^TR_[A-Za-z0-9_-]{1,120}$/;
const egressIdPattern = /^EG_[A-Za-z0-9_-]{1,120}$/;
const chapterRoomNamePattern = /^st-chapter-(?:development|test)-[0-9a-f]{40}$/;
const remoteParticipantPattern = /^chapter-remote-[0-9a-f]{40}$/;
const childParticipantPattern = /^chapter-child-[0-9a-f]{40}$/;
const supervisorParticipantPattern = /^nearby-[A-Za-z0-9_-]{1,400}$/;
/** Matches the egress adapter's `chapter-egress/v1/<environment>/<role>-<source>/<digest>`. */
const objectKeyPrefixPattern =
  /^chapter-egress\/v1\/(?:development|test)\/(?:remote|child)-(?:microphone|camera)\/[0-9a-f]{64}$/;
const maxChapterRoomNameLength = 300;
const maxPrivateKeyLength = 1024;
const maxSegmentIndex = 999;
const maxPermissionSources = 2;

/** The adapter's canonical segment index bound (`chapter-egress/provider.ts`). */
export const chapterMediaMaxSegmentIndex = maxSegmentIndex;

/** LiveKit `TrackSource.CAMERA` and `TrackSource.MICROPHONE`, the only grantable sources. */
const cameraSource = 1;
const microphoneSource = 2;
const maxTrackSource = 4;

const environmentSchema = z.enum(["development", "test"]);
const roleSchema = z.enum(["remote", "child"]);
const sourceSchema = z.enum(["microphone", "camera"]);

const phaseValues = ["requested", "active", "stopping", "stopped", "failed"] as const;

const verifiedBindingSchema = z
  .object({
    environment: environmentSchema,
    callId: z.string().regex(opaqueIdPattern),
    chapterId: z.string().regex(opaqueIdPattern),
    authorityRevision: z
      .number()
      .int()
      .positive()
      .refine((value) => Number.isSafeInteger(value)),
    chapterRoomName: z.string().max(maxChapterRoomNameLength).regex(chapterRoomNamePattern),
    remoteParticipantId: z.string().regex(remoteParticipantPattern),
    childParticipantId: z.string().regex(childParticipantPattern),
    supervisorParticipantId: z.string().regex(supervisorParticipantPattern),
    /** Only the exact persisted provider room SID is accepted; never a provisional room. */
    roomSid: z.string().regex(roomSidPattern),
  })
  .strict();

const permissionsInputSchema = z
  .object({
    binding: verifiedBindingSchema,
    remoteParticipantSid: z.string().regex(permissionParticipantSidPattern),
    childParticipantSid: z.string().regex(permissionParticipantSidPattern),
  })
  .strict();

const segmentInputSchema = z
  .object({
    chapter: verifiedBindingSchema,
    participantSid: z.string().regex(egressParticipantSidPattern),
    role: roleSchema,
    source: sourceSchema,
    trackSid: z.string().regex(trackSidPattern),
    segmentIndex: z.number().int().min(0).max(maxSegmentIndex),
  })
  .strict();

/**
 * Exactly six operations across two isolated adapters. Unknown operations, extra fields, a
 * permissions payload for an egress operation (or the reverse), and an `egressId` where the
 * operation does not address a persisted provider egress are all rejected before any provider
 * client is constructed.
 */
export const chapterMediaRequestSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("activate"), input: permissionsInputSchema }).strict(),
  z.object({ operation: z.literal("revoke"), input: permissionsInputSchema }).strict(),
  z.object({ operation: z.literal("start"), input: segmentInputSchema }).strict(),
  z.object({ operation: z.literal("reconcile"), input: segmentInputSchema }).strict(),
  z
    .object({
      operation: z.literal("observe"),
      input: segmentInputSchema,
      egressId: z.string().regex(egressIdPattern),
    })
    .strict(),
  z
    .object({
      operation: z.literal("stop"),
      input: segmentInputSchema,
      egressId: z.string().regex(egressIdPattern),
    })
    .strict(),
]);

export type ChapterMediaRequest = z.infer<typeof chapterMediaRequestSchema>;

export type ChapterMediaCommand =
  | { operation: "activate" | "revoke"; input: ChapterPermissionsRequest }
  | { operation: "start" | "reconcile"; input: ChapterEgressSegmentBinding }
  | {
      operation: "observe" | "stop";
      input: ChapterEgressSegmentBinding;
      egressId: string;
    };

function verifiedBinding(
  input: z.infer<typeof verifiedBindingSchema>,
  environment: ChapterRoomEnvironment,
): VerifiedChapterRoomBinding | null {
  if (input.environment !== environment) return null;
  if (!input.chapterRoomName.startsWith(`st-chapter-${environment}-`)) return null;
  const identities = [
    input.remoteParticipantId,
    input.childParticipantId,
    input.supervisorParticipantId,
  ];
  if (new Set(identities).size !== identities.length) return null;
  return {
    environment: input.environment,
    callId: input.callId,
    chapterId: input.chapterId,
    authorityRevision: input.authorityRevision,
    chapterRoomName: input.chapterRoomName,
    remoteParticipantId: input.remoteParticipantId,
    childParticipantId: input.childParticipantId,
    supervisorParticipantId: input.supervisorParticipantId,
    roomSid: input.roomSid,
  };
}

function permissionsRequest(
  input: z.infer<typeof permissionsInputSchema>,
  environment: ChapterRoomEnvironment,
): ChapterPermissionsRequest | null {
  const binding = verifiedBinding(input.binding, environment);
  if (!binding) return null;
  if (input.remoteParticipantSid === input.childParticipantSid) return null;
  return {
    binding,
    remoteParticipantSid: input.remoteParticipantSid,
    childParticipantSid: input.childParticipantSid,
  };
}

function segmentBinding(
  input: z.infer<typeof segmentInputSchema>,
  environment: ChapterRoomEnvironment,
): ChapterEgressSegmentBinding | null {
  const chapter = verifiedBinding(input.chapter, environment);
  if (!chapter) return null;
  return {
    chapter,
    participantSid: input.participantSid,
    role: input.role,
    source: input.source,
    trackSid: input.trackSid,
    segmentIndex: input.segmentIndex,
  };
}

/** Cross-field normalisation that zod cannot express. Returns null for any malformed command. */
export function normalizeChapterMediaRequest(
  request: ChapterMediaRequest,
  environment: ChapterRoomEnvironment,
): ChapterMediaCommand | null {
  switch (request.operation) {
    case "activate":
    case "revoke": {
      const input = permissionsRequest(request.input, environment);
      return input ? { operation: request.operation, input } : null;
    }
    case "start":
    case "reconcile": {
      const input = segmentBinding(request.input, environment);
      return input ? { operation: request.operation, input } : null;
    }
    case "observe":
    case "stop": {
      const input = segmentBinding(request.input, environment);
      if (!input || !egressIdPattern.test(request.egressId)) return null;
      return { operation: request.operation, input, egressId: request.egressId };
    }
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Provider result validation and minimal projection
// ---------------------------------------------------------------------------------------------

export type ChapterMediaActivatedParticipant = {
  role: "remote" | "child";
  sid: string;
  changed: boolean;
  canPublish: true;
  canSubscribe: true;
  canPublishSources: ["camera", "microphone"];
};

export type ChapterMediaActivatedResult = {
  chapterRoomName: string;
  roomSid: string;
  participants: ChapterMediaActivatedParticipant[];
};

export type ChapterMediaRevokedParticipant = {
  role: "remote" | "child";
  sid: string | null;
  present: boolean;
  sidMatched: boolean;
  changed: boolean;
};

export type ChapterMediaRevokedResult = {
  chapterRoomName: string;
  roomSid: string;
  roomState: "active" | "absent";
  participants: ChapterMediaRevokedParticipant[];
};

export type ChapterMediaObservationResult = {
  chapterRoomName: string;
  roomSid: string;
  egressId: string;
  role: "remote" | "child";
  source: "microphone" | "camera";
  participantSid: string;
  trackSid: string;
  segmentIndex: number;
  objectKeyPrefix: string;
  /** Requested output path; it may still contain the provider's `{time}` template token. */
  outputPath: string;
  /** Final private bucket-relative object key, only after the provider reports a file result. */
  objectKey: string | null;
  phase: ChapterEgressPhase;
  media: "unverified";
  file: { sizeBytes: number | null; durationMs: number | null } | null;
};

export type ChapterMediaReconciliationResult =
  | {
      state: "absent";
      evidence: "provider-listing";
      chapterRoomName: string;
      role: "remote" | "child";
      source: "microphone" | "camera";
      trackSid: string;
      segmentIndex: number;
    }
  | { state: "present"; observation: ChapterMediaObservationResult };

export type ChapterMediaResult =
  | ChapterMediaActivatedResult
  | ChapterMediaRevokedResult
  | ChapterMediaObservationResult
  | ChapterMediaReconciliationResult;

/** A provider result contradicted the request or its own contract. Never carries detail. */
export class ChapterMediaContractError extends Error {
  constructor() {
    super("chapter_media_contract_violation");
    this.name = "ChapterMediaContractError";
  }
}

function contractViolation(): never {
  throw new ChapterMediaContractError();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") contractViolation();
  return value;
}

function readCount(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) contractViolation();
  return value;
}

function readRole(value: unknown): "remote" | "child" {
  if (value !== "remote" && value !== "child") contractViolation();
  return value;
}

type ParsedPermission = {
  canSubscribe: boolean;
  canPublish: boolean;
  canPublishData: boolean;
  canPublishSources: number[];
  hidden: boolean;
  recorder: boolean;
  canUpdateMetadata: boolean;
  agent: boolean;
  canSubscribeMetrics: boolean;
  canManageAgentSession: boolean;
};

function readPermission(value: unknown): ParsedPermission {
  if (!isRecord(value)) contractViolation();
  const rawSources: unknown = value.canPublishSources;
  if (!Array.isArray(rawSources) || rawSources.length > maxPermissionSources) contractViolation();
  const sources: readonly unknown[] = rawSources;
  const canPublishSources: number[] = [];
  for (const source of sources) {
    if (typeof source !== "number" || !Number.isInteger(source)) contractViolation();
    if (source < 0 || source > maxTrackSource) contractViolation();
    canPublishSources.push(source);
  }
  if (new Set(canPublishSources).size !== canPublishSources.length) contractViolation();
  return {
    canSubscribe: readBoolean(value.canSubscribe),
    canPublish: readBoolean(value.canPublish),
    canPublishData: readBoolean(value.canPublishData),
    canPublishSources,
    hidden: readBoolean(value.hidden),
    recorder: readBoolean(value.recorder),
    canUpdateMetadata: readBoolean(value.canUpdateMetadata),
    agent: readBoolean(value.agent),
    canSubscribeMetrics: readBoolean(value.canSubscribeMetrics),
    canManageAgentSession: readBoolean(value.canManageAgentSession),
  };
}

/**
 * The adapter's activation result is the canonical media grant: publish and subscribe on camera
 * and microphone only. Every unmanaged capability stays denied; a result that silently widened it
 * is a contract violation even though the provider accepted the write.
 */
function assertActivatedPermission(permission: ParsedPermission) {
  if (!permission.canPublish || !permission.canSubscribe) contractViolation();
  if (permission.canPublishSources.length !== maxPermissionSources) contractViolation();
  if (
    !permission.canPublishSources.includes(cameraSource) ||
    !permission.canPublishSources.includes(microphoneSource)
  ) {
    contractViolation();
  }
  if (
    permission.canPublishData ||
    permission.hidden ||
    permission.recorder ||
    permission.canUpdateMetadata ||
    permission.agent ||
    permission.canSubscribeMetrics ||
    permission.canManageAgentSession
  ) {
    contractViolation();
  }
}

/** Revocation only has to prove chapter media is denied; unmanaged baseline grants are preserved. */
function assertDeniedMediaPermission(permission: ParsedPermission) {
  if (permission.canPublish || permission.canSubscribe) contractViolation();
  if (permission.canPublishSources.length !== 0) contractViolation();
}

function readPrivatePath(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxPrivateKeyLength) {
    contractViolation();
  }
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) contractViolation();
  }
  // Provider/object URLs are untrustworthy evidence, never a bucket-relative private key.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) contractViolation();
  return value;
}

function readFile(value: unknown): { sizeBytes: number | null; durationMs: number | null } | null {
  if (value === null) return null;
  if (!isRecord(value)) contractViolation();
  return {
    sizeBytes: readCount(value.sizeBytes),
    durationMs: readCount(value.durationMs),
  };
}

export function projectActivatedResult(
  result: unknown,
  request: ChapterPermissionsRequest,
): ChapterMediaActivatedResult {
  if (!isRecord(result)) contractViolation();
  if (result.operation !== "activate") contractViolation();
  if (result.chapterRoomName !== request.binding.chapterRoomName) contractViolation();
  if (result.roomSid !== request.binding.roomSid) contractViolation();
  const rawParticipants: unknown = result.participants;
  if (!Array.isArray(rawParticipants) || rawParticipants.length !== 2) contractViolation();
  const participants: readonly unknown[] = rawParticipants;
  const byRole = new Map<string, ChapterMediaActivatedParticipant>();
  for (const raw of participants) {
    if (!isRecord(raw)) contractViolation();
    const role = readRole(raw.role);
    if (byRole.has(role)) contractViolation();
    const expectedIdentity =
      role === "remote" ? request.binding.remoteParticipantId : request.binding.childParticipantId;
    const expectedSid =
      role === "remote" ? request.remoteParticipantSid : request.childParticipantSid;
    if (raw.identity !== expectedIdentity) contractViolation();
    if (raw.sid !== expectedSid) contractViolation();
    const changed = readBoolean(raw.changed);
    assertActivatedPermission(readPermission(raw.permission));
    byRole.set(role, {
      role,
      sid: expectedSid,
      changed,
      canPublish: true,
      canSubscribe: true,
      canPublishSources: ["camera", "microphone"],
    });
  }
  const remote = byRole.get("remote");
  const child = byRole.get("child");
  if (!remote || !child) contractViolation();
  return {
    chapterRoomName: request.binding.chapterRoomName,
    roomSid: request.binding.roomSid,
    participants: [remote, child],
  };
}

export function projectRevokedResult(
  result: unknown,
  request: ChapterPermissionsRequest,
): ChapterMediaRevokedResult {
  if (!isRecord(result)) contractViolation();
  if (result.operation !== "revoke") contractViolation();
  if (result.chapterRoomName !== request.binding.chapterRoomName) contractViolation();
  if (result.roomSid !== request.binding.roomSid) contractViolation();
  const roomState = result.roomState;
  if (roomState !== "active" && roomState !== "absent") contractViolation();
  const rawParticipants: unknown = result.participants;
  if (!Array.isArray(rawParticipants) || rawParticipants.length !== 2) contractViolation();
  const participants: readonly unknown[] = rawParticipants;
  const byRole = new Map<string, ChapterMediaRevokedParticipant>();
  for (const raw of participants) {
    if (!isRecord(raw)) contractViolation();
    const role = readRole(raw.role);
    if (byRole.has(role)) contractViolation();
    const expectedIdentity =
      role === "remote" ? request.binding.remoteParticipantId : request.binding.childParticipantId;
    if (raw.identity !== expectedIdentity) contractViolation();
    const present = readBoolean(raw.present);
    const sidMatched = readBoolean(raw.sidMatched);
    const changed = readBoolean(raw.changed);
    if (present) {
      if (typeof raw.sid !== "string" || !permissionParticipantSidPattern.test(raw.sid)) {
        contractViolation();
      }
      assertDeniedMediaPermission(readPermission(raw.permission));
      const expectedSid =
        role === "remote" ? request.remoteParticipantSid : request.childParticipantSid;
      if (sidMatched !== (raw.sid === expectedSid)) contractViolation();
      byRole.set(role, { role, sid: raw.sid, present: true, sidMatched, changed });
    } else {
      if (raw.sid !== null || raw.permission !== null) contractViolation();
      if (sidMatched) contractViolation();
      // `changed` may be true when the connection held a grant on the initial read and then
      // departed (or the room disappeared) before verification. It describes the pre-revocation
      // snapshot, never a live grant: presence false and a null permission are the safety proof.
      byRole.set(role, {
        role,
        sid: null,
        present: false,
        sidMatched: false,
        changed,
      });
    }
  }
  const remote = byRole.get("remote");
  const child = byRole.get("child");
  if (!remote || !child) contractViolation();
  if (roomState === "absent" && (remote.present || child.present)) contractViolation();
  return {
    chapterRoomName: request.binding.chapterRoomName,
    roomSid: request.binding.roomSid,
    roomState,
    participants: [remote, child],
  };
}

function readObservation(
  result: Record<string, unknown>,
  binding: ChapterEgressSegmentBinding,
  expectedEgressId: string | null,
): ChapterMediaObservationResult {
  if (result.chapterRoomName !== binding.chapter.chapterRoomName) contractViolation();
  if (result.roomSid !== binding.chapter.roomSid) contractViolation();
  if (typeof result.egressId !== "string" || !egressIdPattern.test(result.egressId)) {
    contractViolation();
  }
  if (expectedEgressId !== null && result.egressId !== expectedEgressId) contractViolation();
  if (result.role !== binding.role || result.source !== binding.source) contractViolation();
  if (result.participantSid !== binding.participantSid) contractViolation();
  if (result.trackSid !== binding.trackSid) contractViolation();
  if (result.segmentIndex !== binding.segmentIndex) contractViolation();
  const objectKeyPrefix = result.objectKeyPrefix;
  if (typeof objectKeyPrefix !== "string" || !objectKeyPrefixPattern.test(objectKeyPrefix)) {
    contractViolation();
  }
  const namespace = `chapter-egress/v1/${binding.chapter.environment}/${binding.role}-${binding.source}/`;
  if (!objectKeyPrefix.startsWith(namespace)) contractViolation();
  const outputPath = readPrivatePath(result.outputPath);
  if (!outputPath.startsWith(`${objectKeyPrefix}-`)) contractViolation();
  let objectKey: string | null;
  if (result.objectKey === null) {
    objectKey = null;
  } else {
    objectKey = readPrivatePath(result.objectKey);
    if (!objectKey.startsWith(`${objectKeyPrefix}-`)) contractViolation();
  }
  const phase = result.phase;
  if (typeof phase !== "string" || !phaseValues.includes(phase as (typeof phaseValues)[number])) {
    contractViolation();
  }
  if (result.media !== "unverified") contractViolation();
  return {
    chapterRoomName: binding.chapter.chapterRoomName,
    roomSid: binding.chapter.roomSid,
    egressId: result.egressId,
    role: binding.role,
    source: binding.source,
    participantSid: binding.participantSid,
    trackSid: binding.trackSid,
    segmentIndex: binding.segmentIndex,
    objectKeyPrefix,
    outputPath,
    objectKey,
    phase: phase as ChapterEgressPhase,
    media: "unverified",
    file: readFile(result.file),
  };
}

export function projectObservationResult(
  result: unknown,
  binding: ChapterEgressSegmentBinding,
  expectedEgressId: string | null,
): ChapterMediaObservationResult {
  if (!isRecord(result)) contractViolation();
  return readObservation(result, binding, expectedEgressId);
}

export function projectReconciliationResult(
  result: unknown,
  binding: ChapterEgressSegmentBinding,
): ChapterMediaReconciliationResult {
  if (!isRecord(result)) contractViolation();
  if (result.state === "absent") {
    if (result.evidence !== "provider-listing") contractViolation();
    if (result.chapterRoomName !== binding.chapter.chapterRoomName) contractViolation();
    if (result.role !== binding.role || result.source !== binding.source) contractViolation();
    if (result.trackSid !== binding.trackSid) contractViolation();
    if (result.segmentIndex !== binding.segmentIndex) contractViolation();
    return {
      state: "absent",
      evidence: "provider-listing",
      chapterRoomName: binding.chapter.chapterRoomName,
      role: binding.role,
      source: binding.source,
      trackSid: binding.trackSid,
      segmentIndex: binding.segmentIndex,
    };
  }
  if (result.state === "present") {
    return {
      state: "present",
      observation: readObservation(
        isRecord(result.observation) ? result.observation : contractViolation(),
        binding,
        null,
      ),
    };
  }
  return contractViolation();
}
