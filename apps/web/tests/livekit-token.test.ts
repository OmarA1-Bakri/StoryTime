import { readFileSync } from "node:fs";
import { auth } from "@clerk/nextjs/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST } from "../app/api/livekit/token/route";
import {
  consumeTokenRateLimit,
  resetTokenRateLimitForTests,
  tokenRateLimitKey,
  tokenSubjectWindowLimit,
} from "../app/api/livekit/token/rate-limit";

vi.mock("@clerk/nextjs/server", () => ({ auth: vi.fn() }));

const mockAuth = vi.mocked(auth);
const fetchSpy = vi.spyOn(globalThis, "fetch");
const originalLiveKitEnv = {
  LIVEKIT_API_KEY: process.env.LIVEKIT_API_KEY,
  LIVEKIT_API_SECRET: process.env.LIVEKIT_API_SECRET,
  LIVEKIT_URL: process.env.LIVEKIT_URL,
  LIVEKIT_LOBBY_INGRESS_SECRET: process.env.LIVEKIT_LOBBY_INGRESS_SECRET,
  NEXT_PUBLIC_CONVEX_URL: process.env.NEXT_PUBLIC_CONVEX_URL,
  CONVEX_SITE_URL: process.env.CONVEX_SITE_URL,
  APP_ENV: process.env.APP_ENV,
};
const validSessionId = "chapter_123-abc";
const validBody = { sessionId: validSessionId };
const ingressSecret = "synthetic-ingress-secret-material-32+";
const lobbyBody = {
  callId: "callSessions-call",
  expectedCallVersion: 4,
  expectedAuthorityRevision: 2,
};

function request(body: unknown) {
  return new Request("http://localhost/api/livekit/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function rawRequest(body: string) {
  return new Request("http://localhost/api/livekit/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
}

function authenticate(userId: string | null = "adult-456") {
  mockAuth.mockResolvedValue({ userId } as Awaited<ReturnType<typeof auth>>);
}

type SyntheticSessionOptions = {
  userId?: string | null;
  sessionId?: string | null;
  token?: string | null;
  audience?: unknown;
};

function authenticateSession(options: SyntheticSessionOptions = {}) {
  const userId = options.userId === undefined ? "adult-456" : options.userId;
  const sessionId = options.sessionId === undefined ? "sess_Synthetic" : options.sessionId;
  const getToken = vi.fn(async () =>
    options.token === undefined ? "synthetic-convex-session-token" : options.token,
  );
  mockAuth.mockResolvedValue({
    userId,
    sessionId,
    sessionClaims: { aud: options.audience === undefined ? "convex" : options.audience },
    getToken,
  } as unknown as Awaited<ReturnType<typeof auth>>);
  return getToken;
}

function lobbyRequest(
  body: unknown = lobbyBody,
  headers: Record<string, string | undefined> = {},
): Request {
  const merged: Record<string, string> = {
    "content-type": "application/json",
    origin: "http://localhost",
  };
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) delete merged[key];
    else merged[key] = value;
  }
  return new Request("http://localhost/api/livekit/token", {
    method: "POST",
    headers: merged,
    body: JSON.stringify(body),
  });
}

function configureLiveKit() {
  process.env.LIVEKIT_API_KEY = "lk_synthetic_key";
  process.env.LIVEKIT_API_SECRET = "lk_synthetic_secret";
  process.env.LIVEKIT_URL = "wss://synthetic.livekit.cloud";
}

function configureAdultLobby() {
  configureLiveKit();
  process.env.LIVEKIT_LOBBY_INGRESS_SECRET = ingressSecret;
  process.env.NEXT_PUBLIC_CONVEX_URL = "https://fixture.convex.cloud";
  process.env.CONVEX_SITE_URL = "https://fixture.convex.site";
  process.env.APP_ENV = "test";
}

function clearLiveKit() {
  delete process.env.LIVEKIT_API_KEY;
  delete process.env.LIVEKIT_API_SECRET;
  delete process.env.LIVEKIT_URL;
}

async function expectDenied(response: Response, status: number, error: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = (await response.json()) as Record<string, unknown>;
  expect(body).toEqual({ error });
  expect(Object.keys(body)).toEqual(["error"]);
  expect(JSON.stringify(body)).not.toContain(validSessionId);
  expect(JSON.stringify(body)).not.toContain("token");
  expect(fetchSpy).not.toHaveBeenCalled();
}

afterEach(() => {
  for (const [key, value] of Object.entries(originalLiveKitEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetTokenRateLimitForTests();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("LiveKit token route", () => {
  it("requires an authenticated adult", async () => {
    configureLiveKit();
    authenticate(null);
    await expectDenied(await POST(request(validBody)), 401, "unauthorized");
  });

  it("rejects malformed json", async () => {
    configureLiveKit();
    authenticate();
    await expectDenied(await POST(rawRequest("{not-json")), 400, "invalid_json");
  });

  it.each([
    ["missing session", {}],
    ["empty session", { sessionId: "" }],
    ["whitespace session", { sessionId: "   " }],
    ["path characters", { sessionId: "room/escape" }],
    ["overlong session", { sessionId: "a".repeat(101) }],
    ["non-string session", { sessionId: 42 }],
    ["null body", null],
    ["array body", [{ sessionId: validSessionId }]],
  ])("rejects %s", async (_label, body) => {
    configureLiveKit();
    authenticate();
    await expectDenied(await POST(request(body)), 400, "invalid_request");
  });

  it.each([
    ["display name", { displayName: "Dad" }],
    ["participant type", { participantType: "remote_adult" }],
    ["nearby participant type", { participantType: "nearby_adult" }],
    ["child participant type", { participantType: "CHILD_MODE" }],
    ["role", { role: "admin" }],
    ["identity", { identity: "adult-456-remote_adult" }],
    ["room", { room: "storytime-chapter_123-abc" }],
    ["grants", { grants: { canPublish: true, roomAdmin: true } }],
    ["metadata", { metadata: { clerkUserId: "adult-456" } }],
    ["ttl", { ttl: "24h" }],
    ["credentials", { token: "forged", serverUrl: "wss://forged.invalid" }],
  ])("rejects client-selected %s", async (_label, extra) => {
    configureLiveKit();
    authenticate();
    await expectDenied(
      await POST(request({ sessionId: validSessionId, ...extra })),
      400,
      "invalid_request",
    );
  });

  it("rejects the legacy participant request shape", async () => {
    configureLiveKit();
    authenticate();
    await expectDenied(
      await POST(
        request({
          sessionId: validSessionId,
          displayName: "Dad",
          participantType: "remote_adult",
        }),
      ),
      400,
      "invalid_request",
    );
  });

  it.each([
    ["configured", true],
    ["absent", false],
  ])("denies issuance when LiveKit credentials are %s", async (_label, configured) => {
    if (configured) configureLiveKit();
    else clearLiveKit();
    authenticate();
    await expectDenied(await POST(request(validBody)), 503, "media_authorization_unavailable");
  });

  it("does not issue a token for an arbitrary caller-selected session", async () => {
    configureLiveKit();
    authenticate();
    for (const sessionId of ["session-one", "session_two", validSessionId]) {
      await expectDenied(
        await POST(request({ sessionId })),
        503,
        "media_authorization_unavailable",
      );
    }
  });

  it("returns an identical redacted denial for duplicate requests", async () => {
    configureLiveKit();
    authenticate();
    const first = await POST(request(validBody));
    const firstBody = await first.json();
    const second = await POST(request(validBody));
    const secondBody = await second.json();
    expect(first.status).toBe(503);
    expect(second.status).toBe(503);
    expect(firstBody).toEqual(secondBody);
    expect(firstBody).toEqual({ error: "media_authorization_unavailable" });
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(second.headers.get("cache-control")).toBe("no-store");
    expect(mockAuth).toHaveBeenCalledTimes(2);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("does not retain legacy signing or provider credential reads", () => {
    const source = readFileSync(
      new URL("../app/api/livekit/token/route.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toMatch(/livekit-server-sdk|AccessToken|addGrant|toJwt/);
    expect(source).not.toMatch(/LIVEKIT_(API_KEY|API_SECRET|URL)/);
    expect(source).not.toMatch(/displayName|participantType/);
    expect(source).not.toMatch(/RoomServiceClient|CONVEX_SITE_URL|roomSid/);
  });
});

describe("adult lobby request validation", () => {
  it("rejects a call-bound request without a verified Clerk session", async () => {
    configureAdultLobby();
    const getToken = authenticateSession({ sessionId: null });
    await expectDenied(await POST(lobbyRequest()), 401, "unauthorized");
    expect(getToken).not.toHaveBeenCalled();
  });

  it.each(["sess_", "session-without-prefix", "sess_bad!chars", ""])(
    "rejects malformed session binding %s",
    async (sessionId) => {
      configureAdultLobby();
      const getToken = authenticateSession({ sessionId });
      await expectDenied(await POST(lobbyRequest()), 401, "unauthorized");
      expect(getToken).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["missing", undefined],
    ["text", "text/plain"],
    ["form", "application/x-www-form-urlencoded"],
    ["json with foreign charset", "application/json; charset=iso-8859-1"],
  ])("rejects %s content types", async (_label, contentType) => {
    configureAdultLobby();
    authenticateSession();
    await expectDenied(
      await POST(lobbyRequest(lobbyBody, { "content-type": contentType })),
      415,
      "unsupported_media_type",
    );
  });

  it("rejects bodies over the bounded limit before reading provider state", async () => {
    configureAdultLobby();
    authenticateSession();
    const response = await POST(lobbyRequest({ ...lobbyBody, padding: "x".repeat(2048) }));
    await expectDenied(response, 413, "payload_too_large");
  });

  it.each([
    ["absent", {}],
    ["foreign", { origin: "https://attacker.example" }],
    ["cross-site fetch metadata", { "sec-fetch-site": "cross-site" }],
    ["same-site", { "sec-fetch-site": "same-site" }],
    ["opaque origin", { origin: "null" }],
  ])("rejects an %s origin", async (_label, headers) => {
    configureAdultLobby();
    authenticateSession();
    const response = await POST(
      lobbyRequest(lobbyBody, { origin: undefined, ...headers } as Record<string, string>),
    );
    await expectDenied(response, 403, "origin_rejected");
  });

  it("rejects mixed browser cookie and bearer credentials before reading the session", async () => {
    configureAdultLobby();
    const getToken = authenticateSession();
    await expectDenied(
      await POST(
        lobbyRequest(lobbyBody, {
          authorization: "Bearer synthetic.native.session.token",
          cookie: "__session=synthetic-browser-cookie",
        }),
      ),
      401,
      "unauthorized",
    );
    expect(mockAuth).not.toHaveBeenCalled();
    expect(getToken).not.toHaveBeenCalled();
  });

  it.each([
    ["room SID", { roomSid: "RM_client_selected" }],
    ["identity", { identity: "remote-attacker" }],
    ["role", { role: "nearby" }],
    ["room", { room: "st-lobby-test-call-1" }],
    ["provider token", { token: "forged" }],
    ["legacy session mixed in", { sessionId: validSessionId }],
    ["client call version override", { expectedCallVersion: "4" }],
    ["non-integer revision", { expectedAuthorityRevision: 2.5 }],
  ])("rejects client-selected %s", async (_label, extra) => {
    configureAdultLobby();
    authenticateSession();
    await expectDenied(
      await POST(lobbyRequest({ ...lobbyBody, ...extra })),
      400,
      "invalid_request",
    );
  });

  it.each(["production", "preview", undefined])(
    "fails closed with APP_ENV=%s without contacting Convex or LiveKit",
    async (environment) => {
      configureAdultLobby();
      process.env.APP_ENV = environment;
      const getToken = authenticateSession();
      await expectDenied(await POST(lobbyRequest()), 404, "not_found");
      expect(getToken).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["provider key", "LIVEKIT_API_KEY"],
    ["provider secret", "LIVEKIT_API_SECRET"],
    ["provider url", "LIVEKIT_URL"],
    ["convex url", "NEXT_PUBLIC_CONVEX_URL"],
    ["convex site", "CONVEX_SITE_URL"],
    ["ingress secret", "LIVEKIT_LOBBY_INGRESS_SECRET"],
  ])("denies issuance when %s is unavailable", async (_label, key) => {
    configureAdultLobby();
    delete process.env[key];
    authenticateSession();
    await expectDenied(await POST(lobbyRequest()), 503, "media_authorization_unavailable");
  });

  it("keeps the legacy session denial in every environment", async () => {
    for (const environment of ["test", "production", undefined]) {
      configureAdultLobby();
      process.env.APP_ENV = environment;
      authenticate();
      await expectDenied(await POST(request(validBody)), 503, "media_authorization_unavailable");
    }
  });

  it("rate limits repeat issuance per verified session", async () => {
    configureAdultLobby();
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.UTC(2026, 0, 1, 12);
    vi.setSystemTime(now);
    authenticateSession();
    for (let index = 0; index < tokenSubjectWindowLimit; index += 1) {
      expect(
        consumeTokenRateLimit(
          tokenRateLimitKey("subject", "adult-456\u0000sess_Synthetic"),
          tokenSubjectWindowLimit,
          now,
        ),
      ).toEqual({ allowed: true });
    }
    const response = await POST(lobbyRequest());
    expect(response.status).toBe(429);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("retry-after")).toBe("60");
    expect(await response.json()).toEqual({ error: "rate_limited" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("redacts stable denial bodies", async () => {
    configureAdultLobby();
    authenticateSession();
    for (const [body, status, error] of [
      [lobbyBody, 403, "origin_rejected"],
      [{ ...lobbyBody, roomSid: "RM_private" }, 400, "invalid_request"],
    ] as const) {
      const response = await POST(
        new Request("http://localhost/api/livekit/token", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      expect(response.status).toBe(status);
      const text = await response.text();
      expect(JSON.parse(text)).toEqual({ error });
      for (const marker of [ingressSecret, "lk_synthetic_secret", "RM_private", lobbyBody.callId]) {
        expect(text).not.toContain(marker);
      }
    }
  });
});
