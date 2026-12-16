import { readFileSync } from "node:fs";
import { auth } from "@clerk/nextjs/server";
import { TokenVerifier, type VideoGrant } from "livekit-server-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  handleTokenRequest,
  type ClerkSdk,
  type TokenHandlerDependencies,
} from "../app/api/livekit/token/authorize";
import {
  chapterJoinTokenTtlSeconds,
  createLiveKitChapterJoinProvider,
  isCanonicalChapterJoinTarget,
  readChapterAccessConfig,
  readLiveKitChapterJoinConfig,
  type ChapterAccessTokenFactory,
  type ChapterJoinMedia,
  type LiveKitChapterJoinConfig,
} from "../app/api/livekit/token/chapter";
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
const subject = "user_chapter";
const sessionId = "sess_ChapterJoin";
const clerkSecretKey = "sk_test_synthetic_chapter_join_secret";
const issuer = "https://test-clerk.example";
const sessionToken = "session.chapter.jwt";
const convexToken = "convex.chapter.jwt";
const signedToken = "signed.livekit.chapter.join.jwt";
const privateMarker = "synthetic-private-chapter-detail";
const ingressSecret = "synthetic-ingress-secret-material-32+";
const callId = "callSessions-chapterJoin";
const callVersion = 7;
const authorityRevision = 3;
const roomName = `st-chapter-test-${"a".repeat(40)}`;
const roomSid = "RM_chapter_join_1";
const remoteIdentity = `chapter-remote-${"b".repeat(40)}`;
const childIdentity = `chapter-child-${"c".repeat(40)}`;
const chapterBody = {
  purpose: "chapter",
  callId,
  expectedCallVersion: callVersion,
  expectedAuthorityRevision: authorityRevision,
};
const lobbyBody = {
  callId,
  expectedCallVersion: callVersion,
  expectedAuthorityRevision: authorityRevision,
};
const convexUrl = "https://fixture.convex.cloud";
const convexSiteUrl = "https://fixture.convex.site";
const actionUrl = `${convexUrl}/api/action`;
const mutationUrl = `${convexUrl}/api/mutation`;
const beginUrl = `${convexSiteUrl}/internal/livekit-lobby-begin`;

type ActionCall = {
  url: string;
  authorization: string | null;
  path: unknown;
  args: unknown;
  format: unknown;
};

type ActionReply =
  | { kind: "success"; value: unknown }
  | { kind: "error"; code?: string }
  | { kind: "malformed"; body: string }
  | { kind: "status"; status: number }
  | { kind: "hang" }
  | { kind: "reject"; error: Error };

let chapterProvider: ChapterJoinMedia;
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
let actionCalls: ActionCall[];
let actionReply: ActionReply;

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

function acceptTokens(options: { session?: VerifiedToken } = {}) {
  verifyTokenMock.mockImplementation(async (token, verifyOptions) => {
    if (token === sessionToken) return options.session ?? claims();
    if (token === convexToken && verifyOptions?.audience === "convex") {
      return claims({ __raw: convexToken, aud: "convex" });
    }
    throw Object.assign(new Error("synthetic token denial"), { reason: "token-invalid" });
  });
  sessionsGetToken.mockResolvedValue({ jwt: convexToken });
  clerkClientMock.mockResolvedValue({ sessions: { getToken: sessionsGetToken } });
}

function createChapterProvider(): ChapterJoinMedia {
  return {
    serverUrl: "wss://synthetic.livekit.cloud",
    signJoinToken: vi.fn(async ({ nowMs: signedAt }) => ({
      token: signedToken,
      expiresAt: signedAt + chapterJoinTokenTtlSeconds * 1000,
    })),
  };
}

function access(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    callId,
    version: callVersion,
    authorityRevision,
    role: "remote",
    roomName,
    roomSid,
    identity: remoteIdentity,
    ...overrides,
  };
}

function chapterRequest(
  body: unknown = chapterBody,
  headers: Record<string, string | undefined> = {},
): Request {
  const merged: Record<string, string> = { "content-type": "application/json" };
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) delete merged[key];
    else merged[key] = value;
  }
  return new Request("http://localhost/api/livekit/token", {
    method: "POST",
    headers: merged,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function browserRequest(
  body: unknown = chapterBody,
  headers: Record<string, string | undefined> = {},
): Request {
  return chapterRequest(body, {
    origin: "http://localhost",
    "sec-fetch-site": "same-origin",
    ...headers,
  });
}

function nativeRequest(
  body: unknown = chapterBody,
  headers: Record<string, string | undefined> = {},
): Request {
  return chapterRequest(body, { authorization: `Bearer ${sessionToken}`, ...headers });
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

function handlerDependencies(overrides: TokenHandlerDependencies = {}): TokenHandlerDependencies {
  return {
    chapterProvider,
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
  expect(response.headers.get("pragma")).toBe("no-cache");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  const text = await response.text();
  const body = JSON.parse(text) as Record<string, unknown>;
  expect(body).toEqual({
    token: signedToken,
    serverUrl: "wss://synthetic.livekit.cloud",
    expiresAt: nowMs + chapterJoinTokenTtlSeconds * 1000,
  });
  expect(Object.keys(body).sort()).toEqual(["expiresAt", "serverUrl", "token"]);
  return text;
}

function expectNoChapterWork() {
  expect(fetchMock).not.toHaveBeenCalled();
  expect(chapterProvider.signJoinToken).not.toHaveBeenCalled();
}

function expectNoSigning() {
  expect(chapterProvider.signJoinToken).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("LIVEKIT_URL", "wss://synthetic.livekit.cloud");
  vi.stubEnv("LIVEKIT_API_KEY", "lk_synthetic_key");
  vi.stubEnv("LIVEKIT_API_SECRET", "lk_synthetic_secret_material_32_chars");
  vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", convexUrl);
  vi.stubEnv("CONVEX_SITE_URL", convexSiteUrl);
  vi.stubEnv("LIVEKIT_LOBBY_INGRESS_SECRET", "");
  vi.stubEnv("CLERK_SECRET_KEY", clerkSecretKey);
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);

  resetTokenRateLimitForTests();
  authMock.mockReset();
  verifyTokenMock.mockReset();
  sessionsGetToken.mockReset();
  clerkClientMock.mockReset();
  actionCalls = [];
  actionReply = { kind: "success", value: access() };
  chapterProvider = createChapterProvider();
  fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const request = new Request(input, init);
    const payload = JSON.parse(await request.text()) as {
      path: unknown;
      args: unknown;
      format: unknown;
    };
    actionCalls.push({
      url: request.url,
      authorization: request.headers.get("authorization"),
      path: payload.path,
      args: payload.args,
      format: payload.format,
    });
    const reply = actionReply;
    switch (reply.kind) {
      case "success":
        return Response.json({ status: "success", value: reply.value });
      case "error":
        return Response.json(
          {
            status: "error",
            errorData: reply.code === undefined ? {} : { code: reply.code },
          },
          { status: 560 },
        );
      case "malformed":
        return new Response(reply.body, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      case "status":
        return new Response(null, { status: reply.status });
      case "hang":
        return new Promise<Response>(() => undefined);
      case "reject":
        throw reply.error;
    }
  });
  acceptTokens();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.clearAllMocks();
  resetTokenRateLimitForTests();
});

describe("chapter join token request contract", () => {
  it("issues a browser chapter join for an explicit purpose and a current call revision", async () => {
    const getToken = authenticateBrowser();
    const text = await expectIssued(await issue(browserRequest()));

    expect(authMock).toHaveBeenCalledTimes(1);
    expect(getToken).toHaveBeenCalled();
    expect(verifyTokenMock).not.toHaveBeenCalled();
    expect(actionCalls).toEqual([
      {
        url: actionUrl,
        authorization: `Bearer ${convexToken}`,
        path: "chapterAccess:authorize",
        args: [
          {
            callId,
            expectedCallVersion: callVersion,
            expectedAuthorityRevision: authorityRevision,
          },
        ],
        format: "convex_encoded_json",
      },
    ]);
    expect(
      Object.keys((actionCalls[0]?.args as Record<string, unknown>[])[0] ?? {}).sort(),
    ).toEqual(["callId", "expectedAuthorityRevision", "expectedCallVersion"]);
    expect(chapterProvider.signJoinToken).toHaveBeenCalledWith({
      environment: "test",
      roomName,
      role: "remote",
      identity: remoteIdentity,
      nowMs,
    });
    for (const marker of [
      sessionToken,
      convexToken,
      callId,
      roomName,
      roomSid,
      remoteIdentity,
      subject,
      privateMarker,
    ]) {
      expect(text).not.toContain(marker);
    }
  });

  it("issues a native bearer chapter join without an Origin or cookie", async () => {
    const text = await expectIssued(await issue(nativeRequest()));

    expect(authMock).not.toHaveBeenCalled();
    expect(verifyTokenMock).toHaveBeenCalledWith(sessionToken, { secretKey: clerkSecretKey });
    expect(sessionsGetToken).toHaveBeenCalledWith(sessionId, "convex");
    expect(verifyTokenMock).toHaveBeenCalledWith(convexToken, {
      secretKey: clerkSecretKey,
      audience: "convex",
    });
    expect(actionCalls[0]?.authorization).toBe(`Bearer ${convexToken}`);
    expect(chapterProvider.signJoinToken).toHaveBeenCalledWith({
      environment: "test",
      roomName,
      role: "remote",
      identity: remoteIdentity,
      nowMs,
    });
    expect(text).not.toContain(subject);
  });

  it("accepts an already Convex-audience native bearer without minting", async () => {
    acceptTokens({ session: claims({ aud: "convex" }) });
    await expectIssued(await issue(nativeRequest()));

    expect(sessionsGetToken).not.toHaveBeenCalled();
    expect(verifyTokenMock).toHaveBeenCalledTimes(1);
    expect(actionCalls[0]?.authorization).toBe(`Bearer ${sessionToken}`);
  });

  it("issues the child role with the server-allocated child identity", async () => {
    authenticateBrowser();
    actionReply = {
      kind: "success",
      value: access({ role: "child", identity: childIdentity }),
    };
    await expectIssued(await issue(browserRequest()));

    expect(chapterProvider.signJoinToken).toHaveBeenCalledWith({
      environment: "test",
      roomName,
      role: "child",
      identity: childIdentity,
      nowMs,
    });
  });

  it("does not treat a purpose-free chapter-shaped body as a chapter request", async () => {
    authenticateBrowser();
    await expectDenied(
      await issue(browserRequest(lobbyBody)),
      503,
      "media_authorization_unavailable",
    );
    expect(actionCalls).toHaveLength(0);
    expectNoChapterWork();
  });

  it.each([
    ["an explicit lobby purpose", { ...lobbyBody, purpose: "lobby" }],
    ["an unknown purpose", { ...lobbyBody, purpose: "story" }],
    ["a numeric purpose", { ...lobbyBody, purpose: 1 }],
    ["a null purpose", { ...lobbyBody, purpose: null }],
    ["a missing call id", { ...chapterBody, callId: undefined }],
    ["an unsafe call id", { ...chapterBody, callId: "bad call id" }],
    ["missing versions", { purpose: "chapter", callId }],
    ["a string call version", { ...chapterBody, expectedCallVersion: "7" }],
    ["a fractional authority revision", { ...chapterBody, expectedAuthorityRevision: 3.5 }],
    ["a client-selected role", { ...chapterBody, role: "child" }],
    ["a client-selected identity", { ...chapterBody, identity: childIdentity }],
    ["a client-selected room", { ...chapterBody, roomName }],
    ["a client-selected room SID", { ...chapterBody, roomSid }],
    ["a client-selected token", { ...chapterBody, token: "forged" }],
    ["a legacy session mixed in", { ...chapterBody, sessionId: "chapter_123-abc" }],
  ])("rejects %s before any remote work", async (_label, body) => {
    await expectDenied(await issue(nativeRequest(body)), 400, "invalid_request");
    expect(authMock).not.toHaveBeenCalled();
    expect(verifyTokenMock).not.toHaveBeenCalled();
    expectNoChapterWork();
  });

  it("keeps every legacy caller-selected session denial", async () => {
    authenticateBrowser();
    await expectDenied(
      await issue(browserRequest({ sessionId: "chapter_123-abc" })),
      503,
      "media_authorization_unavailable",
    );
    await expectDenied(
      await issue(nativeRequest({ sessionId: "chapter_123-abc" })),
      503,
      "media_authorization_unavailable",
    );
    expect(verifyTokenMock).not.toHaveBeenCalled();
    expectNoChapterWork();
  });

  it.each([
    ["missing", undefined],
    ["text", "text/plain"],
    ["form", "application/x-www-form-urlencoded"],
    ["json with foreign charset", "application/json; charset=iso-8859-1"],
  ])("rejects a %s content type before chapter work", async (_label, contentType) => {
    authenticateBrowser();
    await expectDenied(
      await issue(browserRequest(chapterBody, { "content-type": contentType })),
      415,
      "unsupported_media_type",
    );
    expectNoChapterWork();
  });

  it("rejects malformed and oversize JSON bodies", async () => {
    authenticateBrowser();
    await expectDenied(await issue(browserRequest("{not-json")), 400, "invalid_json");
    await expectDenied(
      await issue(browserRequest({ ...chapterBody, padding: "x".repeat(2_048) })),
      413,
      "payload_too_large",
    );
    expectNoChapterWork();
  });

  it.each([
    ["a foreign Origin", { origin: "https://attacker.example" }],
    ["an opaque Origin", { origin: "null" }],
    ["cross-site fetch metadata", { "sec-fetch-site": "cross-site" }],
    ["same-site fetch metadata", { "sec-fetch-site": "same-site" }],
    ["none fetch metadata", { "sec-fetch-site": "none" }],
  ])("rejects a browser request with %s", async (_label, headers) => {
    authenticateBrowser();
    await expectDenied(
      await issue(browserRequest(chapterBody, headers as Record<string, string>)),
      403,
      "origin_rejected",
    );
    expectNoChapterWork();
  });

  it.each([
    ["a foreign Origin", { origin: "https://attacker.example" }],
    ["cross-site fetch metadata", { "sec-fetch-site": "cross-site" }],
  ])("rejects a bearer request with %s", async (_label, headers) => {
    await expectDenied(
      await issue(nativeRequest(chapterBody, headers as Record<string, string>)),
      403,
      "origin_rejected",
    );
    expect(verifyTokenMock).not.toHaveBeenCalled();
    expectNoChapterWork();
  });

  it("rejects mixed cookie and bearer credentials without selecting one", async () => {
    authenticateBrowser();
    await expectDenied(
      await issue(nativeRequest(chapterBody, { cookie: "__session=synthetic-browser-cookie" })),
      401,
      "unauthorized",
    );
    expect(authMock).not.toHaveBeenCalled();
    expect(verifyTokenMock).not.toHaveBeenCalled();
    expectNoChapterWork();
  });

  it.each(["Basic dXNlcjpwYXNz", "Bearer  spaced", "Bearer"])(
    "rejects the malformed bearer %s instead of falling back to the cookie",
    async (authorization) => {
      authenticateBrowser();
      await expectDenied(
        await issue(chapterRequest(chapterBody, { authorization })),
        401,
        "unauthorized",
      );
      expect(authMock).not.toHaveBeenCalled();
      expectNoChapterWork();
    },
  );

  it.each(["production", "preview", "staging", undefined])(
    "fails closed before chapter authorization when APP_ENV is %s",
    async (environment) => {
      vi.stubEnv("APP_ENV", environment as string | undefined);
      await expectDenied(await issue(nativeRequest()), 404, "not_found");
      expect(verifyTokenMock).not.toHaveBeenCalled();
      expect(sessionsGetToken).not.toHaveBeenCalled();
      expectNoChapterWork();
    },
  );

  it.each([
    ["the Convex URL", "NEXT_PUBLIC_CONVEX_URL"],
    ["the LiveKit URL", "LIVEKIT_URL"],
    ["the LiveKit key", "LIVEKIT_API_KEY"],
    ["the LiveKit secret", "LIVEKIT_API_SECRET"],
  ])("fails closed when %s is unavailable", async (_label, key) => {
    vi.stubEnv(key, "");
    await expectDenied(await issue(nativeRequest()), 503, "media_authorization_unavailable");
    expectNoChapterWork();
  });

  it.each([
    ["the Clerk secret", "CLERK_SECRET_KEY"],
    ["the Clerk issuer", "CLERK_JWT_ISSUER_DOMAIN"],
  ])("fails closed for a bearer when %s is unavailable", async (_label, key) => {
    vi.stubEnv(key, "");
    await expectDenied(await issue(nativeRequest()), 503, "media_authorization_unavailable");
    expectNoChapterWork();
  });

  it("denies a chapter join when Clerk rejects the minted Convex token", async () => {
    verifyTokenMock
      .mockResolvedValueOnce(claims())
      .mockRejectedValueOnce(
        Object.assign(new Error(privateMarker), { reason: "token-invalid-signature" }),
      );
    await expectDenied(await issue(nativeRequest()), 401, "unauthorized");
    expect(sessionsGetToken).toHaveBeenCalledWith(sessionId, "convex");
    expect(verifyTokenMock).toHaveBeenCalledTimes(2);
    expectNoChapterWork();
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
    const response = await issue(nativeRequest());
    await expectDenied(response, 429, "rate_limited");
    expect(response.headers.get("retry-after")).toBe("60");
    expect(verifyTokenMock).not.toHaveBeenCalled();
    expectNoChapterWork();
  });

  it("rate limits the verified subject before chapter authorization", async () => {
    for (let index = 0; index < tokenSubjectWindowLimit; index += 1) {
      expect(
        consumeTokenRateLimit(
          tokenRateLimitKey("subject", `${subject}\u0000${sessionId}`),
          tokenSubjectWindowLimit,
          nowMs,
        ),
      ).toEqual({ allowed: true });
    }
    const response = await issue(nativeRequest());
    await expectDenied(response, 429, "rate_limited");
    expect(response.headers.get("retry-after")).toBe("60");
    expect(verifyTokenMock).toHaveBeenCalledTimes(1);
    expect(sessionsGetToken).not.toHaveBeenCalled();
    expectNoChapterWork();
  });

  it("rate limits a browser session before chapter authorization", async () => {
    authenticateBrowser();
    for (let index = 0; index < tokenSubjectWindowLimit; index += 1) {
      expect(
        consumeTokenRateLimit(
          tokenRateLimitKey("subject", `${subject}\u0000${sessionId}`),
          tokenSubjectWindowLimit,
          nowMs,
        ),
      ).toEqual({ allowed: true });
    }
    const response = await issue(browserRequest());
    await expectDenied(response, 429, "rate_limited");
    expectNoChapterWork();
  });
});

describe("chapter access action authorization", () => {
  it.each([
    ["a stale call version", { version: callVersion + 1 }],
    ["a stale authority revision", { authorityRevision: authorityRevision + 1 }],
    ["a call from another binding", { callId: "callSessions-other" }],
  ])("denies %s without signing", async (_label, overrides) => {
    actionReply = { kind: "success", value: access(overrides) };
    const text = await expectDenied(
      await issue(nativeRequest()),
      409,
      "media_authorization_conflict",
    );
    expectNoSigning();
    for (const marker of [convexToken, callId, roomName, roomSid, remoteIdentity, sessionToken]) {
      expect(text).not.toContain(marker);
    }
  });

  it.each([
    ["a remote role with the child identity", { role: "remote", identity: childIdentity }],
    ["a child role with the remote identity", { role: "child", identity: remoteIdentity }],
    ["a lobby participant identity", { identity: `remote-${subject}` }],
    ["a supervisor identity", { identity: "nearby-synthetic-adult" }],
    ["a room from another environment", { roomName: `st-chapter-development-${"a".repeat(40)}` }],
    ["a production room name", { roomName: `st-chapter-production-${"a".repeat(40)}` }],
    ["a lobby room name", { roomName: `st-lobby-test-${"a".repeat(40)}` }],
    ["a short room digest", { roomName: `st-chapter-test-${"a".repeat(39)}` }],
  ])("denies %s without signing", async (_label, overrides) => {
    actionReply = { kind: "success", value: access(overrides) };
    await expectDenied(await issue(nativeRequest()), 503, "media_authorization_unavailable");
    expectNoSigning();
  });

  it.each([
    ["a missing identity", { identity: undefined }],
    ["an extra role field", { permissions: { canPublish: true } }],
    ["a role outside the chapter vocabulary", { role: "nearby" }],
    ["a string version", { version: String(callVersion) }],
    ["a null room SID", { roomSid: null }],
    ["an unsafe room SID", { roomSid: "not a room sid" }],
    ["a null value", null],
    ["an array value", []],
  ])("denies a malformed action result with %s", async (_label, overrides) => {
    actionReply =
      overrides === null || Array.isArray(overrides)
        ? { kind: "success", value: overrides }
        : { kind: "success", value: access(overrides as Record<string, unknown>) };
    await expectDenied(await issue(nativeRequest()), 503, "media_authorization_unavailable");
    expectNoSigning();
  });

  it.each([
    ["a version conflict", "chapter_access_version_conflict", 409, "media_authorization_conflict"],
    ["an authority change", "chapter_media_authority_changed", 409, "media_authorization_conflict"],
    ["a readiness conflict", "chapter_access_conflict", 409, "media_authorization_conflict"],
    [
      "an unavailable authority",
      "chapter_access_unavailable",
      503,
      "media_authorization_unavailable",
    ],
    ["an unavailable call store", "calls_unavailable", 503, "media_authorization_unavailable"],
    ["a participant denial", "call_access_denied", 403, "media_authorization_denied"],
    ["a closure denial", "chapter_media_closure_unconfirmed", 403, "media_authorization_denied"],
    ["an unknown denial", "synthetic_unknown_code", 403, "media_authorization_denied"],
  ])("maps %s without signing", async (_label, code, status, error) => {
    actionReply = { kind: "error", code };
    await expectDenied(await issue(nativeRequest()), status, error);
    expectNoSigning();
  });

  it("maps an error envelope without a code to unavailable", async () => {
    actionReply = { kind: "error" };
    await expectDenied(await issue(nativeRequest()), 503, "media_authorization_unavailable");
    expectNoSigning();
  });

  it.each([401, 403])("maps a Convex HTTP %s to a redacted denial", async (status) => {
    actionReply = { kind: "status", status };
    await expectDenied(await issue(nativeRequest()), 403, "media_authorization_denied");
    expectNoSigning();
  });

  it.each([204, 400, 404, 500, 503])(
    "maps a Convex HTTP %s without a valid envelope to unavailable",
    async (status) => {
      actionReply = { kind: "status", status };
      await expectDenied(await issue(nativeRequest()), 503, "media_authorization_unavailable");
      expectNoSigning();
    },
  );

  it.each([
    ["malformed JSON", { kind: "malformed", body: "{not-json" }],
    ["an oversize response", { kind: "malformed", body: "x".repeat(9_000) }],
    ["an invalid success envelope", { kind: "malformed", body: JSON.stringify({ status: "ok" }) }],
  ])("denies %s without signing", async (_label, reply) => {
    actionReply = reply as ActionReply;
    const text = await expectDenied(
      await issue(nativeRequest()),
      503,
      "media_authorization_unavailable",
    );
    expect(text).not.toContain(privateMarker);
    expectNoSigning();
  });

  it("denies a rejected action transport without leaking provider detail", async () => {
    actionReply = {
      kind: "reject",
      error: new Error(`${privateMarker} ${convexToken} ${sessionToken}`),
    };
    const text = await expectDenied(
      await issue(nativeRequest()),
      503,
      "media_authorization_unavailable",
    );
    expect(text).not.toContain(privateMarker);
    expect(text).not.toContain(convexToken);
    expectNoSigning();
  });

  it("times out a hung action without signing", async () => {
    actionReply = { kind: "hang" };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = issue(nativeRequest());
      await vi.advanceTimersByTimeAsync(5_001);
      await expectDenied(await pending, 503, "media_authorization_unavailable");
    } finally {
      vi.useRealTimers();
    }
    expectNoSigning();
  });

  it("denies an empty signed token without returning it", async () => {
    chapterProvider = {
      serverUrl: "wss://synthetic.livekit.cloud",
      signJoinToken: vi.fn(async () => ({ token: "", expiresAt: nowMs + 60_000 })),
    };
    await expectDenied(await issue(nativeRequest()), 503, "media_authorization_unavailable");
  });

  it("denies a signing failure without leaking detail", async () => {
    chapterProvider = {
      serverUrl: "wss://synthetic.livekit.cloud",
      signJoinToken: vi.fn(async () => {
        throw new Error(privateMarker);
      }),
    };
    const text = await expectDenied(
      await issue(nativeRequest()),
      503,
      "media_authorization_unavailable",
    );
    expect(text).not.toContain(privateMarker);
  });

  it("denies an expired or over-long signed lifetime", async () => {
    for (const expiresAt of [nowMs, nowMs + 60_001, nowMs - 1, Number.NaN]) {
      chapterProvider = {
        serverUrl: "wss://synthetic.livekit.cloud",
        signJoinToken: vi.fn(async () => ({ token: signedToken, expiresAt })),
      };
      await expectDenied(await issue(nativeRequest()), 503, "media_authorization_unavailable");
    }
  });

  it("issues independent grants for duplicate authorized requests", async () => {
    await expectIssued(await issue(nativeRequest()));
    await expectIssued(await issue(nativeRequest()));
    expect(chapterProvider.signJoinToken).toHaveBeenCalledTimes(2);
    expect(actionCalls).toHaveLength(2);
  });
});

describe("chapter join token adapter", () => {
  const config: LiveKitChapterJoinConfig = {
    serverUrl: "wss://synthetic.livekit.cloud",
    apiKey: "lk_synthetic_key",
    apiSecret: "lk_synthetic_secret_material_32_chars",
  };

  type Constructed = {
    apiKey: string;
    apiSecret: string;
    options: { identity: string; ttl: number };
  };

  function syntheticFactory(jwt: string = signedToken) {
    const constructed: Constructed[] = [];
    const grants: VideoGrant[] = [];
    const factory: ChapterAccessTokenFactory = (apiKey, apiSecret, options) => {
      constructed.push({ apiKey, apiSecret, options });
      return {
        addGrant(grant) {
          grants.push({ ...grant });
        },
        async toJwt() {
          return jwt;
        },
      };
    };
    return { constructed, grants, factory };
  }

  it("signs a join-only grant for the exact canonical remote room", async () => {
    const synthetic = syntheticFactory();
    const provider = createLiveKitChapterJoinProvider(config, {
      createAccessToken: synthetic.factory,
    });

    const signed = await provider.signJoinToken({
      environment: "test",
      roomName,
      role: "remote",
      identity: remoteIdentity,
      nowMs,
    });

    expect(signed).toEqual({
      token: signedToken,
      expiresAt: nowMs + chapterJoinTokenTtlSeconds * 1000,
    });
    expect(chapterJoinTokenTtlSeconds).toBeLessThanOrEqual(60);
    expect(signed.expiresAt - nowMs).toBeLessThanOrEqual(60_000);
    expect(synthetic.constructed).toEqual([
      {
        apiKey: config.apiKey,
        apiSecret: config.apiSecret,
        options: { identity: remoteIdentity, ttl: chapterJoinTokenTtlSeconds },
      },
    ]);
    expect(synthetic.grants).toEqual([
      {
        room: roomName,
        roomJoin: true,
        roomCreate: false,
        roomList: false,
        roomRecord: false,
        roomAdmin: false,
        ingressAdmin: false,
        canPublish: false,
        canPublishSources: [],
        canSubscribe: false,
        canPublishData: false,
        canUpdateOwnMetadata: false,
        hidden: false,
        recorder: false,
        agent: false,
        canSubscribeMetrics: false,
        canManageAgentSession: false,
      },
    ]);
    const grant = synthetic.grants[0] ?? {};
    for (const forbidden of [
      "canPublish",
      "canSubscribe",
      "canPublishData",
      "canUpdateOwnMetadata",
      "roomCreate",
      "roomList",
      "roomRecord",
      "roomAdmin",
      "ingressAdmin",
      "agent",
    ] as const) {
      expect(grant[forbidden]).toBe(false);
    }
    expect(grant.canPublishSources).toEqual([]);
  });

  it("signs the real SDK JWT with exactly the join-only video grant", async () => {
    const apiSecret = "synthetic_livekit_api_secret_32_chars";
    const provider = createLiveKitChapterJoinProvider({
      serverUrl: "wss://synthetic.livekit.cloud",
      apiKey: "lk_synthetic_key",
      apiSecret,
    });

    const signed = await provider.signJoinToken({
      environment: "test",
      roomName,
      role: "remote",
      identity: remoteIdentity,
      nowMs,
    });

    expect(signed.expiresAt).toBe(nowMs + 60_000);
    const claims = await new TokenVerifier("lk_synthetic_key", apiSecret).verify(signed.token);
    expect(claims.iss).toBe("lk_synthetic_key");
    expect(claims.sub).toBe(remoteIdentity);
    expect(claims.video).toEqual({
      room: roomName,
      roomJoin: true,
      roomCreate: false,
      roomList: false,
      roomRecord: false,
      roomAdmin: false,
      ingressAdmin: false,
      canPublish: false,
      canPublishSources: [],
      canSubscribe: false,
      canPublishData: false,
      canUpdateOwnMetadata: false,
      hidden: false,
      recorder: false,
      agent: false,
      canSubscribeMetrics: false,
      canManageAgentSession: false,
    });
    const notBefore = typeof claims.nbf === "number" ? claims.nbf : Number.NaN;
    const expires = typeof claims.exp === "number" ? claims.exp : Number.NaN;
    expect(expires - notBefore).toBeGreaterThanOrEqual(59);
    expect(expires - notBefore).toBeLessThanOrEqual(60);
    expect(signed.token.split(".")).toHaveLength(3);
  });

  it("signs the child role with the canonical child identity", async () => {
    const synthetic = syntheticFactory();
    const provider = createLiveKitChapterJoinProvider(config, {
      createAccessToken: synthetic.factory,
    });

    await provider.signJoinToken({
      environment: "test",
      roomName,
      role: "child",
      identity: childIdentity,
      nowMs,
    });

    expect(synthetic.constructed[0]?.options.identity).toBe(childIdentity);
    expect(synthetic.grants[0]?.room).toBe(roomName);
  });

  it.each([
    ["a lobby room", { roomName: `st-lobby-test-${"a".repeat(40)}` }],
    ["a production room", { roomName: `st-chapter-production-${"a".repeat(40)}` }],
    ["a room for another environment", { roomName: `st-chapter-development-${"a".repeat(40)}` }],
    ["a short room digest", { roomName: `st-chapter-test-${"a".repeat(39)}` }],
    ["a lobby identity", { identity: `remote-${subject}` }],
    ["a supervisor identity", { identity: "nearby-synthetic-adult" }],
    ["a role/identity mismatch", { role: "remote", identity: childIdentity }],
    ["a negative clock", { nowMs: -1 }],
    ["a fractional clock", { nowMs: 1.5 }],
  ])("refuses to sign %s", async (_label, overrides) => {
    const synthetic = syntheticFactory();
    const provider = createLiveKitChapterJoinProvider(config, {
      createAccessToken: synthetic.factory,
    });

    await expect(
      provider.signJoinToken({
        environment: "test",
        roomName,
        role: "remote",
        identity: remoteIdentity,
        nowMs,
        ...overrides,
      } as Parameters<typeof provider.signJoinToken>[0]),
    ).rejects.toThrow("chapter_join_invalid");
    expect(synthetic.constructed).toHaveLength(0);
    expect(synthetic.grants).toHaveLength(0);
  });

  it("propagates a signing failure to the handler boundary", async () => {
    const provider = createLiveKitChapterJoinProvider(config, {
      createAccessToken: () => ({
        addGrant: () => undefined,
        toJwt: async () => {
          throw new Error(privateMarker);
        },
      }),
    });

    await expect(
      provider.signJoinToken({
        environment: "test",
        roomName,
        role: "remote",
        identity: remoteIdentity,
        nowMs,
      }),
    ).rejects.toThrow(privateMarker);
  });

  it("accepts only the canonical chapter target vocabulary", () => {
    expect(
      isCanonicalChapterJoinTarget({
        environment: "test",
        roomName,
        roomSid,
        role: "remote",
        identity: remoteIdentity,
      }),
    ).toBe(true);
    expect(
      isCanonicalChapterJoinTarget({
        environment: "test",
        roomName,
        roomSid,
        role: "child",
        identity: childIdentity,
      }),
    ).toBe(true);
    expect(
      isCanonicalChapterJoinTarget({
        environment: "test",
        roomName,
        roomSid,
        role: "remote",
        identity: childIdentity,
      }),
    ).toBe(false);
    expect(
      isCanonicalChapterJoinTarget({
        environment: "test",
        roomName,
        roomSid: "not a room sid",
        role: "remote",
        identity: remoteIdentity,
      }),
    ).toBe(false);
  });

  it("reads only fully bounded LiveKit configuration", () => {
    expect(readLiveKitChapterJoinConfig({})).toBeNull();
    expect(
      readLiveKitChapterJoinConfig({
        LIVEKIT_URL: "http://remote.example",
        LIVEKIT_API_KEY: "lk_synthetic_key",
        LIVEKIT_API_SECRET: "lk_synthetic_secret",
      }),
    ).toBeNull();
    expect(
      readLiveKitChapterJoinConfig({
        LIVEKIT_URL: "wss://synthetic.livekit.cloud/twirp",
        LIVEKIT_API_KEY: "lk_synthetic_key",
        LIVEKIT_API_SECRET: "lk_synthetic_secret",
      }),
    ).toBeNull();
    expect(
      readLiveKitChapterJoinConfig({
        LIVEKIT_URL: "wss://synthetic.livekit.cloud",
        LIVEKIT_API_KEY: "lk_synthetic_key",
        LIVEKIT_API_SECRET: " ",
      }),
    ).toBeNull();
    expect(
      readLiveKitChapterJoinConfig({
        LIVEKIT_URL: "wss://synthetic.livekit.cloud",
        LIVEKIT_API_KEY: "lk_synthetic_key",
        LIVEKIT_API_SECRET: "lk_synthetic_secret",
      }),
    ).toEqual({ ...config, apiSecret: "lk_synthetic_secret" });
  });

  it("reads only a canonical Convex cloud URL", () => {
    expect(readChapterAccessConfig({})).toBeNull();
    expect(readChapterAccessConfig({ NEXT_PUBLIC_CONVEX_URL: "http://remote.example" })).toBeNull();
    expect(
      readChapterAccessConfig({ NEXT_PUBLIC_CONVEX_URL: "https://fixture.convex.cloud/path" }),
    ).toBeNull();
    expect(
      readChapterAccessConfig({ NEXT_PUBLIC_CONVEX_URL: "https://fixture.convex.cloud" }),
    ).toEqual({ convexUrl });
  });
});

describe("chapter join token request preserves the adult lobby", () => {
  it("keeps a purpose-free lobby request on the lobby mutation boundary", async () => {
    vi.stubEnv("LIVEKIT_LOBBY_INGRESS_SECRET", ingressSecret);
    vi.stubEnv("CONVEX_SITE_URL", convexSiteUrl);
    const lobbyVersion = callVersion;
    const lobbyRoomName = `st-lobby-test-${callId}-${authorityRevision}`;
    const lobbyRoomSid = "RM_lobby_preserved";
    const lobbyIdentity = `remote-${subject}-device_chapter`;
    const lobbyToken = "signed.livekit.lobby.preserved.jwt";
    const lobbyProvider: AdultLobbyMedia = {
      serverUrl: "wss://synthetic.livekit.cloud",
      ensureRoom: vi.fn(async () => ({ roomSid: lobbyRoomSid, created: true })),
      discardRoom: vi.fn(async () => undefined),
      signAccessToken: vi.fn(async ({ nowMs: signedAt }) => ({
        token: lobbyToken,
        expiresAt: signedAt + 300_000,
      })),
    };
    const lobbyFetch = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      if (request.url === mutationUrl) {
        const payload = JSON.parse(await request.text()) as { path: string };
        if (payload.path === "lobbyTransport:request") {
          return Response.json({
            status: "success",
            value: {
              stage: "provision",
              callId,
              role: "remote",
              roomName: lobbyRoomName,
              roomSid: null,
            },
          });
        }
        if (payload.path === "lobbyTransport:authorize") {
          return Response.json({
            status: "success",
            value: {
              callId,
              role: "remote",
              roomName: lobbyRoomName,
              roomSid: lobbyRoomSid,
              identity: lobbyIdentity,
              version: lobbyVersion + 1,
              authorityRevision,
            },
          });
        }
        throw new Error(`unexpected lobby mutation ${payload.path}`);
      }
      if (request.url === beginUrl) return new Response(null, { status: 204 });
      throw new Error(`unexpected lobby transport ${request.url}`);
    });

    const response = await issue(nativeRequest(lobbyBody), {
      provider: lobbyProvider,
      chapterProvider,
      fetchImpl: lobbyFetch,
      now: () => nowMs,
      clerk: { verifyToken: verifyTokenMock, clerkClient: clerkClientMock },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      token: lobbyToken,
      serverUrl: "wss://synthetic.livekit.cloud",
      expiresAt: nowMs + 300_000,
    });
    expect(lobbyProvider.signAccessToken).toHaveBeenCalledWith({
      roomName: lobbyRoomName,
      identity: lobbyIdentity,
      nowMs,
    });
    expect(sessionsGetToken).toHaveBeenCalledWith(sessionId, "convex");
    expect(chapterProvider.signJoinToken).not.toHaveBeenCalled();
    expect(lobbyFetch).toHaveBeenCalledTimes(3);
    for (const [input] of lobbyFetch.mock.calls) {
      const url = input instanceof Request ? input.url : String(input);
      expect(url).not.toBe(actionUrl);
    }
  });

  it("does not log raw credentials or signed material", () => {
    for (const path of [
      "../app/api/livekit/token/authorize.ts",
      "../app/api/livekit/token/chapter.ts",
    ]) {
      const source = readFileSync(new URL(path, import.meta.url), "utf8");
      expect(source).not.toMatch(/console\.(?:log|info|warn|error|debug)/);
      expect(source).not.toMatch(/process\.(?:stdout|stderr)/);
    }
  });

  it("does not retain token signing on the route module", () => {
    const source = readFileSync(
      new URL("../app/api/livekit/token/route.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toMatch(/livekit-server-sdk|AccessToken|addGrant|toJwt/);
    expect(source).not.toMatch(/chapterAccess|LIVEKIT_(API_KEY|API_SECRET|URL)/);
  });
});
