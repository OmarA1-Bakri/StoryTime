import { readFileSync } from "node:fs";
import { auth, verifyToken } from "@clerk/nextjs/server";
import { verifyRecentAuthProof } from "@storytime/validators";
import { headers } from "next/headers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkWebActionFreshness,
  issueWebActionAuthorization,
  issueWebActionProof,
} from "../app/api/adult/reverification/issuer";
import { resetReverificationRateLimitForTests } from "../app/api/adult/reverification/rate-limit";
import { POST } from "../app/api/adult/reverification/route";

vi.mock("@clerk/nextjs/server", () => ({
  auth: vi.fn(),
  verifyToken: vi.fn(),
}));
vi.mock("next/headers", () => ({ headers: vi.fn() }));

const nowMs = 1_800_000_000_000;
const issuedSeconds = Math.floor(nowMs / 1000) - 10;
const secret = "synthetic-reverification-secret-at-least-32-bytes";
const issuer = "https://test-clerk.example";
const webOrigin = "http://localhost:3000";
const subject = "user_synthetic";
const sid = "sess_synthetic";
const sessionToken = "session.jwt.synthetic";
const convexToken = "convex.jwt.synthetic";
const clerkSecretKey = "sk_test_synthetic_backend_secret";
const familyId = "family_synthetic";
const requestId = "request_synthetic";
const grantId = "grant_synthetic";

const configEnv = {
  NODE_ENV: "test" as const,
  APP_ENV: "test",
  STORYTIME_REAUTH_SECRET: secret,
  CLERK_SECRET_KEY: clerkSecretKey,
  CLERK_JWT_ISSUER_DOMAIN: issuer,
  STORYTIME_WEB_ORIGINS: webOrigin,
};

const originalEnvironment = { ...process.env };

const notice = {
  noticeVersion: "test-notice",
  privacyPolicyVersion: "test-privacy",
  termsVersion: "test-terms",
  scopes: ["child_session"],
};
const begin = {
  action: "consentOps:begin" as const,
  payload: { familyId, requestId, ...notice },
};
const renew = {
  action: "consentOps:renew" as const,
  payload: {
    familyId,
    requestId,
    profileId: "profile_synthetic",
    grantId,
    expectedVersion: 2,
    ...notice,
    confirmSupersession: true,
  },
};
const withdraw = {
  action: "consentOps:withdraw" as const,
  payload: { familyId, requestId, grantId, expectedVersion: 2 },
};
const activation = {
  action: "profiles:activateFirst" as const,
  payload: {
    familyId,
    requestId,
    grantId,
    expectedVersion: 2,
    displayName: "Synthetic Child",
  },
};
const verifyLobby = {
  action: "adultLobby:verify" as const,
  payload: {
    callId: "callSessions-synthetic",
    expectedCallVersion: 4,
    expectedAuthorityRevision: 2,
    requestId: "request_lobby",
    callerConfirmed: true,
  },
};
const confirmHandoff = {
  action: "recordingOps:confirmHandoff" as const,
  payload: { ...verifyLobby.payload, requestId: "request_handoff" },
};
const accountDeletion = {
  action: "accountDeletion:request" as const,
  payload: { requestId: "25bf9204-d48b-4baa-8b0f-3f5184906a71" },
};

const authMock = vi.mocked(auth);
const verifyTokenMock = vi.mocked(verifyToken);
const headersMock = vi.mocked(headers);
const getTokenMock = vi.fn<NonNullable<Awaited<ReturnType<typeof auth>>["getToken"]>>();

type VerifiedToken = Awaited<ReturnType<typeof verifyToken>>;

function claims(overrides: Record<string, unknown> = {}): VerifiedToken {
  return {
    __raw: "synthetic",
    iss: issuer,
    sub: subject,
    sid,
    iat: issuedSeconds,
    exp: issuedSeconds + 120,
    nbf: issuedSeconds,
    fva: [0, -1],
    azp: webOrigin,
    ...overrides,
  };
}

function acceptSdkTokens(
  options: {
    session?: VerifiedToken;
    convex?: VerifiedToken | null;
  } = {},
) {
  const sessionClaims = options.session ?? claims();
  const convexClaims = options.convex === undefined ? claims({ aud: "convex" }) : options.convex;
  verifyTokenMock.mockImplementation(async (token) => {
    if (token === sessionToken) return sessionClaims;
    if (token === convexToken && convexClaims !== null) {
      return convexClaims;
    }
    throw new Error("synthetic token rejection");
  });
}

function acceptMobileClaims(overrides: Record<string, unknown> = {}) {
  verifyTokenMock.mockResolvedValue(claims(overrides));
}

function authenticateWeb(
  options: {
    userId?: string | null;
    sessionId?: string | null;
    getToken?: typeof getTokenMock;
  } = {},
) {
  authMock.mockResolvedValue({
    userId: options.userId === undefined ? subject : options.userId,
    sessionId: options.sessionId === undefined ? sid : options.sessionId,
    getToken: options.getToken ?? getTokenMock,
  } as never);
}

type RequestOptions = {
  token?: string | null;
  authorization?: string;
  origin?: string | null;
  fetchSite?: string | null;
  contentType?: string | null;
  clientIp?: string;
  headers?: Record<string, string>;
};

function request(body: unknown, options: RequestOptions = {}) {
  const headers = new Headers(options.headers);
  if (options.contentType !== null) {
    headers.set("content-type", options.contentType ?? "application/json");
  }
  if (options.authorization !== undefined) {
    headers.set("authorization", options.authorization);
  } else if (options.token !== null) {
    headers.set("authorization", `Bearer ${options.token ?? sessionToken}`);
  }
  if (options.origin !== null && options.origin !== undefined) {
    headers.set("origin", options.origin);
  }
  if (options.fetchSite) headers.set("sec-fetch-site", options.fetchSite);
  headers.set("x-forwarded-for", options.clientIp ?? "203.0.113.10");
  return new Request("http://localhost:3000/api/adult/reverification", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function expectDenied(response: Response, status: number, error: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("pragma")).toBe("no-cache");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  const body = (await response.json()) as Record<string, unknown>;
  expect(body).toEqual({ error });
  return body;
}

type CommandFixture = {
  action:
    | "consentOps:begin"
    | "consentOps:renew"
    | "consentOps:withdraw"
    | "profiles:activateFirst"
    | "adultLobby:verify"
    | "recordingOps:confirmHandoff"
    | "accountDeletion:request";
  payload: Record<string, unknown>;
};

async function expectProofBound(proof: string, command: CommandFixture, at = nowMs) {
  await expect(
    verifyRecentAuthProof({
      key: secret,
      identity: { issuer, subject, sid },
      environment: "test",
      action: command.action,
      payload: command.payload,
      proof,
      nowMs: at,
    }),
  ).resolves.toBe(true);
}

function proofFrom(body: Record<string, unknown>): string {
  expect(Object.keys(body)).toEqual(["recentAuthProof"]);
  expect(body.recentAuthProof).toBeTypeOf("string");
  return body.recentAuthProof as string;
}

beforeEach(() => {
  vi.useFakeTimers({ now: nowMs });
  process.env = { ...configEnv };
  resetReverificationRateLimitForTests();
  authMock.mockReset();
  verifyTokenMock.mockReset();
  headersMock.mockReset();
  headersMock.mockResolvedValue(
    new Headers({ origin: webOrigin, "sec-fetch-site": "same-origin" }) as never,
  );
  getTokenMock.mockReset();
  getTokenMock.mockImplementation(async (options) =>
    options?.template === "convex" ? convexToken : sessionToken,
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  process.env = { ...originalEnvironment };
});

describe("self-account deletion proof issuance", () => {
  it("issues through the mobile bearer route and returns only the bound proof", async () => {
    acceptMobileClaims({ azp: undefined });
    const response = await POST(request(accountDeletion));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    const proof = proofFrom(body);
    expect(proof).not.toContain(accountDeletion.payload.requestId);
    await expectProofBound(proof, accountDeletion);
    expect(verifyTokenMock).toHaveBeenCalledWith(sessionToken, { secretKey: clerkSecretKey });
  });

  it("binds web issuance to the same verified subject and session as the Convex token", async () => {
    acceptSdkTokens();
    authenticateWeb();
    const result = await issueWebActionAuthorization({
      command: accountDeletion,
      expectedSession: sid,
      nowMs,
    });
    expect(result).toEqual({ ok: true, recentAuthProof: expect.any(String), convexToken });
    if (result.ok) await expectProofBound(result.recentAuthProof, accountDeletion);
  });

  it("denies stale signed factors through both issuers", async () => {
    const stale = { fva: [4, -1] };
    acceptMobileClaims(stale);
    await expectDenied(await POST(request(accountDeletion)), 401, "recent_authentication_required");

    acceptSdkTokens({ session: claims(stale) });
    authenticateWeb();
    await expect(
      issueWebActionAuthorization({ command: accountDeletion, expectedSession: sid, nowMs }),
    ).resolves.toEqual({ ok: false, code: "recent_authentication_required" });
  });

  it.each([
    { requestId: "not-a-uuid" },
    { ...accountDeletion.payload, adultUserId: "another_adult" },
    { ...accountDeletion.payload, role: "owner" },
    { ...accountDeletion.payload, familyId },
  ])("denies malformed or client-targeted account deletion payload %#", async (payload) => {
    const command = { ...accountDeletion, payload };
    await expectDenied(await POST(request(command)), 400, "invalid_request");
    await expect(
      issueWebActionAuthorization({ command, expectedSession: sid, nowMs }),
    ).resolves.toEqual({ ok: false, code: "invalid_request" });
    expect(verifyTokenMock).not.toHaveBeenCalled();
    expect(authMock).not.toHaveBeenCalled();
  });
});

describe("mobile reverification endpoint", () => {
  it("issues an opaque proof bound to the verified session and exact command", async () => {
    acceptMobileClaims();
    const response = await POST(request(activation));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("pragma")).toBe("no-cache");
    expect(response.headers.get("vary")).toBe("authorization");
    const body = (await response.json()) as Record<string, unknown>;
    const proof = proofFrom(body);

    expect(proof).toMatch(/^v1\.\d+\.\d+\.[0-9a-f]{32}\.[0-9a-f]{64}$/);
    await expectProofBound(proof, activation);

    for (const privateValue of [
      secret,
      subject,
      sid,
      sessionToken,
      activation.payload.displayName,
      familyId,
      requestId,
      grantId,
    ]) {
      expect(proof).not.toContain(privateValue);
    }

    await expect(
      verifyRecentAuthProof({
        key: secret,
        identity: { issuer, subject, sid },
        environment: "test",
        action: activation.action,
        payload: { ...activation.payload, displayName: "Other Child" },
        proof,
        nowMs,
      }),
    ).resolves.toBe(false);
    await expect(
      verifyRecentAuthProof({
        key: secret,
        identity: { issuer, subject, sid: "sess_other" },
        environment: "test",
        action: activation.action,
        payload: activation.payload,
        proof,
        nowMs,
      }),
    ).resolves.toBe(false);
    await expect(
      verifyRecentAuthProof({
        key: secret,
        identity: { issuer, subject, sid },
        environment: "development",
        action: activation.action,
        payload: activation.payload,
        proof,
        nowMs,
      }),
    ).resolves.toBe(false);

    const options = verifyTokenMock.mock.calls[0]?.[1];
    expect(options).toMatchObject({ secretKey: clerkSecretKey });
    expect(options).not.toHaveProperty("authorizedParties");
    expect(options).not.toHaveProperty("audience");
  });

  it.each([
    ["consentOps:begin", begin],
    ["consentOps:renew", renew],
    ["consentOps:withdraw", withdraw],
    ["profiles:activateFirst", activation],
    ["adultLobby:verify", verifyLobby],
    ["recordingOps:confirmHandoff", confirmHandoff],
  ] as ReadonlyArray<readonly [string, CommandFixture]>)(
    "issues a proof for %s",
    async (_label, command) => {
      acceptMobileClaims();
      const response = await POST(request(command));
      expect(response.status).toBe(200);
      const proof = proofFrom((await response.json()) as Record<string, unknown>);
      await expectProofBound(proof, command);
    },
  );

  it("issues distinct action-bound proofs for verification and handoff", async () => {
    acceptMobileClaims();
    const verifyProof = proofFrom(
      (await (await POST(request(verifyLobby))).json()) as Record<string, unknown>,
    );
    const handoffProof = proofFrom(
      (await (await POST(request(confirmHandoff))).json()) as Record<string, unknown>,
    );
    expect(verifyProof).not.toBe(handoffProof);
    await expectProofBound(verifyProof, verifyLobby);
    await expectProofBound(handoffProof, confirmHandoff);
    await expect(
      verifyRecentAuthProof({
        key: secret,
        identity: { issuer, subject, sid },
        environment: "test",
        action: "recordingOps:confirmHandoff",
        payload: verifyLobby.payload,
        proof: verifyProof,
        nowMs,
      }),
    ).resolves.toBe(false);
    await expect(
      verifyRecentAuthProof({
        key: secret,
        identity: { issuer, subject, sid },
        environment: "test",
        action: "adultLobby:verify",
        payload: confirmHandoff.payload,
        proof: handoffProof,
        nowMs,
      }),
    ).resolves.toBe(false);
  });

  it.each([
    ["wrong issuer", { iss: "https://other-clerk.example" }],
    ["http issuer", { iss: "http://test-clerk.example" }],
    ["empty subject", { sub: "" }],
    ["malformed subject", { sub: "user/other" }],
    ["missing sid", { sid: undefined }],
    ["empty sid", { sid: "" }],
    ["missing fva", { fva: undefined }],
    ["negative factor age", { fva: [-1, 0] }],
    ["fractional factor age", { fva: [0.5, -1] }],
    ["stale factor age", { fva: [5, 0] }],
    ["factor age at boundary", { fva: [4, 0] }],
    ["future issuance", { iat: issuedSeconds + 20, exp: issuedSeconds + 140 }],
    ["expired token", { exp: issuedSeconds - 1 }],
    ["token expiry now", { exp: Math.floor(nowMs / 1000) }],
    ["missing exp", { exp: undefined }],
    ["missing iat", { iat: undefined }],
  ])("denies %s from the signed session", async (_label, overrides) => {
    acceptMobileClaims(overrides);
    const response = await POST(request(activation));
    await expectDenied(response, 401, "recent_authentication_required");
  });

  it.each([
    ["nested claims", { data: claims() }],
    ["an error envelope", { errors: [new Error("bad signature")] }],
    ["an empty payload", {}],
  ])("denies %s without top-level verified claims", async (_label, malformed) => {
    vi.mocked(verifyToken, { partial: true }).mockResolvedValue(malformed);
    await expectDenied(await POST(request(activation)), 401, "recent_authentication_required");
  });

  it.each(["bad signature", "sdk network failure"])("denies %s without detail", async (message) => {
    verifyTokenMock.mockRejectedValue(new Error(message));
    const body = await expectDenied(
      await POST(request(activation)),
      401,
      "recent_authentication_required",
    );
    expect(JSON.stringify(body)).not.toMatch(/signature|sdk|network|synthetic/i);
  });

  it("counts cached-token age against factor freshness", async () => {
    acceptMobileClaims({ fva: [3, 0] });
    await expect(POST(request(activation))).resolves.toMatchObject({ status: 200 });

    // The token's factor deadline is iat + 50s. Advance past it without sleeping.
    vi.setSystemTime(nowMs + 51_000);
    resetReverificationRateLimitForTests();
    await expectDenied(await POST(request(activation)), 401, "recent_authentication_required");
  });

  it("clips the proof to the factor deadline and enforces exact expiry", async () => {
    acceptMobileClaims({ fva: [3, 0] });
    const response = await POST(request(activation));
    expect(response.status).toBe(200);
    const proof = proofFrom((await response.json()) as Record<string, unknown>);

    await expectProofBound(proof, activation, nowMs + 49_999);
    await expect(
      verifyRecentAuthProof({
        key: secret,
        identity: { issuer, subject, sid },
        environment: "test",
        action: activation.action,
        payload: activation.payload,
        proof,
        nowMs: nowMs + 50_000,
      }),
    ).resolves.toBe(false);
  });

  it("clips the proof to token expiry and enforces exact expiry", async () => {
    acceptMobileClaims({ exp: issuedSeconds + 20 });
    const response = await POST(request(activation));
    expect(response.status).toBe(200);
    const proof = proofFrom((await response.json()) as Record<string, unknown>);

    await expectProofBound(proof, activation, nowMs + 9_999);
    await expect(
      verifyRecentAuthProof({
        key: secret,
        identity: { issuer, subject, sid },
        environment: "test",
        action: activation.action,
        payload: activation.payload,
        proof,
        nowMs: nowMs + 10_000,
      }),
    ).resolves.toBe(false);
  });
});

describe("reverification configuration and environment", () => {
  it.each([
    ["APP_ENV", () => delete process.env.APP_ENV],
    ["STORYTIME_REAUTH_SECRET", () => delete process.env.STORYTIME_REAUTH_SECRET],
    ["CLERK_SECRET_KEY", () => delete process.env.CLERK_SECRET_KEY],
    ["CLERK_JWT_ISSUER_DOMAIN", () => delete process.env.CLERK_JWT_ISSUER_DOMAIN],
  ])("denies issuance when %s is absent", async (_label, remove) => {
    remove();
    await expectDenied(await POST(request(activation)), 503, "reverification_unavailable");
    expect(verifyTokenMock).not.toHaveBeenCalled();
  });

  it.each([
    ["short secret", () => (process.env.STORYTIME_REAUTH_SECRET = "short")],
    ["padded secret", () => (process.env.STORYTIME_REAUTH_SECRET = ` ${secret}`)],
    ["http issuer", () => (process.env.CLERK_JWT_ISSUER_DOMAIN = "http://test-clerk.example")],
    [
      "issuer with path",
      () => (process.env.CLERK_JWT_ISSUER_DOMAIN = "https://test-clerk.example/path"),
    ],
    [
      "issuer with query",
      () => (process.env.CLERK_JWT_ISSUER_DOMAIN = "https://test-clerk.example?redirect=evil"),
    ],
  ])("denies issuance with %s", async (_label, mutate) => {
    mutate();
    await expectDenied(await POST(request(activation)), 503, "reverification_unavailable");
    expect(verifyTokenMock).not.toHaveBeenCalled();
  });

  it.each(["preview", "production"])("disables issuance in %s", async (environment) => {
    process.env.APP_ENV = environment;
    await expectDenied(await POST(request(activation)), 404, "not_found");
    expect(verifyTokenMock).not.toHaveBeenCalled();
  });

  it("requires an explicit trusted environment", async () => {
    process.env.APP_ENV = "local";
    await expectDenied(await POST(request(activation)), 503, "reverification_unavailable");
  });

  it("does not require web origins for bearer-only mobile issuance", async () => {
    delete process.env.STORYTIME_WEB_ORIGINS;
    acceptMobileClaims();
    await expect(POST(request(activation))).resolves.toMatchObject({ status: 200 });
  });
});

describe("mobile input, origin and rate-limit controls", () => {
  beforeEach(() => acceptMobileClaims());

  it("rejects malformed json with a redacted error", async () => {
    const body = await expectDenied(await POST(request("{not-json")), 400, "invalid_json");
    expect(JSON.stringify(body)).not.toContain("{not-json");
  });

  it.each([
    ["null", null],
    ["array", [activation]],
    ["string", JSON.stringify("activation")],
    ["empty object", {}],
    ["unknown action", { action: "consentOps:reconcile", payload: withdraw.payload }],
    ["extra command field", { ...activation, sessionToken, fva: [0, -1], iat: issuedSeconds }],
    ["extra nested field", { ...activation, payload: { ...activation.payload, fva: 0 } }],
    ["missing payload", { action: "profiles:activateFirst" }],
    ["bad version", { ...activation, payload: { ...activation.payload, expectedVersion: 0 } }],
    [
      "bad display name",
      { ...activation, payload: { ...activation.payload, displayName: "A\u0000B" } },
    ],
    [
      "client freshness in payload",
      { ...activation, payload: { ...activation.payload, iat: issuedSeconds } },
    ],
    [
      "handoff without explicit confirmation",
      { ...confirmHandoff, payload: { ...confirmHandoff.payload, callerConfirmed: "true" } },
    ],
    [
      "verification without a call",
      { ...verifyLobby, payload: { ...verifyLobby.payload, callId: undefined } },
    ],
    ["extra call payload field", { ...verifyLobby, payload: { ...verifyLobby.payload, sid } }],
  ] as ReadonlyArray<readonly [string, unknown]>)("rejects %s", async (_label, body) => {
    await expectDenied(await POST(request(body)), 400, "invalid_request");
  });

  it("rejects an unsupported content type", async () => {
    await expectDenied(
      await POST(request(activation, { contentType: "text/plain" })),
      415,
      "unsupported_media_type",
    );
  });

  it("rejects an oversized body before parsing", async () => {
    const oversized = JSON.stringify({ ...activation, padding: "a".repeat(9_000) });
    expect(oversized.length).toBeGreaterThan(8 * 1024);
    await expectDenied(
      await POST(request(oversized, { headers: { "content-length": String(oversized.length) } })),
      413,
      "payload_too_large",
    );
  });

  it.each([
    ["missing", { token: null }],
    ["bare bearer", { authorization: "token-with-no-scheme" }],
    ["basic auth", { authorization: "Basic dXNlcjpwYXNz" }],
    ["multiple spaces", { authorization: "Bearer  token" }],
    ["empty token", { authorization: "Bearer" }],
  ])("rejects %s authorization without cookie fallback", async (_label, authorization) => {
    await expectDenied(
      await POST(
        request(activation, {
          ...authorization,
          headers: { cookie: "__session=synthetic-cookie-token" },
        }),
      ),
      401,
      "recent_authentication_required",
    );
  });

  it("accepts a same-origin bearer request and no-Origin mobile request", async () => {
    await expect(POST(request(activation, { origin: webOrigin }))).resolves.toMatchObject({
      status: 200,
    });
    await expect(POST(request(activation))).resolves.toMatchObject({ status: 200 });
  });

  it.each([
    ["cross-origin", { origin: "https://evil.example" }],
    ["null origin", { origin: "null" }],
    ["cross-site fetch metadata", { fetchSite: "cross-site" }],
    ["same-site fetch metadata", { fetchSite: "same-site" }],
    ["none fetch metadata", { fetchSite: "none" }],
  ])("rejects %s requests", async (_label, options) => {
    await expectDenied(await POST(request(activation, options)), 403, "origin_rejected");
    expect(verifyTokenMock).not.toHaveBeenCalled();
  });

  it("rate limits repeated issuance per subject and refills after the window", async () => {
    for (let index = 0; index < 10; index += 1) {
      await expect(POST(request(activation))).resolves.toMatchObject({ status: 200 });
    }
    const limited = await POST(request(activation));
    await expectDenied(limited, 429, "rate_limited");
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(limited.headers.get("cache-control")).toBe("no-store");

    vi.setSystemTime(nowMs + 60_000);
    await expect(POST(request(activation))).resolves.toMatchObject({ status: 200 });
  });

  it("rate limits client attempts before token verification", async () => {
    verifyTokenMock.mockRejectedValue(new Error("bad token"));
    for (let index = 0; index < 30; index += 1) {
      await expect(POST(request(activation))).resolves.toMatchObject({ status: 401 });
    }
    const limited = await POST(request(activation));
    await expectDenied(limited, 429, "rate_limited");
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(verifyTokenMock).toHaveBeenCalledTimes(30);

    await expect(POST(request(activation, { clientIp: "203.0.113.11" }))).resolves.toMatchObject({
      status: 401,
    });
  });

  it("rate limits each verified subject independently", async () => {
    for (let index = 0; index < 10; index += 1) {
      await expect(POST(request(activation))).resolves.toMatchObject({ status: 200 });
    }
    acceptMobileClaims({ sub: "user_other", sid: "sess_other" });
    await expect(
      POST(request(activation, { token: "other.session.token" })),
    ).resolves.toMatchObject({ status: 200 });

    acceptMobileClaims();
    await expectDenied(await POST(request(activation)), 429, "rate_limited");
  });
});

describe("web action helper", () => {
  it("returns only readiness from preflight without requesting a Convex token", async () => {
    acceptSdkTokens();
    authenticateWeb();
    await expect(checkWebActionFreshness({ expectedSession: sid, nowMs })).resolves.toEqual({
      ok: true,
    });
    expect(getTokenMock.mock.calls).toEqual([[]]);
  });

  it.each([
    { label: "stale token", token: { iat: nowMs / 1000 - 240 } },
    { label: "expired token", token: { exp: nowMs / 1000 } },
    { label: "missing signed sid", token: { sid: undefined } },
    { label: "changed session", token: { sid: "sess_other" }, sessionId: "sess_other" },
    { label: "missing session", sessionId: null },
  ])("denies $label at both preflight and issuance", async ({ token, sessionId }) => {
    acceptSdkTokens({ session: claims({ aud: "convex", ...token }) });
    authenticateWeb({ sessionId });
    const session = { expectedSession: sid, nowMs };
    const denied = { ok: false, code: "recent_authentication_required" };
    await expect(checkWebActionFreshness(session)).resolves.toEqual(denied);
    await expect(issueWebActionAuthorization({ ...session, command: activation })).resolves.toEqual(
      denied,
    );
    expect(getTokenMock.mock.calls.every((args) => args.length === 0)).toBe(true);
  });

  it("requires a valid expected session and trusted request origin at preflight", async () => {
    const denied = { ok: false, code: "recent_authentication_required" };
    await expect(checkWebActionFreshness({ expectedSession: "", nowMs })).resolves.toEqual(denied);
    headersMock.mockResolvedValue(new Headers() as never);
    await expect(checkWebActionFreshness({ expectedSession: sid, nowMs })).resolves.toEqual(denied);
    expect(authMock).not.toHaveBeenCalled();
  });

  it("rechecks freshness when a previously approved preflight token reaches its factor deadline", async () => {
    acceptSdkTokens({
      session: claims({ aud: "convex", iat: nowMs / 1000 - 239 }),
    });
    authenticateWeb();
    await expect(checkWebActionFreshness({ expectedSession: sid, nowMs })).resolves.toEqual({
      ok: true,
    });
    await expect(
      issueWebActionAuthorization({
        command: activation,
        expectedSession: sid,
        nowMs: nowMs + 1000,
      }),
    ).resolves.toEqual({ ok: false, code: "recent_authentication_required" });
  });

  it("verifies the session and same-session Convex token before issuing", async () => {
    acceptSdkTokens();
    authenticateWeb();
    const result = await issueWebActionProof({ command: activation, nowMs });
    expect(result).toEqual({ ok: true, recentAuthProof: expect.any(String) });
    if (!result.ok) return;

    await expectProofBound(result.recentAuthProof, activation);
    expect(getTokenMock).toHaveBeenNthCalledWith(1);
    expect(getTokenMock).toHaveBeenNthCalledWith(2, { template: "convex" });

    const sessionCall = verifyTokenMock.mock.calls[0]!;
    expect(sessionCall[0]).toBe(sessionToken);
    expect(sessionCall[1]).toMatchObject({ secretKey: clerkSecretKey });
    expect(sessionCall[1]).not.toHaveProperty("audience");
    expect(sessionCall[1]).not.toHaveProperty("authorizedParties");

    const convexCall = verifyTokenMock.mock.calls[1]!;
    expect(convexCall[0]).toBe(convexToken);
    expect(convexCall[1]).toMatchObject({
      secretKey: clerkSecretKey,
      audience: "convex",
    });
    expect(convexCall[1]).not.toHaveProperty("authorizedParties");
  });

  it.each([{ aud: "convex" }, { aud: ["other", "convex"] }])(
    "hands the protected server action the verified default token with audience $aud",
    async ({ aud }) => {
      acceptSdkTokens({ session: claims({ aud }) });
      authenticateWeb();
      getTokenMock.mockImplementation(async (options) => {
        if (options) throw new Error("synthetic template unavailable");
        return sessionToken;
      });

      await expect(issueWebActionAuthorization({ command: activation, nowMs })).resolves.toEqual({
        ok: true,
        recentAuthProof: expect.any(String),
        convexToken: sessionToken,
      });
      expect(getTokenMock.mock.calls).toEqual([[]]);
      expect(verifyTokenMock.mock.calls).toEqual([[sessionToken, { secretKey: clerkSecretKey }]]);
    },
  );

  it("hands the protected server action the exact verified fallback token", async () => {
    acceptSdkTokens({ session: claims({ aud: "another-app" }) });
    authenticateWeb();
    await expect(issueWebActionAuthorization({ command: activation, nowMs })).resolves.toEqual({
      ok: true,
      recentAuthProof: expect.any(String),
      convexToken,
    });
  });

  it.each([
    ["stale first factor", { iat: issuedSeconds - 240, exp: issuedSeconds + 120 }],
    ["exact token expiry", { exp: nowMs / 1000 }],
  ])("rejects a default Convex session token with %s", async (_label, overrides) => {
    acceptSdkTokens({ session: claims({ aud: "convex", ...overrides }) });
    authenticateWeb();
    await expect(issueWebActionAuthorization({ command: activation, nowMs })).resolves.toEqual({
      ok: false,
      code: "recent_authentication_required",
    });
    expect(getTokenMock.mock.calls).toEqual([[]]);
  });

  it("accepts a server-minted token without azp when the request Origin is trusted", async () => {
    acceptSdkTokens({
      session: claims({ azp: undefined }),
      convex: claims({ aud: "convex", azp: undefined }),
    });
    authenticateWeb();
    await expect(issueWebActionProof({ command: activation, nowMs })).resolves.toMatchObject({
      ok: true,
    });
  });

  it.each([
    [
      "cross-origin request",
      new Headers({ origin: "https://evil.example", "sec-fetch-site": "same-origin" }),
    ],
    ["missing Origin", new Headers({ "sec-fetch-site": "same-origin" })],
    [
      "cross-site fetch metadata",
      new Headers({ origin: webOrigin, "sec-fetch-site": "cross-site" }),
    ],
  ])("denies a web action from a %s", async (_label, requestHeaders) => {
    acceptSdkTokens();
    authenticateWeb();
    headersMock.mockResolvedValue(requestHeaders as never);
    await expect(issueWebActionProof({ command: activation, nowMs })).resolves.toEqual({
      ok: false,
      code: "recent_authentication_required",
    });
    expect(authMock).not.toHaveBeenCalled();
    expect(verifyTokenMock).not.toHaveBeenCalled();
  });

  it("rejects a malformed command before authenticating", async () => {
    acceptSdkTokens();
    authenticateWeb();
    await expect(
      issueWebActionProof({
        command: {
          ...activation,
          payload: { ...activation.payload, clientFreshness: [0, -1] },
        },
        nowMs,
      }),
    ).resolves.toEqual({ ok: false, code: "invalid_request" });
    expect(authMock).not.toHaveBeenCalled();
    expect(verifyTokenMock).not.toHaveBeenCalled();
  });

  it("denies a missing or signed-out web session", async () => {
    acceptSdkTokens();
    authenticateWeb({ userId: null, sessionId: null });
    await expect(issueWebActionProof({ command: activation, nowMs })).resolves.toEqual({
      ok: false,
      code: "recent_authentication_required",
    });
    expect(verifyTokenMock).not.toHaveBeenCalled();
  });

  it("denies an auth failure without leaking detail", async () => {
    acceptSdkTokens();
    authMock.mockRejectedValue(new Error("middleware unavailable"));
    const result = await issueWebActionProof({ command: activation, nowMs });
    expect(result).toEqual({ ok: false, code: "recent_authentication_required" });
    expect(JSON.stringify(result)).not.toMatch(/middleware|unavailable/i);
  });

  it.each([
    ["user mismatch", { userId: "user_other" }],
    ["session mismatch", { sessionId: "sess_other" }],
  ])("denies a signed session %s", async (_label, overrides) => {
    acceptSdkTokens();
    authenticateWeb(overrides);
    await expect(issueWebActionProof({ command: activation, nowMs })).resolves.toEqual({
      ok: false,
      code: "recent_authentication_required",
    });
  });

  it.each([
    ["wrong authorized party", { azp: "https://evil.example" }],
    ["malformed authorized party", { azp: "invalid-origin" }],
    ["wrong issuer", { iss: "https://other-clerk.example" }],
    ["missing sid", { sid: undefined }],
    ["stale factor", { fva: [5, 0] }],
    ["future issuance", { iat: issuedSeconds + 20, exp: issuedSeconds + 140 }],
  ])("denies a session token with %s claims", async (_label, overrides) => {
    acceptSdkTokens({ session: claims(overrides) });
    authenticateWeb();
    await expect(issueWebActionProof({ command: activation, nowMs })).resolves.toEqual({
      ok: false,
      code: "recent_authentication_required",
    });
  });

  it.each([
    ["different sid", { sid: "sess_other" }],
    ["different subject", { sub: "user_other" }],
    ["missing sid", { sid: undefined }],
    ["missing fva", { fva: undefined }],
    ["different issuer", { iss: "https://another-clerk.example" }],
    ["wrong authorized party", { azp: "https://evil.example" }],
    ["wrong audience", { aud: "another-app" }],
    ["missing audience", { aud: undefined }],
    ["exact token expiry", { exp: nowMs / 1000 }],
    ["future issuance", { iat: nowMs / 1000 + 1 }],
  ])("denies a Convex-audience token with %s", async (_label, overrides) => {
    acceptSdkTokens({ convex: claims({ aud: "convex", ...overrides }) });
    authenticateWeb();
    await expect(issueWebActionProof({ command: activation, nowMs })).resolves.toEqual({
      ok: false,
      code: "recent_authentication_required",
    });
  });

  it("denies a Convex token rejected by the SDK audience check", async () => {
    acceptSdkTokens({ convex: null });
    authenticateWeb();
    await expect(issueWebActionProof({ command: activation, nowMs })).resolves.toEqual({
      ok: false,
      code: "recent_authentication_required",
    });
  });

  it("denies issuance when the Convex-audience token is unavailable", async () => {
    acceptSdkTokens();
    authenticateWeb();
    getTokenMock.mockImplementation(async (options) =>
      options?.template === "convex" ? null : sessionToken,
    );
    await expect(issueWebActionProof({ command: activation, nowMs })).resolves.toEqual({
      ok: false,
      code: "reverification_unavailable",
    });
  });

  it("denies issuance when trusted web origins are not configured", async () => {
    delete process.env.STORYTIME_WEB_ORIGINS;
    acceptSdkTokens();
    authenticateWeb();
    await expect(issueWebActionProof({ command: activation, nowMs })).resolves.toEqual({
      ok: false,
      code: "reverification_unavailable",
    });
    expect(authMock).not.toHaveBeenCalled();
  });

  it("enforces the shared subject rate limit for web actions", async () => {
    acceptSdkTokens();
    authenticateWeb();
    for (let index = 0; index < 10; index += 1) {
      await expect(issueWebActionProof({ command: activation, nowMs })).resolves.toMatchObject({
        ok: true,
      });
    }
    await expect(issueWebActionProof({ command: activation, nowMs })).resolves.toMatchObject({
      ok: false,
      code: "rate_limited",
    });
  });
});

describe("issuer side-effect and source boundaries", () => {
  it("performs no network request, console logging or domain write", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const consoleSpies = [
      vi.spyOn(console, "log"),
      vi.spyOn(console, "info"),
      vi.spyOn(console, "warn"),
      vi.spyOn(console, "error"),
      vi.spyOn(console, "debug"),
    ];
    acceptMobileClaims();
    const response = await POST(request(activation));
    expect(response.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
    for (const spy of consoleSpies) expect(spy).not.toHaveBeenCalled();
  });

  it("keeps freshness, tokens, identity and logging out of the route source", () => {
    const source = readFileSync(
      new URL("../app/api/adult/reverification/route.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toMatch(/\bconsole\./);
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toMatch(
      /storytime_reauthenticated_at|ConvexHttpClient|localStorage|sessionStorage/,
    );
    expect(source).not.toMatch(/cookies\(|\bauth\s*\(/);
    expect(source).not.toMatch(/NEXT_PUBLIC_|EXPO_PUBLIC_/);
    expect(source).not.toMatch(/fva|\biat\b|\bexp\b/);
  });

  it("keeps logs, domain writes and client freshness out of the issuer helper", () => {
    const source = readFileSync(
      new URL("../app/api/adult/reverification/issuer.ts", import.meta.url),
      "utf8",
    );
    expect(source).toMatch(/@clerk\/nextjs\/server/);
    expect(source).not.toMatch(/\bconsole\./);
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toMatch(
      /storytime_reauthenticated_at|ConvexHttpClient|localStorage|sessionStorage/,
    );
    expect(source).not.toMatch(/NEXT_PUBLIC_|EXPO_PUBLIC_/);
  });
});
