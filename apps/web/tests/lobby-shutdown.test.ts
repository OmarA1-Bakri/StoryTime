import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type RoomSnapshot = { name: string; sid: string };

const sdk = vi.hoisted(() => {
  type Room = { name: string; sid: string };
  type Options = { requestTimeout?: number; failover?: boolean };
  type Constructor = {
    host: string;
    apiKey: string;
    secret: string;
    options?: Options;
  };
  const constructed: Constructor[] = [];
  const listRooms = vi.fn<(names?: string[]) => Promise<Room[]>>();
  const deleteRoom = vi.fn<(room: string) => Promise<void>>();
  class RoomServiceClient {
    constructor(host: string, apiKey: string, secret: string, options?: Options) {
      constructed.push({ host, apiKey, secret, options });
    }
    listRooms(names?: string[]) {
      return listRooms(names);
    }
    deleteRoom(room: string) {
      return deleteRoom(room);
    }
  }
  return { constructed, listRooms, deleteRoom, RoomServiceClient };
});

vi.mock("livekit-server-sdk", () => ({ RoomServiceClient: sdk.RoomServiceClient }));

import { POST } from "../app/api/internal/lobby-shutdown/route";

const WEB_URL = "https://storytime.synthetic";
const SERVICE_SECRET = "synthetic-lobby-shutdown-secret-0123456789";
const LIVEKIT_URL = "wss://synthetic.livekit.cloud";
const LIVEKIT_API_KEY = "synthetic-livekit-api-key";
const LIVEKIT_API_SECRET = "synthetic-livekit-api-secret-0123456789";
const CALL_ID = "callSyntheticLobby";
const INTENT_ID = "intentSyntheticLobby";
const ROOM_SID = "RM_syntheticLobbySid";
const ROOM_REVISION = 3;
const AUTHORITY_REVISION = 4;
const ROOM_NAME = `st-lobby-test-${CALL_ID}-${ROOM_REVISION}`;
const PRIVATE_MARKER = "provider-private-detail-do-not-leak";

const baseBody = {
  environment: "test" as const,
  intentId: INTENT_ID,
  callId: CALL_ID,
  authorityRevision: AUTHORITY_REVISION,
  roomName: ROOM_NAME,
  roomSid: ROOM_SID,
};

type RequestOptions = {
  authorization?: string | null;
  contentType?: string | null;
  origin?: string;
  headers?: Record<string, string>;
  raw?: string;
  body?: BodyInit;
};

function payload(overrides: Record<string, unknown> = {}) {
  return { ...baseBody, ...overrides };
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
  return new Request(`${WEB_URL}/api/internal/lobby-shutdown`, {
    method: "POST",
    headers,
    body: options.body ?? options.raw ?? JSON.stringify(body),
  });
}

function exactRoom(): RoomSnapshot {
  return { name: ROOM_NAME, sid: ROOM_SID };
}

function queueRooms(...batches: RoomSnapshot[][]) {
  for (const batch of batches) sdk.listRooms.mockResolvedValueOnce(batch);
}

async function expectFailure(response: Response, status: number, error: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("location")).toBeNull();
  expect(await response.json()).toEqual({ ok: false, error });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1_760_000_000_000);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("STORYTIME_LOBBY_SHUTDOWN_SECRET", SERVICE_SECRET);
  vi.stubEnv("LIVEKIT_URL", LIVEKIT_URL);
  vi.stubEnv("LIVEKIT_API_KEY", LIVEKIT_API_KEY);
  vi.stubEnv("LIVEKIT_API_SECRET", LIVEKIT_API_SECRET);
  sdk.constructed.length = 0;
  sdk.listRooms.mockReset();
  sdk.deleteRoom.mockReset();
  sdk.deleteRoom.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("lobby shutdown route provider behavior", () => {
  it("removes the exact persisted lobby and confirms provider absence", async () => {
    queueRooms([exactRoom()], []);

    const response = await POST(makeRequest(baseBody));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ ok: true, roomAbsent: true });
    expect(sdk.constructed).toEqual([
      {
        host: LIVEKIT_URL,
        apiKey: LIVEKIT_API_KEY,
        secret: LIVEKIT_API_SECRET,
        options: { requestTimeout: 2, failover: false },
      },
    ]);
    expect(sdk.listRooms).toHaveBeenNthCalledWith(1, [ROOM_NAME]);
    expect(sdk.deleteRoom).toHaveBeenCalledTimes(1);
    expect(sdk.deleteRoom).toHaveBeenCalledWith(ROOM_NAME);
    expect(sdk.listRooms).toHaveBeenNthCalledWith(2, [ROOM_NAME]);
  });

  it("accepts a verified absence without issuing a delete", async () => {
    queueRooms([]);

    const response = await POST(makeRequest(baseBody));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, roomAbsent: true });
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
    expect(sdk.listRooms).toHaveBeenCalledTimes(1);
  });

  it("treats duplicate delivery as idempotent", async () => {
    queueRooms([exactRoom()], [], []);

    const first = await POST(makeRequest(baseBody));
    const second = await POST(makeRequest(baseBody));

    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true, roomAbsent: true });
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ ok: true, roomAbsent: true });
    expect(sdk.deleteRoom).toHaveBeenCalledTimes(1);
    expect(sdk.listRooms).toHaveBeenCalledTimes(3);
  });

  it("confirms absence after a delete response is lost", async () => {
    sdk.listRooms.mockResolvedValueOnce([exactRoom()]).mockResolvedValueOnce([]);
    sdk.deleteRoom.mockRejectedValueOnce(new Error(`${PRIVATE_MARKER} ${SERVICE_SECRET}`));

    const response = await POST(makeRequest(baseBody));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ ok: true, roomAbsent: true });
    expect(JSON.stringify(body)).not.toContain(PRIVATE_MARKER);
    expect(sdk.deleteRoom).toHaveBeenCalledTimes(1);
  });

  it("does not claim success when a delete timeout cannot be confirmed", async () => {
    queueRooms([exactRoom()], [exactRoom()]);
    sdk.deleteRoom.mockRejectedValueOnce(new Error(PRIVATE_MARKER));

    const response = await POST(makeRequest(baseBody));

    await expectFailure(response, 502, "provider_unconfirmed");
    expect(sdk.deleteRoom).toHaveBeenCalledTimes(1);
  });

  it("does not claim success when the post-delete read fails", async () => {
    sdk.listRooms
      .mockResolvedValueOnce([exactRoom()])
      .mockRejectedValueOnce(new Error(`${PRIVATE_MARKER} ${LIVEKIT_API_SECRET}`));

    const response = await POST(makeRequest(baseBody));

    await expectFailure(response, 502, "provider_unconfirmed");
    expect(sdk.deleteRoom).toHaveBeenCalledTimes(1);
  });

  it("does not claim success when the room survives deletion", async () => {
    queueRooms([exactRoom()], [exactRoom()]);

    const response = await POST(makeRequest(baseBody));

    await expectFailure(response, 502, "provider_unconfirmed");
    expect(sdk.deleteRoom).toHaveBeenCalledTimes(1);
  });

  it("does not claim absence when a replacement room holds the name", async () => {
    queueRooms([exactRoom()], [{ name: ROOM_NAME, sid: "RM_replacement" }]);

    const response = await POST(makeRequest(baseBody));

    await expectFailure(response, 409, "room_conflict");
    expect(sdk.deleteRoom).toHaveBeenCalledTimes(1);
  });

  it("refuses to delete when the provider SID differs from persisted evidence", async () => {
    queueRooms([{ name: ROOM_NAME, sid: "RM_changedAfterPersistedEvidence" }]);

    const response = await POST(makeRequest(baseBody));

    await expectFailure(response, 409, "room_conflict");
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
  });

  it("refuses an ambiguous provider room list", async () => {
    queueRooms([exactRoom(), { name: ROOM_NAME, sid: "RM_secondIncarnation" }]);

    const response = await POST(makeRequest(baseBody));

    await expectFailure(response, 409, "room_conflict");
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
  });

  it("reports provider read uncertainty without deleting", async () => {
    sdk.listRooms.mockRejectedValueOnce(new Error(`${PRIVATE_MARKER} ${SERVICE_SECRET}`));

    const response = await POST(makeRequest(baseBody));

    await expectFailure(response, 503, "provider_unavailable");
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
  });

  it("redacts provider errors and never logs provider details", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    sdk.listRooms.mockRejectedValueOnce(
      new Error(`${PRIVATE_MARKER} ${SERVICE_SECRET} ${LIVEKIT_API_SECRET}`),
    );

    const response = await POST(makeRequest(baseBody));
    const text = await response.text();

    expect(response.status).toBe(503);
    expect(JSON.parse(text)).toEqual({ ok: false, error: "provider_unavailable" });
    expect(text).not.toContain(PRIVATE_MARKER);
    expect(text).not.toContain(SERVICE_SECRET);
    expect(text).not.toContain(LIVEKIT_API_SECRET);
    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("accepts a room binding whose revision gap includes a committed handoff", async () => {
    queueRooms([exactRoom()], []);

    const response = await POST(
      makeRequest(payload({ authorityRevision: AUTHORITY_REVISION + 1 })),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, roomAbsent: true });
  });

  it("rejects a revision gap that cannot come from loss alone or loss after handoff", async () => {
    const response = await POST(
      makeRequest(payload({ authorityRevision: AUTHORITY_REVISION + 2 })),
    );

    await expectFailure(response, 400, "invalid_request");
    expect(sdk.listRooms).not.toHaveBeenCalled();
  });

  it("accepts local insecure LiveKit only in the sandbox", async () => {
    vi.stubEnv("LIVEKIT_URL", "ws://127.0.0.1:7880");
    queueRooms([]);

    const response = await POST(makeRequest(baseBody));

    expect(response.status).toBe(200);
    expect(sdk.constructed[0]).toMatchObject({ host: "ws://127.0.0.1:7880" });
  });
});

describe("lobby shutdown route request boundary", () => {
  it("rejects malformed JSON", async () => {
    const response = await POST(makeRequest(null, { raw: "{" }));

    await expectFailure(response, 400, "invalid_json");
    expect(sdk.listRooms).not.toHaveBeenCalled();
  });

  it("rejects invalid UTF-8 bodies", async () => {
    const response = await POST(makeRequest(null, { body: new Uint8Array([0x7b, 0xff, 0x7d]) }));

    await expectFailure(response, 400, "invalid_json");
    expect(sdk.listRooms).not.toHaveBeenCalled();
  });

  it("requires a JSON content type", async () => {
    for (const contentType of [null, "text/plain", "application/json; charset=utf-16"]) {
      const response = await POST(makeRequest(baseBody, { contentType }));
      await expectFailure(response, 415, "unsupported_media_type");
    }
    expect(sdk.listRooms).not.toHaveBeenCalled();
  });

  it("rejects browser-origin requests", async () => {
    const response = await POST(makeRequest(baseBody, { origin: WEB_URL }));

    await expectFailure(response, 403, "origin_rejected");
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
    ]) {
      const response = await POST(makeRequest(baseBody, { authorization }));
      await expectFailure(response, 401, "unauthorized");
    }
    expect(sdk.listRooms).not.toHaveBeenCalled();
    expect(sdk.constructed).toHaveLength(0);
  });

  it("rejects oversized declared and streamed bodies", async () => {
    const declared = await POST(makeRequest(baseBody, { headers: { "content-length": "2049" } }));
    await expectFailure(declared, 413, "payload_too_large");

    const streamed = await POST(makeRequest(baseBody, { raw: "x".repeat(2049) }));
    await expectFailure(streamed, 413, "payload_too_large");

    expect(sdk.listRooms).not.toHaveBeenCalled();
  });

  it.each([
    ["missing intent id", payload({ intentId: undefined })],
    ["empty intent id", payload({ intentId: "" })],
    ["unsafe intent id", payload({ intentId: "../intent" })],
    ["oversize intent id", payload({ intentId: "a".repeat(257) })],
    ["missing call id", payload({ callId: undefined })],
    ["unsafe call id", payload({ callId: "call/other" })],
    ["extra field", payload({ extra: "not-allowed" })],
    ["string revision", payload({ authorityRevision: "4" })],
    ["fractional revision", payload({ authorityRevision: 4.5 })],
    ["unsafe revision", payload({ authorityRevision: 9_007_199_254_740_992 })],
    ["zero revision", payload({ authorityRevision: 0 })],
    ["cross-environment body", payload({ environment: "development" })],
    ["cross-environment room", payload({ roomName: `st-lobby-development-${CALL_ID}-3` })],
    ["non-lobby room", payload({ roomName: `st-chapter-test-${CALL_ID}-3` })],
    ["unknown room prefix", payload({ roomName: `chapter-${CALL_ID}-3` })],
    ["call id mismatch", payload({ roomName: `st-lobby-test-otherCall-3` })],
    ["equal revision", payload({ authorityRevision: ROOM_REVISION })],
    ["older revision", payload({ authorityRevision: ROOM_REVISION - 1 })],
    ["zero room revision", payload({ roomName: `st-lobby-test-${CALL_ID}-0` })],
    ["unsafe room revision", payload({ roomName: `st-lobby-test-${CALL_ID}-9007199254740992` })],
    ["mismatched room SID shape", payload({ roomSid: "RM with spaces" })],
    ["missing room name", payload({ roomName: undefined })],
    ["missing room sid", payload({ roomSid: undefined })],
    ["array body", []],
    ["null body", null],
  ])("rejects a %s", async (_label, body) => {
    const response = await POST(makeRequest(body));

    await expectFailure(response, 400, "invalid_request");
    expect(sdk.listRooms).not.toHaveBeenCalled();
    expect(sdk.deleteRoom).not.toHaveBeenCalled();
  });

  it.each([
    ["production", "production"],
    ["preview", "preview"],
    ["unset", undefined],
  ])("fails closed when APP_ENV is %s", async (_label, environment) => {
    vi.stubEnv("APP_ENV", environment);

    const response = await POST(makeRequest(baseBody));

    await expectFailure(response, 404, "not_found");
    expect(sdk.listRooms).not.toHaveBeenCalled();
  });

  it.each([
    ["short service secret", "STORYTIME_LOBBY_SHUTDOWN_SECRET", "short"],
    ["unset service secret", "STORYTIME_LOBBY_SHUTDOWN_SECRET", undefined],
    ["unset LiveKit URL", "LIVEKIT_URL", undefined],
    ["remote insecure LiveKit URL", "LIVEKIT_URL", "http://livekit.example"],
    ["LiveKit URL with path", "LIVEKIT_URL", "wss://livekit.example/twirp"],
    ["LiveKit URL with credentials", "LIVEKIT_URL", "wss://user:pass@livekit.example"],
    ["unset LiveKit key", "LIVEKIT_API_KEY", undefined],
    ["short LiveKit secret", "LIVEKIT_API_SECRET", "short"],
  ])("fails closed with a %s", async (_label, name, value) => {
    vi.stubEnv(name, value);

    const response = await POST(makeRequest(baseBody));

    await expectFailure(response, 503, "shutdown_unavailable");
    expect(sdk.listRooms).not.toHaveBeenCalled();
  });
});
