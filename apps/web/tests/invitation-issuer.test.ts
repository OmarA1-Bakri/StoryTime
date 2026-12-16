import { auth, verifyToken } from "@clerk/nextjs/server";
import { verifyRecentAuthProof, type RecentAuthCommand } from "@storytime/validators";
import { headers } from "next/headers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issueWebActionAuthorization } from "../app/api/adult/reverification/issuer";
import { resetReverificationRateLimitForTests } from "../app/api/adult/reverification/rate-limit";
import { POST } from "../app/api/adult/reverification/route";

vi.mock("@clerk/nextjs/server", () => ({ auth: vi.fn(), verifyToken: vi.fn() }));
vi.mock("next/headers", () => ({ headers: vi.fn() }));

const nowMs = 1_800_000_000_000;
const sessionToken = "synthetic.session.jwt";
const convexToken = "synthetic.convex.jwt";
const webOrigin = "http://localhost:3000";
const wrongOrigin = "https://other.example";
const key = "synthetic-invitation-issuer-test-key";
const clerkKey = "synthetic-clerk-test-key";
const identity = {
  issuer: "https://clerk.test.example",
  subject: "user_synthetic",
  sid: "sess_synthetic",
};
const requestId = "25bf9204-d48b-4baa-8b0f-3f5184906a71";
const otherRequestId = "d2a74547-ffd5-4fe2-9b24-5c25520e7679";
const create = {
  action: "invitations:createInvitation",
  payload: { profileId: "profile_synthetic", invitedUserId: "user_invitee", requestId },
} satisfies RecentAuthCommand;
const revoke = {
  action: "invitations:revokeInvitation",
  payload: { invitationId: "invitation_synthetic", expectedVersion: 2, requestId },
} satisfies RecentAuthCommand;
const resend = { ...revoke, action: "invitations:resendInvitation" } satisfies RecentAuthCommand;

const authorizationCases = [
  {
    command: create,
    wrongAction: revoke,
    changedFields: { profileId: "profile_other", invitedUserId: "user_other" },
  },
  {
    command: revoke,
    wrongAction: resend,
    changedFields: { invitationId: "invitation_other", expectedVersion: 3 },
  },
  {
    command: resend,
    wrongAction: revoke,
    changedFields: { invitationId: "invitation_other", expectedVersion: 3 },
  },
].map((testCase) => ({ ...testCase, action: testCase.command.action }));

type ClerkSession = Awaited<ReturnType<typeof auth>>;
type VerifiedToken = Awaited<ReturnType<typeof verifyToken>>;

const getToken = vi.fn<NonNullable<ClerkSession["getToken"]>>(async (options) =>
  options?.template === "convex" ? convexToken : sessionToken,
);
const authMock = vi.mocked(auth, { partial: true });
const verifyTokenMock = vi.mocked(verifyToken);
const headersMock = vi.mocked(headers);

function mockVerifiedTokens(overrides: Record<string, unknown> = {}) {
  const claims: VerifiedToken = {
    __raw: "synthetic",
    iss: identity.issuer,
    sub: identity.subject,
    sid: identity.sid,
    iat: nowMs / 1000 - 10,
    nbf: nowMs / 1000 - 10,
    exp: nowMs / 1000 + 120,
    fva: [0, -1],
    ...overrides,
  };
  verifyTokenMock.mockImplementation(async (token) => {
    if (token === sessionToken) return claims;
    if (token === convexToken) return { ...claims, aud: "convex" };
    throw new Error("Synthetic session verification failed");
  });
}

function bearerRequest(command: unknown, requestHeaders: Record<string, string> = {}) {
  return new Request(`${webOrigin}/api/adult/reverification`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${sessionToken}`,
      ...requestHeaders,
    },
    body: JSON.stringify(command),
  });
}

function authorizeWeb(command: unknown, expectedSession = identity.sid) {
  return issueWebActionAuthorization({ command, expectedSession, nowMs });
}

async function expectBearerError(command: unknown, status: number, error: string) {
  const response = await POST(bearerRequest(command));
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  await expect(response.json()).resolves.toEqual({ error });
}

async function expectBoundProof(
  proof: string,
  { command, wrongAction, changedFields }: (typeof authorizationCases)[number],
) {
  const binding = { key, identity, environment: "test", proof, nowMs, ...command };
  await expect(verifyRecentAuthProof(binding)).resolves.toBe(true);
  await expect(verifyRecentAuthProof({ ...binding, ...wrongAction })).resolves.toBe(false);
  await expect(
    verifyRecentAuthProof({ ...binding, identity: { ...identity, sid: "sess_other" } }),
  ).resolves.toBe(false);
  for (const [field, value] of Object.entries({ ...changedFields, requestId: otherRequestId })) {
    const payload = { ...command.payload, [field]: value };
    await expect(verifyRecentAuthProof({ ...binding, payload }), field).resolves.toBe(false);
  }
}

beforeEach(() => {
  vi.useFakeTimers({ now: nowMs });
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("STORYTIME_REAUTH_SECRET", key);
  vi.stubEnv("CLERK_SECRET_KEY", clerkKey);
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", identity.issuer);
  vi.stubEnv("STORYTIME_WEB_ORIGINS", webOrigin);
  resetReverificationRateLimitForTests();
  authMock.mockResolvedValue({
    userId: identity.subject,
    sessionId: identity.sid,
    getToken,
  });
  headersMock.mockResolvedValue(
    new Headers({ origin: webOrigin, "sec-fetch-site": "same-origin" }) as Awaited<
      ReturnType<typeof headers>
    >,
  );
  mockVerifiedTokens();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe.each(authorizationCases)("$action", (testCase) => {
  const { command } = testCase;

  it("issues a browser proof alongside the verified Convex token", async () => {
    const result = await authorizeWeb(command);
    expect(result).toEqual({ ok: true, recentAuthProof: expect.any(String), convexToken });
    if (result.ok) await expectBoundProof(result.recentAuthProof, testCase);
    expect(getToken.mock.calls).toEqual([[], [{ template: "convex" }]]);
    expect(verifyTokenMock.mock.calls).toEqual([
      [sessionToken, { secretKey: clerkKey }],
      [convexToken, { secretKey: clerkKey, audience: "convex" }],
    ]);
  });

  it("issues only the bound proof from the native bearer POST", async () => {
    const response = await POST(bearerRequest(command));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("vary")).toBe("authorization");
    const result = (await response.json()) as { recentAuthProof: string };
    expect(result).toEqual({ recentAuthProof: expect.any(String) });
    await expectBoundProof(result.recentAuthProof, testCase);
    expect(verifyTokenMock.mock.calls).toEqual([[sessionToken, { secretKey: clerkKey }]]);
    expect(authMock).not.toHaveBeenCalled();
  });

  it("denies stale verified authentication through both issuers", async () => {
    mockVerifiedTokens({ fva: [4, -1] });
    await expect(authorizeWeb(command)).resolves.toEqual({
      ok: false,
      code: "recent_authentication_required",
    });
    await expectBearerError(command, 401, "recent_authentication_required");
  });

  it("denies untrusted origins before verifying tokens", async () => {
    headersMock.mockResolvedValue(
      new Headers({ origin: wrongOrigin }) as Awaited<ReturnType<typeof headers>>,
    );
    await expect(authorizeWeb(command)).resolves.toEqual({
      ok: false,
      code: "recent_authentication_required",
    });
    const response = await POST(bearerRequest(command, { origin: wrongOrigin }));
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: "origin_rejected" });
    expect(authMock).not.toHaveBeenCalled();
    expect(verifyTokenMock).not.toHaveBeenCalled();
  });

  it("denies a changed browser session and bearer claims missing the session", async () => {
    await expect(authorizeWeb(command, "sess_other")).resolves.toEqual({
      ok: false,
      code: "recent_authentication_required",
    });
    mockVerifiedTokens({ sid: undefined });
    await expectBearerError(command, 401, "recent_authentication_required");
  });
});

it.each([
  ["invalid profile ID", { ...create, payload: { ...create.payload, profileId: "profile/other" } }],
  ["empty invitee ID", { ...create, payload: { ...create.payload, invitedUserId: "" } }],
  ["invalid invitation ID", { ...revoke, payload: { ...revoke.payload, invitationId: "bad id" } }],
  [
    "uppercase request UUID",
    { ...create, payload: { ...create.payload, requestId: requestId.toUpperCase() } },
  ],
  [
    "wrong request UUID version",
    {
      ...revoke,
      payload: { ...revoke.payload, requestId: "25bf9204-d48b-1baa-8b0f-3f5184906a71" },
    },
  ],
  [
    "missing request ID",
    { ...resend, payload: { invitationId: "invitation_synthetic", expectedVersion: 2 } },
  ],
  ["zero version", { ...revoke, payload: { ...revoke.payload, expectedVersion: 0 } }],
  ["fractional version", { ...resend, payload: { ...resend.payload, expectedVersion: 2.5 } }],
  [
    "version at upper bound",
    { ...resend, payload: { ...resend.payload, expectedVersion: Number.MAX_SAFE_INTEGER } },
  ],
  ...[create, revoke, resend].map(
    (command) =>
      [
        `extra payload field for ${command.action}`,
        { ...command, payload: { ...command.payload, familyId: "family_other" } },
      ] as const,
  ),
  ["extra command field", { ...revoke, sid: identity.sid }],
] as const)("denies %s before checking authentication", async (_label, command) => {
  await expect(authorizeWeb(command)).resolves.toEqual({ ok: false, code: "invalid_request" });
  await expectBearerError(command, 400, "invalid_request");
  expect(authMock).not.toHaveBeenCalled();
  expect(verifyTokenMock).not.toHaveBeenCalled();
});
