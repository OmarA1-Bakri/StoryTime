import { readFileSync } from "node:fs";
import { auth } from "@clerk/nextjs/server";
import type { HttpRouter } from "convex/server";
import { ConvexError } from "convex/values";
import { TokenVerifier } from "livekit-server-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleTokenRequest } from "../app/api/livekit/token/authorize";
import {
  adultLobbyDepartureTimeoutSeconds,
  adultLobbyEmptyTimeoutSeconds,
  adultLobbyMaxParticipants,
  adultLobbyTokenTtlSeconds,
  createLiveKitLobbyProvider,
  type AdultLobbyMedia,
  type LobbyRoomSummary,
  type LobbyRooms,
} from "../app/api/livekit/token/provider";
import { resetTokenRateLimitForTests } from "../app/api/livekit/token/rate-limit";
import { PROFILE_ID, STRANGER_ID, GUARDIAN_ID, ISSUED_AT, OWNER_ID } from "./fixtures/invitationDb";
import { CALLER_SESSION, GRANT_ID, PHONE_SESSION, TABLET_SESSION } from "./fixtures/callDb";
import {
  callCommand,
  calls,
  devices,
  lobby,
  setupRecordingTest,
  type CallResult,
  type LobbyResult,
} from "./fixtures/recordingDb";
import type { TestContext } from "./fixtures/invitationDb";

vi.mock("@clerk/nextjs/server", () => ({ auth: vi.fn() }));

vi.mock("./_generated/server", async () => {
  const { httpActionGeneric, internalMutationGeneric, mutationGeneric, queryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    httpAction: httpActionGeneric,
    internalMutation: internalMutationGeneric,
    mutation: mutationGeneric,
    query: queryGeneric,
  };
});

vi.mock("./_generated/api", async () => {
  const { anyApi } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internal: new Proxy(anyApi, {
      get(target, module, receiver) {
        if (module === "lobbyIngress") return { ingest: "lobbyIngress:ingest" };
        if (module === "adultLobby") return { begin: "adultLobby:begin" };
        return Reflect.get(target, module, receiver);
      },
    }),
  };
});

type Binding = {
  callId: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
};
type Provisioning = {
  stage: "provision" | "bound";
  callId: string;
  role: "remote" | "nearby";
  roomName: string;
  roomSid: string | null;
};
type Access = {
  callId: string;
  role: "remote" | "nearby";
  roomName: string;
  roomSid: string;
  identity: string;
  version: number;
  authorityRevision: number;
};
type Handler<Args, Result> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Result>;
  isInternal?: boolean;
  isPublic?: boolean;
};
type Room = LobbyResult & {
  roomName: string;
  roomSid: string;
  remoteIdentity: string;
  nearbyIdentity: string;
};

const bindingHandlers = await vi.importActual<{
  request: Handler<Binding, Provisioning>;
  authorize: Handler<Binding, Access>;
}>("../../../convex/lobbyTransport");
const { begin } = await vi.importActual<{
  begin: Handler<Binding & { roomSid: string }, Room>;
}>("../../../convex/adultLobby");
const { default: http } = await vi.importActual<{ default: HttpRouter }>("../../../convex/http");

const liveKitKey = "lk_synthetic_key";
const liveKitSecret = "lk_synthetic_secret_material_32_chars";
const ingressSecret = "synthetic-ingress-secret-material-32+";
const convexUrl = "https://fixture.convex.cloud";
const convexSiteUrl = "https://fixture.convex.site";
const mutationUrl = `${convexUrl}/api/mutation`;
const beginUrl = `${convexSiteUrl}/internal/livekit-lobby-begin`;
const privateMarker = "synthetic-provider-detail-do-not-leak";
const verifier = new TokenVerifier(liveKitKey, liveKitSecret);

type Fixture = Awaited<ReturnType<typeof setupRecordingTest>>;
type SyntheticSession = Awaited<ReturnType<typeof auth>>;
type TokenKind = "caller" | "recipient" | "tablet" | "stranger";

const tokens: Record<TokenKind, string> = {
  caller: "synthetic-convex-token-caller",
  recipient: "synthetic-convex-token-recipient",
  tablet: "synthetic-convex-token-tablet",
  stranger: "synthetic-convex-token-stranger",
};

let fixture: Fixture;
let contexts: Map<string, TestContext>;
let sessions: Record<TokenKind, SyntheticSession>;
let rooms: {
  client: LobbyRooms;
  stored: Map<string, LobbyRoomSummary>;
  options: Array<Record<string, unknown>>;
};
let provider: AdultLobbyMedia;
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
let runBoundaryMutation: ReturnType<typeof vi.fn>;
let evidenceCalls: Array<Binding & { roomSid: string }>;
let beforeBind: (() => Promise<void>) | undefined;
let beforeAuthorize: (() => Promise<void>) | undefined;

function syntheticSession(userId: string, sessionId: string, token: string): SyntheticSession {
  return {
    userId,
    sessionId,
    sessionClaims: { aud: "convex" },
    getToken: vi.fn(async () => token),
  } as unknown as SyntheticSession;
}

function createSyntheticRooms() {
  const stored = new Map<string, LobbyRoomSummary>();
  const options: Array<Record<string, unknown>> = [];
  let nextSid = 0;
  const client: LobbyRooms = {
    createRoom: vi.fn(async (input) => {
      options.push(input);
      const existing = stored.get(input.name);
      if (existing) return existing;
      const room = { name: input.name, sid: `RM_synthetic_${++nextSid}` };
      stored.set(input.name, room);
      return room;
    }),
    listRooms: vi.fn(async (names: string[]) =>
      [...stored.values()].filter((room) => names.length === 0 || names.includes(room.name ?? "")),
    ),
    deleteRoom: vi.fn(async (name: string) => {
      stored.delete(name);
    }),
  };
  return { client, stored, options };
}

function envelopeError(code: string | undefined) {
  return Response.json({ status: "error", errorData: { code } }, { status: 560 });
}

function boundaryAction(request: Request) {
  const match = http.lookup(new URL(request.url).pathname, "POST");
  if (!match) throw new Error("missing synthetic provider-evidence route");
  const [action] = match;
  const handler = action as unknown as {
    _handler: (
      ctx: { runMutation: typeof runBoundaryMutation },
      request: Request,
    ) => Promise<Response>;
  };
  return handler._handler({ runMutation: runBoundaryMutation }, request);
}

async function runConvexMutation(
  path: string,
  context: TestContext,
  args: Binding,
): Promise<unknown> {
  switch (path) {
    case "lobbyTransport:request":
      return fixture.db.runMutation(() => bindingHandlers.request._handler(context, args));
    case "lobbyTransport:authorize":
      return fixture.db.runMutation(() => bindingHandlers.authorize._handler(context, args));
    default:
      throw new Error(`unexpected synthetic mutation ${path}`);
  }
}

function installFetch() {
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const inbound = new Request(input, init);
    const authorization = inbound.headers.get("authorization") ?? "";
    const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";

    if (inbound.url === mutationUrl) {
      const payload = JSON.parse(await inbound.text()) as {
        path: string;
        args: [Binding];
      };
      const context = contexts.get(token);
      if (!context) return envelopeError("authentication_required");
      if (payload.path === "lobbyTransport:authorize" && beforeAuthorize) await beforeAuthorize();
      try {
        return Response.json({
          status: "success",
          value: await runConvexMutation(payload.path, context, payload.args[0]),
        });
      } catch (error) {
        if (error instanceof ConvexError) {
          const data = error.data as { code?: string } | undefined;
          return envelopeError(data?.code);
        }
        throw error;
      }
    }

    if (inbound.url === beginUrl) {
      const body = await inbound.text();
      evidenceCalls.push(JSON.parse(body) as Binding & { roomSid: string });
      if (beforeBind) await beforeBind();
      return boundaryAction(
        new Request(beginUrl, {
          method: "POST",
          headers: inbound.headers,
          body,
        }),
      );
    }

    throw new Error(`unexpected synthetic fetch ${inbound.url}`);
  });
}

function binding(call: CallResult | LobbyResult): Binding {
  return {
    callId: call.callId,
    expectedCallVersion: call.version,
    expectedAuthorityRevision: call.authorityRevision,
  };
}

function expectedRoomName(call: CallResult | LobbyResult) {
  return `st-lobby-test-${call.callId}-${call.authorityRevision}`;
}

function tokenRequest(body: unknown): Request {
  return new Request("http://localhost/api/livekit/token", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost" },
    body: JSON.stringify(body),
  });
}

async function issue(
  body: unknown,
  kind: TokenKind,
): Promise<{ response: Response; text: string }> {
  vi.mocked(auth).mockResolvedValue(sessions[kind]);
  const response = await handleTokenRequest(tokenRequest(body), {
    provider,
    fetchImpl: fetchMock,
    now: () => ISSUED_AT,
  });
  return { response, text: await response.clone().text() };
}

type Issued = {
  body: { token: string; serverUrl: string; expiresAt: number };
  claims: Awaited<ReturnType<TokenVerifier["verify"]>>;
  text: string;
};

async function issued(response: Response): Promise<Issued> {
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  const text = await response.text();
  const body = JSON.parse(text) as Issued["body"];
  expect(Object.keys(body).sort()).toEqual(["expiresAt", "serverUrl", "token"]);
  return { body, claims: await verifier.verify(body.token), text };
}

async function expectFailure(
  result: { response: Response; text: string },
  status: number,
  error: string,
) {
  expect(result.response.status).toBe(status);
  expect(result.response.headers.get("cache-control")).toBe("no-store");
  expect(JSON.parse(result.text)).toEqual({ error });
  for (const marker of [privateMarker, liveKitSecret, ingressSecret, "RM_synthetic"]) {
    expect(result.text).not.toContain(marker);
  }
}

function serviceRequest(body: unknown, options: { secret?: string | null } = {}): Request {
  const secret = options.secret === undefined ? ingressSecret : options.secret;
  return new Request(beginUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(secret === null ? {} : { authorization: `Bearer ${secret}` }),
    },
    body: JSON.stringify(body),
  });
}

function evidence(call: CallResult, roomSid = "RM_synthetic_boundary", overrides = {}) {
  return { ...binding(call), roomSid, ...overrides };
}

beforeEach(async () => {
  fixture = await setupRecordingTest();
  vi.stubEnv("LIVEKIT_URL", "wss://synthetic.livekit.cloud");
  vi.stubEnv("LIVEKIT_API_KEY", liveKitKey);
  vi.stubEnv("LIVEKIT_API_SECRET", liveKitSecret);
  vi.stubEnv("LIVEKIT_LOBBY_INGRESS_SECRET", ingressSecret);
  vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", convexUrl);
  vi.stubEnv("CONVEX_SITE_URL", convexSiteUrl);
  resetTokenRateLimitForTests();

  const stranger = fixture.db.bind(STRANGER_ID, "sess_Stranger");
  await fixture.invoke(devices.register, stranger, { environment: "test", platform: "ios" });
  contexts = new Map([
    [tokens.caller, fixture.db.caller],
    [tokens.recipient, fixture.db.recipient],
    [tokens.tablet, fixture.db.bind(GUARDIAN_ID, TABLET_SESSION)],
    [tokens.stranger, stranger],
  ]);
  sessions = {
    caller: syntheticSession(OWNER_ID, CALLER_SESSION, tokens.caller),
    recipient: syntheticSession(GUARDIAN_ID, PHONE_SESSION, tokens.recipient),
    tablet: syntheticSession(GUARDIAN_ID, TABLET_SESSION, tokens.tablet),
    stranger: syntheticSession(STRANGER_ID, "sess_Stranger", tokens.stranger),
  };

  rooms = createSyntheticRooms();
  provider = createLiveKitLobbyProvider(
    { serverUrl: "wss://synthetic.livekit.cloud", apiKey: liveKitKey, apiSecret: liveKitSecret },
    { rooms: rooms.client },
  );
  evidenceCalls = [];
  beforeBind = undefined;
  beforeAuthorize = undefined;
  runBoundaryMutation = vi.fn(async (reference: string, args: unknown) => {
    expect(reference).toBe("adultLobby:begin");
    return fixture.db.runMutation(() =>
      begin._handler(fixture.internal, args as Binding & { roomSid: string }),
    );
  });
  installFetch();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("adult lobby transport provisioning", () => {
  it("provisions one canonical unrecorded room and issues scoped tokens for both roles", async () => {
    const accepted = await fixture.claim();
    const request = binding(accepted);
    const roomName = expectedRoomName(accepted);

    const caller = await issued((await issue(request, "caller")).response);
    expect(caller.claims.sub).toBe(`remote-${OWNER_ID}-${fixture.callerDeviceId}`);
    expect(caller.claims.video).toEqual({
      room: roomName,
      roomJoin: true,
      canPublish: true,
      canPublishSources: ["camera", "microphone"],
      canSubscribe: true,
      canPublishData: false,
      canUpdateOwnMetadata: false,
    });
    expect(caller.claims.exp).toBe(Math.floor(ISSUED_AT / 1000) + adultLobbyTokenTtlSeconds);
    expect(caller.claims.name).toBeUndefined();
    expect(caller.claims.metadata).toBeUndefined();
    expect(caller.claims.video?.roomRecord).toBeUndefined();
    expect(caller.claims.video?.roomAdmin).toBeUndefined();
    expect(caller.claims.video?.roomCreate).toBeUndefined();
    expect(caller.claims.video?.ingressAdmin).toBeUndefined();
    expect(caller.claims.video?.agent).toBeUndefined();
    expect(caller.body.serverUrl).toBe("wss://synthetic.livekit.cloud");
    expect(caller.body.expiresAt).toBe(ISSUED_AT + adultLobbyTokenTtlSeconds * 1000);

    expect(vi.mocked(rooms.client.createRoom)).toHaveBeenCalledTimes(1);
    expect(rooms.options[0]).toEqual({
      name: roomName,
      emptyTimeout: adultLobbyEmptyTimeoutSeconds,
      departureTimeout: adultLobbyDepartureTimeoutSeconds,
      maxParticipants: adultLobbyMaxParticipants,
    });
    expect(fixture.db.tables.callSessions[0]).toMatchObject({
      status: "JOINING",
      version: accepted.version + 1,
      adultLobby: {
        roomName,
        roomSid: "RM_synthetic_1",
        openedFromVersion: accepted.version,
        authorityRevision: accepted.authorityRevision,
      },
    });
    expect(evidenceCalls).toEqual([{ ...request, roomSid: "RM_synthetic_1" }]);

    const recipient = await issued((await issue(request, "recipient")).response);
    expect(recipient.claims.sub).toBe(`nearby-${GUARDIAN_ID}-${fixture.phoneId}`);
    expect(recipient.claims.video?.room).toBe(roomName);
    expect(vi.mocked(rooms.client.createRoom)).toHaveBeenCalledTimes(1);
    expect(evidenceCalls).toHaveLength(1);
    expect(fixture.db.tables.callSessions[0].version).toBe(accepted.version + 1);

    for (const marker of [
      "RM_synthetic_1",
      liveKitSecret,
      ingressSecret,
      accepted.callId,
      `remote-${OWNER_ID}`,
    ]) {
      expect(caller.text).not.toContain(marker);
      expect(recipient.text).not.toContain(marker);
    }
    expect(fixture.db.tables.recordingAcceptances).toHaveLength(0);
    expect(fixture.db.tables.recordingHandoffs).toHaveLength(0);
  });

  it("is idempotent across duplicate retries without rebinding or duplicating rooms", async () => {
    const accepted = await fixture.claim();
    const request = binding(accepted);
    const first = await issued((await issue(request, "caller")).response);
    const stored = fixture.db.tables.callSessions[0];
    vi.mocked(rooms.client.createRoom).mockClear();
    runBoundaryMutation.mockClear();
    evidenceCalls = [];

    const retry = await issued((await issue(request, "caller")).response);
    expect(retry.claims.sub).toBe(first.claims.sub);
    expect(retry.claims.video?.room).toBe(first.claims.video?.room);
    expect(vi.mocked(rooms.client.createRoom)).not.toHaveBeenCalled();
    expect(runBoundaryMutation).not.toHaveBeenCalled();
    expect(fixture.db.tables.callSessions[0].version).toBe(stored.version);
    expect(fixture.db.tables.callSessions[0].adultLobby).toEqual(stored.adultLobby);
  });

  it("serializes concurrent provisioning from both roles onto one room binding", async () => {
    const accepted = await fixture.claim();
    const request = binding(accepted);
    const [caller, recipient] = await Promise.all([
      issue(request, "caller"),
      issue(request, "recipient"),
    ]);
    const callerToken = await issued(caller.response);
    const recipientToken = await issued(recipient.response);

    expect(callerToken.claims.video?.room).toBe(expectedRoomName(accepted));
    expect(recipientToken.claims.video?.room).toBe(expectedRoomName(accepted));
    expect(callerToken.claims.sub).not.toBe(recipientToken.claims.sub);
    expect(rooms.stored.size).toBe(1);
    const stored = fixture.db.tables.callSessions[0];
    expect(stored).toMatchObject({
      status: "JOINING",
      version: accepted.version + 1,
      adultLobby: { roomSid: "RM_synthetic_1", openedFromVersion: accepted.version },
    });
  });

  it("denies an unrelated registered adult device without provider work", async () => {
    const accepted = await fixture.claim();
    const before = fixture.db.snapshot();
    await expectFailure(
      await issue(binding(accepted), "stranger"),
      403,
      "media_authorization_denied",
    );
    expect(fixture.db.snapshot()).toEqual(before);
    expect(vi.mocked(rooms.client.createRoom)).not.toHaveBeenCalled();
    expect(vi.mocked(rooms.client.listRooms)).not.toHaveBeenCalled();
    expect(runBoundaryMutation).not.toHaveBeenCalled();
  });

  it("denies a registered supervisor device that did not claim the call", async () => {
    const accepted = await fixture.claim();
    const before = fixture.db.snapshot();
    await expectFailure(
      await issue(binding(accepted), "tablet"),
      403,
      "media_authorization_denied",
    );
    expect(fixture.db.snapshot()).toEqual(before);
    expect(vi.mocked(rooms.client.listRooms)).not.toHaveBeenCalled();
  });

  it.each([
    ["version", (call: CallResult) => ({ expectedCallVersion: call.version - 1 })],
    ["revision", () => ({ expectedAuthorityRevision: 1 })],
  ])("rejects a stale %s binding before provider work", async (_label, override) => {
    const accepted = await fixture.claim();
    const before = fixture.db.snapshot();
    await expectFailure(
      await issue({ ...binding(accepted), ...override(accepted) }, "caller"),
      409,
      "media_authorization_conflict",
    );
    expect(fixture.db.snapshot()).toEqual(before);
    expect(vi.mocked(rooms.client.listRooms)).not.toHaveBeenCalled();
  });

  it("denies a cancelled call and never recreates its lobby", async () => {
    const accepted = await fixture.claim();
    await fixture.invoke(calls.cancel, fixture.db.caller, callCommand(accepted, 130));
    const before = fixture.db.snapshot();
    await expectFailure(
      await issue(binding(accepted), "caller"),
      403,
      "media_authorization_denied",
    );
    expect(fixture.db.snapshot()).toEqual(before);
    expect(vi.mocked(rooms.client.listRooms)).not.toHaveBeenCalled();
  });

  it("takes deletion precedence over lobby provisioning", async () => {
    const accepted = await fixture.claim();
    fixture.db.tables.dataRemovalRequests.push({
      _id: "synthetic-deletion",
      requestedByUserId: OWNER_ID,
      profileId: PROFILE_ID,
      status: "requested",
      scope: "profile",
      requestedAt: ISSUED_AT - 1,
    });
    const before = fixture.db.snapshot();
    await expectFailure(
      await issue(binding(accepted), "caller"),
      403,
      "media_authorization_denied",
    );
    expect(fixture.db.snapshot()).toEqual(before);
    expect(vi.mocked(rooms.client.listRooms)).not.toHaveBeenCalled();
  });

  it.each([
    ["membership", () => fixture.db.db.patch("membership-guardian", { status: "revoked" })],
    ["caller device", () => fixture.db.db.patch(fixture.callerDeviceId, { status: "revoked" })],
    ["consent", () => fixture.db.db.patch(GRANT_ID, { status: "REVOKED" })],
  ])("denies provisioning after %s revocation", async (_label, revoke) => {
    const accepted = await fixture.claim();
    await revoke();
    const before = fixture.db.snapshot();
    await expectFailure(
      await issue(binding(accepted), "caller"),
      403,
      "media_authorization_denied",
    );
    expect(fixture.db.snapshot()).toEqual(before);
    expect(vi.mocked(rooms.client.listRooms)).not.toHaveBeenCalled();
  });
});

describe("adult lobby transport races and provider failures", () => {
  it("aborts and discards the orphan when authority changes between request and binding", async () => {
    const accepted = await fixture.claim();
    const roomName = expectedRoomName(accepted);
    beforeBind = async () => {
      await fixture.db.db.patch(GRANT_ID, { status: "REVOKED" });
    };
    await expectFailure(
      await issue(binding(accepted), "caller"),
      409,
      "media_authorization_conflict",
    );
    expect(evidenceCalls).toHaveLength(1);
    expect(vi.mocked(rooms.client.deleteRoom)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(rooms.client.deleteRoom)).toHaveBeenCalledWith(roomName);
    expect(rooms.stored.size).toBe(0);
    expect(fixture.db.tables.callSessions[0]).toMatchObject({
      status: "ACCEPTED",
      version: accepted.version,
    });
    expect(fixture.db.tables.callSessions[0].adultLobby).toBeUndefined();
  });

  it("recovers provisioning after a rejected bind once authority is restored", async () => {
    const accepted = await fixture.claim();
    beforeBind = async () => {
      await fixture.db.db.patch(GRANT_ID, { status: "REVOKED" });
    };
    await expectFailure(
      await issue(binding(accepted), "caller"),
      409,
      "media_authorization_conflict",
    );

    await fixture.db.db.patch(GRANT_ID, { status: "VERIFIED" });
    beforeBind = undefined;
    const recovered = await issued((await issue(binding(accepted), "caller")).response);
    expect(recovered.claims.sub).toBe(`remote-${OWNER_ID}-${fixture.callerDeviceId}`);
    expect(fixture.db.tables.callSessions[0]).toMatchObject({
      status: "JOINING",
      version: accepted.version + 1,
      adultLobby: { roomSid: "RM_synthetic_2", openedFromVersion: accepted.version },
    });
  });

  it("rechecks current authority after binding and returns no token", async () => {
    const accepted = await fixture.claim();
    beforeAuthorize = async () => {
      await fixture.db.db.patch(GRANT_ID, { status: "REVOKED" });
    };
    await expectFailure(
      await issue(binding(accepted), "caller"),
      403,
      "media_authorization_denied",
    );
    expect(vi.mocked(rooms.client.deleteRoom)).not.toHaveBeenCalled();
    expect(fixture.db.tables.callSessions[0]).toMatchObject({
      status: "JOINING",
      version: accepted.version + 1,
      adultLobby: { roomSid: "RM_synthetic_1" },
    });
  });

  it("never issues against a bound room whose provider SID changed", async () => {
    const accepted = await fixture.claim();
    await issued((await issue(binding(accepted), "caller")).response);
    const roomName = expectedRoomName(accepted);
    rooms.stored.set(roomName, { name: roomName, sid: "RM_replacement" });
    await expectFailure(
      await issue(binding(accepted), "recipient"),
      409,
      "media_authorization_conflict",
    );
    expect(fixture.db.tables.callSessions[0].adultLobby).toMatchObject({
      roomSid: "RM_synthetic_1",
    });
  });

  it("fails closed and redacts provider create failures without binding", async () => {
    const accepted = await fixture.claim();
    vi.mocked(rooms.client.createRoom).mockRejectedValueOnce(new Error(privateMarker));
    await expectFailure(
      await issue(binding(accepted), "caller"),
      503,
      "media_authorization_unavailable",
    );
    expect(runBoundaryMutation).not.toHaveBeenCalled();
    expect(fixture.db.tables.callSessions[0].adultLobby).toBeUndefined();
    expect(fixture.db.tables.callSessions[0].status).toBe("ACCEPTED");
  });

  it("fails closed and redacts provider listing failures", async () => {
    const accepted = await fixture.claim();
    vi.mocked(rooms.client.listRooms).mockRejectedValueOnce(new Error(privateMarker));
    await expectFailure(
      await issue(binding(accepted), "caller"),
      503,
      "media_authorization_unavailable",
    );
    expect(runBoundaryMutation).not.toHaveBeenCalled();
    expect(fixture.db.tables.callSessions[0].adultLobby).toBeUndefined();
  });

  it("keeps an ambiguous bind failure retryable instead of deleting the room", async () => {
    const accepted = await fixture.claim();
    const route = fetchMock.getMockImplementation();
    if (!route) throw new Error("missing synthetic fetch");
    fetchMock.mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      if (request.url === beginUrl) throw new Error(privateMarker);
      return route(input, init);
    });
    await expectFailure(
      await issue(binding(accepted), "caller"),
      503,
      "media_authorization_unavailable",
    );
    expect(vi.mocked(rooms.client.deleteRoom)).not.toHaveBeenCalled();
    expect(rooms.stored.size).toBe(1);
    expect(fixture.db.tables.callSessions[0].adultLobby).toBeUndefined();
  });
});

describe("trusted provider-evidence boundary", () => {
  it("keeps room provenance internal and binds only through the service boundary", () => {
    expect(bindingHandlers.request.isPublic).toBe(true);
    expect(bindingHandlers.authorize.isPublic).toBe(true);
    expect(begin.isInternal).toBe(true);
    expect(lobby.begin.isInternal).toBe(true);
    const source = readFileSync(
      new URL("../../../convex/lobbyTransport.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toMatch(/roomSid/);
  });

  it("ignores caller-supplied room SID, identity and role on the public binding", async () => {
    const accepted = await fixture.claim();
    const result = await fixture.db.runMutation(() =>
      bindingHandlers.request._handler(fixture.db.caller, {
        ...binding(accepted),
        roomSid: "RM_forged",
        identity: "remote-attacker",
        role: "nearby",
      } as Binding),
    );
    expect(result).toEqual({
      stage: "provision",
      callId: accepted.callId,
      role: "remote",
      roomName: expectedRoomName(accepted),
      roomSid: null,
    });
    expect(fixture.db.tables.callSessions[0].adultLobby).toBeUndefined();
  });

  it("binds provider-confirmed evidence once and is replay-safe", async () => {
    const accepted = await fixture.claim();
    const first = await boundaryAction(serviceRequest(evidence(accepted)));
    expect(first.status).toBe(204);
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(fixture.db.tables.callSessions[0]).toMatchObject({
      status: "JOINING",
      version: accepted.version + 1,
      adultLobby: { roomSid: "RM_synthetic_boundary", openedFromVersion: accepted.version },
    });
    const version = fixture.db.tables.callSessions[0].version;

    const replay = await boundaryAction(serviceRequest(evidence(accepted)));
    expect(replay.status).toBe(204);
    expect(fixture.db.tables.callSessions[0].version).toBe(version);
  });

  it.each([
    ["missing", null],
    ["foreign", "synthetic-unrelated-ingress-secret-material-32"],
    ["short", "too-short"],
  ])("rejects a %s ingress credential before the mutation", async (_label, secret) => {
    const accepted = await fixture.claim();
    const response = await boundaryAction(
      serviceRequest(evidence(accepted), { secret: secret ?? null }),
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ ok: false, error: "unauthorized" });
    expect(runBoundaryMutation).not.toHaveBeenCalled();
    expect(fixture.db.tables.callSessions[0].adultLobby).toBeUndefined();
  });

  it("fails closed outside development/test", async () => {
    const accepted = await fixture.claim();
    for (const environment of ["production", "preview", undefined]) {
      vi.stubEnv("APP_ENV", environment);
      const response = await boundaryAction(serviceRequest(evidence(accepted)));
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ ok: false, error: "not_found" });
    }
    expect(runBoundaryMutation).not.toHaveBeenCalled();
  });

  it("rejects malformed or expanded provider evidence before the mutation", async () => {
    const accepted = await fixture.claim();
    for (const body of [
      { ...evidence(accepted), identity: "remote-attacker" },
      { ...evidence(accepted), role: "nearby" },
      { ...evidence(accepted), roomName: expectedRoomName(accepted) },
      { ...evidence(accepted), roomSid: "not a room sid" },
      { ...evidence(accepted), expectedCallVersion: 1.5 },
      { ...evidence(accepted), expectedCallVersion: 0 },
      { ...evidence(accepted), callId: "" },
      { callId: accepted.callId },
    ]) {
      const response = await boundaryAction(serviceRequest(body));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ ok: false, error: "invalid_lobby_evidence" });
    }
    expect(runBoundaryMutation).not.toHaveBeenCalled();
    expect(fixture.db.tables.callSessions[0].adultLobby).toBeUndefined();
  });

  it("rejects oversize evidence bodies", async () => {
    const accepted = await fixture.claim();
    const response = await boundaryAction(
      serviceRequest({ ...evidence(accepted), padding: "x".repeat(2048) }),
    );
    expect(response.status).toBe(413);
    expect(runBoundaryMutation).not.toHaveBeenCalled();
  });

  it("rejects stale bindings and preserves committed state", async () => {
    const accepted = await fixture.claim();
    const response = await boundaryAction(
      serviceRequest(evidence(accepted, "RM_synthetic_boundary", { expectedCallVersion: 1 })),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: "lobby_begin_rejected" });
    expect(fixture.db.tables.callSessions[0]).toMatchObject({
      status: "ACCEPTED",
      version: accepted.version,
    });
    expect(fixture.db.tables.callSessions[0].adultLobby).toBeUndefined();
  });

  it.each(["caller", "recipient"] as const)(
    "authorizes the bound %s identity with fresh authority",
    async (kind) => {
      const accepted = await fixture.claim();
      const roomSid = `RM_synthetic_${kind}`;
      expect((await boundaryAction(serviceRequest(evidence(accepted, roomSid)))).status).toBe(204);
      const context = kind === "caller" ? fixture.db.caller : fixture.db.recipient;
      const access = await fixture.db.runMutation(() =>
        bindingHandlers.authorize._handler(context, binding(accepted)),
      );
      expect(access).toMatchObject({
        callId: accepted.callId,
        role: kind === "caller" ? "remote" : "nearby",
        roomName: expectedRoomName(accepted),
        roomSid,
      });
      expect(access.identity.startsWith(kind === "caller" ? "remote-" : "nearby-")).toBe(true);
    },
  );
});
