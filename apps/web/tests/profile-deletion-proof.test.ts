import { auth, verifyToken } from "@clerk/nextjs/server";
import { verifyRecentAuthProof, type RecentAuthCommand } from "@storytime/validators";
import { headers } from "next/headers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@clerk/nextjs/server", () => ({ auth: vi.fn(), verifyToken: vi.fn() }));
vi.mock("next/headers", () => ({ headers: vi.fn() }));

interface BrowserIssuer {
  issueWebActionAuthorization(input: {
    command: unknown;
    expectedSession: string;
  }): Promise<
    { ok: true; recentAuthProof: string; convexToken: string } | { ok: false; code: string }
  >;
}

interface BearerRoute {
  POST(request: Request): Promise<Response>;
}

const { issueWebActionAuthorization } = await vi.importActual<BrowserIssuer>(
  "../app/api/adult/reverification/issuer",
);
const { POST } = await vi.importActual<BearerRoute>("../app/api/adult/reverification/route");
const { resetReverificationRateLimitForTests } = await vi.importActual<{
  resetReverificationRateLimitForTests(): void;
}>("../app/api/adult/reverification/rate-limit");

const nowMs = 1_800_000_000_000;
const webOrigin = "http://localhost:3000";
const sessionToken = "synthetic.session.jwt";
const convexToken = "synthetic.convex.jwt";
const key = "synthetic-profile-deletion-reverification-key";
const identity = {
  issuer: "https://clerk.test.example",
  subject: "user_synthetic",
  sid: "sess_synthetic",
};
const profileId = "profile_synthetic";
const requestId = "25bf9204-d48b-4baa-8b0f-3f5184906a71";
const command = {
  action: "profileDeletion:request",
  payload: { profileId, requestId },
} satisfies RecentAuthCommand;

const authMock = vi.mocked(auth, { partial: true });
const verifyTokenMock = vi.mocked(verifyToken);
const getToken = vi.fn<NonNullable<Awaited<ReturnType<typeof auth>>["getToken"]>>(
  async (options) => (options?.template === "convex" ? convexToken : sessionToken),
);

function mockVerifiedTokens(fva: [number, number] = [0, -1]) {
  verifyTokenMock.mockImplementation(async (token) => {
    const claims: Awaited<ReturnType<typeof verifyToken>> = {
      __raw: token,
      iss: identity.issuer,
      sub: identity.subject,
      sid: identity.sid,
      iat: nowMs / 1000 - 10,
      nbf: nowMs / 1000 - 10,
      exp: nowMs / 1000 + 120,
      fva,
    };
    if (token === sessionToken) return claims;
    if (token === convexToken) return { ...claims, aud: "convex" };
    throw new Error("Unexpected synthetic token");
  });
}

function authorizeBrowser(input: unknown) {
  return issueWebActionAuthorization({ command: input, expectedSession: identity.sid });
}

function authorizeBearer(input: unknown) {
  return POST(
    new Request(`${webOrigin}/api/adult/reverification`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify(input),
    }),
  );
}

async function expectBoundProof(proof: string) {
  const binding = {
    key,
    identity,
    environment: "test",
    nowMs,
    proof,
    action: command.action,
    payload: { requestId, profileId },
  };
  await expect(verifyRecentAuthProof(binding)).resolves.toBe(true);
  for (const change of [
    { profileId: "profile_other" },
    { requestId: "25bf9204-d48b-4baa-8b0f-3f5184906a72" },
  ]) {
    await expect(
      verifyRecentAuthProof({ ...binding, payload: { ...binding.payload, ...change } }),
    ).resolves.toBe(false);
  }
  await expect(
    verifyRecentAuthProof({
      ...binding,
      action: "accountDeletion:request",
      payload: { requestId },
    }),
  ).resolves.toBe(false);
  await expect(
    verifyRecentAuthProof({
      ...binding,
      action: "chapterDeletion:requestChapterDeletion",
      payload: { chapterId: profileId, requestId },
    }),
  ).resolves.toBe(false);
}

describe("profile deletion recent authentication issuers", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: nowMs });
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("STORYTIME_REAUTH_SECRET", key);
    vi.stubEnv("CLERK_SECRET_KEY", "synthetic-clerk-test-key");
    vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", identity.issuer);
    vi.stubEnv("STORYTIME_WEB_ORIGINS", webOrigin);
    resetReverificationRateLimitForTests();
    authMock.mockResolvedValue({ userId: identity.subject, sessionId: identity.sid, getToken });
    vi.mocked(headers).mockResolvedValue(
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

  it("issues a browser proof with a verified Convex token", async () => {
    const result = await authorizeBrowser(command);
    expect(result).toEqual({ ok: true, recentAuthProof: expect.any(String), convexToken });
    if (result.ok) await expectBoundProof(result.recentAuthProof);
    expect(getToken.mock.calls).toEqual([[], [{ template: "convex" }]]);
    expect(verifyTokenMock.mock.calls.map(([token]) => token)).toEqual([sessionToken, convexToken]);
  });

  it("issues only the bound proof to the mobile bearer request", async () => {
    const response = await authorizeBearer(command);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("vary")).toBe("authorization");
    const body = (await response.json()) as { recentAuthProof: string };
    expect(body).toEqual({ recentAuthProof: expect.any(String) });
    await expectBoundProof(body.recentAuthProof);
    expect(authMock).not.toHaveBeenCalled();
    expect(verifyTokenMock.mock.calls.map(([token]) => token)).toEqual([sessionToken]);
  });

  it("denies stale verification through both issuers", async () => {
    mockVerifiedTokens([4, -1]);
    await expect(authorizeBrowser(command)).resolves.toEqual({
      ok: false,
      code: "recent_authentication_required",
    });
    const response = await authorizeBearer(command);
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "recent_authentication_required" });
  });

  it.each([
    ["unknown action", { ...command, action: "profileDeletion:remove" }],
    ["sibling action", { ...command, action: "accountDeletion:request" }],
    ["invalid profile ID", { ...command, payload: { profileId: "profile/other", requestId } }],
    ["missing profile ID", { ...command, payload: { requestId } }],
    ["missing request ID", { ...command, payload: { profileId } }],
    [
      "noncanonical request ID",
      { ...command, payload: { profileId, requestId: requestId.toUpperCase() } },
    ],
    ["extra payload field", { ...command, payload: { ...command.payload, role: "owner" } }],
    ["extra command field", { ...command, sid: identity.sid }],
  ] as const)("rejects %s before verifying authentication", async (_label, input) => {
    await expect(authorizeBrowser(input)).resolves.toEqual({ ok: false, code: "invalid_request" });
    const response = await authorizeBearer(input);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "invalid_request" });
    expect(authMock).not.toHaveBeenCalled();
    expect(verifyTokenMock).not.toHaveBeenCalled();
  });
});
