import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type SyntheticTrack = { sid: string; type: number; source: number };
type SyntheticParticipant = { identity: string; sid: string; tracks: SyntheticTrack[] };
type SyntheticRoom = {
  name: string;
  sid: string;
  maxParticipants: number;
  activeRecording: boolean;
  participants: SyntheticParticipant[];
  activeEgress: unknown[];
};
type RoomSnapshotShape = {
  name: string;
  sid: string;
  maxParticipants: number;
  activeRecording: boolean;
  numParticipants: number;
};
type ParticipantShape = {
  identity?: string;
  sid?: string;
  tracks?: Array<{ sid?: string; type?: number; source?: number }>;
};
type EgressListOptions = { roomName: string; active: boolean };
type ConstructorCall = {
  host: string;
  apiKey: string;
  apiSecret: string;
  options: unknown;
};

/**
 * Synthetic LiveKit SDK doubles. The real chapter-rejoin route and read-only adapter run in every
 * test; only the two provider service clients are replaced. The doubles record every attempted
 * mutation so a passing test also proves the rejoin path only read provider state.
 */
const sdk = vi.hoisted(() => {
  const store = new Map<string, SyntheticRoom>();
  const constructed: ConstructorCall[] = [];
  const egressConstructed: ConstructorCall[] = [];
  const participantChecks: string[] = [];
  const egressChecks: string[] = [];
  const egressOptions: EgressListOptions[] = [];
  const createRoomCalls: unknown[] = [];
  const deleteRoomCalls: string[] = [];
  const startEgressCalls: unknown[][] = [];
  const stopEgressCalls: string[] = [];

  function roomSnapshot(room: SyntheticRoom): RoomSnapshotShape {
    return {
      name: room.name,
      sid: room.sid,
      maxParticipants: room.maxParticipants,
      activeRecording: room.activeRecording,
      numParticipants: room.participants.length,
    };
  }

  const defaultListRooms = async (names: string[]): Promise<RoomSnapshotShape[]> =>
    [...store.values()].filter((room) => names.includes(room.name)).map(roomSnapshot);

  const defaultListParticipants = async (name: string): Promise<ParticipantShape[]> => {
    participantChecks.push(name);
    return (store.get(name)?.participants ?? []).map((participant) => ({
      identity: participant.identity,
      sid: participant.sid,
      tracks: participant.tracks.map((track) => ({ ...track })),
    }));
  };

  const defaultListEgress = async (options: EgressListOptions): Promise<unknown[]> => {
    egressChecks.push(options.roomName);
    egressOptions.push({ ...options });
    return store.get(options.roomName)?.activeEgress ?? [];
  };

  const listRooms = vi.fn(defaultListRooms);
  const listParticipants = vi.fn(defaultListParticipants);
  const listEgress = vi.fn(defaultListEgress);

  class RoomServiceClient {
    constructor(host: string, apiKey: string, apiSecret: string, options?: unknown) {
      constructed.push({ host, apiKey, apiSecret, options });
    }

    createRoom(options: unknown) {
      createRoomCalls.push(options);
      throw new Error("provider_mutation_forbidden");
    }

    listRooms(names: string[]) {
      return listRooms(names);
    }

    listParticipants(name: string) {
      return listParticipants(name);
    }

    deleteRoom(name: string) {
      deleteRoomCalls.push(name);
      throw new Error("provider_mutation_forbidden");
    }
  }

  class EgressClient {
    constructor(host: string, apiKey: string, apiSecret: string, options?: unknown) {
      egressConstructed.push({ host, apiKey, apiSecret, options });
    }

    listEgress(options: EgressListOptions) {
      return listEgress(options);
    }

    startTrackEgress(...args: unknown[]) {
      startEgressCalls.push(args);
      throw new Error("provider_mutation_forbidden");
    }

    stopEgress(egressId: string) {
      stopEgressCalls.push(egressId);
      throw new Error("provider_mutation_forbidden");
    }
  }

  function reset() {
    store.clear();
    constructed.length = 0;
    egressConstructed.length = 0;
    participantChecks.length = 0;
    egressChecks.length = 0;
    egressOptions.length = 0;
    createRoomCalls.length = 0;
    deleteRoomCalls.length = 0;
    startEgressCalls.length = 0;
    stopEgressCalls.length = 0;
    listRooms.mockReset().mockImplementation(defaultListRooms);
    listParticipants.mockReset().mockImplementation(defaultListParticipants);
    listEgress.mockReset().mockImplementation(defaultListEgress);
  }

  return {
    store,
    constructed,
    egressConstructed,
    participantChecks,
    egressChecks,
    egressOptions,
    createRoomCalls,
    deleteRoomCalls,
    startEgressCalls,
    stopEgressCalls,
    listRooms,
    listParticipants,
    listEgress,
    RoomServiceClient,
    EgressClient,
    reset,
  };
});

vi.mock("livekit-server-sdk", () => ({
  RoomServiceClient: sdk.RoomServiceClient,
  EgressClient: sdk.EgressClient,
  TrackType: { AUDIO: 0, VIDEO: 1, DATA: 2 },
  TrackSource: { UNKNOWN: 0, CAMERA: 1, MICROPHONE: 2, SCREEN_SHARE: 3, SCREEN_SHARE_AUDIO: 4 },
  EgressStatus: {
    EGRESS_STARTING: 0,
    EGRESS_ACTIVE: 1,
    EGRESS_ENDING: 2,
    EGRESS_COMPLETE: 3,
    EGRESS_FAILED: 4,
    EGRESS_ABORTED: 5,
    EGRESS_LIMIT: 6,
  },
}));

import { POST } from "../app/api/internal/chapter-rejoin/route";
import {
  chapterRejoinMaxKnownEgressIds,
  createLiveKitChapterRejoinProvider,
  type ChapterRejoinEgress,
  type ChapterRejoinEvidence,
  type ChapterRejoinRooms,
} from "../app/api/internal/chapter-rejoin/provider";
import { chapterRoomMaxParticipants } from "../app/api/livekit/chapter/provider";
import type { VerifiedChapterRoomBinding } from "../app/api/livekit/chapter/provider";

const WEB_URL = "https://storytime.synthetic";
const SERVICE_SECRET = "synthetic-chapter-rejoin-secret-0123456789";
const LIVEKIT_URL = "wss://synthetic.livekit.cloud";
const LIVEKIT_API_KEY = "synthetic-livekit-api-key";
const LIVEKIT_API_SECRET = "synthetic-livekit-api-secret-0123456789";
const LOBBY_SECRET = "synthetic-lobby-shutdown-secret-0123456789";
const PRIVATE_MARKER = "synthetic-provider-detail-do-not-leak";
const CALL_ID = "callSyntheticRejoin";
const CHAPTER_ID = "chapterSyntheticRejoin";
const AUTHORITY_REVISION = 3;
const ROOM_TOKEN = "5b".repeat(20);
const ROOM_NAME = `st-chapter-test-${ROOM_TOKEN}`;
const ROOM_SID = "RM_syntheticRejoinRoom1";
const REMOTE_IDENTITY = `chapter-remote-${"d".repeat(40)}`;
const CHILD_IDENTITY = `chapter-child-${"e".repeat(40)}`;
const SUPERVISOR_IDENTITY = "nearby-synthetic-adult-phone";
const REMOTE_PEER_SID = "PA_syntheticRemotePeer1";
const CHILD_PEER_SID = "PA_syntheticChildPeer1";
const REMOTE_MIC = "TR_syntheticRemoteMic1";
const REMOTE_CAM = "TR_syntheticRemoteCam1";
const CHILD_MIC = "TR_syntheticChildMic1";
const CHILD_CAM = "TR_syntheticChildCam1";
const REMOTE_EGRESS_MIC = "EG_syntheticRemoteMic1";
const REMOTE_EGRESS_CAM = "EG_syntheticRemoteCam1";
const CHILD_EGRESS_MIC = "EG_syntheticChildMic1";
const CHILD_EGRESS_CAM = "EG_syntheticChildCam1";

function audioTrack(sid: string): SyntheticTrack {
  return { sid, type: 0, source: 2 };
}

function cameraTrack(sid: string): SyntheticTrack {
  return { sid, type: 1, source: 1 };
}

function remoteParticipant(overrides: Partial<SyntheticParticipant> = {}): SyntheticParticipant {
  return {
    identity: REMOTE_IDENTITY,
    sid: REMOTE_PEER_SID,
    tracks: [audioTrack(REMOTE_MIC), cameraTrack(REMOTE_CAM)],
    ...overrides,
  };
}

function childParticipant(overrides: Partial<SyntheticParticipant> = {}): SyntheticParticipant {
  return {
    identity: CHILD_IDENTITY,
    sid: CHILD_PEER_SID,
    tracks: [audioTrack(CHILD_MIC), cameraTrack(CHILD_CAM)],
    ...overrides,
  };
}

function egressInfo(
  egressId: string,
  trackSid: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    egressId,
    roomName: ROOM_NAME,
    status: 1,
    request: { case: "track", value: { roomName: ROOM_NAME, trackId: trackSid } },
    ...overrides,
  };
}

function seedRoom(overrides: Partial<SyntheticRoom> = {}): SyntheticRoom {
  const room: SyntheticRoom = {
    name: ROOM_NAME,
    sid: ROOM_SID,
    maxParticipants: chapterRoomMaxParticipants,
    activeRecording: false,
    participants: [],
    activeEgress: [],
    ...overrides,
  };
  sdk.store.set(room.name, room);
  return room;
}

/** Seeds the exact recovery shape: one peer present plus its two persisted track egresses. */
function seedOngoingRejoin(role: "remote" | "child"): SyntheticRoom {
  if (role === "remote") {
    return seedRoom({
      activeRecording: true,
      participants: [childParticipant()],
      activeEgress: [
        egressInfo(CHILD_EGRESS_MIC, CHILD_MIC),
        egressInfo(CHILD_EGRESS_CAM, CHILD_CAM),
      ],
    });
  }
  return seedRoom({
    activeRecording: true,
    participants: [remoteParticipant()],
    activeEgress: [
      egressInfo(REMOTE_EGRESS_MIC, REMOTE_MIC),
      egressInfo(REMOTE_EGRESS_CAM, REMOTE_CAM),
    ],
  });
}

function binding(overrides: Record<string, unknown> = {}): Record<string, unknown> {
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

function requestBody(
  overrides: {
    role?: "remote" | "child";
    peerSid?: string | null;
    egressIds?: string[];
    binding?: Record<string, unknown>;
  } = {},
): Record<string, unknown> {
  const role = overrides.role ?? "remote";
  const peerSid =
    overrides.peerSid === undefined
      ? role === "remote"
        ? CHILD_PEER_SID
        : REMOTE_PEER_SID
      : overrides.peerSid;
  const egressIds =
    overrides.egressIds ??
    (role === "remote"
      ? [CHILD_EGRESS_MIC, CHILD_EGRESS_CAM]
      : [REMOTE_EGRESS_MIC, REMOTE_EGRESS_CAM]);
  return {
    operation: "rejoin",
    binding: binding(overrides.binding),
    role,
    peerSid,
    egressIds,
  };
}

type RequestOptions = {
  authorization?: string | null;
  contentType?: string | null;
  origin?: string;
  secFetchSite?: string;
  headers?: Record<string, string>;
  raw?: string;
  body?: BodyInit;
};

function makeRequest(body: unknown, options: RequestOptions = {}) {
  const headers: Record<string, string> = { ...options.headers };
  if (options.authorization !== null) {
    headers.authorization = options.authorization ?? `Bearer ${SERVICE_SECRET}`;
  }
  if (options.contentType !== null) {
    headers["content-type"] = options.contentType ?? "application/json";
  }
  if (options.origin) headers.origin = options.origin;
  if (options.secFetchSite) headers["sec-fetch-site"] = options.secFetchSite;
  return new Request(`${WEB_URL}/api/internal/chapter-rejoin`, {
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
  return body;
}

async function expectSuccess(response: Response) {
  expect(response.status).toBe(200);
  expectSecureResponse(response);
  expect(response.headers.get("content-type")).toBe("application/json");
  const body = (await response.json()) as Record<string, unknown>;
  expect(body).toEqual({
    operation: "rejoin",
    chapterRoomName: ROOM_NAME,
    roomSid: ROOM_SID,
  });
  expect(Object.keys(body).sort()).toEqual(["chapterRoomName", "operation", "roomSid"]);
  return body;
}

function providerConfig() {
  return {
    serverUrl: "wss://synthetic.livekit.cloud",
    apiKey: "lk_synthetic_key",
    apiSecret: "lk_synthetic_secret_material_32_chars",
    environment: "test" as const,
  };
}

function adapterWith(rooms: ChapterRejoinRooms, egress: ChapterRejoinEgress, deadlineMs = 5_000) {
  return createLiveKitChapterRejoinProvider(providerConfig(), { rooms, egress, deadlineMs });
}

function adapterEvidence(overrides: Partial<ChapterRejoinEvidence> = {}): ChapterRejoinEvidence {
  return {
    role: "remote",
    peerSid: CHILD_PEER_SID,
    egressIds: [CHILD_EGRESS_MIC, CHILD_EGRESS_CAM],
    ...overrides,
  };
}

function adapterBinding(): VerifiedChapterRoomBinding {
  return binding() as unknown as VerifiedChapterRoomBinding;
}

async function expectAdapterFailure(
  code: "invalid" | "conflict" | "unavailable",
  run: Promise<unknown>,
) {
  try {
    await run;
  } catch (error) {
    expect(error).toMatchObject({
      code,
      name: "ChapterRoomProviderError",
      message: "chapter_room_provider_failure",
    });
    expect(String((error as Error).message)).not.toContain(PRIVATE_MARKER);
    return;
  }
  throw new Error(`expected ${code} chapter rejoin provider failure`);
}

beforeEach(() => {
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("STORYTIME_CHAPTER_ROOM_SECRET", SERVICE_SECRET);
  vi.stubEnv("LIVEKIT_URL", LIVEKIT_URL);
  vi.stubEnv("LIVEKIT_API_KEY", LIVEKIT_API_KEY);
  vi.stubEnv("LIVEKIT_API_SECRET", LIVEKIT_API_SECRET);
  sdk.reset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("chapter rejoin route sandbox and configuration", () => {
  it.each([["production"], ["preview"], ["staging"], [undefined]])(
    "fails closed when APP_ENV is %s",
    async (environment) => {
      vi.stubEnv("APP_ENV", environment as string | undefined);
      seedOngoingRejoin("remote");

      const response = await POST(makeRequest(requestBody()));

      await expectFailure(response, 404, "not_found");
      expect(sdk.constructed).toHaveLength(0);
      expect(sdk.egressConstructed).toHaveLength(0);
      expect(sdk.listRooms).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["a weak service secret", "STORYTIME_CHAPTER_ROOM_SECRET", "short"],
    ["a missing service secret", "STORYTIME_CHAPTER_ROOM_SECRET", undefined],
    ["an oversized service secret", "STORYTIME_CHAPTER_ROOM_SECRET", "s".repeat(257)],
    ["a non-printable service secret", "STORYTIME_CHAPTER_ROOM_SECRET", `${"s".repeat(32)}\n`],
    ["a reused LiveKit secret", "STORYTIME_CHAPTER_ROOM_SECRET", LIVEKIT_API_SECRET],
    ["a reused lobby shutdown secret", "STORYTIME_CHAPTER_ROOM_SECRET", LOBBY_SECRET],
    ["a missing LiveKit URL", "LIVEKIT_URL", undefined],
    ["a remote insecure LiveKit URL", "LIVEKIT_URL", "http://livekit.example"],
    ["a LiveKit URL with a path", "LIVEKIT_URL", "wss://livekit.example/twirp"],
    ["a LiveKit URL with credentials", "LIVEKIT_URL", "wss://user:pass@livekit.example"],
    ["a missing LiveKit key", "LIVEKIT_API_KEY", undefined],
    ["an empty LiveKit secret", "LIVEKIT_API_SECRET", ""],
  ])("fails closed with %s", async (label, name, value) => {
    if (label === "a reused lobby shutdown secret") {
      vi.stubEnv("STORYTIME_LOBBY_SHUTDOWN_SECRET", LOBBY_SECRET);
    }
    vi.stubEnv(name, value);
    seedOngoingRejoin("remote");

    const response = await POST(makeRequest(requestBody()));

    await expectFailure(response, 503, "chapter_rejoin_unavailable");
    expect(sdk.constructed).toHaveLength(0);
    expect(sdk.egressConstructed).toHaveLength(0);
    expect(sdk.listRooms).not.toHaveBeenCalled();
  });

  it("accepts local insecure LiveKit only in the sandbox", async () => {
    vi.stubEnv("LIVEKIT_URL", "ws://127.0.0.1:7880");
    seedOngoingRejoin("remote");

    const response = await POST(makeRequest(requestBody()));

    await expectSuccess(response);
    expect(sdk.constructed[0]).toMatchObject({ host: "http://127.0.0.1:7880" });
  });
});

describe("chapter rejoin route request boundary", () => {
  it("rejects browser-origin requests without touching the provider", async () => {
    seedOngoingRejoin("remote");
    for (const options of [
      { origin: WEB_URL },
      { origin: "null" },
      { secFetchSite: "cross-site" },
    ]) {
      const response = await POST(makeRequest(requestBody(), options));
      await expectFailure(response, 403, "origin_rejected");
    }
    expect(sdk.constructed).toHaveLength(0);
    expect(sdk.listRooms).not.toHaveBeenCalled();
  });

  it("rejects absent, malformed, and unrelated bearer credentials", async () => {
    seedOngoingRejoin("remote");
    for (const authorization of [
      null,
      "",
      "Basic synthetic",
      `Bearer ${"x".repeat(31)}`,
      `Bearer ${SERVICE_SECRET}x`,
      `Bearer ${"x".repeat(5000)}`,
      `bearer ${SERVICE_SECRET}`,
    ]) {
      const response = await POST(makeRequest(requestBody(), { authorization }));
      await expectFailure(response, 401, "unauthorized");
    }
    expect(sdk.constructed).toHaveLength(0);
    expect(sdk.listRooms).not.toHaveBeenCalled();
  });

  it("requires a JSON content type", async () => {
    seedOngoingRejoin("remote");
    for (const contentType of [
      null,
      "text/plain",
      "application/x-www-form-urlencoded",
      "application/json; charset=utf-16",
    ]) {
      const response = await POST(makeRequest(requestBody(), { contentType }));
      await expectFailure(response, 415, "unsupported_media_type");
    }
    expect(sdk.listRooms).not.toHaveBeenCalled();
  });

  it("rejects malformed JSON and invalid UTF-8", async () => {
    const malformed = await POST(makeRequest(null, { raw: "{" }));
    await expectFailure(malformed, 400, "invalid_json");

    const invalidUtf8 = await POST(makeRequest(null, { body: new Uint8Array([0x7b, 0xff, 0x7d]) }));
    await expectFailure(invalidUtf8, 400, "invalid_json");

    const empty = await POST(makeRequest(null, { raw: "" }));
    await expectFailure(empty, 400, "invalid_json");

    expect(sdk.listRooms).not.toHaveBeenCalled();
  });

  it("rejects oversized declared and streamed bodies", async () => {
    const declared = await POST(
      makeRequest(requestBody(), { headers: { "content-length": "4097" } }),
    );
    await expectFailure(declared, 413, "payload_too_large");

    const streamed = await POST(makeRequest(null, { raw: "x".repeat(4097) }));
    await expectFailure(streamed, 413, "payload_too_large");

    expect(sdk.listRooms).not.toHaveBeenCalled();
  });

  const invalidRequests: Array<[string, unknown]> = [
    ["a missing operation", { ...requestBody(), operation: undefined }],
    ["an unknown operation", { ...requestBody(), operation: "verify" }],
    ["a non-string operation", { ...requestBody(), operation: 1 }],
    ["a missing binding", { operation: "rejoin", ...requestBody(), binding: undefined }],
    ["a null binding", { ...requestBody(), binding: null }],
    ["an extra root field", { ...requestBody(), extra: true }],
    ["an extra binding field", { ...requestBody({ binding: { extra: true } }) }],
    ["a binding without a room SID", { ...requestBody({ binding: { roomSid: undefined } }) }],
    [
      "a binding with an unsafe room SID",
      { ...requestBody({ binding: { roomSid: "not a sid" } }) },
    ],
    [
      "a binding with a lobby room",
      {
        ...requestBody({ binding: { chapterRoomName: `st-lobby-test-${ROOM_TOKEN}` } }),
      },
    ],
    [
      "a binding from another environment",
      {
        ...requestBody({
          binding: {
            environment: "development",
            chapterRoomName: `st-chapter-development-${ROOM_TOKEN}`,
          },
        }),
      },
    ],
    [
      "a reused participant identity",
      {
        ...requestBody({ binding: { childParticipantId: REMOTE_IDENTITY } }),
      },
    ],
    ["a zero authority revision", { ...requestBody({ binding: { authorityRevision: 0 } }) }],
    ["a missing role", { ...requestBody(), role: undefined }],
    ["an unknown role", { ...requestBody(), role: "supervisor" }],
    ["a missing peer SID", { ...requestBody(), peerSid: undefined }],
    ["an unsafe peer SID", { ...requestBody({ peerSid: "not a participant sid" }) }],
    ["a missing egress list", { ...requestBody(), egressIds: undefined }],
    ["a non-array egress list", { ...requestBody(), egressIds: "EG_synthetic_sample" }],
    ["an unsafe egress ID", { ...requestBody({ egressIds: ["EG_ok", "not an egress id"] }) }],
    ["an empty egress ID", { ...requestBody({ egressIds: [""] }) }],
    [
      "too many egress IDs",
      {
        ...requestBody({
          egressIds: Array.from(
            { length: chapterRejoinMaxKnownEgressIds + 1 },
            (_value, index) => `EG_synthetic_${index}`,
          ),
        }),
      },
    ],
    [
      "a duplicate egress ID",
      { ...requestBody({ egressIds: [CHILD_EGRESS_MIC, CHILD_EGRESS_MIC] }) },
    ],
    [
      "a production environment",
      {
        ...requestBody({ binding: { environment: "production" } }),
      },
    ],
    ["a null body", null],
    ["an array body", []],
  ];

  it.each(invalidRequests)("rejects %s before any provider call", async (_label, body) => {
    seedOngoingRejoin("remote");

    const response = await POST(makeRequest(body));

    const failure = await expectFailure(response, 400, "invalid_request");
    expect(JSON.stringify(failure)).not.toContain(SERVICE_SECRET);
    expect(sdk.constructed).toHaveLength(0);
    expect(sdk.egressConstructed).toHaveLength(0);
    expect(sdk.listRooms).not.toHaveBeenCalled();
  });
});

describe("chapter rejoin verification for both roles", () => {
  it("verifies the exact recording room for the returning remote device", async () => {
    seedOngoingRejoin("remote");

    const response = await POST(makeRequest(requestBody({ role: "remote" })));

    const body = await expectSuccess(response);
    expect(JSON.stringify(body)).not.toContain(REMOTE_IDENTITY);
    expect(JSON.stringify(body)).not.toContain(CHILD_IDENTITY);
    expect(JSON.stringify(body)).not.toContain(CHILD_PEER_SID);
    expect(sdk.constructed).toEqual([
      {
        host: "https://synthetic.livekit.cloud",
        apiKey: LIVEKIT_API_KEY,
        apiSecret: LIVEKIT_API_SECRET,
        options: { requestTimeout: 5, failover: false },
      },
    ]);
    expect(sdk.egressConstructed).toHaveLength(1);
    expect(sdk.listRooms).toHaveBeenCalledTimes(1);
    expect(sdk.listRooms).toHaveBeenCalledWith([ROOM_NAME]);
    expect(sdk.participantChecks).toEqual([ROOM_NAME]);
    expect(sdk.egressChecks).toEqual([ROOM_NAME]);
    expect(sdk.egressOptions).toEqual([{ roomName: ROOM_NAME, active: true }]);
    expect(sdk.createRoomCalls).toEqual([]);
    expect(sdk.deleteRoomCalls).toEqual([]);
    expect(sdk.startEgressCalls).toEqual([]);
    expect(sdk.stopEgressCalls).toEqual([]);
  });

  it("verifies the exact recording room for the returning child device", async () => {
    seedOngoingRejoin("child");

    const response = await POST(makeRequest(requestBody({ role: "child" })));

    await expectSuccess(response);
    expect(sdk.listRooms).toHaveBeenCalledWith([ROOM_NAME]);
    expect(sdk.participantChecks).toEqual([ROOM_NAME]);
    expect(sdk.egressChecks).toEqual([ROOM_NAME]);
    expect(sdk.createRoomCalls).toEqual([]);
    expect(sdk.deleteRoomCalls).toEqual([]);
  });

  it("accepts an empty room with no expected peer and no recording", async () => {
    seedRoom();

    const response = await POST(
      makeRequest(requestBody({ role: "remote", peerSid: null, egressIds: [] })),
    );

    await expectSuccess(response);
  });

  it("accepts a room where both devices are absent but persisted egress is still active", async () => {
    seedRoom({
      activeRecording: true,
      participants: [],
      activeEgress: [
        egressInfo(CHILD_EGRESS_MIC, CHILD_MIC),
        egressInfo(CHILD_EGRESS_CAM, CHILD_CAM),
      ],
    });

    const response = await POST(makeRequest(requestBody()));

    await expectSuccess(response);
  });

  it("accepts the returning device's still-ending egress alongside the peer's", async () => {
    seedRoom({
      activeRecording: true,
      participants: [childParticipant()],
      activeEgress: [
        egressInfo(CHILD_EGRESS_MIC, CHILD_MIC),
        egressInfo(CHILD_EGRESS_CAM, CHILD_CAM),
        egressInfo(REMOTE_EGRESS_MIC, REMOTE_MIC),
        egressInfo(REMOTE_EGRESS_CAM, REMOTE_CAM),
      ],
    });

    const response = await POST(
      makeRequest(
        requestBody({
          role: "remote",
          egressIds: [REMOTE_EGRESS_MIC, REMOTE_EGRESS_CAM, CHILD_EGRESS_MIC, CHILD_EGRESS_CAM],
        }),
      ),
    );

    await expectSuccess(response);
    expect(sdk.createRoomCalls).toEqual([]);
    expect(sdk.deleteRoomCalls).toEqual([]);
    expect(sdk.stopEgressCalls).toEqual([]);
  });

  it("treats reordered persisted egress IDs as the same owned set", async () => {
    seedOngoingRejoin("remote");

    const response = await POST(
      makeRequest(requestBody({ egressIds: [CHILD_EGRESS_CAM, CHILD_EGRESS_MIC] })),
    );

    await expectSuccess(response);
  });

  it("is read-only and idempotent across duplicate deliveries", async () => {
    seedOngoingRejoin("remote");

    await expectSuccess(await POST(makeRequest(requestBody())));
    await expectSuccess(await POST(makeRequest(requestBody())));

    expect(sdk.createRoomCalls).toEqual([]);
    expect(sdk.deleteRoomCalls).toEqual([]);
    expect(sdk.startEgressCalls).toEqual([]);
    expect(sdk.stopEgressCalls).toEqual([]);
    expect(sdk.listRooms).toHaveBeenCalledTimes(2);
  });
});

describe("chapter rejoin conflict evidence", () => {
  it("rejects the returning identity still present in the room", async () => {
    seedRoom({ participants: [remoteParticipant()] });

    const response = await POST(makeRequest(requestBody({ role: "remote", peerSid: null })));

    await expectFailure(response, 409, "room_conflict");
  });

  it.each([
    ["an absent room", undefined],
    ["a changed provider SID", { sid: "RM_replacement" }],
    ["an over-limit room", { maxParticipants: 3 }],
    [
      "the departed supervisor",
      {
        participants: [
          childParticipant(),
          { identity: SUPERVISOR_IDENTITY, sid: "PA_syntheticSupervisor", tracks: [] },
        ],
      },
    ],
    [
      "an unknown participant",
      {
        participants: [
          { identity: "chapter-child-unexpected", sid: "PA_syntheticUnknown", tracks: [] },
        ],
      },
    ],
  ])("rejects %s", async (_label, room) => {
    if (room) {
      seedRoom(room as Partial<SyntheticRoom>);
    }

    const response = await POST(makeRequest(requestBody()));

    await expectFailure(response, 409, "room_conflict");
  });

  it("rejects a room snapshot that reports more occupants than the cap", async () => {
    seedRoom();
    sdk.listRooms.mockResolvedValueOnce([
      {
        name: ROOM_NAME,
        sid: ROOM_SID,
        maxParticipants: chapterRoomMaxParticipants,
        activeRecording: true,
        numParticipants: chapterRoomMaxParticipants + 1,
      },
    ]);

    const response = await POST(makeRequest(requestBody({ peerSid: null, egressIds: [] })));

    await expectFailure(response, 409, "room_conflict");
  });

  it("rejects an expected peer whose provider SID changed", async () => {
    seedRoom({ participants: [childParticipant({ sid: "PA_replacedPeer" })] });

    const response = await POST(makeRequest(requestBody()));

    await expectFailure(response, 409, "room_conflict");
  });

  it("rejects an expected peer when no peer SID was persisted", async () => {
    seedRoom({ participants: [childParticipant()] });

    const response = await POST(makeRequest(requestBody({ peerSid: null })));

    await expectFailure(response, 409, "room_conflict");
  });

  it("rejects duplicate participant identities and SIDs", async () => {
    seedRoom();
    sdk.listParticipants.mockResolvedValueOnce([
      { identity: CHILD_IDENTITY, sid: CHILD_PEER_SID, tracks: [] },
      { identity: CHILD_IDENTITY, sid: "PA_other", tracks: [] },
    ]);
    await expectFailure(await POST(makeRequest(requestBody())), 409, "room_conflict");

    sdk.listParticipants.mockResolvedValueOnce([
      { identity: CHILD_IDENTITY, sid: CHILD_PEER_SID, tracks: [] },
      { identity: "chapter-child-other", sid: CHILD_PEER_SID, tracks: [] },
    ]);
    await expectFailure(await POST(makeRequest(requestBody())), 409, "room_conflict");
  });

  it("rejects a third participant before verifying occupancy", async () => {
    seedRoom();
    sdk.listParticipants.mockResolvedValueOnce([
      { identity: CHILD_IDENTITY, sid: CHILD_PEER_SID, tracks: [] },
      { identity: REMOTE_IDENTITY, sid: REMOTE_PEER_SID, tracks: [] },
      { identity: "chapter-child-third", sid: "PA_third", tracks: [] },
    ]);

    await expectFailure(await POST(makeRequest(requestBody())), 409, "room_conflict");
  });

  it.each([
    ["a screen-share video track", { sid: "TR_screen", type: 1, source: 3 }],
    ["screen-share audio", { sid: "TR_screenAudio", type: 0, source: 4 }],
    ["an unknown audio source", { sid: "TR_unknownSource", type: 0, source: 0 }],
    ["a data track", { sid: "TR_data", type: 2, source: 2 }],
  ])("rejects %s from the expected peer", async (_label, track) => {
    seedRoom({
      participants: [childParticipant({ tracks: [track as SyntheticTrack] })],
    });

    await expectFailure(await POST(makeRequest(requestBody())), 409, "room_conflict");
  });

  it("rejects duplicate and over-limit peer tracks", async () => {
    seedRoom({
      participants: [
        childParticipant({
          tracks: [audioTrack(CHILD_MIC), audioTrack(CHILD_MIC)],
        }),
      ],
    });
    await expectFailure(await POST(makeRequest(requestBody())), 409, "room_conflict");

    seedRoom({
      participants: [
        childParticipant({
          tracks: [audioTrack(CHILD_MIC), cameraTrack(CHILD_CAM), cameraTrack("TR_extra")],
        }),
      ],
    });
    await expectFailure(await POST(makeRequest(requestBody())), 409, "room_conflict");
  });

  it("rejects an active recording with no persisted egress ownership", async () => {
    seedRoom({ activeRecording: true });

    await expectFailure(
      await POST(makeRequest(requestBody({ egressIds: [] }))),
      409,
      "room_conflict",
    );
  });

  it("rejects an unpersisted active egress", async () => {
    seedOngoingRejoin("remote");
    sdk.listEgress.mockResolvedValueOnce([
      egressInfo(CHILD_EGRESS_MIC, CHILD_MIC),
      egressInfo(CHILD_EGRESS_CAM, CHILD_CAM),
      egressInfo("EG_foreign", "TR_foreign"),
    ]);

    await expectFailure(await POST(makeRequest(requestBody())), 409, "room_conflict");
  });

  it.each([
    ["a room composite egress", { request: { case: "room", value: { roomName: ROOM_NAME } } }],
    ["a participant egress", { request: { case: "participant", value: { roomName: ROOM_NAME } } }],
    [
      "a track-composite egress",
      { request: { case: "track_composite", value: { roomName: ROOM_NAME } } },
    ],
    ["a web egress", { request: { case: "web", value: { url: "https://example.invalid" } } }],
  ])("rejects %s", async (_label, overrides) => {
    seedOngoingRejoin("remote");
    sdk.listEgress.mockResolvedValueOnce([
      egressInfo(CHILD_EGRESS_MIC, CHILD_MIC),
      egressInfo(CHILD_EGRESS_CAM, CHILD_CAM, overrides),
    ]);

    await expectFailure(await POST(makeRequest(requestBody())), 409, "room_conflict");
  });

  it("rejects duplicate active egress IDs and duplicate egress tracks", async () => {
    seedOngoingRejoin("remote");
    sdk.listEgress.mockResolvedValueOnce([
      egressInfo(CHILD_EGRESS_MIC, CHILD_MIC),
      egressInfo(CHILD_EGRESS_MIC, CHILD_CAM),
    ]);
    await expectFailure(await POST(makeRequest(requestBody())), 409, "room_conflict");

    sdk.listEgress.mockResolvedValueOnce([
      egressInfo(CHILD_EGRESS_MIC, CHILD_MIC),
      egressInfo(CHILD_EGRESS_CAM, CHILD_MIC),
    ]);
    await expectFailure(await POST(makeRequest(requestBody())), 409, "room_conflict");
  });

  it("rejects more active egress than the persisted bound", async () => {
    seedOngoingRejoin("remote");
    sdk.listEgress.mockResolvedValueOnce([
      egressInfo(CHILD_EGRESS_MIC, CHILD_MIC),
      egressInfo(CHILD_EGRESS_CAM, CHILD_CAM),
      egressInfo("EG_three", "TR_three"),
      egressInfo("EG_four", "TR_four"),
      egressInfo("EG_five", "TR_five"),
    ]);

    await expectFailure(await POST(makeRequest(requestBody())), 409, "room_conflict");
  });
});

describe("chapter rejoin uncertain or malformed evidence", () => {
  it("accepts a persisted egress whose track ended after the signed loss", async () => {
    seedOngoingRejoin("remote");
    sdk.listEgress.mockResolvedValueOnce([egressInfo(CHILD_EGRESS_MIC, CHILD_MIC)]);

    await expectSuccess(await POST(makeRequest(requestBody())));
    expect(sdk.deleteRoomCalls).toEqual([]);
    expect(sdk.stopEgressCalls).toEqual([]);
  });

  it.each([
    ["a terminal status", { status: 3 }],
    ["a malformed status", { status: "active" }],
    ["an egress for another room", { roomName: `st-chapter-test-${"a".repeat(40)}` }],
    [
      "a track request for another room",
      {
        request: {
          case: "track",
          value: { roomName: `st-chapter-test-${"a".repeat(40)}`, trackId: CHILD_MIC },
        },
      },
    ],
    [
      "a malformed track request",
      { request: { case: "track", value: { roomName: ROOM_NAME, trackId: "not a track" } } },
    ],
    ["a missing request", { request: undefined }],
  ])("rejects egress evidence with %s", async (_label, overrides) => {
    seedOngoingRejoin("remote");
    sdk.listEgress.mockResolvedValueOnce([
      egressInfo(CHILD_EGRESS_MIC, CHILD_MIC),
      egressInfo(CHILD_EGRESS_CAM, CHILD_CAM, overrides),
    ]);

    await expectFailure(await POST(makeRequest(requestBody())), 503, "chapter_rejoin_unavailable");
  });

  it("rejects malformed room, participant, and egress listings", async () => {
    seedRoom();
    sdk.listRooms.mockResolvedValueOnce([
      {
        name: ROOM_NAME,
        sid: ROOM_SID,
        maxParticipants: "two",
      } as unknown as RoomSnapshotShape,
    ]);

    await expectFailure(
      await POST(makeRequest(requestBody({ peerSid: null, egressIds: [] }))),
      503,
      "chapter_rejoin_unavailable",
    );

    seedRoom();
    sdk.listParticipants.mockResolvedValueOnce([{ identity: CHILD_IDENTITY }]);
    await expectFailure(await POST(makeRequest(requestBody())), 503, "chapter_rejoin_unavailable");

    seedRoom();
    sdk.listEgress.mockResolvedValueOnce([{ egressId: "not an egress id" }]);
    await expectFailure(await POST(makeRequest(requestBody())), 503, "chapter_rejoin_unavailable");
  });

  it("normalizes provider read failures without leaking detail", async () => {
    seedOngoingRejoin("remote");
    sdk.listRooms.mockRejectedValueOnce(
      new Error(`${PRIVATE_MARKER} ${SERVICE_SECRET} ${LIVEKIT_API_SECRET}`),
    );

    const response = await POST(makeRequest(requestBody()));

    const failure = await expectFailure(response, 503, "chapter_rejoin_unavailable");
    const text = JSON.stringify(failure);
    expect(text).not.toContain(PRIVATE_MARKER);
    expect(text).not.toContain(SERVICE_SECRET);
    expect(text).not.toContain(LIVEKIT_API_SECRET);
  });

  it("bounds a stalled provider read and reports uncertainty", async () => {
    seedOngoingRejoin("remote");
    sdk.listEgress.mockImplementationOnce(() => new Promise<never>(() => undefined));
    try {
      vi.useFakeTimers();
      const pending = POST(makeRequest(requestBody()));
      await vi.advanceTimersByTimeAsync(5_001);
      const response = await pending;
      await expectFailure(response, 503, "chapter_rejoin_unavailable");
    } finally {
      vi.useRealTimers();
    }
    expect(sdk.deleteRoomCalls).toEqual([]);
    expect(sdk.stopEgressCalls).toEqual([]);
  });

  it("does not log provider detail or secrets", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    seedOngoingRejoin("remote");
    sdk.listParticipants.mockRejectedValueOnce(
      new Error(`${PRIVATE_MARKER} ${SERVICE_SECRET} ${LIVEKIT_API_SECRET}`),
    );

    await expectFailure(await POST(makeRequest(requestBody())), 503, "chapter_rejoin_unavailable");

    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });
});

describe("chapter rejoin read-only adapter surface", () => {
  it("exposes only the rejoin verification read", () => {
    const rooms: ChapterRejoinRooms = {
      listRooms: vi.fn(async () => []),
      listParticipants: vi.fn(async () => []),
    };
    const egress: ChapterRejoinEgress = { listActive: vi.fn(async () => []) };
    const adapter = adapterWith(rooms, egress);

    expect(Object.keys(adapter)).toEqual(["verifyRejoinRoom"]);
    expect(adapter.verifyRejoinRoom).toBeTypeOf("function");
  });

  it("rejects malformed provider configuration and an unbounded deadline before reading", () => {
    const rooms: ChapterRejoinRooms = {
      listRooms: vi.fn(async () => []),
      listParticipants: vi.fn(async () => []),
    };
    const egress: ChapterRejoinEgress = { listActive: vi.fn(async () => []) };
    for (const config of [
      { ...providerConfig(), serverUrl: "https://synthetic.livekit.cloud" },
      { ...providerConfig(), apiSecret: "" },
      { ...providerConfig(), environment: "production" as "test" },
    ]) {
      expect(() => createLiveKitChapterRejoinProvider(config, { rooms, egress })).toThrow(
        "chapter_room_provider_failure",
      );
    }
    for (const deadlineMs of [0, 5_001, 1.5]) {
      expect(() =>
        createLiveKitChapterRejoinProvider(providerConfig(), { rooms, egress, deadlineMs }),
      ).toThrow("chapter_room_provider_failure");
    }
    expect(rooms.listRooms).not.toHaveBeenCalled();
    expect(egress.listActive).not.toHaveBeenCalled();
  });

  it("rejects invalid binding and evidence before reading the provider", async () => {
    const rooms: ChapterRejoinRooms = {
      listRooms: vi.fn(async () => []),
      listParticipants: vi.fn(async () => []),
    };
    const egress: ChapterRejoinEgress = { listActive: vi.fn(async () => []) };
    const adapter = adapterWith(rooms, egress);

    await expectAdapterFailure(
      "invalid",
      adapter.verifyRejoinRoom(
        { ...adapterBinding(), roomSid: "not a sid" } as unknown as VerifiedChapterRoomBinding,
        adapterEvidence(),
      ),
    );
    await expectAdapterFailure(
      "invalid",
      adapter.verifyRejoinRoom(adapterBinding(), {
        ...adapterEvidence(),
        role: "supervisor" as "remote",
      }),
    );
    await expectAdapterFailure(
      "invalid",
      adapter.verifyRejoinRoom(adapterBinding(), {
        ...adapterEvidence(),
        peerSid: "not a participant sid",
      }),
    );
    await expectAdapterFailure(
      "invalid",
      adapter.verifyRejoinRoom(adapterBinding(), {
        ...adapterEvidence(),
        egressIds: [CHILD_EGRESS_MIC, CHILD_EGRESS_MIC],
      }),
    );
    expect(rooms.listRooms).not.toHaveBeenCalled();
    expect(rooms.listParticipants).not.toHaveBeenCalled();
    expect(egress.listActive).not.toHaveBeenCalled();
  });

  it("rejects an absent room without creating or deleting anything", async () => {
    const rooms: ChapterRejoinRooms = {
      listRooms: vi.fn(async () => []),
      listParticipants: vi.fn(async () => []),
    };
    const egress: ChapterRejoinEgress = { listActive: vi.fn(async () => []) };
    const adapter = adapterWith(rooms, egress);

    await expectAdapterFailure(
      "conflict",
      adapter.verifyRejoinRoom(adapterBinding(), adapterEvidence()),
    );
    expect(rooms.listRooms).toHaveBeenCalledTimes(1);
    expect(rooms.listParticipants).not.toHaveBeenCalled();
    expect(egress.listActive).not.toHaveBeenCalled();
  });

  it("bounds an injected adapter deadline deterministically", async () => {
    const rooms: ChapterRejoinRooms = {
      listRooms: vi.fn(() => new Promise<never>(() => undefined)),
      listParticipants: vi.fn(async () => []),
    };
    const egress: ChapterRejoinEgress = { listActive: vi.fn(async () => []) };
    const adapter = adapterWith(rooms, egress, 25);

    try {
      vi.useFakeTimers();
      const pending = adapter.verifyRejoinRoom(adapterBinding(), adapterEvidence());
      const rejection = expectAdapterFailure("unavailable", pending);
      await vi.advanceTimersByTimeAsync(25);
      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });

  it("ships no token, grant, mutation, redirect, or logging path", () => {
    const source = readFileSync(
      new URL("../app/api/internal/chapter-rejoin/route.ts", import.meta.url),
      "utf8",
    );
    const provider = readFileSync(
      new URL("../app/api/internal/chapter-rejoin/provider.ts", import.meta.url),
      "utf8",
    );
    for (const text of [source, provider]) {
      for (const forbidden of [
        "AccessToken",
        "addGrant",
        "createRoom(",
        "deleteRoom(",
        "startRoomCompositeEgress",
        "startTrackEgress",
        "startParticipantEgress",
        "stopEgress",
        "console.",
        "NextResponse.redirect",
      ]) {
        expect(text).not.toContain(forbidden);
      }
    }
    expect(source).toContain('from "../../livekit/chapter/provider"');
  });
});
