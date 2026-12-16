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
 * Synthetic LiveKit SDK doubles. The real chapter-room adapter and the real route handler run in
 * every test; only the two provider service clients are replaced. This keeps adapter mechanics
 * (create/list/participants/egress/delete and exact SID confirmation) under test.
 */
const sdk = vi.hoisted(() => {
  type Room = {
    name: string;
    sid: string;
    maxParticipants: number;
    activeRecording: boolean;
    participants: string[];
  };
  type CreateOptions = {
    name: string;
    emptyTimeout: number;
    departureTimeout: number;
    maxParticipants: number;
  };
  type Options = { requestTimeout?: number; failover?: boolean };

  const privateMarker = "synthetic-provider-detail-do-not-leak";
  const stored = new Map<string, Room>();
  const constructed: ConstructorCall[] = [];
  const egressConstructed: ConstructorCall[] = [];
  const createOptions: CreateOptions[] = [];
  const participantChecks: string[] = [];
  const egressChecks: string[] = [];
  const state = { failCreateAfterInsert: false, nextSid: 1 };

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

  const defaultCreateRoom = async (options: CreateOptions) => {
    createOptions.push({ ...options });
    const existing = stored.get(options.name);
    if (existing) return snapshot(existing);
    const room: Room = {
      name: options.name,
      sid: `RM_route_${state.nextSid++}`,
      maxParticipants: options.maxParticipants,
      activeRecording: false,
      participants: [],
    };
    stored.set(room.name, room);
    // Simulate a provider that committed the room before the transport failed.
    if (state.failCreateAfterInsert) throw new Error(privateMarker);
    return snapshot(room);
  };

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
  const createRoom = vi.fn(defaultCreateRoom);
  const deleteRoom = vi.fn(defaultDeleteRoom);
  const listParticipants = vi.fn(defaultListParticipants);
  const listEgress = vi.fn(defaultListEgress);

  class RoomServiceClient {
    constructor(host: string, apiKey: string, apiSecret: string, options?: Options) {
      constructed.push({ host, apiKey, apiSecret, options });
    }

    createRoom(options: CreateOptions) {
      return createRoom(options);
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
    createOptions.length = 0;
    participantChecks.length = 0;
    egressChecks.length = 0;
    state.failCreateAfterInsert = false;
    state.nextSid = 1;
    listRooms.mockReset().mockImplementation(defaultListRooms);
    createRoom.mockReset().mockImplementation(defaultCreateRoom);
    deleteRoom.mockReset().mockImplementation(defaultDeleteRoom);
    listParticipants.mockReset().mockImplementation(defaultListParticipants);
    listEgress.mockReset().mockImplementation(defaultListEgress);
  }

  return {
    privateMarker,
    stored,
    constructed,
    egressConstructed,
    createOptions,
    participantChecks,
    egressChecks,
    state,
    listRooms,
    createRoom,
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

import { POST } from "../app/api/internal/chapter-room/route";
import {
  chapterRoomDepartureTimeoutSeconds,
  chapterRoomEmptyTimeoutSeconds,
  chapterRoomMaxParticipants,
} from "../app/api/livekit/chapter/provider";

const WEB_URL = "https://storytime.synthetic";
const CONVEX_SITE_URL = "https://synthetic.convex.site";
const SERVICE_SECRET = "synthetic-chapter-room-secret-0123456789abcdef";
const LIVEKIT_URL = "wss://synthetic.livekit.cloud";
const LIVEKIT_API_KEY = "synthetic-livekit-api-key";
const LIVEKIT_API_SECRET = "synthetic-livekit-api-secret-0123456789";
const CALL_ID = "callSyntheticChapter";
const CHAPTER_ID = "chapterSyntheticChapter";
const AUTHORITY_REVISION = 2;
const ROOM_TOKEN = "4a".repeat(20);
const ROOM_NAME = `st-chapter-test-${ROOM_TOKEN}`;
const ROOM_SID = "RM_syntheticChapterRoom1";
const REMOTE_IDENTITY = `chapter-remote-${"b".repeat(40)}`;
const CHILD_IDENTITY = `chapter-child-${"c".repeat(40)}`;
const SUPERVISOR_IDENTITY = "nearby-synthetic-adult-phone";
const LOBBY_SECRET = "synthetic-lobby-shutdown-secret-0123456789";
const CREATED_SID = "RM_route_1";
const INTENT_ID = "intentSyntheticChapter";
const ROOM_GENERATION = "generationSyntheticChapter";
const ATTEMPT = 7;

type RequestOptions = {
  authorization?: string | null;
  contentType?: string | null;
  origin?: string;
  secFetchSite?: string;
  headers?: Record<string, string>;
  raw?: string;
  body?: BodyInit;
  signal?: AbortSignal;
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
    ...overrides,
  };
}

function admissionRequest(overrides: Record<string, unknown> = {}) {
  return {
    intentId: INTENT_ID,
    attempt: ATTEMPT,
    roomGeneration: ROOM_GENERATION,
    binding: binding(overrides),
  };
}

function requestBody(operation: string, overrides: Record<string, unknown> = {}) {
  if (operation === "prepare") return { operation, ...admissionRequest(overrides) };
  const payload = binding(overrides);
  if (!("roomSid" in overrides)) {
    payload.roomSid = ROOM_SID;
  }
  return { operation, binding: payload };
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
  return new Request(`${WEB_URL}/api/internal/chapter-room`, {
    method: "POST",
    headers,
    body: options.body ?? options.raw ?? JSON.stringify(body),
    signal: options.signal,
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const admitUrl = `${CONVEX_SITE_URL}/internal/chapter-room/admit`;
const settleUrl = `${CONVEX_SITE_URL}/internal/chapter-room/settle`;
const transport = vi.fn<typeof fetch>();

function expectCallback(index: number, url: string, body: unknown) {
  const [destination, options] = transport.mock.calls[index] ?? [];
  expect(String(destination)).toBe(url);
  expect(options).toMatchObject({
    method: "POST",
    cache: "no-store",
    redirect: "error",
    headers: {
      authorization: `Bearer ${SERVICE_SECRET}`,
      "content-type": "application/json",
    },
  });
  expect(JSON.parse(String(options?.body))).toEqual(body);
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
  return body;
}

async function expectSuccess(response: Response, operation: string, roomSid = ROOM_SID) {
  expect(response.status).toBe(200);
  expectSecureResponse(response);
  expect(response.headers.get("content-type")).toBe("application/json");
  const body = (await response.json()) as Record<string, unknown>;
  expect(body).toEqual({ operation, chapterRoomName: ROOM_NAME, roomSid });
  expect(Object.keys(body).sort()).toEqual(["chapterRoomName", "operation", "roomSid"]);
  return body;
}

beforeEach(() => {
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("STORYTIME_CHAPTER_ROOM_SECRET", SERVICE_SECRET);
  vi.stubEnv("LIVEKIT_URL", LIVEKIT_URL);
  vi.stubEnv("LIVEKIT_API_KEY", LIVEKIT_API_KEY);
  vi.stubEnv("LIVEKIT_API_SECRET", LIVEKIT_API_SECRET);
  vi.stubEnv("CONVEX_SITE_URL", CONVEX_SITE_URL);
  transport.mockReset().mockImplementation(async (destination) => {
    switch (String(destination)) {
      case admitUrl:
        return Response.json({ admitted: true });
      case settleUrl:
        return Response.json({ settled: true });
      default:
        throw new Error("unexpected synthetic request");
    }
  });
  vi.stubGlobal("fetch", transport);
  sdk.reset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("chapter room route sandbox and configuration", () => {
  it.each([["production"], ["preview"], ["staging"], [undefined]])(
    "fails closed when APP_ENV is %s",
    async (environment) => {
      vi.stubEnv("APP_ENV", environment as string | undefined);

      const response = await POST(makeRequest(requestBody("prepare")));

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
  ])("fails closed with %s", async (_label, name, value) => {
    if (_label === "a reused lobby shutdown secret") {
      vi.stubEnv("STORYTIME_LOBBY_SHUTDOWN_SECRET", LOBBY_SECRET);
    }
    vi.stubEnv(name, value);

    const response = await POST(makeRequest(requestBody("prepare")));

    await expectFailure(response, 503, "chapter_room_unavailable");
    expect(sdk.constructed).toHaveLength(0);
    expect(sdk.egressConstructed).toHaveLength(0);
    expect(sdk.listRooms).not.toHaveBeenCalled();
  });

  it("accepts local insecure LiveKit only in the sandbox", async () => {
    vi.stubEnv("LIVEKIT_URL", "ws://127.0.0.1:7880");
    seedRoom();

    const response = await POST(makeRequest(requestBody("verify")));

    await expectSuccess(response, "verify");
    expect(sdk.constructed[0]).toMatchObject({ host: "http://127.0.0.1:7880" });
  });
});

describe("chapter room route request boundary", () => {
  it("rejects browser-origin requests", async () => {
    for (const options of [
      { origin: WEB_URL },
      { origin: "null" },
      { secFetchSite: "cross-site" },
    ]) {
      const response = await POST(makeRequest(requestBody("prepare"), options));
      await expectFailure(response, 403, "origin_rejected");
    }
    expect(sdk.listRooms).not.toHaveBeenCalled();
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
      const response = await POST(makeRequest(requestBody("prepare"), { authorization }));
      await expectFailure(response, 401, "unauthorized");
    }
    expect(sdk.constructed).toHaveLength(0);
    expect(sdk.listRooms).not.toHaveBeenCalled();
  });

  it("requires a JSON content type", async () => {
    for (const contentType of [
      null,
      "text/plain",
      "application/x-www-form-urlencoded",
      "application/json; charset=utf-16",
    ]) {
      const response = await POST(makeRequest(requestBody("prepare"), { contentType }));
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
      makeRequest(requestBody("prepare"), { headers: { "content-length": "4097" } }),
    );
    await expectFailure(declared, 413, "payload_too_large");

    const streamed = await POST(makeRequest(null, { raw: "x".repeat(4097) }));
    await expectFailure(streamed, 413, "payload_too_large");

    expect(sdk.listRooms).not.toHaveBeenCalled();
  });

  const invalidRequests: Array<[string, unknown]> = [
    ["a missing operation", { binding: binding() }],
    ["an unknown operation", { ...requestBody("prepare"), operation: "status" }],
    ["a non-string operation", { ...requestBody("prepare"), operation: 1 }],
    ["a missing binding", { operation: "prepare" }],
    ["a null binding", { operation: "prepare", binding: null }],
    ["an array binding", { operation: "prepare", binding: [] }],
    ["an extra root field", { ...requestBody("prepare"), extra: true }],
    ["an extra binding field", { operation: "prepare", binding: binding({ extra: true }) }],
    ["a missing call id", { operation: "prepare", binding: binding({ callId: undefined }) }],
    ["an unsafe call id", { operation: "prepare", binding: binding({ callId: "bad call id" }) }],
    [
      "an oversized call id",
      { operation: "prepare", binding: binding({ callId: "c".repeat(257) }) },
    ],
    ["a missing chapter id", { operation: "prepare", binding: binding({ chapterId: undefined }) }],
    ["an empty chapter id", { operation: "prepare", binding: binding({ chapterId: "" }) }],
    ["a zero revision", { operation: "prepare", binding: binding({ authorityRevision: 0 }) }],
    ["a negative revision", { operation: "prepare", binding: binding({ authorityRevision: -1 }) }],
    [
      "a fractional revision",
      { operation: "prepare", binding: binding({ authorityRevision: 1.5 }) },
    ],
    ["a string revision", { operation: "prepare", binding: binding({ authorityRevision: "2" }) }],
    [
      "an unsafe revision",
      { operation: "prepare", binding: binding({ authorityRevision: 9_007_199_254_740_992 }) },
    ],
    [
      "a lobby room name",
      {
        operation: "prepare",
        binding: binding({ chapterRoomName: `st-lobby-test-${ROOM_TOKEN}` }),
      },
    ],
    [
      "a production room name",
      {
        operation: "prepare",
        binding: binding({ chapterRoomName: `st-chapter-production-${ROOM_TOKEN}` }),
      },
    ],
    [
      "a room from another environment",
      {
        operation: "prepare",
        binding: binding({
          environment: "development",
          chapterRoomName: `st-chapter-development-${ROOM_TOKEN}`,
        }),
      },
    ],
    [
      "a room whose environment does not match the binding",
      {
        operation: "prepare",
        binding: binding({ chapterRoomName: `st-chapter-development-${ROOM_TOKEN}` }),
      },
    ],
    [
      "a short room digest",
      {
        operation: "prepare",
        binding: binding({ chapterRoomName: `st-chapter-test-${"a".repeat(39)}` }),
      },
    ],
    [
      "an uppercase room digest",
      {
        operation: "prepare",
        binding: binding({ chapterRoomName: `st-chapter-test-${"A".repeat(40)}` }),
      },
    ],
    [
      "a lobby remote identity",
      { operation: "prepare", binding: binding({ remoteParticipantId: "remote-synthetic-adult" }) },
    ],
    [
      "a non-child child identity",
      {
        operation: "prepare",
        binding: binding({ childParticipantId: `chapter-remote-${"d".repeat(40)}` }),
      },
    ],
    [
      "a non-nearby supervisor",
      {
        operation: "prepare",
        binding: binding({ supervisorParticipantId: "supervisor-synthetic" }),
      },
    ],
    [
      "a reused remote identity",
      { operation: "prepare", binding: binding({ childParticipantId: REMOTE_IDENTITY }) },
    ],
    [
      "a reused supervisor identity",
      { operation: "prepare", binding: binding({ supervisorParticipantId: REMOTE_IDENTITY }) },
    ],
    [
      "prepare with a persisted SID",
      { operation: "prepare", binding: binding({ roomSid: ROOM_SID }) },
    ],
    ["verify without a persisted SID", { operation: "verify", binding: binding() }],
    ["discard without a persisted SID", { operation: "discard", binding: binding() }],
    [
      "verify with an unsafe SID",
      { operation: "verify", binding: binding({ roomSid: "not a room sid" }) },
    ],
    [
      "a production environment",
      { operation: "prepare", binding: binding({ environment: "production" }) },
    ],
    ["a null body", null],
    ["an array body", []],
  ];

  it.each(invalidRequests)("rejects %s before any provider call", async (_label, body) => {
    const request = body as { operation?: unknown } | null;
    const wire =
      request?.operation === "prepare"
        ? { intentId: INTENT_ID, attempt: ATTEMPT, roomGeneration: ROOM_GENERATION, ...request }
        : body;
    const response = await POST(makeRequest(wire));

    const failure = await expectFailure(response, 400, "invalid_request");
    expect(JSON.stringify(failure)).not.toContain(SERVICE_SECRET);
    expect(sdk.constructed).toHaveLength(0);
    expect(sdk.egressConstructed).toHaveLength(0);
    expect(sdk.listRooms).not.toHaveBeenCalled();
    expect(sdk.createRoom).not.toHaveBeenCalled();
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([
    ["missing intent", { intentId: undefined }],
    ["unsafe intent", { intentId: "a/b" }],
    ["missing attempt", { attempt: undefined }],
    ["zero attempt", { attempt: 0 }],
    ["fractional attempt", { attempt: 1.5 }],
    ["unsafe attempt", { attempt: Number.MAX_SAFE_INTEGER + 1 }],
    ["missing generation", { roomGeneration: undefined }],
    ["unsafe generation", { roomGeneration: "a b" }],
  ])("rejects %s before admission", async (_label, fields) => {
    await expectFailure(
      await POST(makeRequest({ ...requestBody("prepare"), ...fields })),
      400,
      "invalid_request",
    );
    expect(transport).not.toHaveBeenCalled();
    expect(sdk.constructed).toHaveLength(0);
  });
});

describe("chapter room prepare", () => {
  it("creates one capped unrecorded room and returns only the confirmed binding", async () => {
    const response = await POST(makeRequest(requestBody("prepare")));

    const body = await expectSuccess(response, "prepare", CREATED_SID);
    expect(JSON.stringify(body)).not.toContain(REMOTE_IDENTITY);
    expect(JSON.stringify(body)).not.toContain(CHILD_IDENTITY);
    expect(JSON.stringify(body)).not.toContain(SUPERVISOR_IDENTITY);
    expect(sdk.createOptions).toEqual([
      {
        name: ROOM_NAME,
        emptyTimeout: chapterRoomEmptyTimeoutSeconds,
        departureTimeout: chapterRoomDepartureTimeoutSeconds,
        maxParticipants: chapterRoomMaxParticipants,
      },
    ]);
    expect(Object.keys(sdk.createOptions[0] ?? {})).toEqual([
      "name",
      "emptyTimeout",
      "departureTimeout",
      "maxParticipants",
    ]);
    expect(sdk.constructed).toEqual([
      {
        host: "https://synthetic.livekit.cloud",
        apiKey: LIVEKIT_API_KEY,
        apiSecret: LIVEKIT_API_SECRET,
        options: { requestTimeout: 5, failover: false },
      },
    ]);
    expect(sdk.egressConstructed).toEqual([
      {
        host: "https://synthetic.livekit.cloud",
        apiKey: LIVEKIT_API_KEY,
        apiSecret: LIVEKIT_API_SECRET,
        options: { requestTimeout: 5, failover: false },
      },
    ]);
    expect(sdk.listRooms).toHaveBeenNthCalledWith(1, [ROOM_NAME]);
    expect(sdk.listRooms).toHaveBeenNthCalledWith(2, [ROOM_NAME]);
    expect(sdk.participantChecks).toEqual([ROOM_NAME]);
    expect(sdk.egressChecks).toEqual([ROOM_NAME]);
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledTimes(2);
    expectCallback(0, admitUrl, admissionRequest());
    expectCallback(1, settleUrl, { ...admissionRequest(), roomSid: CREATED_SID });
  });

  it("rejects an existing room without adopting or deleting it by name", async () => {
    seedRoom();

    await expectFailure(await POST(makeRequest(requestBody("prepare"))), 409, "room_conflict");

    expect(sdk.createRoom).not.toHaveBeenCalled();
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
    expect(sdk.listRooms).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("blocks the provider when the fence wins before admission", async () => {
    const entered = deferred<void>();
    const decide = deferred<void>();
    let fenced = false;
    transport.mockImplementationOnce(async () => {
      entered.resolve();
      await decide.promise;
      return Response.json({ admitted: !fenced });
    });

    const pending = POST(makeRequest(requestBody("prepare")));
    expect(await Promise.race([entered.promise, pending])).toBeUndefined();
    expect(sdk.constructed).toHaveLength(0);
    fenced = true;
    decide.resolve();

    await expectFailure(await pending, 409, "room_conflict");
    expect(sdk.constructed).toHaveLength(0);
    expect(sdk.createRoom).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("settles a late exact result after admission wins, even if the original caller leaves", async () => {
    const providerEntered = deferred<void>();
    const releaseProvider = deferred<void>();
    const settlementEntered = deferred<void>();
    const finishSettlement = deferred<void>();
    const originalCreate = sdk.createRoom.getMockImplementation()!;
    const controller = new AbortController();
    let admitted = false;
    let fenced = false;
    transport.mockImplementation(async (url) => {
      if (String(url) === admitUrl) {
        if (fenced || admitted) return Response.json({ admitted: false });
        admitted = true;
        return Response.json({ admitted: true });
      }
      if (String(url) !== settleUrl || !fenced) throw new Error("unexpected synthetic request");
      settlementEntered.resolve();
      await finishSettlement.promise;
      return Response.json({ settled: true });
    });
    sdk.createRoom.mockImplementationOnce(async (options) => {
      providerEntered.resolve();
      await releaseProvider.promise;
      return originalCreate(options);
    });

    const pending = POST(makeRequest(requestBody("prepare"), { signal: controller.signal }));
    expect(await Promise.race([providerEntered.promise, pending])).toBeUndefined();
    await expectFailure(await POST(makeRequest(requestBody("prepare"))), 409, "room_conflict");
    fenced = true;
    controller.abort();
    releaseProvider.resolve();
    expect(await Promise.race([settlementEntered.promise, pending])).toBeUndefined();
    expect(sdk.createRoom).toHaveBeenCalledTimes(1);
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
    expectCallback(2, settleUrl, { ...admissionRequest(), roomSid: CREATED_SID });
    finishSettlement.resolve();
    await expectSuccess(await pending, "prepare", CREATED_SID);
  });

  it.each([
    ["missing", undefined],
    ["untrusted", "https://synthetic.example"],
  ])("fails closed when the Convex site is %s", async (_label, site) => {
    vi.stubEnv("CONVEX_SITE_URL", site);
    await expectFailure(
      await POST(makeRequest(requestBody("prepare"))),
      503,
      "chapter_room_unavailable",
    );
    expect(transport).not.toHaveBeenCalled();
    expect(sdk.constructed).toHaveLength(0);
  });

  it.each([
    ["HTTP unavailable", () => Response.json({ admitted: true }, { status: 503 })],
    ["redirect", () => Response.redirect("https://synthetic.example")],
    [
      "malformed JSON",
      () => new Response("{", { headers: { "content-type": "application/json" } }),
    ],
    ["wrong content type", () => new Response('{"admitted":true}')],
    [
      "oversized response",
      () =>
        new Response(`${" ".repeat(513)}{"admitted":true}`, {
          headers: { "content-type": "application/json" },
        }),
    ],
    ["unexpected response field", () => Response.json({ admitted: true, extra: true })],
    ["non-boolean admission", () => Response.json({ admitted: "true" })],
    [
      "transport failure",
      () => {
        throw new Error("synthetic transport failure");
      },
    ],
  ])("fails closed on %s at admission", async (_label, respond) => {
    transport.mockImplementationOnce(async () => respond());
    await expectFailure(
      await POST(makeRequest(requestBody("prepare"))),
      503,
      "chapter_room_unavailable",
    );
    expect(transport).toHaveBeenCalledTimes(1);
    expect(sdk.constructed).toHaveLength(0);
    expect(sdk.createRoom).not.toHaveBeenCalled();
  });

  it("does not start a create when the admission commit response is lost", async () => {
    transport
      .mockRejectedValueOnce(new Error("synthetic lost admission response"))
      .mockResolvedValueOnce(Response.json({ admitted: false }));

    await expectFailure(
      await POST(makeRequest(requestBody("prepare"))),
      503,
      "chapter_room_unavailable",
    );
    await expectFailure(await POST(makeRequest(requestBody("prepare"))), 409, "room_conflict");
    expect(transport).toHaveBeenCalledTimes(2);
    expect(sdk.constructed).toHaveLength(0);
  });

  it("requires a valid settlement acknowledgement before reporting success", async () => {
    transport
      .mockResolvedValueOnce(Response.json({ admitted: true }))
      .mockResolvedValueOnce(Response.json({ settled: true, extra: true }));

    await expectFailure(
      await POST(makeRequest(requestBody("prepare"))),
      503,
      "chapter_room_unavailable",
    );
    expect(sdk.createRoom).toHaveBeenCalledTimes(1);
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
    expectCallback(1, settleUrl, { ...admissionRequest(), roomSid: CREATED_SID });
  });

  it("leaves an SDK timeout unknown when creation completes after the route deadline", async () => {
    vi.useFakeTimers();
    const pendingCreate = deferred<ReturnType<typeof roomSnapshot>>();
    const providerEntered = deferred<void>();
    sdk.createRoom.mockImplementationOnce(() => {
      providerEntered.resolve();
      return pendingCreate.promise;
    });

    const pending = POST(makeRequest(requestBody("prepare")));
    expect(await Promise.race([providerEntered.promise, pending])).toBeUndefined();
    await vi.advanceTimersByTimeAsync(5_001);
    await expectFailure(await pending, 503, "chapter_room_unavailable");

    seedRoom({ sid: CREATED_SID });
    pendingCreate.resolve(roomSnapshot({ sid: CREATED_SID }));
    transport.mockResolvedValueOnce(Response.json({ admitted: false }));
    await expectFailure(await POST(makeRequest(requestBody("prepare"))), 409, "room_conflict");
    expect(sdk.createRoom).toHaveBeenCalledTimes(1);
    expect(sdk.listRooms).toHaveBeenCalledTimes(1);
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("refuses to prepare a room that already contains participants", async () => {
    seedRoom({ participants: [REMOTE_IDENTITY] });

    const response = await POST(makeRequest(requestBody("prepare")));

    const failure = await expectFailure(response, 409, "room_conflict");
    expect(JSON.stringify(failure)).not.toContain(ROOM_SID);
    expect(JSON.stringify(failure)).not.toContain(REMOTE_IDENTITY);
    expect(sdk.createRoom).not.toHaveBeenCalled();
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
  });

  it.each([
    ["an unexpected participant", ["chapter-child-unexpected"]],
    ["the departed supervisor", [SUPERVISOR_IDENTITY]],
    ["two participants", [REMOTE_IDENTITY, CHILD_IDENTITY]],
  ])("rejects a room containing %s", async (_label, participants) => {
    seedRoom({ participants });

    const response = await POST(makeRequest(requestBody("prepare")));

    await expectFailure(response, 409, "room_conflict");
    expect(sdk.createRoom).not.toHaveBeenCalled();
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
  });

  it("leaves an ambiguous create unknown even when it inserted a room", async () => {
    sdk.state.failCreateAfterInsert = true;

    const response = await POST(makeRequest(requestBody("prepare")));

    await expectFailure(response, 503, "chapter_room_unavailable");
    expect(sdk.createRoom).toHaveBeenCalledTimes(1);
    expect(sdk.stored.has(ROOM_NAME)).toBe(true);
    expect(sdk.listRooms).toHaveBeenCalledTimes(1);
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("rejects a late confirmation whose SID differs from the creation result", async () => {
    sdk.createRoom.mockResolvedValueOnce(roomSnapshot());
    sdk.listRooms
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([roomSnapshot({ sid: "RM_confirmedElsewhere" })]);

    const response = await POST(makeRequest(requestBody("prepare")));

    await expectFailure(response, 409, "room_conflict");
    expect(sdk.createRoom).toHaveBeenCalledTimes(1);
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
  });

  it("fails closed when an ambiguous create cannot be confirmed", async () => {
    sdk.createRoom.mockRejectedValueOnce(
      new Error(`${sdk.privateMarker} ${SERVICE_SECRET} ${LIVEKIT_API_SECRET}`),
    );

    const response = await POST(makeRequest(requestBody("prepare")));

    const failure = await expectFailure(response, 503, "chapter_room_unavailable");
    const text = JSON.stringify(failure);
    expect(text).not.toContain(sdk.privateMarker);
    expect(text).not.toContain(SERVICE_SECRET);
    expect(text).not.toContain(LIVEKIT_API_SECRET);
    expect(sdk.createRoom).toHaveBeenCalledTimes(1);
    expect(sdk.listRooms).toHaveBeenCalledTimes(1);
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("normalizes a late adapter result into a generic 503", async () => {
    sdk.listRooms.mockImplementationOnce(() => new Promise<never>(() => undefined));
    vi.useFakeTimers();
    try {
      const pending = POST(makeRequest(requestBody("prepare")));
      await vi.advanceTimersByTimeAsync(5_001);
      const response = await pending;
      await expectFailure(response, 503, "chapter_room_unavailable");
    } finally {
      vi.useRealTimers();
    }
    expect(sdk.createRoom).not.toHaveBeenCalled();
  });
});

describe("chapter room verify", () => {
  it("verifies the exact persisted SID without creating or deleting", async () => {
    seedRoom();

    const response = await POST(makeRequest(requestBody("verify")));

    await expectSuccess(response, "verify");
    expect(sdk.listRooms).toHaveBeenCalledTimes(1);
    expect(sdk.createRoom).not.toHaveBeenCalled();
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([
    ["an empty room", []],
    ["the remote participant", [REMOTE_IDENTITY]],
    ["the child participant", [CHILD_IDENTITY]],
    ["both chapter participants", [REMOTE_IDENTITY, CHILD_IDENTITY]],
  ])("accepts %s", async (_label, participants) => {
    seedRoom({ participants });

    const response = await POST(makeRequest(requestBody("verify")));

    await expectSuccess(response, "verify");
  });

  it.each([
    ["an absent room", undefined],
    ["a changed provider SID", { sid: "RM_replacement" }],
    ["a departed supervisor", { participants: [REMOTE_IDENTITY, SUPERVISOR_IDENTITY] }],
    ["an unexpected participant", { participants: ["chapter-child-unexpected"] }],
    ["a third participant", { participants: [REMOTE_IDENTITY, CHILD_IDENTITY, "third"] }],
    ["an auto-recording room", { activeRecording: true }],
    ["an over-limit room", { maxParticipants: 3 }],
  ])("rejects %s", async (_label, room) => {
    if (room) seedRoom(room);

    const response = await POST(makeRequest(requestBody("verify")));

    await expectFailure(response, 409, "room_conflict");
    expect(sdk.createRoom).not.toHaveBeenCalled();
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
  });

  it("rejects duplicate participants", async () => {
    seedRoom();
    sdk.listParticipants.mockResolvedValueOnce([
      { identity: REMOTE_IDENTITY },
      { identity: REMOTE_IDENTITY },
    ]);

    const response = await POST(makeRequest(requestBody("verify")));

    await expectFailure(response, 409, "room_conflict");
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
  });

  it("fails closed on malformed participant or egress evidence", async () => {
    seedRoom();
    sdk.listParticipants.mockResolvedValueOnce([{ identity: undefined }]);
    await expectFailure(
      await POST(makeRequest(requestBody("verify"))),
      503,
      "chapter_room_unavailable",
    );

    sdk.listEgress.mockRejectedValueOnce(new Error(sdk.privateMarker));
    await expectFailure(
      await POST(makeRequest(requestBody("verify"))),
      503,
      "chapter_room_unavailable",
    );
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
  });

  it("rejects any active egress", async () => {
    seedRoom();
    sdk.listEgress.mockResolvedValueOnce([{ egressId: "EG_synthetic" }]);

    const response = await POST(makeRequest(requestBody("verify")));

    await expectFailure(response, 409, "room_conflict");
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
  });

  it("normalizes provider read failures", async () => {
    seedRoom();
    sdk.listRooms.mockRejectedValueOnce(
      new Error(`${sdk.privateMarker} ${SERVICE_SECRET} ${LIVEKIT_API_SECRET}`),
    );

    const response = await POST(makeRequest(requestBody("verify")));

    const failure = await expectFailure(response, 503, "chapter_room_unavailable");
    const text = JSON.stringify(failure);
    expect(text).not.toContain(sdk.privateMarker);
    expect(text).not.toContain(SERVICE_SECRET);
    expect(text).not.toContain(LIVEKIT_API_SECRET);
  });
});

describe("chapter room discard", () => {
  it("removes only the exact bound room and confirms absence", async () => {
    seedRoom();
    const unrelated = seedRoom({
      name: `st-chapter-test-${"d".repeat(40)}`,
      sid: "RM_syntheticUnrelated",
    });

    const response = await POST(makeRequest(requestBody("discard")));

    await expectSuccess(response, "discard");
    expect(sdk.deleteRoom).toHaveBeenCalledTimes(1);
    expect(sdk.deleteRoom).toHaveBeenCalledWith(ROOM_NAME);
    expect(sdk.stored.has(ROOM_NAME)).toBe(false);
    expect(sdk.stored.get(unrelated.name)).toEqual(unrelated);
    expect(sdk.listRooms).toHaveBeenCalledTimes(2);
    expect(transport).not.toHaveBeenCalled();
  });

  it("treats a confirmed absence as an idempotent success without deleting", async () => {
    const response = await POST(makeRequest(requestBody("discard")));

    await expectSuccess(response, "discard");
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
    expect(sdk.listRooms).toHaveBeenCalledTimes(1);
  });

  it("treats duplicate delivery as idempotent", async () => {
    seedRoom();

    const first = await POST(makeRequest(requestBody("discard")));
    const second = await POST(makeRequest(requestBody("discard")));

    await expectSuccess(first, "discard");
    await expectSuccess(second, "discard");
    expect(sdk.deleteRoom).toHaveBeenCalledTimes(1);
    expect(sdk.listRooms).toHaveBeenCalledTimes(3);
  });

  it("refuses a changed provider SID without deleting", async () => {
    seedRoom({ sid: "RM_replacement" });

    const response = await POST(makeRequest(requestBody("discard")));

    await expectFailure(response, 409, "room_conflict");
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
  });

  it("refuses an occupied room", async () => {
    seedRoom({ participants: [REMOTE_IDENTITY] });

    const response = await POST(makeRequest(requestBody("discard")));

    await expectFailure(response, 409, "room_conflict");
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
  });

  it("refuses a room with automatic recording or active egress", async () => {
    const room = seedRoom({ activeRecording: true });
    await expectFailure(await POST(makeRequest(requestBody("discard"))), 409, "room_conflict");

    room.activeRecording = false;
    sdk.listEgress.mockResolvedValueOnce([{ egressId: "EG_synthetic" }]);
    await expectFailure(await POST(makeRequest(requestBody("discard"))), 409, "room_conflict");
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
  });

  it("does not claim success when the delete response is lost", async () => {
    seedRoom();
    sdk.deleteRoom.mockRejectedValueOnce(
      new Error(`${sdk.privateMarker} ${SERVICE_SECRET} ${LIVEKIT_API_SECRET}`),
    );

    const response = await POST(makeRequest(requestBody("discard")));

    const failure = await expectFailure(response, 503, "chapter_room_unavailable");
    expect(JSON.stringify(failure)).not.toContain(sdk.privateMarker);
    expect(JSON.stringify(failure)).not.toContain(SERVICE_SECRET);
    expect(sdk.deleteRoom).toHaveBeenCalledTimes(1);
  });

  it("confirms a committed delete on the next idempotent retry", async () => {
    seedRoom();
    sdk.deleteRoom.mockImplementationOnce(async (name: string) => {
      sdk.stored.delete(name);
      throw new Error(`${sdk.privateMarker} ${SERVICE_SECRET}`);
    });

    const uncertain = await POST(makeRequest(requestBody("discard")));
    await expectFailure(uncertain, 503, "chapter_room_unavailable");

    const retry = await POST(makeRequest(requestBody("discard")));
    await expectSuccess(retry, "discard");
    expect(sdk.deleteRoom).toHaveBeenCalledTimes(1);
    expect(sdk.stored.has(ROOM_NAME)).toBe(false);
  });

  it("does not claim absence when the delete cannot be confirmed", async () => {
    seedRoom();
    sdk.deleteRoom.mockRejectedValueOnce(new Error(sdk.privateMarker));

    const response = await POST(makeRequest(requestBody("discard")));

    await expectFailure(response, 503, "chapter_room_unavailable");
    expect(sdk.deleteRoom).toHaveBeenCalledTimes(1);
  });

  it("does not claim absence when the post-delete read fails", async () => {
    seedRoom();
    sdk.listRooms
      .mockResolvedValueOnce([roomSnapshot()])
      .mockRejectedValueOnce(new Error(`${sdk.privateMarker} ${LIVEKIT_API_SECRET}`));

    const response = await POST(makeRequest(requestBody("discard")));

    const failure = await expectFailure(response, 503, "chapter_room_unavailable");
    expect(JSON.stringify(failure)).not.toContain(sdk.privateMarker);
    expect(sdk.deleteRoom).toHaveBeenCalledTimes(1);
  });

  it("does not claim absence when a replacement room holds the name", async () => {
    seedRoom();
    sdk.listRooms
      .mockResolvedValueOnce([roomSnapshot()])
      .mockResolvedValueOnce([roomSnapshot({ sid: "RM_replacement" })]);

    const response = await POST(makeRequest(requestBody("discard")));

    await expectFailure(response, 503, "chapter_room_unavailable");
    expect(sdk.deleteRoom).toHaveBeenCalledTimes(1);
  });
});

describe("chapter room route response safety", () => {
  it("does not log secrets or provider detail", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    sdk.createRoom.mockRejectedValueOnce(
      new Error(`${sdk.privateMarker} ${SERVICE_SECRET} ${LIVEKIT_API_SECRET}`),
    );

    const response = await POST(makeRequest(requestBody("prepare")));
    await expectFailure(response, 503, "chapter_room_unavailable");

    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it("uses the real chapter-room adapter and adds no token, egress, or redirect path", () => {
    const source = readFileSync(
      new URL("../app/api/internal/chapter-room/route.ts", import.meta.url),
      "utf8",
    );
    expect(source).toContain('from "../../livekit/chapter/provider"');
    for (const forbidden of [
      "AccessToken",
      "addGrant",
      "startRoomCompositeEgress",
      "startTrackEgress",
      "startParticipantEgress",
      "console.",
      "NextResponse.redirect",
      "Location",
    ]) {
      expect(source).not.toContain(forbidden);
    }
  });
});
