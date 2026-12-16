import { readFileSync } from "node:fs";
import { auth } from "@clerk/nextjs/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  handleTokenRequest,
  type ClerkSdk,
  type TokenHandlerDependencies,
} from "../app/api/livekit/token/authorize";
import type { AdultLobbyMedia } from "../app/api/livekit/token/provider";
import {
  consumeTokenRateLimit,
  resetTokenRateLimitForTests,
  tokenClientWindowLimit,
  tokenRateLimitKey,
  tokenSubjectWindowLimit,
} from "../app/api/livekit/token/rate-limit";

vi.mock("@clerk/nextjs/server", () => ({ auth: vi.fn() }));

const authMock = vi.mocked(auth);

type SessionMinter = Awaited<ReturnType<ClerkSdk["clerkClient"]>>["sessions"]["getToken"];
type VerifiedToken = Awaited<ReturnType<typeof import("@clerk/nextjs/server").verifyToken>>;

const verifyTokenMock = vi.fn<ClerkSdk["verifyToken"]>();
const sessionsGetToken = vi.fn<SessionMinter>();
const clerkClientMock = vi.fn<ClerkSdk["clerkClient"]>();

const nowMs = Date.UTC(2026, 6, 16, 12, 0, 0);
const nowSeconds = Math.floor(nowMs / 1000);
const subject = "user_native";
const sessionId = "sess_NativeLobby";
const clerkSecretKey = "sk_test_synthetic_native_lobby_secret";
const issuer = "https://test-clerk.example";
const sessionToken = "session.native.jwt";
const refreshedToken = "session.native.refreshed.jwt";
const expiredToken = "session.native.expired.jwt";
const convexToken = "convex.native.jwt";
const ingressSecret = "synthetic-ingress-secret-material-32+";
const signedToken = "signed.livekit.native.lobby.jwt";
const privateMarker = "synthetic-private-native-detail";
const callId = "callSessions-native";
const callVersion = 4;
const authorityRevision = 2;
const roomName = `st-lobby-test-${callId}-${authorityRevision}`;
const roomSid = "RM_native_lobby_1";
const identity = `remote-${subject}-device_native`;
const lobbyBody = {
  callId,
  expectedCallVersion: callVersion,
  expectedAuthorityRevision: authorityRevision,
};

const convexUrl = "https://fixture.convex.cloud";
const convexSiteUrl = "https://fixture.convex.site";
const mutationUrl = `${convexUrl}/api/mutation`;
const beginUrl = `${convexSiteUrl}/internal/livekit-lobby-begin`;

type BridgeCall = {
  url: string;
  authorization: string | null;
  path: string | null;
};

let provider: AdultLobbyMedia;
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
let bridgeCalls: BridgeCall[];

function claims(overrides: Record<string, unknown> = {}): VerifiedToken {
  return {
    __raw: sessionToken,
    iss: issuer,
    sub: subject,
    sid: sessionId,
    iat: nowSeconds - 10,
    nbf: nowSeconds - 10,
    exp: nowSeconds + 300,
    ...overrides,
  };
}

function acceptTokens(options: { session?: VerifiedToken; convex?: VerifiedToken } = {}) {
  verifyTokenMock.mockImplementation(async (token, verifyOptions) => {
    if (token === sessionToken) return options.session ?? claims();
    if (token === convexToken && verifyOptions?.audience === "convex") {
      return options.convex ?? claims({ __raw: convexToken, aud: "convex" });
    }
    throw Object.assign(new Error("synthetic token denial"), { reason: "token-invalid" });
  });
  sessionsGetToken.mockResolvedValue({ jwt: convexToken });
  clerkClientMock.mockResolvedValue({ sessions: { getToken: sessionsGetToken } });
}

function nativeRequest(body: unknown = lobbyBody, headers: Record<string, string> = {}): Request {
  return new Request("http://localhost/api/livekit/token", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function nativeBearerRequest(
  token: string = sessionToken,
  body: unknown = lobbyBody,
  headers: Record<string, string> = {},
): Request {
  return nativeRequest(body, { authorization: `Bearer ${token}`, ...headers });
}

function browserRequest(headers: Record<string, string> = {}): Request {
  return nativeRequest(lobbyBody, {
    origin: "http://localhost",
    "sec-fetch-site": "same-origin",
    ...headers,
  });
}

function authenticateBrowser() {
  const getToken = vi.fn(async () => convexToken);
  authMock.mockResolvedValue({
    userId: subject,
    sessionId,
    sessionClaims: { aud: "convex" },
    getToken,
  } as unknown as Awaited<ReturnType<typeof auth>>);
  return getToken;
}

function createProvider(): AdultLobbyMedia {
  return {
    serverUrl: "wss://synthetic.livekit.cloud",
    ensureRoom: vi.fn(async () => ({ roomSid, created: true })),
    discardRoom: vi.fn(async () => {}),
    signAccessToken: vi.fn(async ({ nowMs: signedAt }) => ({
      token: signedToken,
      expiresAt: signedAt + 300_000,
    })),
  };
}

function success(value: unknown) {
  return Response.json({ status: "success", value });
}

function convexError(code: string) {
  return Response.json({ status: "error", errorData: { code } }, { status: 560 });
}

function installBridge(options: { deny?: string } = {}) {
  fetchMock.mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const authorization = request.headers.get("authorization");

    if (request.url === mutationUrl) {
      const payload = JSON.parse(await request.text()) as {
        path: string;
        args: [Record<string, unknown>];
      };
      bridgeCalls.push({ url: request.url, authorization, path: payload.path });
      if (options.deny) return convexError(options.deny);
      if (payload.path === "lobbyTransport:request") {
        return success({
          stage: "provision",
          callId,
          role: "remote",
          roomName,
          roomSid: null,
        });
      }
      if (payload.path === "lobbyTransport:authorize") {
        return success({
          callId,
          role: "remote",
          roomName,
          roomSid,
          identity,
          version: callVersion + 1,
          authorityRevision,
        });
      }
      throw new Error(`unexpected synthetic mutation ${payload.path}`);
    }

    if (request.url === beginUrl) {
      const body = JSON.parse(await request.text()) as { roomSid: string };
      bridgeCalls.push({ url: request.url, authorization, path: "begin" });
      expect(body.roomSid).toBe(roomSid);
      return new Response(null, { status: 204 });
    }

    throw new Error(`unexpected synthetic fetch ${request.url}`);
  });
}

function handlerDependencies(overrides: TokenHandlerDependencies = {}): TokenHandlerDependencies {
  return {
    provider,
    fetchImpl: fetchMock,
    now: () => nowMs,
    clerk: { verifyToken: verifyTokenMock, clerkClient: clerkClientMock },
    ...overrides,
  };
}

function issue(request: Request, dependencies: TokenHandlerDependencies = handlerDependencies()) {
  return handleTokenRequest(request, dependencies);
}

async function expectDenied(response: Response, status: number, error: string): Promise<string> {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("pragma")).toBe("no-cache");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("vary")).toBe("authorization, cookie");
  const text = await response.text();
  expect(JSON.parse(text)).toEqual({ error });
  return text;
}

async function expectIssued(response: Response): Promise<string> {
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const text = await response.text();
  expect(JSON.parse(text)).toEqual({
    token: signedToken,
    serverUrl: "wss://synthetic.livekit.cloud",
    expiresAt: nowMs + 300_000,
  });
  return text;
}

function expectNoRemoteWork() {
  expect(fetchMock).not.toHaveBeenCalled();
  expect(provider.ensureRoom).not.toHaveBeenCalled();
  expect(provider.signAccessToken).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("LIVEKIT_URL", "wss://synthetic.livekit.cloud");
  vi.stubEnv("LIVEKIT_API_KEY", "lk_synthetic_key");
  vi.stubEnv("LIVEKIT_API_SECRET", "lk_synthetic_secret_material_32_chars");
  vi.stubEnv("LIVEKIT_LOBBY_INGRESS_SECRET", ingressSecret);
  vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", convexUrl);
  vi.stubEnv("CONVEX_SITE_URL", convexSiteUrl);
  vi.stubEnv("CLERK_SECRET_KEY", clerkSecretKey);
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);

  resetTokenRateLimitForTests();
  authMock.mockReset();
  verifyTokenMock.mockReset();
  sessionsGetToken.mockReset();
  clerkClientMock.mockReset();
  provider = createProvider();
  bridgeCalls = [];
  fetchMock = vi.fn<typeof fetch>();
  installBridge();
  acceptTokens();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.clearAllMocks();
  resetTokenRateLimitForTests();
});

describe("native bearer lobby authorization", () => {
  it("issues a lobby grant for a bearer-only request without an Origin or cookie", async () => {
    const text = await expectIssued(await issue(nativeBearerRequest()));

    expect(authMock).not.toHaveBeenCalled();
    expect(verifyTokenMock).toHaveBeenCalledWith(sessionToken, { secretKey: clerkSecretKey });
    expect(sessionsGetToken).toHaveBeenCalledWith(sessionId, "convex");
    expect(verifyTokenMock).toHaveBeenCalledWith(convexToken, {
      secretKey: clerkSecretKey,
      audience: "convex",
    });
    expect(provider.ensureRoom).toHaveBeenCalledWith({ roomName });
    expect(provider.signAccessToken).toHaveBeenCalledWith({
      roomName,
      identity,
      nowMs,
    });

    const mutations = bridgeCalls.filter((call) => call.url === mutationUrl);
    expect(mutations.map((call) => call.authorization)).toEqual([
      `Bearer ${convexToken}`,
      `Bearer ${convexToken}`,
    ]);
    const begin = bridgeCalls.find((call) => call.url === beginUrl);
    expect(begin).toEqual({
      url: beginUrl,
      authorization: `Bearer ${ingressSecret}`,
      path: "begin",
    });
    for (const marker of [
      sessionToken,
      convexToken,
      ingressSecret,
      clerkSecretKey,
      roomSid,
      identity,
      subject,
    ]) {
      expect(text).not.toContain(marker);
    }
  });

  it("uses an already Convex-audience bearer without minting a second token", async () => {
    acceptTokens({ session: claims({ aud: "convex" }) });
    await expectIssued(await issue(nativeBearerRequest()));

    expect(sessionsGetToken).not.toHaveBeenCalled();
    expect(verifyTokenMock).toHaveBeenCalledTimes(1);
    expect(verifyTokenMock).toHaveBeenCalledWith(sessionToken, { secretKey: clerkSecretKey });
    const mutations = bridgeCalls.filter((call) => call.url === mutationUrl);
    expect(mutations.map((call) => call.authorization)).toEqual([
      `Bearer ${sessionToken}`,
      `Bearer ${sessionToken}`,
    ]);
  });

  it("accepts matching same-origin metadata on a bearer request", async () => {
    await expectIssued(
      await issue(
        nativeBearerRequest(sessionToken, lobbyBody, {
          origin: "http://localhost",
          "sec-fetch-site": "same-origin",
        }),
      ),
    );
  });

  it("does not infer native from a missing Origin without a bearer", async () => {
    authenticateBrowser();
    await expectDenied(await issue(nativeRequest()), 403, "origin_rejected");
    expect(verifyTokenMock).not.toHaveBeenCalled();
    expect(sessionsGetToken).not.toHaveBeenCalled();
    expectNoRemoteWork();
  });

  it("keeps the browser cookie flow working with strict Origin checks", async () => {
    const getToken = authenticateBrowser();
    await expectIssued(await issue(browserRequest()));

    expect(authMock).toHaveBeenCalledTimes(1);
    expect(getToken).toHaveBeenCalled();
    expect(verifyTokenMock).not.toHaveBeenCalled();
    expect(sessionsGetToken).not.toHaveBeenCalled();
    const mutations = bridgeCalls.filter((call) => call.url === mutationUrl);
    expect(mutations.map((call) => call.authorization)).toEqual([
      `Bearer ${convexToken}`,
      `Bearer ${convexToken}`,
    ]);
  });

  it.each([
    ["foreign Origin", { origin: "https://attacker.example" }],
    ["opaque Origin", { origin: "null" }],
    ["cross-site fetch metadata", { "sec-fetch-site": "cross-site" }],
    ["same-site fetch metadata", { "sec-fetch-site": "same-site" }],
    ["none fetch metadata", { "sec-fetch-site": "none" }],
  ])("rejects a bearer request with %s", async (_label, headers) => {
    await expectDenied(
      await issue(nativeBearerRequest(sessionToken, lobbyBody, headers)),
      403,
      "origin_rejected",
    );
    expect(verifyTokenMock).not.toHaveBeenCalled();
    expectNoRemoteWork();
  });

  it("rejects mixed cookie and bearer credentials without selecting one", async () => {
    authenticateBrowser();
    await expectDenied(
      await issue(
        nativeBearerRequest(sessionToken, lobbyBody, {
          cookie: "__session=synthetic-browser-cookie",
        }),
      ),
      401,
      "unauthorized",
    );
    expect(authMock).not.toHaveBeenCalled();
    expect(verifyTokenMock).not.toHaveBeenCalled();
    expectNoRemoteWork();
  });

  it("rejects a browser cookie plus a malformed bearer instead of falling back", async () => {
    authenticateBrowser();
    for (const authorization of ["Basic dXNlcjpwYXNz", "Bearer  spaced", "Bearer"]) {
      await expectDenied(
        await issue(
          nativeRequest(lobbyBody, {
            authorization,
            cookie: "__session=synthetic-browser-cookie",
          }),
        ),
        401,
        "unauthorized",
      );
    }
    expect(authMock).not.toHaveBeenCalled();
    expect(verifyTokenMock).not.toHaveBeenCalled();
    expectNoRemoteWork();
  });
});

describe("native bearer token verification and session binding", () => {
  it.each([
    ["wrong issuer", claims({ iss: "https://other-clerk.example" })],
    ["missing sid", claims({ sid: undefined })],
    ["missing subject", claims({ sub: undefined })],
    ["non-session sid", claims({ sid: "session_NativeLobby" })],
    ["expired lifetime", claims({ exp: nowSeconds - 10 })],
    ["non-integer issued-at", claims({ iat: nowSeconds - 1.5 })],
  ])("denies a %s bearer before any provider work", async (_label, verification) => {
    verifyTokenMock.mockResolvedValue(verification);
    await expectDenied(await issue(nativeBearerRequest()), 401, "unauthorized");
    expect(sessionsGetToken).not.toHaveBeenCalled();
    expectNoRemoteWork();
  });

  it("denies a bearer rejected by the verifier without leaking detail", async () => {
    verifyTokenMock.mockRejectedValue(
      Object.assign(new Error(privateMarker), { reason: "token-invalid-signature" }),
    );
    const text = await expectDenied(await issue(nativeBearerRequest()), 401, "unauthorized");
    expect(text).not.toContain(privateMarker);
    expectNoRemoteWork();
  });

  it("denies a verified payload that is not an object", async () => {
    verifyTokenMock.mockResolvedValue("synthetic-unverified-payload" as unknown as VerifiedToken);
    await expectDenied(await issue(nativeBearerRequest()), 401, "unauthorized");
    expectNoRemoteWork();
  });

  it.each([
    ["wrong audience", claims({ aud: "another-app" })],
    ["missing audience", claims({ sid: sessionId })],
    ["missing sid", claims({ aud: "convex", sid: undefined })],
    ["sid from another session", claims({ aud: "convex", sid: "sess_OtherSession" })],
    ["subject from another adult", claims({ aud: "convex", sub: "user_other" })],
    ["wrong issuer", claims({ aud: "convex", iss: "https://other-clerk.example" })],
    ["expired lifetime", claims({ aud: "convex", exp: nowSeconds - 10 })],
  ])("denies a minted Convex token with %s", async (_label, convexClaims) => {
    acceptTokens({ convex: convexClaims });
    await expectDenied(await issue(nativeBearerRequest()), 401, "unauthorized");
    expect(sessionsGetToken).toHaveBeenCalledWith(sessionId, "convex");
    expectNoRemoteWork();
  });

  it("rejects an envelope containing otherwise valid bearer claims", async () => {
    verifyTokenMock.mockResolvedValueOnce({ data: claims() } as unknown as VerifiedToken);
    await expectDenied(await issue(nativeBearerRequest()), 401, "unauthorized");
    expect(sessionsGetToken).not.toHaveBeenCalled();
    expectNoRemoteWork();
  });

  it.each([
    ["token-verification-failed", 401, "unauthorized"],
    ["jwk-remote-failed-to-load", 503, "media_authorization_unavailable"],
  ])("maps a minted token verifier rejection (%s) to %s", async (reason, status, code) => {
    verifyTokenMock
      .mockResolvedValueOnce(claims())
      .mockRejectedValueOnce(Object.assign(new Error(privateMarker), { reason }));
    const text = await expectDenied(await issue(nativeBearerRequest()), status, code);
    expect(text).not.toContain(privateMarker);
    expect(sessionsGetToken).toHaveBeenCalledWith(sessionId, "convex");
    expect(verifyTokenMock).toHaveBeenCalledTimes(2);
    expectNoRemoteWork();
  });

  it("fails closed when the Convex token cannot be minted", async () => {
    sessionsGetToken.mockRejectedValue(new Error(privateMarker));
    const text = await expectDenied(
      await issue(nativeBearerRequest()),
      503,
      "media_authorization_unavailable",
    );
    expect(text).not.toContain(privateMarker);
    expectNoRemoteWork();
  });

  it("fails closed when the Clerk client is unavailable", async () => {
    clerkClientMock.mockRejectedValue(new Error(privateMarker));
    await expectDenied(await issue(nativeBearerRequest()), 503, "media_authorization_unavailable");
    expectNoRemoteWork();
  });

  it("fails closed when the Clerk SDK is not available to the handler", async () => {
    await expectDenied(
      await issue(nativeBearerRequest(), handlerDependencies({ clerk: null })),
      503,
      "media_authorization_unavailable",
    );
    expect(verifyTokenMock).not.toHaveBeenCalled();
    expectNoRemoteWork();
  });

  it("fails closed when the minted token is malformed", async () => {
    sessionsGetToken.mockResolvedValue({ jwt: "" });
    await expectDenied(await issue(nativeBearerRequest()), 503, "media_authorization_unavailable");
    expectNoRemoteWork();
  });

  it("accepts a refreshed bearer after an expired token is denied", async () => {
    verifyTokenMock.mockImplementation(async (token, verifyOptions) => {
      if (token === expiredToken) {
        throw Object.assign(new Error("synthetic expired"), { reason: "token-expired" });
      }
      if (token === refreshedToken) return claims({ __raw: refreshedToken, iat: nowSeconds - 1 });
      if (token === convexToken && verifyOptions?.audience === "convex") {
        return claims({ __raw: convexToken, aud: "convex" });
      }
      throw Object.assign(new Error("synthetic token denial"), { reason: "token-invalid" });
    });
    sessionsGetToken.mockResolvedValue({ jwt: convexToken });
    clerkClientMock.mockResolvedValue({ sessions: { getToken: sessionsGetToken } });

    await expectDenied(await issue(nativeBearerRequest(expiredToken)), 401, "unauthorized");
    expectNoRemoteWork();

    await expectIssued(await issue(nativeBearerRequest(refreshedToken)));
    expect(sessionsGetToken).toHaveBeenCalledWith(sessionId, "convex");
  });

  it("fails closed with APP_ENV outside development/test before verification", async () => {
    for (const environment of ["production", "preview", undefined]) {
      vi.stubEnv("APP_ENV", environment);
      await expectDenied(await issue(nativeBearerRequest()), 404, "not_found");
      expect(verifyTokenMock).not.toHaveBeenCalled();
      expect(sessionsGetToken).not.toHaveBeenCalled();
      expectNoRemoteWork();
    }
  });

  it.each([
    ["secret key", "CLERK_SECRET_KEY"],
    ["issuer", "CLERK_JWT_ISSUER_DOMAIN"],
    ["provider key", "LIVEKIT_API_KEY"],
    ["provider secret", "LIVEKIT_API_SECRET"],
    ["convex url", "NEXT_PUBLIC_CONVEX_URL"],
    ["ingress secret", "LIVEKIT_LOBBY_INGRESS_SECRET"],
  ])("fails closed when %s is unavailable", async (_label, key) => {
    vi.stubEnv(key, "");
    await expectDenied(await issue(nativeBearerRequest()), 503, "media_authorization_unavailable");
    expectNoRemoteWork();
  });
});

describe("native bearer request-shape and rate controls", () => {
  it.each([
    ["unknown participant field", { ...lobbyBody, roomSid: "RM_client_selected" }],
    ["client role", { ...lobbyBody, role: "nearby" }],
    ["client identity", { ...lobbyBody, identity: "remote-attacker" }],
    ["client call version string", { ...lobbyBody, expectedCallVersion: "4" }],
    ["client authority revision fraction", { ...lobbyBody, expectedAuthorityRevision: 2.5 }],
    ["legacy session mixed in", { ...lobbyBody, sessionId: "chapter_123-abc" }],
  ])("rejects a %s before verification", async (_label, body) => {
    await expectDenied(
      await issue(nativeBearerRequest(sessionToken, body)),
      400,
      "invalid_request",
    );
    expect(verifyTokenMock).not.toHaveBeenCalled();
    expectNoRemoteWork();
  });

  it("keeps the legacy caller-selected session denial", async () => {
    await expectDenied(
      await issue(nativeBearerRequest(sessionToken, { sessionId: "chapter_123-abc" })),
      503,
      "media_authorization_unavailable",
    );
    expect(verifyTokenMock).not.toHaveBeenCalled();
    expectNoRemoteWork();
  });

  it("rejects an unsupported content type before verification", async () => {
    await expectDenied(
      await issue(nativeBearerRequest(sessionToken, lobbyBody, { "content-type": "text/plain" })),
      415,
      "unsupported_media_type",
    );
    expect(verifyTokenMock).not.toHaveBeenCalled();
    expectNoRemoteWork();
  });

  it("rejects an oversize body before verification", async () => {
    const response = await issue(
      nativeBearerRequest(sessionToken, { ...lobbyBody, padding: "x".repeat(2_048) }),
    );
    await expectDenied(response, 413, "payload_too_large");
    expect(verifyTokenMock).not.toHaveBeenCalled();
    expectNoRemoteWork();
  });

  it("rejects malformed json before verification", async () => {
    await expectDenied(
      await issue(nativeBearerRequest(sessionToken, "{not-json")),
      400,
      "invalid_json",
    );
    expect(verifyTokenMock).not.toHaveBeenCalled();
    expectNoRemoteWork();
  });

  it("rate limits the verified subject before minting or provider work", async () => {
    for (let index = 0; index < tokenSubjectWindowLimit; index += 1) {
      expect(
        consumeTokenRateLimit(
          tokenRateLimitKey("subject", `${subject}\u0000${sessionId}`),
          tokenSubjectWindowLimit,
          nowMs,
        ),
      ).toEqual({ allowed: true });
    }
    const response = await issue(nativeBearerRequest());
    await expectDenied(response, 429, "rate_limited");
    expect(response.headers.get("retry-after")).toBe("60");
    expect(verifyTokenMock).toHaveBeenCalledTimes(1);
    expect(sessionsGetToken).not.toHaveBeenCalled();
    expectNoRemoteWork();
  });

  it("rate limits the client address before verifying credentials", async () => {
    for (let index = 0; index < tokenClientWindowLimit; index += 1) {
      expect(
        consumeTokenRateLimit(
          tokenRateLimitKey("client", "unknown"),
          tokenClientWindowLimit,
          nowMs,
        ),
      ).toEqual({ allowed: true });
    }
    const response = await issue(nativeBearerRequest());
    await expectDenied(response, 429, "rate_limited");
    expect(response.headers.get("retry-after")).toBe("60");
    expect(verifyTokenMock).not.toHaveBeenCalled();
    expectNoRemoteWork();
  });

  it("maps a Convex participant denial to a redacted denial without signing", async () => {
    installBridge({ deny: "call_transport_denied" });
    const text = await expectDenied(
      await issue(nativeBearerRequest()),
      403,
      "media_authorization_denied",
    );
    for (const marker of [sessionToken, convexToken, ingressSecret, privateMarker, identity]) {
      expect(text).not.toContain(marker);
    }
    expect(provider.ensureRoom).not.toHaveBeenCalled();
    expect(provider.signAccessToken).not.toHaveBeenCalled();
  });

  it("never logs raw credentials or signed material", () => {
    const source = readFileSync(
      new URL("../app/api/livekit/token/authorize.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toMatch(/console\.(?:log|info|warn|error|debug)/);
    expect(source).not.toMatch(/process\.(?:stdout|stderr)/);
  });
});
