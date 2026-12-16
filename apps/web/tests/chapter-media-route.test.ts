import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Synthetic LiveKit SDK doubles. The real chapter-media route, the real chapter permissions
 * adapter and the real chapter track egress adapter run in every test; only the two provider
 * service clients and the SDK message/enum types are replaced. No test performs a network call,
 * sleeps, reads real family data or writes to a provider. Controlled promises plus fake timers
 * replace arbitrary delays.
 */
const sdk = vi.hoisted(() => {
  type Permission = {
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
  type Track = { sid: string; type: number; source: number; muted: boolean };
  type Participant = {
    sid: string;
    identity: string;
    tracks: Track[];
    permission: Permission;
  };
  type Room = {
    name: string;
    sid: string;
    maxParticipants: number;
    activeRecording: boolean;
    participants: Participant[];
  };
  type Egress = {
    egressId: string;
    roomName: string;
    status: number;
    request: {
      case: string;
      value?: {
        roomName?: string;
        trackId?: string;
        output?: { case?: string; value?: { filepath?: string; disableManifest?: boolean } };
      };
    };
    fileResults?: Array<{
      filename?: string;
      size?: bigint;
      duration?: bigint;
      location?: string;
    }>;
  };
  type ConstructorCall = { host: string; apiKey: string; apiSecret: string; options: unknown };
  type UpdateOutcome =
    | "resolve"
    | "reject"
    | "reject-after-apply"
    | "hang"
    | "hang-after-apply"
    | "resolve-without-apply";

  const privateMarker = "synthetic-chapter-media-detail-do-not-leak";
  const storedRooms = new Map<string, Room>();
  const storedEgress: Egress[] = [];
  const constructed: ConstructorCall[] = [];
  const egressConstructed: ConstructorCall[] = [];
  const updateCalls: Array<{ roomName: string; identity: string; permission: Permission }> = [];
  const startCalls: Array<{ roomName: string; trackSid: string; output: unknown }> = [];
  const stopCalls: string[] = [];
  const listEgressCalls: string[] = [];

  const state = {
    listRoomsFailure: null as Error | null,
    listRoomsNever: false,
    listRoomsOverride: null as (() => unknown) | null,
    participantListFailure: null as Error | null,
    participantListNever: false,
    updateOutcomes: [] as UpdateOutcome[],
    updateHook: null as ((context: { roomName: string; identity: string }) => void) | null,
    egressListFailure: null as Error | null,
    egressListNever: false,
    egressListOverride: null as ((listed: Egress[]) => unknown) | null,
    startFailureBeforeInsert: false,
    startFailureAfterInsert: false,
    startNever: false,
    startStatus: 0,
    startResponseOverride: null as ((egress: Egress) => unknown) | null,
    duplicateOnStart: false,
    stopFailureBeforeTransition: false,
    stopFailureAfterTransition: false,
    stopNever: false,
    stopStatus: 3,
    removeOnStopFailure: false,
    includeFileResult: false,
    nextEgressId: 1,
  };

  function clonePermission(permission: Permission): Permission {
    return { ...permission, canPublishSources: [...permission.canPublishSources] };
  }

  function cloneEgress(egress: Egress): Egress {
    return structuredClone(egress);
  }

  function roomSnapshot(room: Room) {
    return {
      name: room.name,
      sid: room.sid,
      maxParticipants: room.maxParticipants,
      activeRecording: room.activeRecording,
      numParticipants: room.participants.length,
    };
  }

  function participantSnapshot(participant: Participant) {
    return {
      sid: participant.sid,
      identity: participant.identity,
      tracks: participant.tracks.map((track) => ({ ...track })),
      permission: clonePermission(participant.permission),
    };
  }

  const defaultListRooms = async (names: string[]) => {
    if (state.listRoomsNever) return new Promise<never>(() => undefined);
    if (state.listRoomsFailure) throw state.listRoomsFailure;
    if (state.listRoomsOverride) return state.listRoomsOverride();
    return [...storedRooms.values()].filter((room) => names.includes(room.name)).map(roomSnapshot);
  };

  const defaultListParticipants = async (roomName: string) => {
    if (state.participantListNever) return new Promise<never>(() => undefined);
    if (state.participantListFailure) throw state.participantListFailure;
    const room = storedRooms.get(roomName);
    return (room?.participants ?? []).map(participantSnapshot);
  };

  const defaultUpdateParticipant = async (
    roomName: string,
    identity: string,
    options: { permission?: Permission } | undefined,
  ) => {
    if (!options?.permission) throw new Error(privateMarker);
    updateCalls.push({
      roomName,
      identity,
      permission: clonePermission(options.permission),
    });
    const outcome = state.updateOutcomes.shift() ?? "resolve";
    const room = storedRooms.get(roomName);
    const participant = room?.participants.find((entry) => entry.identity === identity);
    if (outcome === "reject") throw new Error(`${privateMarker} ${identity} ${roomName}`);
    if (outcome === "hang") return new Promise<never>(() => undefined);
    if (outcome !== "resolve-without-apply" && participant) {
      participant.permission = clonePermission(options.permission);
    }
    state.updateHook?.({ roomName, identity });
    if (outcome === "reject-after-apply") throw new Error(privateMarker);
    if (outcome === "hang-after-apply") return new Promise<never>(() => undefined);
    return participant ? participantSnapshot(participant) : undefined;
  };

  const defaultListEgress = async (options: { roomName: string }) => {
    listEgressCalls.push(options.roomName);
    if (state.egressListNever) return new Promise<never>(() => undefined);
    if (state.egressListFailure) throw state.egressListFailure;
    const listed = storedEgress
      .filter((egress) => egress.roomName === options.roomName)
      .map(cloneEgress);
    return state.egressListOverride ? state.egressListOverride(listed) : listed;
  };

  const defaultStartTrackEgress = async (
    roomName: string,
    output: unknown,
    trackSid: string,
  ): Promise<unknown> => {
    const filepath = (output as { filepath?: unknown }).filepath;
    if (typeof filepath !== "string") throw new Error(privateMarker);
    startCalls.push({ roomName, trackSid, output });
    if (state.startFailureBeforeInsert) throw new Error(`${privateMarker} ${roomName}`);
    if (state.startNever) return new Promise<never>(() => undefined);
    const egressId = `EG_synthetic_media_${state.nextEgressId++}`;
    const egress: Egress = {
      egressId,
      roomName,
      status: state.startStatus,
      request: {
        case: "track",
        value: {
          roomName,
          trackId: trackSid,
          output: { case: "file", value: { filepath, disableManifest: false } },
        },
      },
      fileResults: [],
    };
    storedEgress.push(egress);
    if (state.duplicateOnStart) {
      storedEgress.push({ ...cloneEgress(egress), egressId: `${egressId}_duplicate` });
    }
    if (state.startFailureAfterInsert) throw new Error(`${privateMarker} ${roomName}`);
    const response = cloneEgress(egress);
    return state.startResponseOverride ? state.startResponseOverride(response) : response;
  };

  const defaultStopEgress = async (egressId: string): Promise<unknown> => {
    stopCalls.push(egressId);
    if (state.stopNever) return new Promise<never>(() => undefined);
    const target = storedEgress.find((egress) => egress.egressId === egressId);
    if (!target) throw new Error(privateMarker);
    if (state.stopFailureAfterTransition) {
      target.status = state.stopStatus;
      throw new Error(`${privateMarker} ${egressId}`);
    }
    if (state.stopFailureBeforeTransition) {
      if (state.removeOnStopFailure) {
        const index = storedEgress.findIndex((egress) => egress.egressId === egressId);
        if (index >= 0) storedEgress.splice(index, 1);
      }
      throw new Error(privateMarker);
    }
    target.status = state.stopStatus;
    if (state.includeFileResult) {
      const filepath = target.request.value?.output?.value?.filepath;
      if (!filepath) throw new Error(privateMarker);
      target.fileResults = [
        {
          filename: filepath.replace("-{time}", "-20260101T000000.ogg"),
          size: 1_234n,
          duration: 4_000_000_000n,
          location: "https://private-objects.example.invalid/leaked-object",
        },
      ];
    }
    return cloneEgress(target);
  };

  const listRooms = vi.fn(defaultListRooms);
  const listParticipants = vi.fn(defaultListParticipants);
  const updateParticipant = vi.fn(defaultUpdateParticipant);
  const listEgress = vi.fn(defaultListEgress);
  const startTrackEgress = vi.fn(defaultStartTrackEgress);
  const stopEgress = vi.fn(defaultStopEgress);

  class RoomServiceClient {
    constructor(host: string, apiKey: string, apiSecret: string, options?: unknown) {
      constructed.push({ host, apiKey, apiSecret, options });
    }

    listRooms(names: string[]) {
      return listRooms(names);
    }

    listParticipants(roomName: string) {
      return listParticipants(roomName);
    }

    updateParticipant(roomName: string, identity: string, options: { permission: Permission }) {
      return updateParticipant(roomName, identity, options);
    }
  }

  class EgressClient {
    constructor(host: string, apiKey: string, apiSecret: string, options?: unknown) {
      egressConstructed.push({ host, apiKey, apiSecret, options });
    }

    listEgress(options: { roomName: string }) {
      return listEgress(options);
    }

    startTrackEgress(roomName: string, output: unknown, trackSid: string) {
      return startTrackEgress(roomName, output, trackSid);
    }

    stopEgress(egressId: string) {
      return stopEgress(egressId);
    }
  }

  function reset() {
    storedRooms.clear();
    storedEgress.length = 0;
    constructed.length = 0;
    egressConstructed.length = 0;
    updateCalls.length = 0;
    startCalls.length = 0;
    stopCalls.length = 0;
    listEgressCalls.length = 0;
    state.listRoomsFailure = null;
    state.listRoomsNever = false;
    state.listRoomsOverride = null;
    state.participantListFailure = null;
    state.participantListNever = false;
    state.updateOutcomes = [];
    state.updateHook = null;
    state.egressListFailure = null;
    state.egressListNever = false;
    state.egressListOverride = null;
    state.startFailureBeforeInsert = false;
    state.startFailureAfterInsert = false;
    state.startNever = false;
    state.startStatus = 0;
    state.startResponseOverride = null;
    state.duplicateOnStart = false;
    state.stopFailureBeforeTransition = false;
    state.stopFailureAfterTransition = false;
    state.stopNever = false;
    state.stopStatus = 3;
    state.removeOnStopFailure = false;
    state.includeFileResult = false;
    state.nextEgressId = 1;
    listRooms.mockReset().mockImplementation(defaultListRooms);
    listParticipants.mockReset().mockImplementation(defaultListParticipants);
    updateParticipant.mockReset().mockImplementation(defaultUpdateParticipant);
    listEgress.mockReset().mockImplementation(defaultListEgress);
    startTrackEgress.mockReset().mockImplementation(defaultStartTrackEgress);
    stopEgress.mockReset().mockImplementation(defaultStopEgress);
  }

  return {
    privateMarker,
    storedRooms,
    storedEgress,
    constructed,
    egressConstructed,
    updateCalls,
    startCalls,
    stopCalls,
    listEgressCalls,
    state,
    listRooms,
    listParticipants,
    updateParticipant,
    listEgress,
    startTrackEgress,
    stopEgress,
    RoomServiceClient,
    EgressClient,
    roomSnapshot,
    cloneEgress,
    reset,
  };
});

vi.mock("livekit-server-sdk", () => {
  class DirectFileOutput {
    constructor(fields: Record<string, unknown> = {}) {
      Object.assign(this, fields);
    }
  }
  class S3Upload {
    constructor(fields: Record<string, unknown> = {}) {
      Object.assign(this, fields);
    }
  }
  return {
    RoomServiceClient: sdk.RoomServiceClient,
    EgressClient: sdk.EgressClient,
    DirectFileOutput,
    S3Upload,
    EgressStatus: {
      EGRESS_STARTING: 0,
      EGRESS_ACTIVE: 1,
      EGRESS_ENDING: 2,
      EGRESS_COMPLETE: 3,
      EGRESS_FAILED: 4,
      EGRESS_ABORTED: 5,
      EGRESS_LIMIT_REACHED: 6,
    },
    TrackType: { AUDIO: 0, VIDEO: 1 },
    TrackSource: {
      UNKNOWN: 0,
      CAMERA: 1,
      MICROPHONE: 2,
      SCREEN_SHARE: 3,
      SCREEN_SHARE_AUDIO: 4,
    },
  };
});

import { POST } from "../app/api/internal/chapter-media/route";
import {
  ChapterMediaContractError,
  projectActivatedResult,
  projectObservationResult,
  projectReconciliationResult,
  projectRevokedResult,
} from "../app/api/internal/chapter-media/contract";
import type { ChapterEgressSegmentBinding } from "../app/api/internal/chapter-egress/provider";
import type { ChapterPermissionsRequest } from "../app/api/internal/chapter-permissions/provider";
import type { VerifiedChapterRoomBinding } from "../app/api/livekit/chapter/provider";

const WEB_URL = "https://storytime.synthetic";
const MEDIA_SECRET = "synthetic-chapter-media-secret-0123456789";
const LIVEKIT_URL = "wss://synthetic.livekit.cloud";
const LIVEKIT_API_KEY = "synthetic-livekit-api-key";
const LIVEKIT_API_SECRET = "synthetic-livekit-api-secret-0123456789";
const ROOM_SECRET = "synthetic-room-secret-0123456789abcdef";
const LOBBY_SECRET = "synthetic-lobby-shutdown-secret-0123456789";
const S3_ENDPOINT = "http://localhost:9000";
const S3_ACCESS_KEY = "synthetic_minio_access_key";
const S3_SECRET_KEY = "synthetic_minio_secret_material_32_chars";
const S3_BUCKET = "storytime-dev";
const CALL_ID = "callSessions-synthetic_media";
const CHAPTER_ID = "chapters-synthetic_media";
const AUTHORITY_REVISION = 3;
const ROOM_TOKEN = "4a".repeat(20);
const ROOM_NAME = `st-chapter-test-${ROOM_TOKEN}`;
const ROOM_SID = "RM_synthetic_media_room_1";
const REMOTE_IDENTITY = `chapter-remote-${"b".repeat(40)}`;
const CHILD_IDENTITY = `chapter-child-${"c".repeat(40)}`;
const SUPERVISOR_IDENTITY = "nearby-synthetic-media-adult";
const UNKNOWN_IDENTITY = `chapter-child-${"d".repeat(40)}`;
const REMOTE_SID = "PA_synthetic_media_remote";
const CHILD_SID = "PA_synthetic_media_child";
const REPLACEMENT_SID = "PA_synthetic_media_replacement";
const REMOTE_MIC = "TR_synthetic_media_remote_mic";
const REMOTE_CAM = "TR_synthetic_media_remote_cam";
const CHILD_MIC = "TR_synthetic_media_child_mic";
const CHILD_CAM = "TR_synthetic_media_child_cam";
const PRIVATE_MARKER = sdk.privateMarker;

const CAMERA = 1;
const MICROPHONE = 2;

type TestPermission = {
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

type TestTrack = { sid: string; type: number; source: number; muted: boolean };
type TestParticipant = {
  sid: string;
  identity: string;
  tracks: TestTrack[];
  permission: TestPermission;
};
type TestRoom = {
  name: string;
  sid: string;
  maxParticipants: number;
  activeRecording: boolean;
  participants: TestParticipant[];
};

type RequestOptions = {
  authorization?: string | null;
  contentType?: string | null;
  origin?: string;
  secFetchSite?: string;
  headers?: Record<string, string>;
  raw?: string;
  body?: BodyInit;
};

function permission(overrides: Partial<TestPermission> = {}): TestPermission {
  const baseline: TestPermission = {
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
  return {
    ...baseline,
    ...overrides,
    canPublishSources: [...(overrides.canPublishSources ?? baseline.canPublishSources)],
  };
}

function activePermission(overrides: Partial<TestPermission> = {}): TestPermission {
  return permission({
    canSubscribe: true,
    canPublish: true,
    canPublishSources: [CAMERA, MICROPHONE],
    ...overrides,
  });
}

function remoteParticipant(
  overrides: { sid?: string; permission?: TestPermission; tracks?: TestTrack[] } = {},
): TestParticipant {
  return {
    sid: overrides.sid ?? REMOTE_SID,
    identity: REMOTE_IDENTITY,
    tracks: overrides.tracks ?? [
      { sid: REMOTE_MIC, type: 0, source: MICROPHONE, muted: false },
      { sid: REMOTE_CAM, type: 1, source: CAMERA, muted: false },
    ],
    permission: overrides.permission ?? permission(),
  };
}

function childParticipant(
  overrides: { sid?: string; permission?: TestPermission; tracks?: TestTrack[] } = {},
): TestParticipant {
  return {
    sid: overrides.sid ?? CHILD_SID,
    identity: CHILD_IDENTITY,
    tracks: overrides.tracks ?? [
      { sid: CHILD_MIC, type: 0, source: MICROPHONE, muted: false },
      { sid: CHILD_CAM, type: 1, source: CAMERA, muted: false },
    ],
    permission: overrides.permission ?? permission(),
  };
}

function seedRoom(overrides: Partial<TestRoom> = {}): TestRoom {
  const room: TestRoom = {
    name: ROOM_NAME,
    sid: ROOM_SID,
    maxParticipants: 2,
    activeRecording: false,
    participants: [],
    ...overrides,
  };
  sdk.storedRooms.set(room.name, room);
  return room;
}

function seedChapter(
  participants: TestParticipant[] = [remoteParticipant(), childParticipant()],
): TestRoom {
  return seedRoom({ participants });
}

function verifiedBinding(
  overrides: Partial<VerifiedChapterRoomBinding> = {},
): VerifiedChapterRoomBinding {
  return {
    environment: "test",
    callId: CALL_ID,
    chapterId: CHAPTER_ID,
    authorityRevision: AUTHORITY_REVISION,
    chapterRoomName: ROOM_NAME,
    remoteParticipantId: REMOTE_IDENTITY,
    childParticipantId: CHILD_IDENTITY,
    supervisorParticipantId: SUPERVISOR_IDENTITY,
    roomSid: ROOM_SID,
    ...overrides,
  };
}

function baseChapter(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...verifiedBinding(), ...overrides };
}

function permissionsInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    binding: baseChapter(),
    remoteParticipantSid: REMOTE_SID,
    childParticipantSid: CHILD_SID,
    ...overrides,
  };
}

function segmentInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    chapter: baseChapter(),
    participantSid: REMOTE_SID,
    role: "remote",
    source: "microphone",
    trackSid: REMOTE_MIC,
    segmentIndex: 0,
    ...overrides,
  };
}

function permissionsRequest(
  overrides: Partial<ChapterPermissionsRequest> = {},
): ChapterPermissionsRequest {
  return {
    binding: verifiedBinding(),
    remoteParticipantSid: REMOTE_SID,
    childParticipantSid: CHILD_SID,
    ...overrides,
  };
}

function segmentBinding(
  overrides: Partial<ChapterEgressSegmentBinding> = {},
): ChapterEgressSegmentBinding {
  return {
    chapter: verifiedBinding(),
    participantSid: REMOTE_SID,
    role: "remote",
    source: "microphone",
    trackSid: REMOTE_MIC,
    segmentIndex: 0,
    ...overrides,
  };
}

function makeRequest(body: unknown, options: RequestOptions = {}) {
  const headers: Record<string, string> = { ...options.headers };
  if (options.authorization !== null) {
    headers.authorization = options.authorization ?? `Bearer ${MEDIA_SECRET}`;
  }
  if (options.contentType !== null) {
    headers["content-type"] = options.contentType ?? "application/json";
  }
  if (options.origin) headers.origin = options.origin;
  if (options.secFetchSite) headers["sec-fetch-site"] = options.secFetchSite;
  return new Request(`${WEB_URL}/api/internal/chapter-media`, {
    method: "POST",
    headers,
    body: options.body ?? options.raw ?? JSON.stringify(body),
  });
}

function expectSecureResponse(response: Response) {
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("location")).toBeNull();
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
}

async function expectFailure(response: Response, status: number, error: string) {
  expect(response.status).toBe(status);
  expectSecureResponse(response);
  expect(response.headers.get("content-type")).toBe("application/json");
  const body = (await response.json()) as Record<string, unknown>;
  expect(body).toEqual({ ok: false, error });
  expect(Object.keys(body).sort()).toEqual(["error", "ok"]);
  return body;
}

async function expectSuccess(response: Response, operation: string) {
  expect(response.status).toBe(200);
  expectSecureResponse(response);
  expect(response.headers.get("content-type")).toBe("application/json");
  const body = (await response.json()) as Record<string, unknown>;
  expect(body.operation).toBe(operation);
  expect(Object.keys(body).sort()).toEqual(["operation", "result"]);
  expect(body.result).toBeTypeOf("object");
  return body.result as Record<string, unknown>;
}

function asArray(value: unknown): Array<Record<string, unknown>> {
  expect(Array.isArray(value)).toBe(true);
  return value as Array<Record<string, unknown>>;
}

function expectNoProviderTraffic() {
  expect(sdk.constructed).toHaveLength(0);
  expect(sdk.egressConstructed).toHaveLength(0);
  expect(sdk.listRooms).not.toHaveBeenCalled();
  expect(sdk.listParticipants).not.toHaveBeenCalled();
  expect(sdk.updateParticipant).not.toHaveBeenCalled();
  expect(sdk.listEgress).not.toHaveBeenCalled();
  expect(sdk.startTrackEgress).not.toHaveBeenCalled();
  expect(sdk.stopEgress).not.toHaveBeenCalled();
}

function expectContractFailure(run: () => unknown) {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ChapterMediaContractError);
    const failure = error as ChapterMediaContractError;
    expect(failure.name).toBe("ChapterMediaContractError");
    expect(failure.message).toBe("chapter_media_contract_violation");
    return;
  }
  throw new Error("expected a chapter media contract violation");
}

function activationResult(overrides: Record<string, unknown> = {}) {
  return {
    operation: "activate",
    chapterRoomName: ROOM_NAME,
    roomSid: ROOM_SID,
    participants: [
      {
        role: "remote",
        identity: REMOTE_IDENTITY,
        sid: REMOTE_SID,
        permission: activePermission(),
        changed: true,
      },
      {
        role: "child",
        identity: CHILD_IDENTITY,
        sid: CHILD_SID,
        permission: activePermission(),
        changed: true,
      },
    ],
    ...overrides,
  };
}

function revocationResult(overrides: Record<string, unknown> = {}) {
  return {
    operation: "revoke",
    chapterRoomName: ROOM_NAME,
    roomSid: ROOM_SID,
    roomState: "active",
    participants: [
      {
        role: "remote",
        identity: REMOTE_IDENTITY,
        sid: REMOTE_SID,
        present: true,
        sidMatched: true,
        changed: true,
        permission: permission(),
      },
      {
        role: "child",
        identity: CHILD_IDENTITY,
        sid: CHILD_SID,
        present: true,
        sidMatched: true,
        changed: true,
        permission: permission(),
      },
    ],
    ...overrides,
  };
}

const OBJECT_KEY_PREFIX = `chapter-egress/v1/test/remote-microphone/${"a".repeat(64)}`;

function observation(overrides: Record<string, unknown> = {}) {
  return {
    chapterRoomName: ROOM_NAME,
    roomSid: ROOM_SID,
    egressId: "EG_synthetic_media_1",
    role: "remote",
    source: "microphone",
    participantSid: REMOTE_SID,
    trackSid: REMOTE_MIC,
    segmentIndex: 0,
    objectKeyPrefix: OBJECT_KEY_PREFIX,
    outputPath: `${OBJECT_KEY_PREFIX}-0123456789abcdef-{time}`,
    objectKey: null,
    phase: "requested",
    media: "unverified",
    file: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("STORYTIME_CHAPTER_MEDIA_SECRET", MEDIA_SECRET);
  vi.stubEnv("LIVEKIT_URL", LIVEKIT_URL);
  vi.stubEnv("LIVEKIT_API_KEY", LIVEKIT_API_KEY);
  vi.stubEnv("LIVEKIT_API_SECRET", LIVEKIT_API_SECRET);
  vi.stubEnv("LOCAL_S3_ENDPOINT", S3_ENDPOINT);
  vi.stubEnv("LOCAL_S3_ACCESS_KEY", S3_ACCESS_KEY);
  vi.stubEnv("LOCAL_S3_SECRET_KEY", S3_SECRET_KEY);
  vi.stubEnv("LOCAL_S3_BUCKET", S3_BUCKET);
  sdk.reset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("chapter media route sandbox and configuration", () => {
  it.each([["production"], ["preview"], ["staging"], [undefined]])(
    "fails closed when APP_ENV is %s",
    async (environment) => {
      vi.stubEnv("APP_ENV", environment as string | undefined);

      const response = await POST(
        makeRequest({ operation: "activate", input: permissionsInput() }),
      );

      await expectFailure(response, 404, "not_found");
      expectNoProviderTraffic();
    },
  );

  it.each([
    ["a weak service secret", "STORYTIME_CHAPTER_MEDIA_SECRET", "short"],
    ["a missing service secret", "STORYTIME_CHAPTER_MEDIA_SECRET", undefined],
    ["an oversized service secret", "STORYTIME_CHAPTER_MEDIA_SECRET", "s".repeat(257)],
    ["a non-printable service secret", "STORYTIME_CHAPTER_MEDIA_SECRET", `${"s".repeat(32)}\n`],
    ["a reused LiveKit secret", "STORYTIME_CHAPTER_MEDIA_SECRET", LIVEKIT_API_SECRET],
    ["a reused chapter room secret", "STORYTIME_CHAPTER_MEDIA_SECRET", ROOM_SECRET],
    ["a reused lobby shutdown secret", "STORYTIME_CHAPTER_MEDIA_SECRET", LOBBY_SECRET],
    ["a reused local storage secret", "STORYTIME_CHAPTER_MEDIA_SECRET", S3_SECRET_KEY],
  ])("fails closed with %s", async (label, name, value) => {
    if (label === "a reused chapter room secret") {
      vi.stubEnv("STORYTIME_CHAPTER_ROOM_SECRET", ROOM_SECRET);
    }
    if (label === "a reused lobby shutdown secret") {
      vi.stubEnv("STORYTIME_LOBBY_SHUTDOWN_SECRET", LOBBY_SECRET);
    }
    vi.stubEnv(name, value);

    const response = await POST(makeRequest({ operation: "activate", input: permissionsInput() }));

    await expectFailure(response, 503, "chapter_media_unavailable");
    expectNoProviderTraffic();
  });

  it.each([
    ["a missing LiveKit URL", "LIVEKIT_URL", undefined],
    ["a remote insecure LiveKit URL", "LIVEKIT_URL", "http://livekit.example"],
    ["a LiveKit URL with a path", "LIVEKIT_URL", "wss://livekit.example/twirp"],
    ["a LiveKit URL with credentials", "LIVEKIT_URL", "wss://user:pass@livekit.example"],
    ["a missing LiveKit key", "LIVEKIT_API_KEY", undefined],
    ["an empty LiveKit secret", "LIVEKIT_API_SECRET", ""],
  ])("fails closed with %s for permission operations", async (_label, name, value) => {
    vi.stubEnv(name, value);

    const response = await POST(makeRequest({ operation: "activate", input: permissionsInput() }));

    await expectFailure(response, 503, "chapter_media_unavailable");
    expectNoProviderTraffic();
  });

  it.each([
    ["a missing storage endpoint", "LOCAL_S3_ENDPOINT", undefined],
    ["a remote plaintext storage endpoint", "LOCAL_S3_ENDPOINT", "http://minio.example"],
    ["a storage endpoint with a path", "LOCAL_S3_ENDPOINT", "http://localhost:9000/bucket"],
    ["a missing storage access key", "LOCAL_S3_ACCESS_KEY", undefined],
    ["a missing storage secret", "LOCAL_S3_SECRET_KEY", undefined],
    ["a missing storage bucket", "LOCAL_S3_BUCKET", undefined],
    ["an invalid storage bucket", "LOCAL_S3_BUCKET", "Invalid_Bucket"],
  ])("fails closed with %s for egress operations", async (_label, name, value) => {
    seedChapter();
    vi.stubEnv(name, value);

    const response = await POST(makeRequest({ operation: "start", input: segmentInput() }));

    await expectFailure(response, 503, "chapter_media_unavailable");
    expectNoProviderTraffic();
  });

  it("activates and revokes without any object-storage configuration", async () => {
    seedChapter();
    vi.stubEnv("LOCAL_S3_ENDPOINT", undefined);
    vi.stubEnv("LOCAL_S3_ACCESS_KEY", undefined);
    vi.stubEnv("LOCAL_S3_SECRET_KEY", undefined);
    vi.stubEnv("LOCAL_S3_BUCKET", undefined);

    const activated = await POST(makeRequest({ operation: "activate", input: permissionsInput() }));

    await expectSuccess(activated, "activate");
  });

  it("accepts local insecure LiveKit only in the sandbox", async () => {
    seedChapter();
    vi.stubEnv("LIVEKIT_URL", "ws://127.0.0.1:7880");

    const response = await POST(makeRequest({ operation: "activate", input: permissionsInput() }));

    await expectSuccess(response, "activate");
    expect(sdk.constructed[0]).toMatchObject({ host: "http://127.0.0.1:7880" });
    expect(sdk.egressConstructed).toHaveLength(0);
  });
});

describe("chapter media route request boundary", () => {
  it("rejects browser-origin requests", async () => {
    for (const options of [
      { origin: WEB_URL },
      { origin: "null" },
      { secFetchSite: "cross-site" },
    ]) {
      const response = await POST(
        makeRequest({ operation: "activate", input: permissionsInput() }, options),
      );
      await expectFailure(response, 403, "origin_rejected");
    }
    expectNoProviderTraffic();
  });

  it("rejects absent, malformed, and unrelated bearer credentials", async () => {
    for (const authorization of [
      null,
      "",
      "Basic synthetic",
      `Bearer ${"x".repeat(31)}`,
      `Bearer ${MEDIA_SECRET}x`,
      `Bearer ${"x".repeat(5000)}`,
      `bearer ${MEDIA_SECRET}`,
    ]) {
      const response = await POST(
        makeRequest({ operation: "activate", input: permissionsInput() }, { authorization }),
      );
      await expectFailure(response, 401, "unauthorized");
    }
    expectNoProviderTraffic();
  });

  it("requires a JSON content type", async () => {
    for (const contentType of [
      null,
      "text/plain",
      "application/x-www-form-urlencoded",
      "application/json; charset=utf-16",
    ]) {
      const response = await POST(
        makeRequest({ operation: "activate", input: permissionsInput() }, { contentType }),
      );
      await expectFailure(response, 415, "unsupported_media_type");
    }
    expectNoProviderTraffic();
  });

  it("rejects malformed JSON and invalid UTF-8", async () => {
    const malformed = await POST(makeRequest(null, { raw: "{" }));
    await expectFailure(malformed, 400, "invalid_json");

    const invalidUtf8 = await POST(makeRequest(null, { body: new Uint8Array([0x7b, 0xff, 0x7d]) }));
    await expectFailure(invalidUtf8, 400, "invalid_json");

    const empty = await POST(makeRequest(null, { raw: "" }));
    await expectFailure(empty, 400, "invalid_json");

    expectNoProviderTraffic();
  });

  it("rejects oversized declared and streamed bodies", async () => {
    const declared = await POST(
      makeRequest(
        { operation: "activate", input: permissionsInput() },
        { headers: { "content-length": "4097" } },
      ),
    );
    await expectFailure(declared, 413, "payload_too_large");

    const streamed = await POST(makeRequest(null, { raw: "x".repeat(4097) }));
    await expectFailure(streamed, 413, "payload_too_large");

    expectNoProviderTraffic();
  });

  const invalidRequests: Array<[string, unknown]> = [
    ["a missing operation", { input: permissionsInput() }],
    ["a prepare operation", { operation: "prepare", input: permissionsInput() }],
    ["a verify operation", { operation: "verify", input: permissionsInput() }],
    ["an unknown operation", { operation: "close", input: permissionsInput() }],
    ["a non-string operation", { operation: 1, input: permissionsInput() }],
    ["a padded operation", { operation: "activate ", input: permissionsInput() }],
    ["a missing input", { operation: "activate" }],
    ["a null input", { operation: "activate", input: null }],
    ["an array input", { operation: "activate", input: [] }],
    ["an extra root field", { operation: "activate", input: permissionsInput(), extra: true }],
    [
      "an extra permissions field",
      { operation: "activate", input: { ...permissionsInput(), extra: true } },
    ],
    ["a permissions input for start", { operation: "start", input: permissionsInput() }],
    ["a segment input for activate", { operation: "activate", input: segmentInput() }],
    ["observe without an egress id", { operation: "observe", input: segmentInput() }],
    ["stop without an egress id", { operation: "stop", input: segmentInput() }],
    [
      "observe with an unsafe egress id",
      { operation: "observe", input: segmentInput(), egressId: "EG_bad id" },
    ],
    [
      "an egress id on start",
      { operation: "start", input: segmentInput(), egressId: "EG_synthetic_media_1" },
    ],
    ["a null body", null],
    ["an array body", []],
    ["a string body", "activate"],
    [
      "a missing call id",
      {
        operation: "activate",
        input: { ...permissionsInput(), binding: baseChapter({ callId: undefined }) },
      },
    ],
    [
      "an unsafe call id",
      {
        operation: "activate",
        input: { ...permissionsInput(), binding: baseChapter({ callId: "bad call id" }) },
      },
    ],
    [
      "a missing chapter id",
      {
        operation: "activate",
        input: { ...permissionsInput(), binding: baseChapter({ chapterId: undefined }) },
      },
    ],
    [
      "a missing room SID",
      {
        operation: "activate",
        input: { ...permissionsInput(), binding: baseChapter({ roomSid: undefined }) },
      },
    ],
    [
      "an unsafe room SID",
      {
        operation: "activate",
        input: { ...permissionsInput(), binding: baseChapter({ roomSid: "not a room sid" }) },
      },
    ],
    [
      "a production binding environment",
      {
        operation: "activate",
        input: { ...permissionsInput(), binding: baseChapter({ environment: "production" }) },
      },
    ],
    [
      "a binding from another sandbox environment",
      {
        operation: "activate",
        input: {
          ...permissionsInput(),
          binding: baseChapter({
            environment: "development",
            chapterRoomName: `st-chapter-development-${ROOM_TOKEN}`,
          }),
        },
      },
    ],
    [
      "a room name from another sandbox environment",
      {
        operation: "activate",
        input: {
          ...permissionsInput(),
          binding: baseChapter({ chapterRoomName: `st-chapter-development-${ROOM_TOKEN}` }),
        },
      },
    ],
    [
      "a lobby room name",
      {
        operation: "activate",
        input: {
          ...permissionsInput(),
          binding: baseChapter({ chapterRoomName: `st-lobby-test-${ROOM_TOKEN}` }),
        },
      },
    ],
    [
      "a production room name",
      {
        operation: "activate",
        input: {
          ...permissionsInput(),
          binding: baseChapter({ chapterRoomName: `st-chapter-production-${ROOM_TOKEN}` }),
        },
      },
    ],
    [
      "a short room digest",
      {
        operation: "activate",
        input: {
          ...permissionsInput(),
          binding: baseChapter({ chapterRoomName: `st-chapter-test-${"a".repeat(39)}` }),
        },
      },
    ],
    [
      "a zero authority revision",
      {
        operation: "activate",
        input: { ...permissionsInput(), binding: baseChapter({ authorityRevision: 0 }) },
      },
    ],
    [
      "a negative authority revision",
      {
        operation: "activate",
        input: { ...permissionsInput(), binding: baseChapter({ authorityRevision: -1 }) },
      },
    ],
    [
      "a fractional authority revision",
      {
        operation: "activate",
        input: { ...permissionsInput(), binding: baseChapter({ authorityRevision: 1.5 }) },
      },
    ],
    [
      "a string authority revision",
      {
        operation: "activate",
        input: { ...permissionsInput(), binding: baseChapter({ authorityRevision: "3" }) },
      },
    ],
    [
      "an unsafe authority revision",
      {
        operation: "activate",
        input: {
          ...permissionsInput(),
          binding: baseChapter({ authorityRevision: 9_007_199_254_740_992 }),
        },
      },
    ],
    [
      "a lobby remote identity",
      {
        operation: "activate",
        input: {
          ...permissionsInput(),
          binding: baseChapter({ remoteParticipantId: "remote-synthetic-adult" }),
        },
      },
    ],
    [
      "a non-child child identity",
      {
        operation: "activate",
        input: {
          ...permissionsInput(),
          binding: baseChapter({ childParticipantId: `chapter-remote-${"d".repeat(40)}` }),
        },
      },
    ],
    [
      "a non-nearby supervisor identity",
      {
        operation: "activate",
        input: {
          ...permissionsInput(),
          binding: baseChapter({ supervisorParticipantId: "supervisor-synthetic" }),
        },
      },
    ],
    [
      "reused remote and child identities",
      {
        operation: "activate",
        input: {
          ...permissionsInput(),
          binding: baseChapter({ childParticipantId: REMOTE_IDENTITY }),
        },
      },
    ],
    [
      "a missing remote participant SID",
      { operation: "activate", input: { ...permissionsInput(), remoteParticipantSid: undefined } },
    ],
    [
      "an unsafe remote participant SID",
      { operation: "activate", input: { ...permissionsInput(), remoteParticipantSid: "remote" } },
    ],
    [
      "equal participant SIDs",
      { operation: "activate", input: { ...permissionsInput(), childParticipantSid: REMOTE_SID } },
    ],
    [
      "a supervisor segment role",
      { operation: "start", input: segmentInput({ role: "supervisor" }) },
    ],
    [
      "a screen-share segment source",
      { operation: "start", input: segmentInput({ source: "screen_share" }) },
    ],
    [
      "an unsafe segment participant SID",
      { operation: "start", input: segmentInput({ participantSid: "participant" }) },
    ],
    ["an unsafe track SID", { operation: "start", input: segmentInput({ trackSid: "track" }) }],
    ["a negative segment index", { operation: "start", input: segmentInput({ segmentIndex: -1 }) }],
    [
      "an oversized segment index",
      { operation: "start", input: segmentInput({ segmentIndex: 1000 }) },
    ],
    [
      "a fractional segment index",
      { operation: "start", input: segmentInput({ segmentIndex: 1.5 }) },
    ],
    ["an extra segment field", { operation: "start", input: { ...segmentInput(), extra: true } }],
  ];

  it.each(invalidRequests)("rejects %s before any provider call", async (_label, body) => {
    const response = await POST(makeRequest(body));

    const failure = await expectFailure(response, 400, "invalid_request");
    expect(JSON.stringify(failure)).not.toContain(MEDIA_SECRET);
    expect(JSON.stringify(failure)).not.toContain(LIVEKIT_API_SECRET);
    expectNoProviderTraffic();
  });
});

describe("chapter media route activation", () => {
  it("activates both exact current SIDs and returns a minimal validated grant", async () => {
    seedChapter();

    const response = await POST(makeRequest({ operation: "activate", input: permissionsInput() }));

    const result = await expectSuccess(response, "activate");
    expect(result).toEqual({
      chapterRoomName: ROOM_NAME,
      roomSid: ROOM_SID,
      participants: [
        {
          role: "remote",
          sid: REMOTE_SID,
          changed: true,
          canPublish: true,
          canSubscribe: true,
          canPublishSources: ["camera", "microphone"],
        },
        {
          role: "child",
          sid: CHILD_SID,
          changed: true,
          canPublish: true,
          canSubscribe: true,
          canPublishSources: ["camera", "microphone"],
        },
      ],
    });
    const text = JSON.stringify(result);
    expect(text).not.toContain(REMOTE_IDENTITY);
    expect(text).not.toContain(CHILD_IDENTITY);
    expect(text).not.toContain("permission");
    expect(sdk.updateCalls).toHaveLength(2);
    expect(sdk.updateCalls.map((call) => call.identity)).toEqual([REMOTE_IDENTITY, CHILD_IDENTITY]);
    expect(sdk.updateCalls[0].permission).toEqual(activePermission());
    expect(sdk.updateCalls[1].permission).toEqual(activePermission());
    expect(sdk.constructed).toHaveLength(1);
    expect(sdk.egressConstructed).toHaveLength(0);
  });

  it("is idempotent when both participants already hold the canonical grant", async () => {
    seedChapter([
      remoteParticipant({ permission: activePermission() }),
      childParticipant({ permission: activePermission() }),
    ]);

    const response = await POST(makeRequest({ operation: "activate", input: permissionsInput() }));

    const result = await expectSuccess(response, "activate");
    expect(asArray(result.participants).map((participant) => participant.changed)).toEqual([
      false,
      false,
    ]);
    expect(sdk.updateCalls).toHaveLength(0);
  });

  it("converges a partially activated connection to the canonical grant", async () => {
    seedChapter([
      remoteParticipant({
        permission: permission({ canPublish: true, canPublishSources: [CAMERA] }),
      }),
      childParticipant({ permission: activePermission() }),
    ]);

    const response = await POST(makeRequest({ operation: "activate", input: permissionsInput() }));

    const result = await expectSuccess(response, "activate");
    expect(asArray(result.participants).map((participant) => participant.changed)).toEqual([
      true,
      false,
    ]);
    expect(sdk.updateCalls).toHaveLength(1);
    expect(sdk.updateCalls[0].identity).toBe(REMOTE_IDENTITY);
  });

  it.each([
    ["a missing participant", () => seedRoom({ participants: [remoteParticipant()] })],
    [
      "a supervisor in the room",
      () =>
        seedRoom({
          participants: [
            remoteParticipant(),
            childParticipant(),
            {
              sid: "PA_synthetic_supervisor",
              identity: SUPERVISOR_IDENTITY,
              tracks: [],
              permission: permission(),
            },
          ],
        }),
    ],
    [
      "an unknown occupant",
      () =>
        seedRoom({
          participants: [
            remoteParticipant(),
            {
              sid: "PA_synthetic_unknown",
              identity: UNKNOWN_IDENTITY,
              tracks: [],
              permission: permission(),
            },
          ],
        }),
    ],
    [
      "a replaced participant connection",
      () => seedChapter([remoteParticipant({ sid: REPLACEMENT_SID }), childParticipant()]),
    ],
    ["an absent room", () => undefined],
    [
      "a reused room name with another SID",
      () =>
        seedRoom({
          sid: "RM_replacement_room",
          participants: [remoteParticipant(), childParticipant()],
        }),
    ],
    [
      "an over-capacity room",
      () =>
        seedRoom({ maxParticipants: 3, participants: [remoteParticipant(), childParticipant()] }),
    ],
  ])("rejects %s without changing any participant", async (_label, arrange) => {
    arrange();

    const response = await POST(makeRequest({ operation: "activate", input: permissionsInput() }));

    await expectFailure(response, 409, "chapter_media_conflict");
    expect(sdk.updateParticipant).not.toHaveBeenCalled();
  });

  it("rejects duplicate rooms under the canonical name", async () => {
    const room = seedChapter();
    sdk.state.listRoomsOverride = () => [
      sdk.roomSnapshot(room),
      { ...sdk.roomSnapshot(room), sid: "RM_duplicate_room" },
    ];

    const response = await POST(makeRequest({ operation: "activate", input: permissionsInput() }));

    await expectFailure(response, 409, "chapter_media_conflict");
    expect(sdk.updateParticipant).not.toHaveBeenCalled();
  });

  it("reports an unconfirmed rollback distinctly when a live grant cannot be cleared", async () => {
    seedChapter([
      remoteParticipant({ permission: activePermission() }),
      childParticipant({
        permission: permission({
          canPublish: true,
          canPublishSources: [CAMERA],
          canSubscribe: true,
        }),
      }),
    ]);
    sdk.state.updateOutcomes.push("reject", "reject", "reject");

    const response = await POST(makeRequest({ operation: "activate", input: permissionsInput() }));

    const failure = await expectFailure(response, 503, "rollback_unconfirmed");
    const text = JSON.stringify(failure);
    expect(text).not.toContain(PRIVATE_MARKER);
    expect(text).not.toContain(REMOTE_IDENTITY);
    expect(text).not.toContain(CHILD_IDENTITY);
    expect(sdk.updateCalls).toHaveLength(3);
  });

  it("compensates a failed activation back to denied and returns generic uncertainty", async () => {
    seedChapter();
    sdk.state.updateOutcomes.push("reject");

    const response = await POST(makeRequest({ operation: "activate", input: permissionsInput() }));

    await expectFailure(response, 503, "chapter_media_unavailable");
    expect(sdk.updateCalls).toHaveLength(3);
    for (const participant of sdk.storedRooms.get(ROOM_NAME)?.participants ?? []) {
      expect(participant.permission).toEqual(permission());
    }
  });

  it("treats a timed-out write that applied late as success", async () => {
    seedChapter([remoteParticipant({ permission: activePermission() }), childParticipant()]);
    sdk.state.updateOutcomes.push("hang-after-apply");

    vi.useFakeTimers();
    try {
      const pending = POST(makeRequest({ operation: "activate", input: permissionsInput() }));
      await vi.advanceTimersByTimeAsync(5_001);
      const response = await pending;
      const result = await expectSuccess(response, "activate");
      expect(asArray(result.participants).map((participant) => participant.changed)).toEqual([
        false,
        true,
      ]);
    } finally {
      vi.useRealTimers();
    }
    expect(sdk.updateCalls).toHaveLength(1);
  });

  it.each([
    [
      "an unavailable room list",
      () => {
        sdk.state.listRoomsFailure = new Error(`${PRIVATE_MARKER} ${MEDIA_SECRET}`);
      },
    ],
    [
      "an unavailable participant list",
      () => {
        sdk.state.participantListFailure = new Error(`${PRIVATE_MARKER} ${LIVEKIT_API_SECRET}`);
      },
    ],
    [
      "a malformed participant list",
      () => {
        sdk.state.listRoomsOverride = () => [
          { ...sdk.roomSnapshot(seedChapter()), maxParticipants: "2" },
        ];
      },
    ],
  ])("returns a distinct uncertain 503 for %s", async (_label, arrange) => {
    seedChapter();
    arrange();

    const response = await POST(makeRequest({ operation: "activate", input: permissionsInput() }));

    const failure = await expectFailure(response, 503, "chapter_media_unavailable");
    const text = JSON.stringify(failure);
    expect(text).not.toContain(PRIVATE_MARKER);
    expect(text).not.toContain(MEDIA_SECRET);
    expect(text).not.toContain(LIVEKIT_API_SECRET);
    expect(sdk.updateParticipant).not.toHaveBeenCalled();
  });

  it("normalizes a malformed permission snapshot instead of assuming a grant", async () => {
    seedChapter([
      remoteParticipant({
        permission: { ...permission(), canPublish: "yes" as unknown as boolean },
      }),
      childParticipant(),
    ]);

    const response = await POST(makeRequest({ operation: "activate", input: permissionsInput() }));

    await expectFailure(response, 503, "chapter_media_unavailable");
    expect(sdk.updateParticipant).not.toHaveBeenCalled();
  });

  it("bounds a hanging participant read with controlled timers", async () => {
    seedChapter();
    sdk.state.participantListNever = true;

    vi.useFakeTimers();
    try {
      const pending = POST(makeRequest({ operation: "activate", input: permissionsInput() }));
      await vi.advanceTimersByTimeAsync(5_001);
      const response = await pending;
      await expectFailure(response, 503, "chapter_media_unavailable");
    } finally {
      vi.useRealTimers();
    }
    expect(sdk.updateParticipant).not.toHaveBeenCalled();
  });
});

describe("chapter media route revocation", () => {
  it("revokes camera, microphone and subscription on both exact SIDs", async () => {
    seedChapter([
      remoteParticipant({ permission: activePermission() }),
      childParticipant({ permission: activePermission() }),
    ]);

    const response = await POST(makeRequest({ operation: "revoke", input: permissionsInput() }));

    const result = await expectSuccess(response, "revoke");
    expect(result).toEqual({
      chapterRoomName: ROOM_NAME,
      roomSid: ROOM_SID,
      roomState: "active",
      participants: [
        { role: "remote", sid: REMOTE_SID, present: true, sidMatched: true, changed: true },
        { role: "child", sid: CHILD_SID, present: true, sidMatched: true, changed: true },
      ],
    });
    const text = JSON.stringify(result);
    expect(text).not.toContain(REMOTE_IDENTITY);
    expect(text).not.toContain(CHILD_IDENTITY);
    expect(sdk.updateCalls).toHaveLength(2);
    for (const participant of sdk.storedRooms.get(ROOM_NAME)?.participants ?? []) {
      expect(participant.permission.canPublish).toBe(false);
      expect(participant.permission.canSubscribe).toBe(false);
      expect(participant.permission.canPublishSources).toEqual([]);
    }
  });

  it("is idempotent when both participants are already denied", async () => {
    seedChapter();

    const response = await POST(makeRequest({ operation: "revoke", input: permissionsInput() }));

    const result = await expectSuccess(response, "revoke");
    expect(asArray(result.participants).map((participant) => participant.changed)).toEqual([
      false,
      false,
    ]);
    expect(sdk.updateCalls).toHaveLength(0);
  });

  it("treats a provider-confirmed absent room as an idempotent revocation", async () => {
    const response = await POST(makeRequest({ operation: "revoke", input: permissionsInput() }));

    const result = await expectSuccess(response, "revoke");
    expect(result.roomState).toBe("absent");
    expect(asArray(result.participants)).toEqual([
      { role: "remote", sid: null, present: false, sidMatched: false, changed: false },
      { role: "child", sid: null, present: false, sidMatched: false, changed: false },
    ]);
    expect(sdk.updateCalls).toHaveLength(0);
  });

  it("accepts a room that disappears during revocation without claiming a live grant", async () => {
    seedChapter([
      remoteParticipant({ permission: activePermission() }),
      childParticipant({ permission: activePermission() }),
    ]);
    sdk.state.updateHook = () => {
      sdk.storedRooms.delete(ROOM_NAME);
    };

    const response = await POST(makeRequest({ operation: "revoke", input: permissionsInput() }));

    const result = await expectSuccess(response, "revoke");
    expect(result.roomState).toBe("absent");
    expect(asArray(result.participants)).toEqual([
      { role: "remote", sid: null, present: false, sidMatched: false, changed: true },
      { role: "child", sid: null, present: false, sidMatched: false, changed: true },
    ]);
    expect(sdk.updateCalls).toHaveLength(2);
  });

  it("revokes the remaining participant after the other departed", async () => {
    seedChapter([remoteParticipant({ permission: activePermission() })]);

    const response = await POST(makeRequest({ operation: "revoke", input: permissionsInput() }));

    const result = await expectSuccess(response, "revoke");
    expect(result.roomState).toBe("active");
    expect(asArray(result.participants)).toEqual([
      { role: "remote", sid: REMOTE_SID, present: true, sidMatched: true, changed: true },
      { role: "child", sid: null, present: false, sidMatched: false, changed: false },
    ]);
    expect(sdk.updateCalls).toHaveLength(1);
    expect(sdk.updateCalls[0].identity).toBe(REMOTE_IDENTITY);
  });

  it("de-escalates a replacement connection under the same chapter identity", async () => {
    seedChapter([
      remoteParticipant({ sid: REPLACEMENT_SID, permission: activePermission() }),
      childParticipant({ permission: activePermission() }),
    ]);

    const response = await POST(makeRequest({ operation: "revoke", input: permissionsInput() }));

    const result = await expectSuccess(response, "revoke");
    const participants = asArray(result.participants);
    expect(participants[0]).toEqual({
      role: "remote",
      sid: REPLACEMENT_SID,
      present: true,
      sidMatched: false,
      changed: true,
    });
    expect(sdk.updateCalls[0].identity).toBe(REMOTE_IDENTITY);
  });

  it("rejects a replaced room SID instead of touching the new room", async () => {
    seedRoom({
      sid: "RM_replacement_room",
      participants: [
        remoteParticipant({ permission: activePermission() }),
        childParticipant({ permission: activePermission() }),
      ],
    });

    const response = await POST(makeRequest({ operation: "revoke", input: permissionsInput() }));

    await expectFailure(response, 409, "chapter_media_conflict");
    expect(sdk.updateParticipant).not.toHaveBeenCalled();
  });

  it("reports an unconfirmed revocation distinctly when a grant remains", async () => {
    seedChapter([
      remoteParticipant({ permission: activePermission() }),
      childParticipant({ permission: activePermission() }),
    ]);
    sdk.state.updateOutcomes.push("reject", "reject");

    const response = await POST(makeRequest({ operation: "revoke", input: permissionsInput() }));

    const failure = await expectFailure(response, 503, "revocation_unconfirmed");
    const text = JSON.stringify(failure);
    expect(text).not.toContain(PRIVATE_MARKER);
    expect(text).not.toContain(REMOTE_IDENTITY);
    expect(text).not.toContain(CHILD_IDENTITY);
    expect(sdk.updateCalls).toHaveLength(2);
  });

  it("treats a timed-out revocation that applied late as success", async () => {
    seedChapter([
      remoteParticipant({ permission: activePermission() }),
      childParticipant({ permission: activePermission() }),
    ]);
    sdk.state.updateOutcomes.push("hang-after-apply", "hang-after-apply");

    vi.useFakeTimers();
    try {
      const pending = POST(makeRequest({ operation: "revoke", input: permissionsInput() }));
      await vi.advanceTimersByTimeAsync(5_001);
      await vi.advanceTimersByTimeAsync(5_001);
      const response = await pending;
      const result = await expectSuccess(response, "revoke");
      expect(result.roomState).toBe("active");
      expect(asArray(result.participants).map((participant) => participant.changed)).toEqual([
        true,
        true,
      ]);
    } finally {
      vi.useRealTimers();
    }
    expect(sdk.updateCalls).toHaveLength(2);
  });
});

describe("chapter media route egress start", () => {
  it.each([
    ["remote microphone", "remote", "microphone", REMOTE_SID, REMOTE_MIC],
    ["remote camera", "remote", "camera", REMOTE_SID, REMOTE_CAM],
    ["child microphone", "child", "microphone", CHILD_SID, CHILD_MIC],
    ["child camera", "child", "camera", CHILD_SID, CHILD_CAM],
  ])(
    "starts one isolated %s track egress with a private key",
    async (_label, role, source, participantSid, trackSid) => {
      seedChapter();

      const response = await POST(
        makeRequest({
          operation: "start",
          input: segmentInput({ role, source, participantSid, trackSid }),
        }),
      );

      const result = await expectSuccess(response, "start");
      expect(result).toMatchObject({
        chapterRoomName: ROOM_NAME,
        roomSid: ROOM_SID,
        role,
        source,
        participantSid,
        trackSid,
        segmentIndex: 0,
        media: "unverified",
        objectKey: null,
        file: null,
        phase: "requested",
      });
      expect(result.egressId).toMatch(/^EG_synthetic_media_\d+$/);
      expect(result.objectKeyPrefix).toMatch(
        new RegExp(`^chapter-egress/v1/test/${role}-${source}/[0-9a-f]{64}$`),
      );
      expect(String(result.outputPath).startsWith(`${String(result.objectKeyPrefix)}-`)).toBe(true);
      expect(String(result.outputPath).endsWith("-{time}")).toBe(true);
      const text = JSON.stringify(result);
      expect(text).not.toContain(S3_SECRET_KEY);
      expect(text).not.toContain(LIVEKIT_API_SECRET);
      expect(text).not.toContain("http://");
      expect(text).not.toContain("https://");
      expect(sdk.startCalls).toHaveLength(1);
      expect(sdk.startCalls[0].roomName).toBe(ROOM_NAME);
      expect(sdk.startCalls[0].trackSid).toBe(trackSid);
      const output = sdk.startCalls[0].output as {
        filepath: string;
        output: { case: string; value: { bucket: string; endpoint: string } };
      };
      expect(output.filepath).toBe(result.outputPath);
      expect(output.output.case).toBe("s3");
      expect(output.output.value.bucket).toBe(S3_BUCKET);
      expect(output.output.value.endpoint).toBe(S3_ENDPOINT);
      expect(sdk.constructed).toHaveLength(1);
      expect(sdk.egressConstructed).toHaveLength(1);
    },
  );

  it("reuses an existing requested segment without starting a second egress", async () => {
    seedChapter();
    const body = { operation: "start", input: segmentInput() };

    const first = await POST(makeRequest(body));
    const firstResult = await expectSuccess(first, "start");
    const second = await POST(makeRequest(body));
    const secondResult = await expectSuccess(second, "start");

    expect(secondResult.egressId).toBe(firstResult.egressId);
    expect(sdk.startCalls).toHaveLength(1);
    expect(sdk.storedEgress).toHaveLength(1);
  });

  it.each([
    [
      "an auto-recorded room with no chapter egress",
      () =>
        seedRoom({
          activeRecording: true,
          participants: [remoteParticipant(), childParticipant()],
        }),
    ],
    [
      "a replaced room SID",
      () =>
        seedRoom({
          sid: "RM_replacement_room",
          participants: [remoteParticipant(), childParticipant()],
        }),
    ],
    [
      "a missing published track",
      () => seedChapter([remoteParticipant({ tracks: [] }), childParticipant()]),
    ],
    [
      "an unexpected participant identity",
      () =>
        seedRoom({
          participants: [
            remoteParticipant(),
            {
              sid: "PA_synthetic_unknown",
              identity: UNKNOWN_IDENTITY,
              tracks: [],
              permission: permission(),
            },
          ],
        }),
    ],
  ])("refuses to start against %s", async (_label, arrange) => {
    arrange();

    const response = await POST(makeRequest({ operation: "start", input: segmentInput() }));

    await expectFailure(response, 409, "chapter_media_conflict");
    expect(sdk.startTrackEgress).not.toHaveBeenCalled();
  });

  it("refuses a track whose audio/video type or source does not match", async () => {
    seedChapter();

    const response = await POST(
      makeRequest({
        operation: "start",
        input: segmentInput({ source: "camera", trackSid: REMOTE_MIC }),
      }),
    );

    await expectFailure(response, 409, "chapter_media_conflict");
    expect(sdk.startTrackEgress).not.toHaveBeenCalled();
  });

  it("rejects duplicate rooms under the canonical name", async () => {
    const room = seedChapter();
    sdk.state.listRoomsOverride = () => [
      sdk.roomSnapshot(room),
      { ...sdk.roomSnapshot(room), sid: "RM_duplicate_room" },
    ];

    const response = await POST(makeRequest({ operation: "start", input: segmentInput() }));

    await expectFailure(response, 409, "chapter_media_conflict");
    expect(sdk.startTrackEgress).not.toHaveBeenCalled();
  });

  it("rejects composite egress already present in the room", async () => {
    seedChapter();
    sdk.storedEgress.push({
      egressId: "EG_synthetic_composite",
      roomName: ROOM_NAME,
      status: 1,
      request: { case: "room_composite" },
    });

    const response = await POST(makeRequest({ operation: "start", input: segmentInput() }));

    await expectFailure(response, 409, "chapter_media_conflict");
    expect(sdk.startTrackEgress).not.toHaveBeenCalled();
  });

  it("rejects a foreign track egress sharing the derived key prefix", async () => {
    seedChapter();
    await POST(makeRequest({ operation: "start", input: segmentInput() }));
    const target = sdk.storedEgress[0];
    if (!target.request.value) throw new Error("missing synthetic egress request");
    target.request.value.trackId = CHILD_MIC;

    const response = await POST(makeRequest({ operation: "start", input: segmentInput() }));

    await expectFailure(response, 409, "chapter_media_conflict");
    expect(sdk.startCalls).toHaveLength(1);
  });

  it("reconciles an ambiguous start that committed without a second start", async () => {
    seedChapter();
    sdk.state.startFailureAfterInsert = true;

    const response = await POST(makeRequest({ operation: "start", input: segmentInput() }));

    const result = await expectSuccess(response, "start");
    expect(result.egressId).toBe("EG_synthetic_media_1");
    expect(sdk.startCalls).toHaveLength(1);
    expect(sdk.storedEgress).toHaveLength(1);
  });

  it("does not claim a start when an ambiguous request left no egress", async () => {
    seedChapter();
    sdk.state.startFailureBeforeInsert = true;

    const response = await POST(makeRequest({ operation: "start", input: segmentInput() }));

    await expectFailure(response, 503, "chapter_media_unavailable");
    expect(sdk.startCalls).toHaveLength(1);
    expect(sdk.storedEgress).toHaveLength(0);
  });

  it("rejects duplicate matching egress created by an ambiguous start", async () => {
    seedChapter();
    sdk.state.startFailureAfterInsert = true;
    sdk.state.duplicateOnStart = true;

    const response = await POST(makeRequest({ operation: "start", input: segmentInput() }));

    await expectFailure(response, 409, "chapter_media_conflict");
    expect(sdk.startCalls).toHaveLength(1);
    expect(sdk.storedEgress).toHaveLength(2);
  });

  it("reconciles a malformed start response through one exact listing", async () => {
    seedChapter();
    sdk.state.startResponseOverride = () => ({ egressId: "not-a-provider-egress" });

    const response = await POST(makeRequest({ operation: "start", input: segmentInput() }));

    const result = await expectSuccess(response, "start");
    expect(result.egressId).toBe("EG_synthetic_media_1");
    expect(sdk.startCalls).toHaveLength(1);
  });

  it("normalizes a start timeout without sending a second start", async () => {
    seedChapter();
    sdk.state.startNever = true;

    vi.useFakeTimers();
    try {
      const pending = POST(makeRequest({ operation: "start", input: segmentInput() }));
      await vi.advanceTimersByTimeAsync(5_001);
      const response = await pending;
      await expectFailure(response, 503, "chapter_media_unavailable");
    } finally {
      vi.useRealTimers();
    }
    expect(sdk.startCalls).toHaveLength(1);
    expect(sdk.storedEgress).toHaveLength(0);
  });

  it("fails closed when the pre-start egress listing is unavailable", async () => {
    seedChapter();
    sdk.state.egressListFailure = new Error(`${PRIVATE_MARKER} ${S3_SECRET_KEY}`);

    const response = await POST(makeRequest({ operation: "start", input: segmentInput() }));

    const failure = await expectFailure(response, 503, "chapter_media_unavailable");
    expect(JSON.stringify(failure)).not.toContain(PRIVATE_MARKER);
    expect(JSON.stringify(failure)).not.toContain(S3_SECRET_KEY);
    expect(sdk.startTrackEgress).not.toHaveBeenCalled();
  });

  it("fails closed on a malformed pre-start egress listing", async () => {
    seedChapter();
    sdk.state.egressListOverride = () => null;

    const response = await POST(makeRequest({ operation: "start", input: segmentInput() }));

    await expectFailure(response, 503, "chapter_media_unavailable");
    expect(sdk.startTrackEgress).not.toHaveBeenCalled();
  });
});

describe("chapter media route egress observe and stop", () => {
  async function startRemoteMic() {
    seedChapter();
    const response = await POST(makeRequest({ operation: "start", input: segmentInput() }));
    return (await expectSuccess(response, "start")) as Record<string, unknown> & {
      egressId: string;
    };
  }

  it("observes one existing segment without starting or stopping egress", async () => {
    const started = await startRemoteMic();

    const response = await POST(
      makeRequest({
        operation: "observe",
        input: segmentInput(),
        egressId: started.egressId,
      }),
    );

    const result = await expectSuccess(response, "observe");
    expect(result).toMatchObject({
      egressId: started.egressId,
      phase: "requested",
      media: "unverified",
      objectKey: null,
    });
    expect(sdk.startCalls).toHaveLength(1);
    expect(sdk.stopCalls).toHaveLength(0);
  });

  it("rejects an egress ID that does not belong to the bound segment", async () => {
    const started = await startRemoteMic();

    const response = await POST(
      makeRequest({
        operation: "observe",
        input: segmentInput({ trackSid: REMOTE_CAM, source: "camera" }),
        egressId: started.egressId,
      }),
    );

    await expectFailure(response, 409, "chapter_media_conflict");
  });

  it("returns an uncertain 503 for an unknown egress ID", async () => {
    await startRemoteMic();

    const response = await POST(
      makeRequest({
        operation: "observe",
        input: segmentInput(),
        egressId: "EG_synthetic_media_unknown",
      }),
    );

    await expectFailure(response, 503, "chapter_media_unavailable");
  });

  it("stops an active egress once and reports provider-confirmed stopped state", async () => {
    const started = await startRemoteMic();

    const response = await POST(
      makeRequest({
        operation: "stop",
        input: segmentInput(),
        egressId: started.egressId,
      }),
    );

    const result = await expectSuccess(response, "stop");
    expect(result).toMatchObject({
      egressId: started.egressId,
      phase: "stopped",
      media: "unverified",
    });
    expect(sdk.stopCalls).toEqual([started.egressId]);
  });

  it("returns the final private object key but never the provider location URL", async () => {
    const started = await startRemoteMic();
    sdk.state.includeFileResult = true;

    const response = await POST(
      makeRequest({
        operation: "stop",
        input: segmentInput(),
        egressId: started.egressId,
      }),
    );

    const result = await expectSuccess(response, "stop");
    expect(result.objectKey).toEqual(expect.stringContaining(String(result.objectKeyPrefix)));
    expect(result.objectKey).toEqual(expect.stringContaining(".ogg"));
    expect(result.file).toEqual({ sizeBytes: 1_234, durationMs: 4_000 });
    expect(JSON.stringify(result)).not.toContain("https://");
    expect(JSON.stringify(result)).not.toContain("location");
  });

  it("is idempotent for an already stopped segment", async () => {
    const started = await startRemoteMic();
    const body = {
      operation: "stop",
      input: segmentInput(),
      egressId: started.egressId,
    };

    await expectSuccess(await POST(makeRequest(body)), "stop");
    const second = await POST(makeRequest(body));

    const result = await expectSuccess(second, "stop");
    expect(result.phase).toBe("stopped");
    expect(sdk.stopCalls).toHaveLength(1);
  });

  it("reconciles a stop transport failure after commit without a second stop", async () => {
    const started = await startRemoteMic();
    sdk.state.stopFailureAfterTransition = true;

    const response = await POST(
      makeRequest({
        operation: "stop",
        input: segmentInput(),
        egressId: started.egressId,
      }),
    );

    const result = await expectSuccess(response, "stop");
    expect(result.phase).toBe("stopped");
    expect(sdk.stopCalls).toHaveLength(1);
  });

  it("reports the still-requested provider state when a stop fails before transition", async () => {
    const started = await startRemoteMic();
    sdk.state.stopFailureBeforeTransition = true;

    const response = await POST(
      makeRequest({
        operation: "stop",
        input: segmentInput(),
        egressId: started.egressId,
      }),
    );

    const result = await expectSuccess(response, "stop");
    expect(result.phase).toBe("requested");
    expect(sdk.stopCalls).toHaveLength(1);
  });

  it("never claims stopped when a failed stop cannot find the egress", async () => {
    const started = await startRemoteMic();
    sdk.state.stopFailureBeforeTransition = true;
    sdk.state.removeOnStopFailure = true;

    const response = await POST(
      makeRequest({
        operation: "stop",
        input: segmentInput(),
        egressId: started.egressId,
      }),
    );

    await expectFailure(response, 503, "chapter_media_unavailable");
    expect(sdk.stopCalls).toHaveLength(1);
  });

  it("returns an uncertain 503 when stopping an egress that is not listed", async () => {
    seedChapter();

    const response = await POST(
      makeRequest({
        operation: "stop",
        input: segmentInput(),
        egressId: "EG_synthetic_media_absent",
      }),
    );

    await expectFailure(response, 503, "chapter_media_unavailable");
    expect(sdk.stopEgress).not.toHaveBeenCalled();
  });
});

describe("chapter media route egress reconcile", () => {
  it("reports provider-listing absence without claiming stopped or failed", async () => {
    seedChapter();

    const response = await POST(makeRequest({ operation: "reconcile", input: segmentInput() }));

    const result = await expectSuccess(response, "reconcile");
    expect(result).toEqual({
      state: "absent",
      evidence: "provider-listing",
      chapterRoomName: ROOM_NAME,
      role: "remote",
      source: "microphone",
      trackSid: REMOTE_MIC,
      segmentIndex: 0,
    });
    const text = JSON.stringify(result);
    expect(text).not.toContain("stopped");
    expect(text).not.toContain("failed");
    expect(sdk.startTrackEgress).not.toHaveBeenCalled();
    expect(sdk.stopEgress).not.toHaveBeenCalled();
  });

  it("returns exactly one present observation for a persisted segment", async () => {
    seedChapter();
    const started = await expectSuccess(
      await POST(makeRequest({ operation: "start", input: segmentInput() })),
      "start",
    );

    const response = await POST(makeRequest({ operation: "reconcile", input: segmentInput() }));

    const result = await expectSuccess(response, "reconcile");
    expect(result.state).toBe("present");
    expect((result.observation as Record<string, unknown>).egressId).toBe(started.egressId);
    expect((result.observation as Record<string, unknown>).media).toBe("unverified");
  });

  it("rejects duplicate matching egress instead of choosing one", async () => {
    seedChapter();
    await POST(makeRequest({ operation: "start", input: segmentInput() }));
    const first = sdk.storedEgress[0];
    sdk.storedEgress.push({ ...sdk.cloneEgress(first), egressId: "EG_synthetic_duplicate" });

    const response = await POST(makeRequest({ operation: "reconcile", input: segmentInput() }));

    await expectFailure(response, 409, "chapter_media_conflict");
  });

  it("fails closed on a malformed egress listing", async () => {
    seedChapter();
    sdk.state.egressListOverride = () => [{ egressId: "EG_synthetic_malformed" }];

    const response = await POST(makeRequest({ operation: "reconcile", input: segmentInput() }));

    await expectFailure(response, 503, "chapter_media_unavailable");
  });
});

describe("chapter media route response safety and server-only surface", () => {
  it("does not log secrets or provider detail", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    seedChapter();
    sdk.state.egressListFailure = new Error(
      `${PRIVATE_MARKER} ${MEDIA_SECRET} ${LIVEKIT_API_SECRET} ${S3_SECRET_KEY}`,
    );

    const response = await POST(makeRequest({ operation: "start", input: segmentInput() }));

    await expectFailure(response, 503, "chapter_media_unavailable");
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it("keeps the route server-only and free of token, grant, room or SDK paths", () => {
    const route = readFileSync(
      new URL("../app/api/internal/chapter-media/route.ts", import.meta.url),
      "utf8",
    );
    expect(route).toContain('from "./contract"');
    expect(route).toContain("STORYTIME_CHAPTER_MEDIA_SECRET");
    expect(route).toContain('"STORYTIME_CHAPTER_ROOM_SECRET"');
    for (const forbidden of [
      "livekit-server-sdk",
      "AccessToken",
      "addGrant",
      "RoomServiceClient",
      "EgressClient",
      "DirectFileOutput",
      "S3Upload",
      "startRoomCompositeEgress",
      "startParticipantEgress",
      "startTrackEgress",
      "stopEgress",
      "updateRoomMetadata",
      "createRoom",
      "deleteRoom",
      "removeParticipant",
      "mutePublishedTrack",
      "updateParticipant",
      "console.",
      "NextResponse.redirect",
      "recordingStopped",
    ]) {
      expect(route).not.toContain(forbidden);
    }
  });

  it("keeps provider SDK imports, environment reads and logging out of the contract", () => {
    const contract = readFileSync(
      new URL("../app/api/internal/chapter-media/contract.ts", import.meta.url),
      "utf8",
    );
    for (const forbidden of [
      "livekit-server-sdk",
      "RoomServiceClient",
      "EgressClient",
      "DirectFileOutput",
      "S3Upload",
      "process.env",
      "console.",
      "Response.json",
    ]) {
      expect(contract).not.toContain(forbidden);
    }
  });

  it("documents the dedicated secret and distinct uncertainty codes", () => {
    const envExample = readFileSync(new URL("../../../.env.example", import.meta.url), "utf8");
    expect(envExample).toContain("STORYTIME_CHAPTER_MEDIA_SECRET");

    const runbook = readFileSync(
      new URL("../../../docs/runbooks/chapter-media.md", import.meta.url),
      "utf8",
    );
    for (const expected of [
      "STORYTIME_CHAPTER_MEDIA_SECRET",
      "activate",
      "revoke",
      "start",
      "reconcile",
      "observe",
      "stop",
      "rollback_unconfirmed",
      "revocation_unconfirmed",
      "chapter_media_unavailable",
      "chapter_media_conflict",
    ]) {
      expect(runbook).toContain(expected);
    }
  });
});

describe("chapter media provider result validation", () => {
  it("projects a validated activation without exposing identities", () => {
    const projected = projectActivatedResult(activationResult(), permissionsRequest());
    expect(projected).toEqual({
      chapterRoomName: ROOM_NAME,
      roomSid: ROOM_SID,
      participants: [
        {
          role: "remote",
          sid: REMOTE_SID,
          changed: true,
          canPublish: true,
          canSubscribe: true,
          canPublishSources: ["camera", "microphone"],
        },
        {
          role: "child",
          sid: CHILD_SID,
          changed: true,
          canPublish: true,
          canSubscribe: true,
          canPublishSources: ["camera", "microphone"],
        },
      ],
    });
    expect(JSON.stringify(projected)).not.toContain(REMOTE_IDENTITY);
  });

  it.each<[string, () => unknown]>([
    ["a changed room SID", () => ({ ...activationResult(), roomSid: "RM_other" })],
    [
      "a changed room name",
      () => ({ ...activationResult(), chapterRoomName: `st-chapter-test-${"e".repeat(40)}` }),
    ],
    ["a wrong operation", () => ({ ...activationResult(), operation: "revoke" })],
    [
      "a missing participant",
      () => ({
        ...activationResult(),
        participants: [activationResult().participants[0]],
      }),
    ],
    [
      "a duplicate role",
      () => ({
        ...activationResult(),
        participants: [
          activationResult().participants[0],
          { ...activationResult().participants[0], sid: CHILD_SID },
        ],
      }),
    ],
    [
      "a changed identity",
      () => ({
        ...activationResult(),
        participants: [
          { ...activationResult().participants[0], identity: CHILD_IDENTITY },
          activationResult().participants[1],
        ],
      }),
    ],
    [
      "a substituted SID",
      () => ({
        ...activationResult(),
        participants: [
          { ...activationResult().participants[0], sid: REPLACEMENT_SID },
          activationResult().participants[1],
        ],
      }),
    ],
    [
      "a non-boolean changed flag",
      () => ({
        ...activationResult(),
        participants: [
          { ...activationResult().participants[0], changed: "yes" },
          activationResult().participants[1],
        ],
      }),
    ],
    [
      "a widened unmanaged grant",
      () => ({
        ...activationResult(),
        participants: [
          {
            ...activationResult().participants[0],
            permission: activePermission({ canPublishData: true }),
          },
          activationResult().participants[1],
        ],
      }),
    ],
    [
      "a missing microphone source",
      () => ({
        ...activationResult(),
        participants: [
          {
            ...activationResult().participants[0],
            permission: permission({
              canPublish: true,
              canSubscribe: true,
              canPublishSources: [CAMERA],
            }),
          },
          activationResult().participants[1],
        ],
      }),
    ],
  ])("rejects an activation result with %s", (_label, build) => {
    expectContractFailure(() => projectActivatedResult(build(), permissionsRequest()));
  });

  it("projects a validated active revocation", () => {
    expect(projectRevokedResult(revocationResult(), permissionsRequest())).toEqual({
      chapterRoomName: ROOM_NAME,
      roomSid: ROOM_SID,
      roomState: "active",
      participants: [
        { role: "remote", sid: REMOTE_SID, present: true, sidMatched: true, changed: true },
        { role: "child", sid: CHILD_SID, present: true, sidMatched: true, changed: true },
      ],
    });
  });

  it("projects a validated absent-room revocation", () => {
    const result = revocationResult({
      roomState: "absent",
      participants: [
        {
          role: "remote",
          identity: REMOTE_IDENTITY,
          sid: null,
          present: false,
          sidMatched: false,
          changed: false,
          permission: null,
        },
        {
          role: "child",
          identity: CHILD_IDENTITY,
          sid: null,
          present: false,
          sidMatched: false,
          changed: false,
          permission: null,
        },
      ],
    });

    expect(projectRevokedResult(result, permissionsRequest()).roomState).toBe("absent");
  });

  it.each<[string, () => unknown]>([
    [
      "an absent room with a present participant",
      () => ({
        ...revocationResult(),
        roomState: "absent",
      }),
    ],
    [
      "a still-enabled media permission",
      () => ({
        ...revocationResult(),
        participants: [
          {
            ...revocationResult().participants[0],
            permission: activePermission(),
          },
          revocationResult().participants[1],
        ],
      }),
    ],
    [
      "an inconsistent SID match flag",
      () => ({
        ...revocationResult(),
        participants: [
          { ...revocationResult().participants[0], sidMatched: false },
          revocationResult().participants[1],
        ],
      }),
    ],
    [
      "a present participant with a null SID",
      () => ({
        ...revocationResult(),
        participants: [
          { ...revocationResult().participants[0], sid: null },
          revocationResult().participants[1],
        ],
      }),
    ],
    [
      "a departed participant that reports a SID",
      () => ({
        ...revocationResult(),
        participants: [
          {
            ...revocationResult().participants[0],
            sid: null,
            present: false,
            sidMatched: false,
            changed: false,
            permission: null,
          },
          { ...revocationResult().participants[1], sid: REMOTE_SID },
        ],
      }),
    ],
    [
      "a changed identity",
      () => ({
        ...revocationResult(),
        participants: [
          { ...revocationResult().participants[0], identity: CHILD_IDENTITY },
          revocationResult().participants[1],
        ],
      }),
    ],
    ["an unknown room state", () => ({ ...revocationResult(), roomState: "stopped" })],
    ["a wrong operation", () => ({ ...revocationResult(), operation: "activate" })],
  ])("rejects a revocation result with %s", (_label, build) => {
    expectContractFailure(() => projectRevokedResult(build(), permissionsRequest()));
  });

  it("projects a validated observation with a final private object key", () => {
    const projected = projectObservationResult(
      observation({
        objectKey: `${OBJECT_KEY_PREFIX}-20260101T000000.ogg`,
        file: { sizeBytes: 10, durationMs: 20 },
      }),
      segmentBinding(),
      null,
    );
    expect(projected.objectKey).toBe(`${OBJECT_KEY_PREFIX}-20260101T000000.ogg`);
    expect(projected.file).toEqual({ sizeBytes: 10, durationMs: 20 });
    expect(projected.media).toBe("unverified");
  });

  it.each<[string, () => unknown]>([
    ["a changed track SID", () => observation({ trackSid: REMOTE_CAM })],
    ["a changed participant SID", () => observation({ participantSid: CHILD_SID })],
    ["a changed segment index", () => observation({ segmentIndex: 1 })],
    ["a changed role", () => observation({ role: "child" })],
    ["a changed source", () => observation({ source: "camera" })],
    ["a changed room SID", () => observation({ roomSid: "RM_other" })],
    ["a malformed egress ID", () => observation({ egressId: "egress-1" })],
    [
      "a URL object key",
      () => observation({ objectKey: "https://private-objects.example.invalid/leaked" }),
    ],
    [
      "an object key outside the derived prefix",
      () =>
        observation({ objectKey: `chapter-egress/v1/test/remote-microphone/${"b".repeat(64)}-x` }),
    ],
    [
      "a provider URL output path",
      () => observation({ outputPath: "https://private-objects.example.invalid/leaked" }),
    ],
    [
      "an object prefix for another environment",
      () =>
        observation({
          objectKeyPrefix: `chapter-egress/v1/development/remote-microphone/${"a".repeat(64)}`,
        }),
    ],
    [
      "an object prefix for another role",
      () =>
        observation({
          objectKeyPrefix: `chapter-egress/v1/test/child-microphone/${"a".repeat(64)}`,
        }),
    ],
    ["a verified media claim", () => observation({ media: "verified" })],
    ["an unknown phase", () => observation({ phase: "complete" })],
    ["a negative file size", () => observation({ file: { sizeBytes: -1, durationMs: null } })],
    ["a missing file record", () => observation({ file: undefined })],
  ])("rejects an observation with %s", (_label, build) => {
    expectContractFailure(() => projectObservationResult(build(), segmentBinding(), null));
  });

  it("rejects an observation whose provider egress ID is not the requested one", () => {
    expectContractFailure(() =>
      projectObservationResult(observation(), segmentBinding(), "EG_other_egress"),
    );
  });

  it("projects provider-listing absence and a present reconciliation", () => {
    const absent = projectReconciliationResult(
      {
        state: "absent",
        evidence: "provider-listing",
        chapterRoomName: ROOM_NAME,
        role: "remote",
        source: "microphone",
        trackSid: REMOTE_MIC,
        segmentIndex: 0,
      },
      segmentBinding(),
    );
    expect(absent).toEqual({
      state: "absent",
      evidence: "provider-listing",
      chapterRoomName: ROOM_NAME,
      role: "remote",
      source: "microphone",
      trackSid: REMOTE_MIC,
      segmentIndex: 0,
    });

    const present = projectReconciliationResult(
      { state: "present", observation: observation() },
      segmentBinding(),
    );
    expect(present.state).toBe("present");
  });

  it.each<[string, () => unknown]>([
    [
      "an absence inferred from a timeout",
      () => ({
        state: "absent",
        evidence: "timeout",
        chapterRoomName: ROOM_NAME,
        role: "remote",
        source: "microphone",
        trackSid: REMOTE_MIC,
        segmentIndex: 0,
      }),
    ],
    [
      "an absence for another segment",
      () => ({
        state: "absent",
        evidence: "provider-listing",
        chapterRoomName: ROOM_NAME,
        role: "remote",
        source: "microphone",
        trackSid: REMOTE_CAM,
        segmentIndex: 0,
      }),
    ],
    ["a malformed present observation", () => ({ state: "present", observation: {} })],
    ["an unknown reconciliation state", () => ({ state: "missing" })],
  ])("rejects a reconciliation with %s", (_label, build) => {
    expectContractFailure(() => projectReconciliationResult(build(), segmentBinding()));
  });
});
