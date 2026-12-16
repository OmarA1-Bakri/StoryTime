import { readdirSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ChapterEgressProviderError,
  chapterEgressProviderDeadlineMs,
  createLiveKitChapterEgressProvider,
  readLiveKitChapterEgressConfig,
  type ChapterEgressApi,
  type ChapterEgressFileOutput,
  type ChapterEgressObservation,
  type ChapterEgressRooms,
  type ChapterEgressSegmentBinding,
  type LiveKitChapterEgressConfig,
} from "../app/api/internal/chapter-egress/provider";
import type { VerifiedChapterRoomBinding } from "../app/api/livekit/chapter/provider";

/**
 * Synthetic provider doubles only. The real SDK module is mocked so accidental client construction
 * fails loudly; every adapter under test receives injected room and egress services and constructs
 * only the SDK message types the real adapter passes to those services.
 */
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
    DirectFileOutput,
    S3Upload,
    RoomServiceClient: vi.fn(() => {
      throw new Error("live_sdk_construction_forbidden");
    }),
    EgressClient: vi.fn(() => {
      throw new Error("live_sdk_construction_forbidden");
    }),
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

const PROVIDER_ENVIRONMENT = "test" as const;
const CALL_ID = "callSessions-synthetic_egress";
const CHAPTER_ID = "chapters-synthetic_egress";
const AUTHORITY_REVISION = 2;
const ROOM_TOKEN = "4a".repeat(20);
const ROOM_NAME = `st-chapter-test-${ROOM_TOKEN}`;
const ROOM_SID = "RM_synthetic_egress_1";
const REMOTE_IDENTITY = `chapter-remote-${"b".repeat(40)}`;
const CHILD_IDENTITY = `chapter-child-${"c".repeat(40)}`;
const SUPERVISOR_IDENTITY = "nearby-synthetic-egress-adult";
const REMOTE_PARTICIPANT_SID = "PA_synthetic_remote_1";
const CHILD_PARTICIPANT_SID = "PA_synthetic_child_1";
const REMOTE_MIC = "TR_synthetic_remote_mic";
const REMOTE_CAM = "TR_synthetic_remote_cam";
const REMOTE_MIC_REPLACEMENT = "TR_synthetic_remote_mic_replacement";
const REMOTE_SCREEN = "TR_synthetic_remote_screen";
const CHILD_MIC = "TR_synthetic_child_mic";
const CHILD_CAM = "TR_synthetic_child_cam";
const EGRESS_ID = "EG_synthetic_segment_1";
const PRIVATE_MARKER = "synthetic-provider-detail-do-not-leak";
const S3_ACCESS = "synthetic_minio_access_key";
const S3_SECRET = "synthetic_minio_secret_material_32_chars";
const S3_ENDPOINT = "http://localhost:9000";
const S3_BUCKET = "storytime-dev";
const PUBLIC_LOCATION = "https://private-objects.example.invalid/leaked-object";

const EGRESS_STATUS = {
  starting: 0,
  active: 1,
  ending: 2,
  complete: 3,
  failed: 4,
  aborted: 5,
  limitReached: 6,
} as const;

const TRACK_TYPE = { audio: 0, video: 1 } as const;
const TRACK_SOURCE = {
  unknown: 0,
  camera: 1,
  microphone: 2,
  screenShare: 3,
  screenShareAudio: 4,
} as const;

type SyntheticTrack = { sid: string; type: number; source: number; muted: boolean };
type SyntheticParticipant = { sid: string; identity: string; tracks: SyntheticTrack[] };
type SyntheticEgress = {
  egressId: string;
  roomId?: string;
  backupStorageUsed?: boolean;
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
  error?: string;
  details?: string;
};

type StartCall = {
  roomName: string;
  trackSid: string;
  output: ChapterEgressFileOutput;
};

type SyntheticState = {
  roomPresent: boolean;
  duplicateRoom: boolean;
  activeRecording: boolean;
  listNever: boolean;
  listFailure: Error | null;
  listOverride: ((listed: SyntheticEgress[]) => unknown) | null;
  failStartBeforeInsert: boolean;
  failStartAfterInsert: boolean;
  startNever: boolean;
  startStatus: number;
  startResponseTransform: ((egress: SyntheticEgress) => unknown) | null;
  extraMatchOnStart: boolean;
  failStopBeforeTransition: boolean;
  failStopAfterTransition: boolean;
  stopNever: boolean;
  stopStatus: number | null;
  stopResponseTransform: ((egress: SyntheticEgress) => unknown) | null;
  removeOnStopFailure: boolean;
};

type SyntheticSdk = {
  rooms: ChapterEgressRooms;
  egress: ChapterEgressApi;
  room: { name: string; sid: string; activeRecording: boolean };
  participants: SyntheticParticipant[];
  storedEgress: SyntheticEgress[];
  startCalls: StartCall[];
  stopCalls: string[];
  listCalls: string[];
  state: SyntheticState;
};

function providerConfig(): LiveKitChapterEgressConfig {
  return {
    serverUrl: "wss://synthetic.livekit.cloud",
    apiKey: "lk_synthetic_key",
    apiSecret: "lk_synthetic_secret_material_32_chars",
    environment: PROVIDER_ENVIRONMENT,
    storage: {
      endpoint: S3_ENDPOINT,
      accessKey: S3_ACCESS,
      secret: S3_SECRET,
      bucket: S3_BUCKET,
    },
  };
}

function createSyntheticSdk(): SyntheticSdk {
  const room = { name: ROOM_NAME, sid: ROOM_SID, activeRecording: false };
  const participants: SyntheticParticipant[] = [
    {
      sid: REMOTE_PARTICIPANT_SID,
      identity: REMOTE_IDENTITY,
      tracks: [
        { sid: REMOTE_MIC, type: TRACK_TYPE.audio, source: TRACK_SOURCE.microphone, muted: false },
        { sid: REMOTE_CAM, type: TRACK_TYPE.video, source: TRACK_SOURCE.camera, muted: false },
      ],
    },
    {
      sid: CHILD_PARTICIPANT_SID,
      identity: CHILD_IDENTITY,
      tracks: [
        { sid: CHILD_MIC, type: TRACK_TYPE.audio, source: TRACK_SOURCE.microphone, muted: false },
        { sid: CHILD_CAM, type: TRACK_TYPE.video, source: TRACK_SOURCE.camera, muted: false },
      ],
    },
  ];
  const storedEgress: SyntheticEgress[] = [];
  const startCalls: StartCall[] = [];
  const stopCalls: string[] = [];
  const listCalls: string[] = [];
  let nextEgressId = 1;
  const state: SyntheticState = {
    roomPresent: true,
    duplicateRoom: false,
    activeRecording: false,
    listNever: false,
    listFailure: null,
    listOverride: null,
    failStartBeforeInsert: false,
    failStartAfterInsert: false,
    startNever: false,
    startStatus: EGRESS_STATUS.starting,
    startResponseTransform: null,
    extraMatchOnStart: false,
    failStopBeforeTransition: false,
    failStopAfterTransition: false,
    stopNever: false,
    stopStatus: null,
    stopResponseTransform: null,
    removeOnStopFailure: false,
  };

  function cloneEgress(egress: SyntheticEgress): SyntheticEgress {
    return structuredClone(egress);
  }

  function makeEgress(
    egressId: string,
    roomName: string,
    trackId: string,
    filepath: string,
    status: number,
  ): SyntheticEgress {
    return {
      egressId,
      roomId: room.sid,
      roomName,
      status,
      request: {
        case: "track",
        value: {
          roomName,
          trackId,
          output: { case: "file", value: { filepath, disableManifest: false } },
        },
      },
      fileResults: [],
    };
  }

  const rooms: ChapterEgressRooms = {
    listRooms: vi.fn(async (names: string[]) => {
      if (!state.roomPresent || !names.includes(ROOM_NAME)) return [];
      const snapshot = {
        name: room.name,
        sid: room.sid,
        activeRecording: state.activeRecording,
        numParticipants: participants.length,
      };
      return state.duplicateRoom ? [snapshot, { ...snapshot, sid: "RM_duplicate" }] : [snapshot];
    }),
    listParticipants: vi.fn(async () =>
      participants.map((participant) => ({
        sid: participant.sid,
        identity: participant.identity,
        tracks: participant.tracks.map((track) => ({ ...track })),
      })),
    ),
  };

  const egress: ChapterEgressApi = {
    list: vi.fn(async (roomName: string) => {
      listCalls.push(roomName);
      if (state.listNever) return new Promise(() => undefined);
      if (state.listFailure) throw state.listFailure;
      const listed = storedEgress
        .filter((candidate) => candidate.roomName === roomName)
        .map(cloneEgress);
      return state.listOverride ? state.listOverride(listed) : listed;
    }),
    start: vi.fn(async (roomName: string, output: ChapterEgressFileOutput, trackSid: string) => {
      startCalls.push({ roomName, trackSid, output });
      if (state.failStartBeforeInsert) {
        throw new Error(`${PRIVATE_MARKER} ${S3_SECRET} ${providerConfig().apiSecret}`);
      }
      if (state.startNever) return new Promise(() => undefined);
      const egressId = `EG_synthetic_segment_${nextEgressId++}`;
      const created = makeEgress(egressId, roomName, trackSid, output.filepath, state.startStatus);
      storedEgress.push(created);
      if (state.extraMatchOnStart) {
        storedEgress.push({ ...cloneEgress(created), egressId: `${egressId}_duplicate` });
      }
      if (state.failStartAfterInsert) throw new Error(PRIVATE_MARKER);
      return state.startResponseTransform
        ? state.startResponseTransform(cloneEgress(created))
        : cloneEgress(created);
    }),
    stop: vi.fn(async (egressId: string) => {
      stopCalls.push(egressId);
      if (state.stopNever) return new Promise(() => undefined);
      const target = storedEgress.find((candidate) => candidate.egressId === egressId);
      if (!target) throw new Error(PRIVATE_MARKER);
      if (state.failStopAfterTransition) {
        target.status = state.stopStatus ?? EGRESS_STATUS.complete;
        throw new Error(`${PRIVATE_MARKER} ${S3_SECRET}`);
      }
      if (state.failStopBeforeTransition) {
        if (state.removeOnStopFailure) {
          const index = storedEgress.findIndex((candidate) => candidate.egressId === egressId);
          if (index >= 0) storedEgress.splice(index, 1);
        }
        throw new Error(PRIVATE_MARKER);
      }
      if (state.stopStatus !== null) target.status = state.stopStatus;
      return state.stopResponseTransform
        ? state.stopResponseTransform(cloneEgress(target))
        : cloneEgress(target);
    }),
  };

  return {
    rooms,
    egress,
    room,
    participants,
    storedEgress,
    startCalls,
    stopCalls,
    listCalls,
    state,
  };
}

function setup(options: { deadlineMs?: number; config?: LiveKitChapterEgressConfig } = {}) {
  const sdk = createSyntheticSdk();
  const provider = createLiveKitChapterEgressProvider(options.config ?? providerConfig(), {
    rooms: sdk.rooms,
    egress: sdk.egress,
    ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
  });
  return { ...sdk, provider };
}

function baseChapter(
  overrides: Partial<VerifiedChapterRoomBinding> = {},
): VerifiedChapterRoomBinding {
  return {
    environment: PROVIDER_ENVIRONMENT,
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

function binding(
  segmentOverrides: Partial<ChapterEgressSegmentBinding> = {},
  chapterOverrides: Partial<VerifiedChapterRoomBinding> = {},
): ChapterEgressSegmentBinding {
  return {
    chapter: baseChapter(chapterOverrides),
    participantSid: REMOTE_PARTICIPANT_SID,
    role: "remote",
    source: "microphone",
    trackSid: REMOTE_MIC,
    segmentIndex: 0,
    ...segmentOverrides,
  };
}

function remoteTrackBinding(
  trackSid: string,
  overrides: Partial<ChapterEgressSegmentBinding> = {},
) {
  return binding(
    {
      role: "remote",
      participantSid: REMOTE_PARTICIPANT_SID,
      source: trackSid === REMOTE_CAM ? "camera" : "microphone",
      trackSid,
      ...overrides,
    },
    {},
  );
}

function childTrackBinding(trackSid: string, overrides: Partial<ChapterEgressSegmentBinding> = {}) {
  return binding(
    {
      role: "child",
      participantSid: CHILD_PARTICIPANT_SID,
      source: trackSid === CHILD_CAM ? "camera" : "microphone",
      trackSid,
      ...overrides,
    },
    {},
  );
}

async function expectFailure(
  code: "invalid" | "conflict" | "unavailable",
  run: Promise<unknown>,
): Promise<ChapterEgressProviderError> {
  try {
    await run;
  } catch (error) {
    expect(error).toBeInstanceOf(ChapterEgressProviderError);
    const failure = error as ChapterEgressProviderError;
    expect(failure.code).toBe(code);
    expect(failure.name).toBe("ChapterEgressProviderError");
    expect(failure.message).toBe("chapter_egress_provider_failure");
    expect(failure.message).not.toContain(PRIVATE_MARKER);
    expect(failure.message).not.toContain(S3_SECRET);
    return failure;
  }
  throw new Error(`expected ${code} chapter egress provider failure`);
}

function outputValue(output: ChapterEgressFileOutput) {
  return output.output as { case?: string; value?: Record<string, unknown> } | undefined;
}

function addParticipant(sdk: SyntheticSdk, participant: SyntheticParticipant) {
  sdk.participants.push(participant);
}

function setParticipantStatus(sdk: SyntheticSdk, status: number, egressId = EGRESS_ID) {
  const target = sdk.storedEgress.find((candidate) => candidate.egressId === egressId);
  if (!target) throw new Error("synthetic egress missing");
  target.status = status;
  return target;
}

function replaceOutputPath(sdk: SyntheticSdk, egressId: string, filepath: string) {
  const target = sdk.storedEgress.find((candidate) => candidate.egressId === egressId);
  if (!target?.request.value?.output?.value) throw new Error("synthetic egress missing");
  target.request.value.output.value.filepath = filepath;
  return target;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("configuration and binding validation", () => {
  it("reads development/test LiveKit and private local MinIO configuration from repository names", () => {
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("LIVEKIT_URL", "wss://synthetic.livekit.cloud");
    vi.stubEnv("LIVEKIT_API_KEY", "lk_synthetic_key");
    vi.stubEnv("LIVEKIT_API_SECRET", "lk_synthetic_secret_material_32_chars");
    vi.stubEnv("LOCAL_S3_ENDPOINT", "http://localhost:9000");
    vi.stubEnv("LOCAL_S3_ACCESS_KEY", S3_ACCESS);
    vi.stubEnv("LOCAL_S3_SECRET_KEY", S3_SECRET);
    vi.stubEnv("LOCAL_S3_BUCKET", S3_BUCKET);

    expect(readLiveKitChapterEgressConfig(process.env)).toEqual(providerConfig());

    vi.stubEnv("APP_ENV", "development");
    expect(readLiveKitChapterEgressConfig(process.env)).toEqual({
      ...providerConfig(),
      environment: "development",
    });
    for (const environment of ["production", "preview", ""]) {
      vi.stubEnv("APP_ENV", environment);
      expect(readLiveKitChapterEgressConfig(process.env)).toBeNull();
    }
  });

  it("rejects malformed provider, storage and sandbox configuration", () => {
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("LIVEKIT_URL", "wss://synthetic.livekit.cloud");
    vi.stubEnv("LIVEKIT_API_KEY", "lk_synthetic_key");
    vi.stubEnv("LIVEKIT_API_SECRET", "lk_synthetic_secret_material_32_chars");
    vi.stubEnv("LOCAL_S3_ENDPOINT", "http://localhost:9000");
    vi.stubEnv("LOCAL_S3_ACCESS_KEY", S3_ACCESS);
    vi.stubEnv("LOCAL_S3_SECRET_KEY", S3_SECRET);
    vi.stubEnv("LOCAL_S3_BUCKET", S3_BUCKET);

    vi.stubEnv("LIVEKIT_URL", "https://synthetic.livekit.cloud");
    expect(readLiveKitChapterEgressConfig(process.env)).toBeNull();
    vi.stubEnv("LIVEKIT_URL", "wss://user:secret@synthetic.livekit.cloud");
    expect(readLiveKitChapterEgressConfig(process.env)).toBeNull();
    vi.stubEnv("LIVEKIT_URL", "wss://synthetic.livekit.cloud/path");
    expect(readLiveKitChapterEgressConfig(process.env)).toBeNull();
    vi.stubEnv("LIVEKIT_URL", "wss://synthetic.livekit.cloud");

    vi.stubEnv("LOCAL_S3_ENDPOINT", "http://minio.example.test:9000");
    expect(readLiveKitChapterEgressConfig(process.env)).toBeNull();
    vi.stubEnv("LOCAL_S3_ENDPOINT", "https://private.storage.example.test");
    expect(readLiveKitChapterEgressConfig(process.env)).toEqual({
      ...providerConfig(),
      storage: { ...providerConfig().storage, endpoint: "https://private.storage.example.test" },
    });
    vi.stubEnv("LOCAL_S3_ENDPOINT", "http://localhost:9000/secrets");
    expect(readLiveKitChapterEgressConfig(process.env)).toBeNull();
    vi.stubEnv("LOCAL_S3_ENDPOINT", "s3://localhost:9000");
    expect(readLiveKitChapterEgressConfig(process.env)).toBeNull();
    vi.stubEnv("LOCAL_S3_ENDPOINT", "http://localhost:9000");

    for (const bucket of ["Storytime-Dev", "storytime_dev", "ab", "storytime..dev"]) {
      vi.stubEnv("LOCAL_S3_BUCKET", bucket);
      expect(readLiveKitChapterEgressConfig(process.env)).toBeNull();
    }
    vi.stubEnv("LOCAL_S3_BUCKET", S3_BUCKET);
    vi.stubEnv("LOCAL_S3_SECRET_KEY", "");
    expect(readLiveKitChapterEgressConfig(process.env)).toBeNull();
  });

  it("refuses malformed adapter configuration and an unbounded deadline before any provider call", () => {
    const sdk = createSyntheticSdk();
    for (const config of [
      { ...providerConfig(), environment: "production" as "test" },
      { ...providerConfig(), serverUrl: "https://synthetic.livekit.cloud" },
      { ...providerConfig(), apiSecret: "" },
      {
        ...providerConfig(),
        storage: { ...providerConfig().storage, endpoint: "http://minio.example.test" },
      },
      { ...providerConfig(), storage: { ...providerConfig().storage, bucket: "Bad_Bucket" } },
    ]) {
      expect(() =>
        createLiveKitChapterEgressProvider(config, { rooms: sdk.rooms, egress: sdk.egress }),
      ).toThrow(ChapterEgressProviderError);
    }
    expect(() =>
      createLiveKitChapterEgressProvider(providerConfig(), {
        rooms: sdk.rooms,
        egress: sdk.egress,
        deadlineMs: chapterEgressProviderDeadlineMs + 1,
      }),
    ).toThrow(ChapterEgressProviderError);
    expect(sdk.rooms.listRooms).not.toHaveBeenCalled();
    expect(sdk.egress.start).not.toHaveBeenCalled();
  });

  const invalidSegmentBindings: Array<
    [string, Partial<ChapterEgressSegmentBinding>, Partial<VerifiedChapterRoomBinding>]
  > = [
    ["a lobby room", {}, { chapterRoomName: `st-lobby-test-${ROOM_TOKEN}` }],
    ["a production room", {}, { chapterRoomName: `st-chapter-production-${ROOM_TOKEN}` }],
    ["another environment", {}, { environment: "development" }],
    ["a non-opaque call id", {}, { callId: "bad call id" }],
    ["a missing chapter id", {}, { chapterId: "" }],
    ["a zero authority revision", {}, { authorityRevision: 0 }],
    ["a fractional authority revision", {}, { authorityRevision: 1.5 }],
    ["a missing room SID", {}, { roomSid: undefined as unknown as string }],
    ["an unsafe room SID", {}, { roomSid: "not a room sid" }],
    ["a lobby participant identity", {}, { remoteParticipantId: "remote-synthetic" }],
    ["a reused participant identity", {}, { childParticipantId: REMOTE_IDENTITY }],
    ["a bad participant SID", { participantSid: "PA_bad sid" }, {}],
    ["a missing participant SID", { participantSid: "" }, {}],
    ["a bad track SID", { trackSid: "TR_bad sid" }, {}],
    ["a missing track SID", { trackSid: "" }, {}],
    ["an unknown role", { role: "supervisor" as "remote" }, {}],
    ["an unknown source", { source: "screen_share" as "camera" }, {}],
    ["a negative segment", { segmentIndex: -1 }, {}],
    ["a fractional segment", { segmentIndex: 1.5 }, {}],
    ["an oversized segment", { segmentIndex: 1000 }, {}],
    ["a non-string participant SID", { participantSid: 7 as unknown as string }, {}],
  ];

  it.each(invalidSegmentBindings)(
    "rejects %s before any provider call",
    async (_label, segmentOverrides, chapterOverrides) => {
      const sdk = setup();
      await expectFailure(
        "invalid",
        sdk.provider.startSegment(
          binding(segmentOverrides, chapterOverrides) as ChapterEgressSegmentBinding,
        ),
      );
      expect(sdk.rooms.listRooms).not.toHaveBeenCalled();
      expect(sdk.egress.start).not.toHaveBeenCalled();
    },
  );

  it("refuses a binding for the other sandbox environment before any provider call", async () => {
    const sdk = setup();
    await expectFailure(
      "invalid",
      sdk.provider.startSegment(
        binding(
          {},
          { environment: "development", chapterRoomName: `st-chapter-development-${ROOM_TOKEN}` },
        ),
      ),
    );
    expect(sdk.rooms.listRooms).not.toHaveBeenCalled();
    expect(sdk.egress.list).not.toHaveBeenCalled();
  });
});

describe("published track verification and private output", () => {
  it("starts one isolated egress for each role and audio/video stream with a private opaque key", async () => {
    const sdk = setup();
    const streams: Array<[ChapterEgressSegmentBinding, string, string]> = [
      [remoteTrackBinding(REMOTE_MIC), REMOTE_IDENTITY, REMOTE_PARTICIPANT_SID],
      [remoteTrackBinding(REMOTE_CAM), REMOTE_IDENTITY, REMOTE_PARTICIPANT_SID],
      [childTrackBinding(CHILD_MIC), CHILD_IDENTITY, CHILD_PARTICIPANT_SID],
      [childTrackBinding(CHILD_CAM), CHILD_IDENTITY, CHILD_PARTICIPANT_SID],
    ];

    const observations: ChapterEgressObservation[] = [];
    for (const [segmentBinding] of streams) {
      observations.push(await sdk.provider.startSegment(segmentBinding));
    }

    expect(sdk.startCalls).toHaveLength(4);
    expect(observations.map((observation) => observation.phase)).toEqual([
      "requested",
      "requested",
      "requested",
      "requested",
    ]);
    expect(observations.map((observation) => observation.media)).toEqual([
      "unverified",
      "unverified",
      "unverified",
      "unverified",
    ]);
    expect(new Set(observations.map((observation) => observation.objectKeyPrefix)).size).toBe(4);
    expect(new Set(observations.map((observation) => observation.outputPath)).size).toBe(4);

    for (const [index, observation] of observations.entries()) {
      const [, identity, participantSid] = streams[index];
      expect(observation).toMatchObject({
        chapterRoomName: ROOM_NAME,
        roomSid: ROOM_SID,
        role: streams[index][0].role,
        source: streams[index][0].source,
        participantSid,
        trackSid: streams[index][0].trackSid,
        segmentIndex: 0,
        objectKey: null,
        file: null,
      });
      expect(observation.objectKeyPrefix).toMatch(
        new RegExp(`^chapter-egress/v1/test/(remote|child)-(microphone|camera)/[0-9a-f]{64}$`),
      );
      expect(observation.outputPath).toMatch(
        /^chapter-egress\/v1\/test\/(remote|child)-(microphone|camera)\/[0-9a-f]{64}-[0-9a-f]{16}-\{time\}$/,
      );
      expect(observation.objectKeyPrefix).not.toContain(CALL_ID);
      expect(observation.objectKeyPrefix).not.toContain(CHAPTER_ID);
      expect(observation.objectKeyPrefix).not.toContain(identity);
      expect(JSON.stringify(observation)).not.toContain("http");
      expect(JSON.stringify(observation)).not.toContain(S3_SECRET);
    }

    for (const [index, call] of sdk.startCalls.entries()) {
      expect(call.roomName).toBe(ROOM_NAME);
      expect(call.trackSid).toBe(streams[index][0].trackSid);
      expect(call.output.filepath).toBe(observations[index].outputPath);
      expect(call.output.disableManifest).toBe(false);
      const storage = outputValue(call.output);
      expect(storage?.case).toBe("s3");
      expect(storage?.value).toMatchObject({
        accessKey: S3_ACCESS,
        secret: S3_SECRET,
        bucket: S3_BUCKET,
        endpoint: S3_ENDPOINT,
        forcePathStyle: true,
      });
    }
    expect(sdk.stopCalls).toHaveLength(0);
  });

  it("rejects a role whose participant SID or identity does not own the binding", async () => {
    const sdk = setup();
    await expectFailure(
      "conflict",
      sdk.provider.startSegment(binding({ role: "remote", participantSid: CHILD_PARTICIPANT_SID })),
    );
    await expectFailure(
      "conflict",
      sdk.provider.startSegment(binding({ role: "child", participantSid: REMOTE_PARTICIPANT_SID })),
    );
    expect(sdk.egress.start).not.toHaveBeenCalled();
  });

  it("rejects a track owned by another participant or absent from the provider", async () => {
    const sdk = setup();
    await expectFailure("conflict", sdk.provider.startSegment(remoteTrackBinding(CHILD_MIC)));
    await expectFailure(
      "conflict",
      sdk.provider.startSegment(
        binding({ trackSid: "TR_synthetic_missing", source: "microphone" }),
      ),
    );
    expect(sdk.egress.start).not.toHaveBeenCalled();
  });

  it("rejects a track whose audio/video type or source does not match the authorized stream", async () => {
    const sdk = setup();
    await expectFailure(
      "conflict",
      sdk.provider.startSegment(binding({ source: "camera", trackSid: REMOTE_MIC })),
    );
    await expectFailure(
      "conflict",
      sdk.provider.startSegment(binding({ source: "microphone", trackSid: REMOTE_CAM })),
    );
    sdk.participants[0].tracks.push({
      sid: REMOTE_SCREEN,
      type: TRACK_TYPE.video,
      source: TRACK_SOURCE.screenShare,
      muted: false,
    });
    await expectFailure(
      "conflict",
      sdk.provider.startSegment(binding({ source: "camera", trackSid: REMOTE_SCREEN })),
    );
    expect(sdk.egress.start).not.toHaveBeenCalled();
  });

  it("rejects an unexpected participant, duplicate identity, duplicate SID or duplicate track SID", async () => {
    const first = setup();
    addParticipant(first, {
      sid: "PA_synthetic_intruder",
      identity: "intruder-synthetic",
      tracks: [],
    });
    await expectFailure("unavailable", first.provider.startSegment(remoteTrackBinding(REMOTE_MIC)));

    const second = setup();
    second.participants[1] = { ...second.participants[1], sid: second.participants[0].sid };
    await expectFailure("conflict", second.provider.startSegment(remoteTrackBinding(REMOTE_MIC)));

    const third = setup();
    third.participants[1] = { ...third.participants[1], tracks: third.participants[0].tracks };
    await expectFailure("conflict", third.provider.startSegment(remoteTrackBinding(REMOTE_MIC)));

    const fourth = setup();
    fourth.participants[0].tracks.push({
      sid: "TR_synthetic_child_mic_duplicate",
      type: TRACK_TYPE.audio,
      source: TRACK_SOURCE.microphone,
      muted: false,
    });
    fourth.participants[1].tracks.push({
      sid: "TR_synthetic_child_mic_duplicate",
      type: TRACK_TYPE.audio,
      source: TRACK_SOURCE.microphone,
      muted: false,
    });
    await expectFailure("conflict", fourth.provider.startSegment(remoteTrackBinding(REMOTE_MIC)));
    expect(first.egress.start).not.toHaveBeenCalled();
    expect(second.egress.start).not.toHaveBeenCalled();
    expect(third.egress.start).not.toHaveBeenCalled();
    expect(fourth.egress.start).not.toHaveBeenCalled();
  });

  it("rejects a missing, replaced, duplicated or auto-recording room", async () => {
    const missing = setup();
    missing.state.roomPresent = false;
    await expectFailure("conflict", missing.provider.startSegment(remoteTrackBinding(REMOTE_MIC)));

    const replaced = setup();
    replaced.room.sid = "RM_replacement";
    await expectFailure("conflict", replaced.provider.startSegment(remoteTrackBinding(REMOTE_MIC)));

    const duplicate = setup();
    duplicate.state.duplicateRoom = true;
    await expectFailure(
      "conflict",
      duplicate.provider.startSegment(remoteTrackBinding(REMOTE_MIC)),
    );

    const recording = setup();
    recording.state.activeRecording = true;
    await expectFailure(
      "conflict",
      recording.provider.startSegment(remoteTrackBinding(REMOTE_MIC)),
    );

    expect(missing.egress.start).not.toHaveBeenCalled();
    expect(replaced.egress.start).not.toHaveBeenCalled();
    expect(duplicate.egress.start).not.toHaveBeenCalled();
    expect(recording.egress.start).not.toHaveBeenCalled();
  });

  it("fails closed on malformed room, participant or track evidence", async () => {
    const malformedRoom = setup();
    vi.mocked(malformedRoom.rooms.listRooms).mockResolvedValueOnce([{ name: ROOM_NAME }]);
    await expectFailure(
      "unavailable",
      malformedRoom.provider.startSegment(remoteTrackBinding(REMOTE_MIC)),
    );

    const malformedParticipant = setup();
    vi.mocked(malformedParticipant.rooms.listParticipants).mockResolvedValueOnce([
      { sid: REMOTE_PARTICIPANT_SID, identity: REMOTE_IDENTITY, tracks: "not-tracks" },
    ]);
    await expectFailure(
      "unavailable",
      malformedParticipant.provider.startSegment(remoteTrackBinding(REMOTE_MIC)),
    );

    const malformedTrack = setup();
    vi.mocked(malformedTrack.rooms.listParticipants).mockResolvedValueOnce([
      {
        sid: REMOTE_PARTICIPANT_SID,
        identity: REMOTE_IDENTITY,
        tracks: [{ sid: REMOTE_MIC, type: 9, source: TRACK_SOURCE.microphone }],
      },
    ]);
    await expectFailure(
      "unavailable",
      malformedTrack.provider.startSegment(remoteTrackBinding(REMOTE_MIC)),
    );
    expect(malformedRoom.egress.start).not.toHaveBeenCalled();
    expect(malformedParticipant.egress.start).not.toHaveBeenCalled();
    expect(malformedTrack.egress.start).not.toHaveBeenCalled();
  });
});

describe("idempotent start, replacement segments and duplicate reconciliation", () => {
  it("does not confuse its own active recording with foreign or auto egress", async () => {
    const sdk = setup();
    const first = await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));
    sdk.state.activeRecording = true;

    const retried = await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));
    const secondStream = await sdk.provider.startSegment(remoteTrackBinding(REMOTE_CAM));

    expect(retried.egressId).toBe(first.egressId);
    expect(secondStream.trackSid).toBe(REMOTE_CAM);
    expect(sdk.startCalls).toHaveLength(2);
  });

  it("rejects an active room recording that no canonical track egress explains", async () => {
    const sdk = setup();
    sdk.state.activeRecording = true;
    await expectFailure("conflict", sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC)));
    expect(sdk.startCalls).toHaveLength(0);
  });

  it("never derives the same output path for two starts without a listed egress", async () => {
    const sdk = setup();
    sdk.state.listOverride = () => [];
    const first = await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));
    const second = await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));

    expect(first.objectKeyPrefix).toBe(second.objectKeyPrefix);
    expect(first.outputPath).not.toBe(second.outputPath);
    expect(sdk.startCalls).toHaveLength(2);
  });

  it("reuses an existing requested/active/stopping segment without starting a second egress", async () => {
    const sdk = setup();
    const first = await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));
    setParticipantStatus(sdk, EGRESS_STATUS.active);
    const active = await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));
    setParticipantStatus(sdk, EGRESS_STATUS.ending);
    const stopping = await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));

    expect(sdk.startCalls).toHaveLength(1);
    expect(first.phase).toBe("requested");
    expect(active.phase).toBe("active");
    expect(stopping.phase).toBe("stopping");
    expect(active.egressId).toBe(first.egressId);
  });

  it("never silently replaces a stopped or failed segment and never starts again", async () => {
    const sdk = setup();
    await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));
    setParticipantStatus(sdk, EGRESS_STATUS.complete);
    const stopped = await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));
    setParticipantStatus(sdk, EGRESS_STATUS.failed);
    const failed = await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));

    expect(stopped.phase).toBe("stopped");
    expect(failed.phase).toBe("failed");
    expect(sdk.startCalls).toHaveLength(1);
  });

  it("appends a replacement track segment under a new opaque key without touching the first", async () => {
    const sdk = setup();
    sdk.participants[0].tracks.push({
      sid: REMOTE_MIC_REPLACEMENT,
      type: TRACK_TYPE.audio,
      source: TRACK_SOURCE.microphone,
      muted: false,
    });
    const first = await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));
    const replacement = await sdk.provider.startSegment(
      remoteTrackBinding(REMOTE_MIC_REPLACEMENT, { segmentIndex: 1 }),
    );

    expect(sdk.startCalls).toHaveLength(2);
    expect(replacement.objectKeyPrefix).not.toBe(first.objectKeyPrefix);
    expect(replacement.outputPath).not.toBe(first.outputPath);
    expect(replacement.segmentIndex).toBe(1);
    expect(sdk.storedEgress).toHaveLength(2);
    expect(sdk.storedEgress[0].request.value?.output?.value?.filepath).toBe(first.outputPath);
    expect(sdk.storedEgress[1].request.value?.output?.value?.filepath).toBe(replacement.outputPath);
  });

  it("rejects duplicate matching egress instead of choosing one blindly", async () => {
    const sdk = setup();
    await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));
    sdk.storedEgress.push({
      ...structuredClone(sdk.storedEgress[0]),
      egressId: "EG_synthetic_duplicate",
    });
    await expectFailure("conflict", sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC)));
    expect(sdk.startCalls).toHaveLength(1);
  });

  it("rejects an egress that shares the key prefix but claims another track", async () => {
    const sdk = setup();
    const started = await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));
    const stored = sdk.storedEgress[0];
    if (!stored.request.value) throw new Error("synthetic egress missing request");
    stored.request.value.trackId = CHILD_MIC;
    await expectFailure("conflict", sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC)));
    expect(started.phase).toBe("requested");
  });

  it("rejects composite, non-chapter or malformed egress already present in the room", async () => {
    const composite = setup();
    composite.storedEgress.push({
      egressId: "EG_synthetic_composite",
      roomName: ROOM_NAME,
      status: EGRESS_STATUS.active,
      request: {
        case: "roomComposite",
        value: {
          roomName: ROOM_NAME,
          output: { case: "file", value: { filepath: "composite.mp4" } },
        },
      },
    });
    await expectFailure(
      "conflict",
      composite.provider.startSegment(remoteTrackBinding(REMOTE_MIC)),
    );

    const foreignPath = setup();
    foreignPath.storedEgress.push({
      egressId: "EG_synthetic_foreign",
      roomName: ROOM_NAME,
      status: EGRESS_STATUS.active,
      request: {
        case: "track",
        value: {
          roomName: ROOM_NAME,
          trackId: REMOTE_MIC,
          output: { case: "file", value: { filepath: "public/recording.mp4" } },
        },
      },
    });
    await expectFailure(
      "conflict",
      foreignPath.provider.startSegment(remoteTrackBinding(REMOTE_MIC)),
    );

    const malformed = setup();
    malformed.storedEgress.push({
      egressId: "not an egress id",
      roomName: ROOM_NAME,
      status: EGRESS_STATUS.active,
      request: { case: "track", value: {} },
    });
    await expectFailure(
      "unavailable",
      malformed.provider.startSegment(remoteTrackBinding(REMOTE_MIC)),
    );

    const foreignNamespace = setup();
    foreignNamespace.storedEgress.push({
      egressId: "EG_synthetic_foreign_namespace",
      roomName: ROOM_NAME,
      status: EGRESS_STATUS.active,
      request: {
        case: "track",
        value: {
          roomName: ROOM_NAME,
          trackId: REMOTE_MIC,
          output: {
            case: "file",
            value: {
              filepath: `chapter-egress/v1/test/evil-microphone/${"a".repeat(64)}-{time}`,
            },
          },
        },
      },
    });
    await expectFailure(
      "conflict",
      foreignNamespace.provider.startSegment(remoteTrackBinding(REMOTE_MIC)),
    );

    expect(composite.egress.start).not.toHaveBeenCalled();
    expect(foreignPath.egress.start).not.toHaveBeenCalled();
    expect(malformed.egress.start).not.toHaveBeenCalled();
    expect(foreignNamespace.egress.start).not.toHaveBeenCalled();
  });
});

describe("ambiguous starts are reconciled without blind retries", () => {
  it("returns the committed egress when the start transport fails after commit", async () => {
    const sdk = setup();
    sdk.state.failStartAfterInsert = true;

    const observation = await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));

    expect(observation.phase).toBe("requested");
    expect(sdk.startCalls).toHaveLength(1);
    expect(sdk.storedEgress).toHaveLength(1);
  });

  it("fails closed when an ambiguous start cannot be confirmed", async () => {
    const sdk = setup();
    sdk.state.failStartBeforeInsert = true;
    await expectFailure("unavailable", sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC)));
    expect(sdk.startCalls).toHaveLength(1);
    expect(sdk.storedEgress).toHaveLength(0);
  });

  it("reconciles an ambiguous duplicate start to a conflict", async () => {
    const sdk = setup();
    sdk.state.failStartAfterInsert = true;
    sdk.state.extraMatchOnStart = true;
    await expectFailure("conflict", sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC)));
    expect(sdk.startCalls).toHaveLength(1);
    expect(sdk.storedEgress).toHaveLength(2);
  });

  for (const [label, transform] of [
    ["a malformed egress id", (egress: SyntheticEgress) => ({ ...egress, egressId: "invalid" })],
    [
      "a foreign room",
      (egress: SyntheticEgress) => ({ ...egress, roomName: `st-chapter-test-${"f".repeat(40)}` }),
    ],
    [
      "a non-track request",
      (egress: SyntheticEgress) => ({
        ...egress,
        request: { case: "participant", value: { roomName: ROOM_NAME } },
      }),
    ],
    [
      "a foreign request room",
      (egress: SyntheticEgress) => ({
        ...egress,
        request: {
          ...egress.request,
          value: {
            ...(egress.request.value ?? {}),
            roomName: `st-chapter-test-${"f".repeat(40)}`,
          },
        },
      }),
    ],
  ] as const) {
    it(`reconciles ${label} from the start response through one exact listing`, async () => {
      const sdk = setup();
      sdk.state.startResponseTransform = transform;
      const observation = await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));
      expect(observation.phase).toBe("requested");
      expect(sdk.startCalls).toHaveLength(1);
      expect(sdk.storedEgress).toHaveLength(1);
    });
  }

  it("fails closed when reconciliation cannot list egress", async () => {
    const sdk = setup();
    sdk.state.startResponseTransform = (egress) => {
      sdk.state.listFailure = new Error(`${PRIVATE_MARKER} ${S3_SECRET}`);
      return { ...egress, egressId: "invalid" };
    };
    await expectFailure("unavailable", sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC)));
    expect(sdk.startCalls).toHaveLength(1);
  });

  it("never starts when the pre-start listing or timeout cannot prove absence", async () => {
    const failing = setup();
    failing.state.listFailure = new Error(PRIVATE_MARKER);
    await expectFailure(
      "unavailable",
      failing.provider.startSegment(remoteTrackBinding(REMOTE_MIC)),
    );
    expect(failing.startCalls).toHaveLength(0);

    const hanging = setup({ deadlineMs: 10 });
    hanging.state.listNever = true;
    await expectFailure(
      "unavailable",
      hanging.provider.startSegment(remoteTrackBinding(REMOTE_MIC)),
    );
    expect(hanging.startCalls).toHaveLength(0);
  });

  it("bounds a hanging start and reconciles once", async () => {
    const sdk = setup({ deadlineMs: 10 });
    sdk.state.startNever = true;
    await expectFailure("unavailable", sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC)));
    expect(sdk.startCalls).toHaveLength(1);
  });

  it("fails closed on a non-array egress listing", async () => {
    const sdk = setup();
    sdk.state.listOverride = () => "not-a-list";
    await expectFailure("unavailable", sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC)));
    expect(sdk.startCalls).toHaveLength(0);
  });
});

describe("observe, stop and reconcile state separation", () => {
  it("maps provider status but always reports unverified media", async () => {
    const sdk = setup();
    const started = await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));
    const expected: Array<[number, ChapterEgressObservation["phase"]]> = [
      [EGRESS_STATUS.starting, "requested"],
      [EGRESS_STATUS.active, "active"],
      [EGRESS_STATUS.ending, "stopping"],
      [EGRESS_STATUS.complete, "stopped"],
      [EGRESS_STATUS.failed, "failed"],
      [EGRESS_STATUS.aborted, "failed"],
      [EGRESS_STATUS.limitReached, "failed"],
    ];
    for (const [status, phase] of expected) {
      setParticipantStatus(sdk, status);
      const observation = await sdk.provider.observeSegment(
        remoteTrackBinding(REMOTE_MIC),
        started.egressId,
      );
      expect(observation.phase).toBe(phase);
      expect(observation.media).toBe("unverified");
    }
  });

  it("returns the final private object key but never the provider location URL", async () => {
    const sdk = setup();
    const started = await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));
    const target = setParticipantStatus(sdk, EGRESS_STATUS.complete);
    const objectKey = started.outputPath.replace("{time}", "2026-01-01T000000");
    target.fileResults = [
      { filename: objectKey, size: 123n, duration: 5_000_000_000n, location: PUBLIC_LOCATION },
    ];

    const observation = await sdk.provider.observeSegment(
      remoteTrackBinding(REMOTE_MIC),
      started.egressId,
    );
    expect(observation.phase).toBe("stopped");
    expect(observation.objectKey).toBe(objectKey);
    expect(observation.file).toEqual({ sizeBytes: 123, durationMs: 5000 });
    expect(observation.media).toBe("unverified");
    const serialized = JSON.stringify(observation);
    expect(serialized).not.toContain("private-objects.example.invalid");
    expect(serialized).not.toContain("https://");
    expect(serialized).not.toContain(S3_SECRET);
  });

  it("never converts absence into stopped or a verified object", async () => {
    const sdk = setup();
    await expectFailure(
      "unavailable",
      sdk.provider.observeSegment(remoteTrackBinding(REMOTE_MIC), EGRESS_ID),
    );
    await expectFailure(
      "unavailable",
      sdk.provider.stopSegment(remoteTrackBinding(REMOTE_MIC), EGRESS_ID),
    );
    const reconciled = await sdk.provider.reconcileSegment(remoteTrackBinding(REMOTE_MIC));
    expect(reconciled).toMatchObject({ state: "absent", evidence: "provider-listing" });
    expect(sdk.stopCalls).toHaveLength(0);
  });

  it("rejects an egress ID that belongs to a different binding instead of treating it as absent", async () => {
    const sdk = setup();
    const started = await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));
    await expectFailure(
      "conflict",
      sdk.provider.observeSegment(childTrackBinding(CHILD_MIC), started.egressId),
    );
    await expectFailure(
      "conflict",
      sdk.provider.stopSegment(childTrackBinding(CHILD_MIC), started.egressId),
    );
    expect(sdk.stopCalls).toHaveLength(0);
  });

  it("rejects duplicate matching egress in observe and reconcile", async () => {
    const sdk = setup();
    const started = await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));
    sdk.storedEgress.push({
      ...structuredClone(sdk.storedEgress[0]),
      egressId: "EG_synthetic_duplicate",
    });
    await expectFailure(
      "conflict",
      sdk.provider.observeSegment(remoteTrackBinding(REMOTE_MIC), started.egressId),
    );
    await expectFailure("conflict", sdk.provider.reconcileSegment(remoteTrackBinding(REMOTE_MIC)));
  });

  it("stops an active egress once and reports provider-confirmed stopping/stopped only", async () => {
    const sdk = setup();
    const started = await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));
    setParticipantStatus(sdk, EGRESS_STATUS.active);
    sdk.state.stopStatus = EGRESS_STATUS.ending;

    const stopping = await sdk.provider.stopSegment(
      remoteTrackBinding(REMOTE_MIC),
      started.egressId,
    );
    expect(stopping.phase).toBe("stopping");
    expect(sdk.stopCalls).toEqual([started.egressId]);

    setParticipantStatus(sdk, EGRESS_STATUS.active);
    sdk.state.stopStatus = EGRESS_STATUS.complete;
    const stopped = await sdk.provider.stopSegment(
      remoteTrackBinding(REMOTE_MIC),
      started.egressId,
    );
    expect(stopped.phase).toBe("stopped");
    expect(sdk.stopCalls).toHaveLength(2);
  });

  it("is idempotent for an already stopping, stopped or failed segment", async () => {
    const sdk = setup();
    const started = await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));
    for (const status of [EGRESS_STATUS.ending, EGRESS_STATUS.complete, EGRESS_STATUS.failed]) {
      setParticipantStatus(sdk, status);
      const observation = await sdk.provider.stopSegment(
        remoteTrackBinding(REMOTE_MIC),
        started.egressId,
      );
      expect(observation.phase).toBe(
        status === EGRESS_STATUS.ending
          ? "stopping"
          : status === EGRESS_STATUS.complete
            ? "stopped"
            : "failed",
      );
    }
    expect(sdk.stopCalls).toHaveLength(0);
  });

  it("reconciles a stop transport failure after commit without sending a second stop", async () => {
    const sdk = setup();
    const started = await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));
    setParticipantStatus(sdk, EGRESS_STATUS.active);
    sdk.state.failStopAfterTransition = true;

    const stopped = await sdk.provider.stopSegment(
      remoteTrackBinding(REMOTE_MIC),
      started.egressId,
    );
    expect(stopped.phase).toBe("stopped");
    expect(sdk.stopCalls).toHaveLength(1);
  });

  it("never claims stopped when a failed stop cannot find the egress", async () => {
    const sdk = setup();
    const started = await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));
    setParticipantStatus(sdk, EGRESS_STATUS.active);
    sdk.state.failStopBeforeTransition = true;
    sdk.state.removeOnStopFailure = true;

    await expectFailure(
      "unavailable",
      sdk.provider.stopSegment(remoteTrackBinding(REMOTE_MIC), started.egressId),
    );
    expect(sdk.stopCalls).toHaveLength(1);
  });

  it("reports the still-active provider state when a stop fails before transition", async () => {
    const sdk = setup();
    const started = await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));
    setParticipantStatus(sdk, EGRESS_STATUS.active);
    sdk.state.failStopBeforeTransition = true;

    const observation = await sdk.provider.stopSegment(
      remoteTrackBinding(REMOTE_MIC),
      started.egressId,
    );
    expect(observation.phase).toBe("active");
    expect(sdk.stopCalls).toHaveLength(1);
  });

  it("reconciles a malformed stop response through one exact listing", async () => {
    const sdk = setup();
    const started = await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));
    setParticipantStatus(sdk, EGRESS_STATUS.active);
    sdk.state.stopStatus = EGRESS_STATUS.ending;
    sdk.state.stopResponseTransform = (egress) => ({ ...egress, egressId: "EG_other" });

    const observation = await sdk.provider.stopSegment(
      remoteTrackBinding(REMOTE_MIC),
      started.egressId,
    );
    expect(observation.phase).toBe("stopping");
    expect(sdk.stopCalls).toHaveLength(1);
  });

  it("reconciles a hanging stop through the provider listing", async () => {
    const sdk = setup({ deadlineMs: 10 });
    const started = await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));
    setParticipantStatus(sdk, EGRESS_STATUS.active);
    sdk.state.stopNever = true;

    const observation = await sdk.provider.stopSegment(
      remoteTrackBinding(REMOTE_MIC),
      started.egressId,
    );
    expect(observation.phase).toBe("active");
    expect(sdk.stopCalls).toHaveLength(1);
  });

  it("reconciles present duplicate-free state and rejects malformed file results", async () => {
    const sdk = setup();
    const started = await sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC));
    const reconciled = await sdk.provider.reconcileSegment(remoteTrackBinding(REMOTE_MIC));
    expect(reconciled).toMatchObject({
      state: "present",
      observation: { egressId: started.egressId, phase: "requested" },
    });

    const malformed = setup();
    const malformedStarted = await malformed.provider.startSegment(remoteTrackBinding(REMOTE_MIC));
    const target = setParticipantStatus(malformed, EGRESS_STATUS.complete);
    target.fileResults = [{ filename: "https://public.example/leak" }];
    await expectFailure(
      "unavailable",
      malformed.provider.observeSegment(remoteTrackBinding(REMOTE_MIC), malformedStarted.egressId),
    );
  });
});

describe("redaction and server-only surface", () => {
  it("never logs or surfaces provider detail, credentials or endpoints", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const sdk = setup();
    sdk.state.failStartBeforeInsert = true;

    const failure = await expectFailure(
      "unavailable",
      sdk.provider.startSegment(remoteTrackBinding(REMOTE_MIC)),
    );
    expect(JSON.stringify(failure)).not.toContain(PRIVATE_MARKER);
    expect(failure.stack ?? "").not.toContain(PRIVATE_MARKER);
    expect(failure.stack ?? "").not.toContain(S3_SECRET);
    expect(failure.stack ?? "").not.toContain(S3_ENDPOINT);
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it("exposes only the track lifecycle and exact stopped output lookup", () => {
    const { provider } = setup();
    expect(Object.keys(provider).sort()).toEqual([
      "observeExactStoppedOutput",
      "observeSegment",
      "reconcileSegment",
      "startSegment",
      "stopSegment",
    ]);
  });

  it("constructs no live SDK client when synthetic dependencies are injected", () => {
    expect(() => setup()).not.toThrow();
  });

  it("ships no route, token, grant, composite egress or auto-egress surface", () => {
    const directory = new URL("../app/api/internal/chapter-egress/", import.meta.url);
    expect(readdirSync(directory)).toEqual(["provider.ts"]);

    const source = readFileSync(new URL("provider.ts", directory), "utf8");
    for (const forbidden of [
      "AccessToken",
      "addGrant",
      "startRoomCompositeEgress",
      "startParticipantEgress",
      "startTrackCompositeEgress",
      "startWebEgress",
      "AutoParticipantEgress",
      "AutoTrackEgress",
      "export async function POST",
      "console.",
      "NextResponse.redirect",
      "R2_",
    ]) {
      expect(source).not.toContain(forbidden);
    }
    for (const required of ["startTrackEgress", "LOCAL_S3_BUCKET", 'media: "unverified"']) {
      expect(source).toContain(required);
    }
  });
});

describe("chapter egress exact stopped output", () => {
  async function stoppedFixture() {
    const sdk = setup();
    const segment = binding();
    const started = await sdk.provider.startSegment(segment);
    const row = setParticipantStatus(sdk, EGRESS_STATUS.complete);
    const objectKey = `${started.outputPath.replace("{time}", "2026-12-14T120000")}.ogg`;
    row.fileResults = [{ filename: objectKey, size: 2048n, duration: 2_000_000_000n }];
    const expected = { egressId: started.egressId, outputPath: started.outputPath, objectKey };
    return { ...sdk, segment, row, expected };
  }

  it("reads an exact terminal file without treating provider timestamps as sample time", async () => {
    const { provider, segment, row, expected, stopCalls } = await stoppedFixture();
    Object.assign(row, { startedAt: 42n, endedAt: 50n });
    Object.assign(row.fileResults?.[0] ?? {}, { startedAt: 44n, endedAt: 49n });
    await expect(provider.observeExactStoppedOutput(segment, expected)).resolves.toEqual({
      ...expected,
      roomSid: ROOM_SID,
      participantSid: REMOTE_PARTICIPANT_SID,
      trackSid: REMOTE_MIC,
      sizeBytes: 2048,
      durationMs: 2000,
    });
    expect(stopCalls).toEqual([]);
  });

  it("rejects substituted room and same-segment keys from a different output attempt", async () => {
    const { provider, segment, row, expected } = await stoppedFixture();
    row.roomId = "RM_other";
    await expectFailure("conflict", provider.observeExactStoppedOutput(segment, expected));
    row.roomId = ROOM_SID;
    await expectFailure(
      "conflict",
      provider.observeExactStoppedOutput(segment, {
        ...expected,
        outputPath: expected.outputPath.replace("{time}", "wrong"),
      }),
    );
    await expectFailure(
      "conflict",
      provider.observeExactStoppedOutput(segment, {
        ...expected,
        objectKey: expected.objectKey.replace("120000", "120001"),
      }),
    );
  });

  it.each([
    [
      "still active",
      (row: SyntheticEgress) => {
        row.status = EGRESS_STATUS.active;
      },
    ],
    [
      "fallback storage",
      (row: SyntheticEgress) => {
        row.backupStorageUsed = true;
      },
    ],
    [
      "missing file",
      (row: SyntheticEgress) => {
        row.fileResults = [];
      },
    ],
  ])("declines %s", async (_label, change) => {
    const { provider, segment, row, expected } = await stoppedFixture();
    change(row);
    await expectFailure("unavailable", provider.observeExactStoppedOutput(segment, expected));
  });
});
