import { auth, verifyToken } from "@clerk/nextjs/server";
import { verifyRecentAuthProof } from "@storytime/validators";
import { headers } from "next/headers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issueWebActionAuthorization } from "../app/api/adult/reverification/issuer";
import { resetReverificationRateLimitForTests } from "../app/api/adult/reverification/rate-limit";
import { POST } from "../app/api/adult/reverification/route";

vi.mock("@clerk/nextjs/server", () => ({ auth: vi.fn(), verifyToken: vi.fn() }));
vi.mock("next/headers", () => ({ headers: vi.fn() }));

const action = "privacyExport:request";
const payload = {
  familyId: "family_synthetic",
  requestId: "c0000000-0000-4000-8000-000000000001",
};
const command = { action, payload } as const;
const nowMs = 1_800_000_000_000;
const nowSeconds = nowMs / 1_000;
const origin = "https://storytime.test";
const key = "synthetic-privacy-export-reverification-key";
const sessionToken = "synthetic.export.session";
const convexToken = "synthetic.export.convex";
const identity = {
  issuer: "https://test-clerk.example",
  subject: "user_synthetic_export",
  sid: "sess_synthetic_export",
};
const sdkClaims: Awaited<ReturnType<typeof verifyToken>> = {
  __raw: "synthetic",
  iss: identity.issuer,
  sub: identity.subject,
  sid: identity.sid,
  iat: nowSeconds - 10,
  nbf: nowSeconds - 10,
  exp: nowSeconds + 120,
  fva: [0, -1],
};
const authMock = vi.mocked(auth, { partial: true });
const verifyTokenMock = vi.mocked(verifyToken);
const getToken = vi.fn<Awaited<ReturnType<typeof auth>>["getToken"]>();

function issueOnWeb(input: unknown) {
  return issueWebActionAuthorization({ command: input, expectedSession: identity.sid, nowMs });
}

function issueForNative(input: unknown) {
  return POST(
    new Request(`${origin}/api/adult/reverification`, {
      method: "POST",
      headers: { authorization: `Bearer ${sessionToken}`, "content-type": "application/json" },
      body: JSON.stringify(input),
    }),
  );
}

async function expectExportBinding(proof: string) {
  const binding = { key, identity, environment: "test", proof, nowMs };
  expect(proof).toMatch(/^v1\.\d+\.\d+\.[0-9a-f]{32}\.[0-9a-f]{64}$/);
  await expect(verifyRecentAuthProof({ ...binding, ...command })).resolves.toBe(true);
  await expect(
    verifyRecentAuthProof({
      ...binding,
      action,
      payload: { ...payload, familyId: "family_other" },
    }),
  ).resolves.toBe(false);
  await expect(
    verifyRecentAuthProof({
      ...binding,
      action,
      payload: { ...payload, requestId: "c0000000-0000-4000-8000-000000000002" },
    }),
  ).resolves.toBe(false);
  await expect(
    verifyRecentAuthProof({
      ...binding,
      action: "chapterDeletion:requestChapterDeletion",
      payload: { chapterId: "chapter_synthetic", requestId: payload.requestId },
    }),
  ).resolves.toBe(false);
}

describe("privacy export reverification issuance", () => {
  const consoleMethods = ["log", "info", "warn", "error", "debug"] as const;

  beforeEach(() => {
    vi.useFakeTimers({ now: nowMs });
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("STORYTIME_REAUTH_SECRET", key);
    vi.stubEnv("CLERK_SECRET_KEY", "sk_test_synthetic_export");
    vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", identity.issuer);
    vi.stubEnv("STORYTIME_WEB_ORIGINS", origin);
    resetReverificationRateLimitForTests();
    authMock.mockReset();
    verifyTokenMock.mockReset();
    getToken.mockReset();
    vi.mocked(headers).mockResolvedValue(
      new Headers({ origin }) as Awaited<ReturnType<typeof headers>>,
    );
    authMock.mockResolvedValue({
      userId: identity.subject,
      sessionId: identity.sid,
      getToken,
    });
    getToken.mockImplementation(async (options) =>
      options?.template ? convexToken : sessionToken,
    );
    verifyTokenMock.mockImplementation(async (token) => {
      if (token === sessionToken) return sdkClaims;
      if (token === convexToken) return { ...sdkClaims, aud: "convex" };
      throw new Error("Unexpected token in synthetic Clerk fixture");
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        throw new Error("Unexpected network request in issuer test");
      }),
    );
    for (const method of consoleMethods) vi.spyOn(console, method).mockImplementation(() => {});
  });

  afterEach(() => {
    try {
      expect(fetch).not.toHaveBeenCalled();
      for (const method of consoleMethods) expect(console[method]).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      vi.useRealTimers();
    }
  });

  it("issues a web proof with the verified same-session Convex token", async () => {
    const result = await issueOnWeb(command);
    expect(result).toEqual({ ok: true, convexToken, recentAuthProof: expect.any(String) });
    if (result.ok) await expectExportBinding(result.recentAuthProof);
    expect(verifyTokenMock).toHaveBeenNthCalledWith(1, sessionToken, expect.any(Object));
    expect(verifyTokenMock).toHaveBeenNthCalledWith(
      2,
      convexToken,
      expect.objectContaining({ audience: "convex" }),
    );
  });

  it("issues only the proof over the bearer-only native endpoint", async () => {
    const response = await issueForNative(command);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("vary")).toBe("authorization");
    const body: unknown = await response.json();
    expect(body).toEqual({ recentAuthProof: expect.any(String) });
    const { recentAuthProof } = body as { recentAuthProof: string };
    await expectExportBinding(recentAuthProof);
    expect(verifyTokenMock.mock.calls).toEqual([[sessionToken, expect.any(Object)]]);
    expect(authMock).not.toHaveBeenCalled();
  });

  it("denies stale signed session claims in both issuers", async () => {
    verifyTokenMock.mockResolvedValue({ ...sdkClaims, fva: [5, -1] });

    await expect(issueOnWeb(command)).resolves.toEqual({
      ok: false,
      code: "recent_authentication_required",
    });
    expect(getToken.mock.calls).toEqual([[]]);
    const response = await issueForNative(command);
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ error: "recent_authentication_required" });
  });

  it.each([
    ["an injected proof", { ...payload, recentAuthProof: "synthetic-untrusted-proof" }],
    ["a missing family", { requestId: payload.requestId }],
    ["a missing request ID", { familyId: payload.familyId }],
    ["a non-UUIDv4 request ID", { ...payload, requestId: "c0000000-0000-1000-8000-000000000001" }],
  ])("rejects %s before checking the session in either issuer", async (_label, invalidPayload) => {
    const invalidCommand = { action, payload: invalidPayload };
    await expect(issueOnWeb(invalidCommand)).resolves.toEqual({
      ok: false,
      code: "invalid_request",
    });
    const response = await issueForNative(invalidCommand);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "invalid_request" });
    expect(authMock).not.toHaveBeenCalled();
    expect(verifyTokenMock).not.toHaveBeenCalled();
  });
});
