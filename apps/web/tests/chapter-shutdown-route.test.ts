import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type SyntheticRoom = {
  name: string;
  sid: string;
  maxParticipants: number;
  activeRecording: boolean;
  participants: string[];
};

type ConstructorCall = {
  host: string;
  apiKey: string;
  apiSecret: string;
  options: unknown;
};

/**
 * Synthetic LiveKit SDK doubles. The real shutdown adapter and the real route handler run in every
 * test; only the two provider service clients are replaced. This keeps the adapter mechanics
 * (exact-name list, participant/egress gates, guarded delete and fresh absence proof) under test.
 */
const sdk = vi.hoisted(() => {
  type Room = {
    name: string;
    sid: string;
    maxParticipants: number;
    activeRecording: boolean;
    participants: string[];
  };
  type Options = { requestTimeout?: number; failover?: boolean };

  const privateMarker = "synthetic-shutdown-detail-do-not-leak";
  const stored = new Map<string, Room>();
  const constructed: ConstructorCall[] = [];
  const egressConstructed: ConstructorCall[] = [];
  const participantChecks: string[] = [];
  const egressChecks: string[] = [];

  function snapshot(room: Room) {
    return {
      name: room.name,
      sid: room.sid,
      maxParticipants: room.maxParticipants,
      activeRecording: room.activeRecording,
      numParticipants: room.participants.length,
    };
  }

  const defaultListRooms = async (names: string[]) =>
    [...stored.values()].filter((room) => names.includes(room.name)).map(snapshot);

  const defaultDeleteRoom = async (name: string) => {
    stored.delete(name);
  };

  const defaultListParticipants = async (name: string): Promise<Array<{ identity?: string }>> => {
    participantChecks.push(name);
    return (stored.get(name)?.participants ?? []).map((identity) => ({ identity }));
  };

  const defaultListEgress = async (options: { roomName: string; active: boolean }) => {
    egressChecks.push(options.roomName);
    return [] as unknown[];
  };

  const listRooms = vi.fn(defaultListRooms);
  const deleteRoom = vi.fn(defaultDeleteRoom);
  const listParticipants = vi.fn(defaultListParticipants);
  const listEgress = vi.fn(defaultListEgress);

  class RoomServiceClient {
    constructor(host: string, apiKey: string, apiSecret: string, options?: Options) {
      constructed.push({ host, apiKey, apiSecret, options });
    }

    listRooms(names: string[]) {
      return listRooms(names);
    }

    deleteRoom(name: string) {
      return deleteRoom(name);
    }

    listParticipants(name: string) {
      return listParticipants(name);
    }
  }

  class EgressClient {
    constructor(host: string, apiKey: string, apiSecret: string, options?: Options) {
      egressConstructed.push({ host, apiKey, apiSecret, options });
    }

    listEgress(options: { roomName: string; active: boolean }) {
      return listEgress(options);
    }
  }

  function reset() {
    stored.clear();
    constructed.length = 0;
    egressConstructed.length = 0;
    participantChecks.length = 0;
    egressChecks.length = 0;
    listRooms.mockReset().mockImplementation(defaultListRooms);
    deleteRoom.mockReset().mockImplementation(defaultDeleteRoom);
    listParticipants.mockReset().mockImplementation(defaultListParticipants);
    listEgress.mockReset().mockImplementation(defaultListEgress);
  }

  return {
    privateMarker,
    stored,
    constructed,
    egressConstructed,
    participantChecks,
    egressChecks,
    listRooms,
    deleteRoom,
    listParticipants,
    listEgress,
    RoomServiceClient,
    EgressClient,
    reset,
    snapshot,
  };
});

vi.mock("livekit-server-sdk", () => ({
  RoomServiceClient: sdk.RoomServiceClient,
  EgressClient: sdk.EgressClient,
}));

import { POST } from "../app/api/internal/chapter-shutdown/route";
import {
  chapterRoomMaxParticipants,
  chapterRoomProviderDeadlineMs,
} from "../app/api/livekit/chapter/provider";

const WEB_URL = "https://storytime.synthetic";
const SERVICE_SECRET = "synthetic-chapter-room-secret-0123456789abcdef";
const LIVEKIT_URL = "wss://synthetic.livekit.cloud";
const LIVEKIT_API_KEY = "synthetic-livekit-api-key";
const LIVEKIT_API_SECRET = "synthetic-livekit-api-secret-0123456789";
const CALL_ID = "callSyntheticShutdown";
const CHAPTER_ID = "chapterSyntheticShutdown";
const AUTHORITY_REVISION = 3;
const ROOM_TOKEN = "4a".repeat(20);
const ROOM_NAME = `st-chapter-test-${ROOM_TOKEN}`;
const ROOM_SID = "RM_syntheticShutdownRoom1";
const REMOTE_IDENTITY = `chapter-remote-${"b".repeat(40)}`;
const CHILD_IDENTITY = `chapter-child-${"c".repeat(40)}`;
const SUPERVISOR_IDENTITY = "nearby-synthetic-adult-phone";
const LOBBY_SECRET = "synthetic-lobby-shutdown-secret-0123456789";
const UNKNOWN_IDENTITY = "chapter-child-unexpected-occupant";

type RequestOptions = {
  authorization?: string | null;
  contentType?: string | null;
  origin?: string;
  secFetchSite?: string;
  headers?: Record<string, string>;
  raw?: string;
  body?: BodyInit;
};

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

function shutdownBody(overrides: Record<string, unknown> = {}) {
  return { operation: "shutdown", binding: binding(overrides) };
}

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
  return new Request(`${WEB_URL}/api/internal/chapter-shutdown`, {
    method: "POST",
    headers,
    body: options.body ?? options.raw ?? JSON.stringify(body),
  });
}

function roomSnapshot(overrides: Partial<SyntheticRoom> = {}) {
  const room: SyntheticRoom = {
    name: ROOM_NAME,
    sid: ROOM_SID,
    maxParticipants: chapterRoomMaxParticipants,
    activeRecording: false,
    participants: [],
    ...overrides,
  };
  return {
    name: room.name,
    sid: room.sid,
    maxParticipants: room.maxParticipants,
    activeRecording: room.activeRecording,
    numParticipants: room.participants.length,
  };
}

function seedRoom(overrides: Partial<SyntheticRoom> = {}): SyntheticRoom {
  const room: SyntheticRoom = {
    name: ROOM_NAME,
    sid: ROOM_SID,
    maxParticipants: chapterRoomMaxParticipants,
    activeRecording: false,
    participants: [],
    ...overrides,
  };
  sdk.stored.set(room.name, room);
  return room;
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

async function expectSuccess(response: Response) {
  expect(response.status).toBe(200);
  expectSecureResponse(response);
  expect(response.headers.get("content-type")).toBe("application/json");
  const body = (await response.json()) as Record<string, unknown>;
  expect(body).toEqual({
    operation: "shutdown",
    chapterRoomName: ROOM_NAME,
    roomSid: ROOM_SID,
    roomAbsent: true,
  });
  expect(Object.keys(body).sort()).toEqual([
    "chapterRoomName",
    "operation",
    "roomAbsent",
    "roomSid",
  ]);
  return body;
}

function expectNoProviderTraffic() {
  expect(sdk.constructed).toHaveLength(0);
  expect(sdk.egressConstructed).toHaveLength(0);
  expect(sdk.listRooms).not.toHaveBeenCalled();
  expect(sdk.deleteRoom).not.toHaveBeenCalled();
  expect(sdk.listParticipants).not.toHaveBeenCalled();
  expect(sdk.listEgress).not.toHaveBeenCalled();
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

describe("chapter shutdown route sandbox and configuration", () => {
  it.each([["production"], ["preview"], ["staging"], [undefined]])(
    "fails closed when APP_ENV is %s",
    async (environment) => {
      vi.stubEnv("APP_ENV", environment as string | undefined);

      const response = await POST(makeRequest(shutdownBody()));

      await expectFailure(response, 404, "not_found");
      expectNoProviderTraffic();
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
  ])("fails closed with %s", async (_label, name, value) => {
    if (_label === "a reused lobby shutdown secret") {
      vi.stubEnv("STORYTIME_LOBBY_SHUTDOWN_SECRET", LOBBY_SECRET);
    }
    vi.stubEnv(name, value);

    const response = await POST(makeRequest(shutdownBody()));

    await expectFailure(response, 503, "chapter_shutdown_unavailable");
    expectNoProviderTraffic();
  });

  it("accepts local insecure LiveKit only in the sandbox", async () => {
    vi.stubEnv("LIVEKIT_URL", "ws://127.0.0.1:7880");
    seedRoom({ participants: [REMOTE_IDENTITY, CHILD_IDENTITY] });

    const response = await POST(makeRequest(shutdownBody()));

    await expectSuccess(response);
    expect(sdk.constructed[0]).toMatchObject({ host: "http://127.0.0.1:7880" });
    expect(sdk.egressConstructed[0]).toMatchObject({ host: "http://127.0.0.1:7880" });
  });
});

describe("chapter shutdown route request boundary", () => {
  it("rejects browser-origin requests", async () => {
    for (const options of [
      { origin: WEB_URL },
      { origin: "null" },
      { secFetchSite: "cross-site" },
    ]) {
      const response = await POST(makeRequest(shutdownBody(), options));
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
      `Bearer ${SERVICE_SECRET}x`,
      `Bearer ${"x".repeat(5000)}`,
      `bearer ${SERVICE_SECRET}`,
    ]) {
      const response = await POST(makeRequest(shutdownBody(), { authorization }));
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
      const response = await POST(makeRequest(shutdownBody(), { contentType }));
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
      makeRequest(shutdownBody(), { headers: { "content-length": "4097" } }),
    );
    await expectFailure(declared, 413, "payload_too_large");

    const streamed = await POST(makeRequest(null, { raw: "x".repeat(4097) }));
    await expectFailure(streamed, 413, "payload_too_large");

    expectNoProviderTraffic();
  });

  const invalidRequests: Array<[string, unknown]> = [
    ["a missing operation", { binding: binding() }],
    ["a prepare operation", { ...shutdownBody(), operation: "prepare" }],
    ["a verify operation", { ...shutdownBody(), operation: "verify" }],
    ["a discard operation", { ...shutdownBody(), operation: "discard" }],
    ["an unknown operation", { ...shutdownBody(), operation: "close" }],
    ["a non-string operation", { ...shutdownBody(), operation: 1 }],
    ["a padded operation", { ...shutdownBody(), operation: "shutdown " }],
    ["a missing binding", { operation: "shutdown" }],
    ["a null binding", { operation: "shutdown", binding: null }],
    ["an array binding", { operation: "shutdown", binding: [] }],
    ["an extra root field", { ...shutdownBody(), extra: true }],
    [
      "an extra binding field",
      { operation: "shutdown", binding: binding({ recordingStopped: true }) },
    ],
    ["a missing call id", { operation: "shutdown", binding: binding({ callId: undefined }) }],
    ["an unsafe call id", { operation: "shutdown", binding: binding({ callId: "bad call id" }) }],
    [
      "an oversized call id",
      { operation: "shutdown", binding: binding({ callId: "c".repeat(257) }) },
    ],
    ["a missing chapter id", { operation: "shutdown", binding: binding({ chapterId: undefined }) }],
    ["an empty chapter id", { operation: "shutdown", binding: binding({ chapterId: "" }) }],
    ["a zero revision", { operation: "shutdown", binding: binding({ authorityRevision: 0 }) }],
    ["a negative revision", { operation: "shutdown", binding: binding({ authorityRevision: -1 }) }],
    [
      "a fractional revision",
      { operation: "shutdown", binding: binding({ authorityRevision: 1.5 }) },
    ],
    ["a string revision", { operation: "shutdown", binding: binding({ authorityRevision: "3" }) }],
    [
      "an unsafe revision",
      {
        operation: "shutdown",
        binding: binding({ authorityRevision: 9_007_199_254_740_992 }),
      },
    ],
    [
      "a lobby room name",
      {
        operation: "shutdown",
        binding: binding({ chapterRoomName: `st-lobby-test-${ROOM_TOKEN}` }),
      },
    ],
    [
      "a production room name",
      {
        operation: "shutdown",
        binding: binding({ chapterRoomName: `st-chapter-production-${ROOM_TOKEN}` }),
      },
    ],
    [
      "a room from another environment",
      {
        operation: "shutdown",
        binding: binding({
          environment: "development",
          chapterRoomName: `st-chapter-development-${ROOM_TOKEN}`,
        }),
      },
    ],
    [
      "a room whose environment does not match the binding",
      {
        operation: "shutdown",
        binding: binding({ chapterRoomName: `st-chapter-development-${ROOM_TOKEN}` }),
      },
    ],
    [
      "a short room digest",
      {
        operation: "shutdown",
        binding: binding({ chapterRoomName: `st-chapter-test-${"a".repeat(39)}` }),
      },
    ],
    [
      "an uppercase room digest",
      {
        operation: "shutdown",
        binding: binding({ chapterRoomName: `st-chapter-test-${"A".repeat(40)}` }),
      },
    ],
    ["a missing room SID", { operation: "shutdown", binding: binding({ roomSid: undefined }) }],
    ["an empty room SID", { operation: "shutdown", binding: binding({ roomSid: "" }) }],
    [
      "an unsafe room SID",
      { operation: "shutdown", binding: binding({ roomSid: "not a room sid" }) },
    ],
    [
      "a lobby remote identity",
      {
        operation: "shutdown",
        binding: binding({ remoteParticipantId: "remote-synthetic-adult" }),
      },
    ],
    [
      "a non-child child identity",
      {
        operation: "shutdown",
        binding: binding({ childParticipantId: `chapter-remote-${"d".repeat(40)}` }),
      },
    ],
    [
      "a non-nearby supervisor",
      {
        operation: "shutdown",
        binding: binding({ supervisorParticipantId: "supervisor-synthetic" }),
      },
    ],
    [
      "a reused remote identity",
      { operation: "shutdown", binding: binding({ childParticipantId: REMOTE_IDENTITY }) },
    ],
    [
      "a reused supervisor identity",
      {
        operation: "shutdown",
        binding: binding({ supervisorParticipantId: REMOTE_IDENTITY }),
      },
    ],
    [
      "a production environment",
      { operation: "shutdown", binding: binding({ environment: "production" }) },
    ],
    ["a null body", null],
    ["an array body", []],
  ];

  it.each(invalidRequests)("rejects %s before any provider call", async (_label, body) => {
    const response = await POST(makeRequest(body));

    const failure = await expectFailure(response, 400, "invalid_request");
    expect(JSON.stringify(failure)).not.toContain(SERVICE_SECRET);
    expect(JSON.stringify(failure)).not.toContain(LIVEKIT_API_SECRET);
    expectNoProviderTraffic();
  });
});

describe("chapter shutdown success", () => {
  it.each([
    ["an empty room", [] as string[]],
    ["the remote adult only", [REMOTE_IDENTITY]],
    ["the child only", [CHILD_IDENTITY]],
    ["both known participants", [REMOTE_IDENTITY, CHILD_IDENTITY]],
  ])("closes %s only after fresh absence proof", async (_label, participants) => {
    seedRoom({ participants });

    const response = await POST(makeRequest(shutdownBody()));

    const body = await expectSuccess(response);
    expect(JSON.stringify(body)).not.toContain(REMOTE_IDENTITY);
    expect(JSON.stringify(body)).not.toContain(CHILD_IDENTITY);
    expect(JSON.stringify(body)).not.toContain(SUPERVISOR_IDENTITY);
    expect(sdk.deleteRoom).toHaveBeenCalledTimes(1);
    expect(sdk.deleteRoom).toHaveBeenCalledWith(ROOM_NAME);
    expect(sdk.stored.has(ROOM_NAME)).toBe(false);
    // Initial read, pre-effect recheck, and post-delete absence proof.
    expect(sdk.listRooms).toHaveBeenCalledTimes(3);
    // Every gate is re-read before the irreversible effect.
    expect(sdk.participantChecks).toEqual([ROOM_NAME, ROOM_NAME]);
    expect(sdk.egressChecks).toEqual([ROOM_NAME, ROOM_NAME]);
  });

  it("constructs the real bounded SDK clients and deletes only the exact bound room", async () => {
    const bound = seedRoom({ participants: [REMOTE_IDENTITY] });
    const unrelated = seedRoom({
      name: `st-chapter-test-${"d".repeat(40)}`,
      sid: "RM_syntheticUnrelated",
      participants: [REMOTE_IDENTITY, CHILD_IDENTITY],
    });

    const response = await POST(makeRequest(shutdownBody()));

    await expectSuccess(response);
    expect(sdk.constructed).toEqual([
      {
        host: "https://synthetic.livekit.cloud",
        apiKey: LIVEKIT_API_KEY,
        apiSecret: LIVEKIT_API_SECRET,
        options: { requestTimeout: chapterRoomProviderDeadlineMs / 1000, failover: false },
      },
    ]);
    expect(sdk.egressConstructed).toEqual([
      {
        host: "https://synthetic.livekit.cloud",
        apiKey: LIVEKIT_API_KEY,
        apiSecret: LIVEKIT_API_SECRET,
        options: { requestTimeout: chapterRoomProviderDeadlineMs / 1000, failover: false },
      },
    ]);
    expect(sdk.deleteRoom).toHaveBeenCalledTimes(1);
    expect(sdk.stored.has(bound.name)).toBe(false);
    expect(sdk.stored.get(unrelated.name)).toEqual(unrelated);
  });

  it("treats a provider-confirmed absence as an idempotent success without deleting", async () => {
    const response = await POST(makeRequest(shutdownBody()));

    await expectSuccess(response);
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
    expect(sdk.listRooms).toHaveBeenCalledTimes(1);
    expect(sdk.listParticipants).not.toHaveBeenCalled();
    expect(sdk.listEgress).not.toHaveBeenCalled();
  });

  it("treats duplicate delivery as idempotent", async () => {
    seedRoom();

    const first = await POST(makeRequest(shutdownBody()));
    const second = await POST(makeRequest(shutdownBody()));

    await expectSuccess(first);
    await expectSuccess(second);
    expect(sdk.deleteRoom).toHaveBeenCalledTimes(1);
    expect(sdk.listRooms).toHaveBeenCalledTimes(4);
  });

  it("confirms absence itself when another actor removes the room before the recheck", async () => {
    seedRoom();
    sdk.listRooms
      .mockResolvedValueOnce([roomSnapshot()])
      .mockResolvedValueOnce([] as ReturnType<typeof roomSnapshot>[]);

    const response = await POST(makeRequest(shutdownBody()));

    await expectSuccess(response);
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
    expect(sdk.listRooms).toHaveBeenCalledTimes(2);
  });
});

describe("chapter shutdown conflict safety", () => {
  it.each([
    ["a changed provider SID", { sid: "RM_replacement" }],
    ["an over-capacity room", { maxParticipants: 3 }],
    ["an automatically recorded room", { activeRecording: true }],
  ])("refuses %s without deleting", async (_label, overrides) => {
    seedRoom(overrides);

    const response = await POST(makeRequest(shutdownBody()));

    await expectFailure(response, 409, "room_conflict");
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
  });

  it.each([
    ["the departed supervisor", [SUPERVISOR_IDENTITY]],
    ["an unknown occupant", [UNKNOWN_IDENTITY]],
    ["three occupants", [REMOTE_IDENTITY, CHILD_IDENTITY, UNKNOWN_IDENTITY]],
    ["a duplicate participant", [REMOTE_IDENTITY, REMOTE_IDENTITY]],
  ])("refuses %s without deleting", async (_label, participants) => {
    seedRoom({ participants });

    const response = await POST(makeRequest(shutdownBody()));

    const failure = await expectFailure(response, 409, "room_conflict");
    const text = JSON.stringify(failure);
    expect(text).not.toContain(REMOTE_IDENTITY);
    expect(text).not.toContain(CHILD_IDENTITY);
    expect(text).not.toContain(SUPERVISOR_IDENTITY);
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
  });

  it("refuses a participant count that disagrees with the room snapshot", async () => {
    seedRoom({ participants: [REMOTE_IDENTITY] });
    const inconsistent = roomSnapshot({ participants: [REMOTE_IDENTITY] });
    inconsistent.numParticipants = 0;
    sdk.listRooms.mockResolvedValueOnce([inconsistent]);

    const response = await POST(makeRequest(shutdownBody()));

    await expectFailure(response, 409, "room_conflict");
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
  });

  it("refuses duplicate provider rooms for the exact name", async () => {
    seedRoom();
    sdk.listRooms.mockResolvedValueOnce([
      roomSnapshot(),
      roomSnapshot({ sid: "RM_duplicateIncarnation" }),
    ]);

    const response = await POST(makeRequest(shutdownBody()));

    await expectFailure(response, 409, "room_conflict");
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
  });

  it("refuses any active egress without mutating it", async () => {
    seedRoom({ participants: [REMOTE_IDENTITY] });
    sdk.listEgress.mockResolvedValueOnce([{ egressId: "EG_synthetic" }]);

    const response = await POST(makeRequest(shutdownBody()));

    await expectFailure(response, 409, "room_conflict");
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
    expect(sdk.listEgress).toHaveBeenCalledTimes(1);
    expect(sdk.listEgress).toHaveBeenCalledWith({ roomName: ROOM_NAME, active: true });
  });

  it("rechecks a conflict that appears only on the pre-effect recheck", async () => {
    seedRoom({ participants: [REMOTE_IDENTITY] });
    sdk.listParticipants
      .mockResolvedValueOnce([{ identity: REMOTE_IDENTITY }])
      .mockResolvedValueOnce([{ identity: UNKNOWN_IDENTITY }]);

    const response = await POST(makeRequest(shutdownBody()));

    await expectFailure(response, 409, "room_conflict");
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
    expect(sdk.listParticipants).toHaveBeenCalledTimes(2);
  });

  it("rejects a changed SID that appears only on the pre-effect recheck", async () => {
    seedRoom();
    sdk.listRooms
      .mockResolvedValueOnce([roomSnapshot()])
      .mockResolvedValueOnce([roomSnapshot({ sid: "RM_replacement" })]);

    const response = await POST(makeRequest(shutdownBody()));

    await expectFailure(response, 409, "room_conflict");
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
  });

  it("rejects egress that starts between the first inspect and the recheck", async () => {
    seedRoom();
    sdk.listEgress
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ egressId: "EG_synthetic_late" }]);

    const response = await POST(makeRequest(shutdownBody()));

    await expectFailure(response, 409, "room_conflict");
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
  });
});

describe("chapter shutdown transient and ambiguous evidence", () => {
  it.each([
    [
      "an unavailable room list",
      () => sdk.listRooms.mockRejectedValueOnce(new Error(sdk.privateMarker)),
    ],
    ["a malformed room list", () => sdk.listRooms.mockResolvedValueOnce(null as never)],
    ["a null room entry", () => sdk.listRooms.mockResolvedValueOnce([null] as never)],
    [
      "a nameless room entry",
      () => sdk.listRooms.mockResolvedValueOnce([{ sid: ROOM_SID }] as never),
    ],
    [
      "a malformed room policy value",
      () =>
        sdk.listRooms.mockResolvedValueOnce([{ ...roomSnapshot(), maxParticipants: "2" as never }]),
    ],
    [
      "a malformed room occupancy value",
      () => sdk.listRooms.mockResolvedValueOnce([{ ...roomSnapshot(), numParticipants: -1 }]),
    ],
    [
      "an unavailable participant read",
      () => sdk.listParticipants.mockRejectedValueOnce(new Error(sdk.privateMarker)),
    ],
    [
      "a malformed participant read",
      () => sdk.listParticipants.mockResolvedValueOnce(null as never),
    ],
    [
      "a malformed participant identity",
      () => sdk.listParticipants.mockResolvedValueOnce([{ identity: 42 } as never]),
    ],
    [
      "an unavailable egress read",
      () => sdk.listEgress.mockRejectedValueOnce(new Error(sdk.privateMarker)),
    ],
    ["a malformed egress read", () => sdk.listEgress.mockResolvedValueOnce(null as never)],
  ])("returns an uncertain 503 for %s without deleting", async (_label, arrange) => {
    seedRoom();
    arrange();

    const response = await POST(makeRequest(shutdownBody()));

    const failure = await expectFailure(response, 503, "chapter_shutdown_unavailable");
    const text = JSON.stringify(failure);
    expect(text).not.toContain(sdk.privateMarker);
    expect(text).not.toContain(SERVICE_SECRET);
    expect(text).not.toContain(LIVEKIT_API_SECRET);
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
  });

  it("normalizes a provider read timeout without sleeping", async () => {
    seedRoom();
    sdk.listRooms.mockImplementationOnce(() => new Promise<never>(() => undefined));
    vi.useFakeTimers();
    try {
      const pending = POST(makeRequest(shutdownBody()));
      await vi.advanceTimersByTimeAsync(chapterRoomProviderDeadlineMs + 1);
      const response = await pending;
      await expectFailure(response, 503, "chapter_shutdown_unavailable");
    } finally {
      vi.useRealTimers();
    }
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
  });

  it("normalizes a delete timeout without claiming absence", async () => {
    seedRoom();
    sdk.deleteRoom.mockImplementationOnce(() => new Promise<void>(() => undefined));
    vi.useFakeTimers();
    try {
      const pending = POST(makeRequest(shutdownBody()));
      await vi.advanceTimersByTimeAsync(chapterRoomProviderDeadlineMs + 1);
      const response = await pending;
      await expectFailure(response, 503, "chapter_shutdown_unavailable");
    } finally {
      vi.useRealTimers();
    }
    expect(sdk.deleteRoom).toHaveBeenCalledTimes(1);
    expect(sdk.stored.has(ROOM_NAME)).toBe(true);
  });

  it("does not claim success when the delete fails and the room remains", async () => {
    seedRoom();
    sdk.deleteRoom.mockRejectedValueOnce(
      new Error(`${sdk.privateMarker} ${SERVICE_SECRET} ${LIVEKIT_API_SECRET}`),
    );

    const response = await POST(makeRequest(shutdownBody()));

    const failure = await expectFailure(response, 503, "chapter_shutdown_unavailable");
    expect(JSON.stringify(failure)).not.toContain(sdk.privateMarker);
    expect(JSON.stringify(failure)).not.toContain(SERVICE_SECRET);
    expect(sdk.deleteRoom).toHaveBeenCalledTimes(1);
  });

  it("proves absence after an ambiguously failed delete before reporting success", async () => {
    seedRoom();
    sdk.deleteRoom.mockImplementationOnce(async (name: string) => {
      sdk.stored.delete(name);
      throw new Error(`${sdk.privateMarker} ${SERVICE_SECRET}`);
    });

    const response = await POST(makeRequest(shutdownBody()));

    await expectSuccess(response);
    expect(sdk.deleteRoom).toHaveBeenCalledTimes(1);
    expect(sdk.stored.has(ROOM_NAME)).toBe(false);
  });

  it("does not claim absence when the post-delete read fails", async () => {
    seedRoom();
    sdk.listRooms
      .mockResolvedValueOnce([roomSnapshot()])
      .mockResolvedValueOnce([roomSnapshot()])
      .mockRejectedValueOnce(new Error(`${sdk.privateMarker} ${LIVEKIT_API_SECRET}`));

    const response = await POST(makeRequest(shutdownBody()));

    const failure = await expectFailure(response, 503, "chapter_shutdown_unavailable");
    expect(JSON.stringify(failure)).not.toContain(sdk.privateMarker);
    expect(sdk.deleteRoom).toHaveBeenCalledTimes(1);
  });

  it("does not claim absence when the delete is unconfirmed by a fresh read", async () => {
    seedRoom();
    sdk.deleteRoom.mockResolvedValueOnce(undefined);

    const response = await POST(makeRequest(shutdownBody()));

    await expectFailure(response, 503, "chapter_shutdown_unavailable");
    expect(sdk.deleteRoom).toHaveBeenCalledTimes(1);
    expect(sdk.stored.has(ROOM_NAME)).toBe(true);
  });

  it("does not claim absence when a failed delete cannot be reconciled", async () => {
    seedRoom();
    sdk.deleteRoom.mockRejectedValueOnce(new Error(sdk.privateMarker));
    sdk.listRooms
      .mockResolvedValueOnce([roomSnapshot()])
      .mockResolvedValueOnce([roomSnapshot()])
      .mockRejectedValueOnce(new Error(sdk.privateMarker));

    const response = await POST(makeRequest(shutdownBody()));

    await expectFailure(response, 503, "chapter_shutdown_unavailable");
    expect(sdk.deleteRoom).toHaveBeenCalledTimes(1);
  });

  it("refuses a room whose name was reused after deletion", async () => {
    seedRoom();
    sdk.deleteRoom.mockImplementationOnce(async (name: string) => {
      sdk.stored.delete(name);
      sdk.stored.set(name, {
        name,
        sid: "RM_replacementIncarnation",
        maxParticipants: chapterRoomMaxParticipants,
        activeRecording: false,
        participants: [],
      });
    });

    const response = await POST(makeRequest(shutdownBody()));

    await expectFailure(response, 409, "room_conflict");
    expect(sdk.deleteRoom).toHaveBeenCalledTimes(1);
    expect(sdk.stored.get(ROOM_NAME)?.sid).toBe("RM_replacementIncarnation");
  });

  it("never deletes a replacement SID discovered after deletion", async () => {
    seedRoom();
    sdk.listRooms
      .mockResolvedValueOnce([roomSnapshot()])
      .mockResolvedValueOnce([roomSnapshot()])
      .mockResolvedValueOnce([roomSnapshot({ sid: "RM_replacementIncarnation" })]);

    const response = await POST(makeRequest(shutdownBody()));

    await expectFailure(response, 409, "room_conflict");
    expect(sdk.deleteRoom).toHaveBeenCalledTimes(1);
  });
});

describe("chapter shutdown response safety", () => {
  it("does not log secrets or provider detail", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    sdk.listRooms.mockRejectedValueOnce(
      new Error(`${sdk.privateMarker} ${SERVICE_SECRET} ${LIVEKIT_API_SECRET}`),
    );

    const response = await POST(makeRequest(shutdownBody()));

    await expectFailure(response, 503, "chapter_shutdown_unavailable");
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it("uses the real shutdown adapter and exposes no token, grant, egress, or redirect path", () => {
    const route = readFileSync(
      new URL("../app/api/internal/chapter-shutdown/route.ts", import.meta.url),
      "utf8",
    );
    expect(route).toContain('from "./provider"');
    for (const forbidden of [
      "AccessToken",
      "addGrant",
      "RoomServiceClient",
      "EgressClient",
      "startRoomCompositeEgress",
      "startTrackEgress",
      "startParticipantEgress",
      "stopEgress",
      "updateRoomMetadata",
      "updateParticipant",
      "removeParticipant",
      "mutePublishedTrack",
      "console.",
      "NextResponse.redirect",
      "Location",
      "recordingStopped",
    ]) {
      expect(route).not.toContain(forbidden);
    }
  });

  it("keeps the SDK adapter server-only, read-only on egress, and documents its race limit", () => {
    const adapter = readFileSync(
      new URL("../app/api/internal/chapter-shutdown/provider.ts", import.meta.url),
      "utf8",
    );
    expect(adapter).toContain('from "livekit-server-sdk"');
    expect(adapter).toContain("SDK race limitation");
    for (const forbidden of [
      "AccessToken",
      "addGrant",
      "createRoom",
      "startRoomCompositeEgress",
      "startTrackEgress",
      "startParticipantEgress",
      "stopEgress",
      "updateRoomMetadata",
      "updateParticipant",
      "removeParticipant",
      "mutePublishedTrack",
      "console.",
      "NextResponse.redirect",
      "recordingStopped",
    ]) {
      expect(adapter).not.toContain(forbidden);
    }
  });
});
