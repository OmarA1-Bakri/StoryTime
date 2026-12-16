import { auth, verifyToken } from "@clerk/nextjs/server";
import { verifyRecentAuthProof } from "@storytime/validators";
import { headers } from "next/headers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issueWebActionAuthorization } from "../app/api/adult/reverification/issuer";
import { resetReverificationRateLimitForTests } from "../app/api/adult/reverification/rate-limit";
import { POST } from "../app/api/adult/reverification/route";

vi.mock("@clerk/nextjs/server", () => ({ auth: vi.fn(), verifyToken: vi.fn() }));
vi.mock("next/headers", () => ({ headers: vi.fn() }));

const nowMs = 1_800_000_000_000;
const key = "synthetic-reverification-key-for-child-mode-tests";
const identity = {
  issuer: "https://clerk-test.example",
  subject: "user_fixture",
  sid: "sess_fixture",
};
const origin = "https://storytime-test.example";
const token = "synthetic.session.jwt";
const command = {
  action: "childMode:returnToAdult",
  payload: { lockId: "lock_fixture", expectedRevision: 2, requestId: "return_fixture" },
} as const;
const verifiedClaims: Awaited<ReturnType<typeof verifyToken>> = {
  __raw: token,
  iss: identity.issuer,
  sub: identity.subject,
  sid: identity.sid,
  iat: nowMs / 1000,
  exp: nowMs / 1000 + 120,
  nbf: nowMs / 1000,
  fva: [0, -1],
  aud: "convex",
};

function post(body: unknown = command) {
  return POST(
    new Request(`${origin}/api/adult/reverification`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

function verify(
  proof: unknown,
  overrides: Partial<Parameters<typeof verifyRecentAuthProof>[0]> = {},
) {
  return verifyRecentAuthProof({
    ...command,
    identity,
    environment: "test",
    key,
    nowMs,
    factorVerifiedAfterMs: nowMs - 90_000,
    proof,
    ...overrides,
  });
}

describe("child mode return proof issuance", () => {
  beforeEach(() => {
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("STORYTIME_REAUTH_SECRET", key);
    vi.stubEnv("CLERK_SECRET_KEY", "sk_test_synthetic_backend_secret");
    vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", identity.issuer);
    vi.stubEnv("STORYTIME_WEB_ORIGINS", origin);
    vi.spyOn(Date, "now").mockReturnValue(nowMs);
    vi.mocked(verifyToken).mockResolvedValue(verifiedClaims);
  });

  afterEach(() => {
    resetReverificationRateLimitForTests();
    vi.resetAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("signs a mobile command with verified Clerk evidence and prevents replay across sessions or revisions", async () => {
    const response = await post();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { recentAuthProof } = await response.json();
    await expect(verify(recentAuthProof)).resolves.toBe(true);
    await expect(
      verify(recentAuthProof, { identity: { ...identity, sid: "sess_other" } }),
    ).resolves.toBe(false);
    await expect(
      verify(recentAuthProof, { payload: { ...command.payload, expectedRevision: 3 } }),
    ).resolves.toBe(false);
    await expect(verify(recentAuthProof, { factorVerifiedAfterMs: nowMs - 30_000 })).resolves.toBe(
      false,
    );
  });

  it("rejects a caller-supplied session or freshness field and rejects failed Clerk verification", async () => {
    for (const extra of [{ sid: identity.sid }, { factorVerifiedAfterMs: 100 }]) {
      const response = await post({ ...command, payload: { ...command.payload, ...extra } });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_request" });
    }
    expect(verifyToken).not.toHaveBeenCalled();
    vi.mocked(verifyToken).mockRejectedValueOnce(new Error("synthetic token verification error"));
    const response = await post();
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "recent_authentication_required" });
  });

  it("uses the same proof binding in the web action issuer", async () => {
    vi.mocked(headers).mockResolvedValue(new Headers({ origin, "sec-fetch-site": "same-origin" }));
    vi.mocked(auth, { partial: true }).mockResolvedValue({
      userId: identity.subject,
      sessionId: identity.sid,
      getToken: vi.fn().mockResolvedValue(token),
    });

    const result = await issueWebActionAuthorization({ command, expectedSession: identity.sid });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.code);
    expect(result.convexToken).toBe(token);
    await expect(verify(result.recentAuthProof)).resolves.toBe(true);
    await expect(
      issueWebActionAuthorization({ command, expectedSession: "sess_other" }),
    ).resolves.toEqual({ ok: false, code: "recent_authentication_required" });
  });
});
