import { auth, verifyToken } from "@clerk/nextjs/server";
import { verifyRecentAuthProof } from "@storytime/validators";
import { headers } from "next/headers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issueWebActionAuthorization } from "../app/api/adult/reverification/issuer";
import { resetReverificationRateLimitForTests } from "../app/api/adult/reverification/rate-limit";
import { POST } from "../app/api/adult/reverification/route";

vi.mock("@clerk/nextjs/server", () => ({ auth: vi.fn(), verifyToken: vi.fn() }));
vi.mock("next/headers", () => ({ headers: vi.fn() }));

const payload = {
  familyId: "family_synthetic",
  requestId: "c0000000-0000-4000-8000-000000000001",
};
const command = { action: "privacyExportDelivery:download", payload } as const;
const requestCommand = { ...command, action: "privacyExport:request" } as const;
const nowMs = 1_800_000_000_000;
const nowSeconds = nowMs / 1_000;
const origin = "https://storytime.test";
const key = "synthetic-privacy-export-delivery-proof-key";
const sessionToken = "synthetic.delivery.session";
const convexToken = "synthetic.delivery.convex";
const identity = {
  issuer: "https://test-clerk.example",
  subject: "user_synthetic_export",
  sid: "sess_synthetic_export",
};
const claims: Awaited<ReturnType<typeof verifyToken>> = {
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
const network = vi.fn(() => {
  throw new Error("Unexpected network request in issuer test");
});

function issueOnWeb(input: unknown) {
  return issueWebActionAuthorization({ command: input, expectedSession: identity.sid });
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

async function expectDownloadBinding(proof: string, issuedAt = nowMs) {
  const binding = { key, identity, environment: "test", proof, nowMs: issuedAt, ...command };
  await expect(verifyRecentAuthProof(binding)).resolves.toBe(true);
  await expect(verifyRecentAuthProof({ ...binding, ...requestCommand })).resolves.toBe(false);
  for (const changed of [
    { ...payload, familyId: "family_other" },
    { ...payload, requestId: "c0000000-0000-4000-8000-000000000002" },
  ]) {
    await expect(verifyRecentAuthProof({ ...binding, payload: changed })).resolves.toBe(false);
  }
  const expiresAt = issuedAt + 60_000;
  await expect(verifyRecentAuthProof({ ...binding, nowMs: expiresAt - 1 })).resolves.toBe(true);
  await expect(verifyRecentAuthProof({ ...binding, nowMs: expiresAt })).resolves.toBe(false);
}

describe("privacy export download reverification issuance", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: nowMs });
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("STORYTIME_REAUTH_SECRET", key);
    vi.stubEnv("CLERK_SECRET_KEY", "sk_test_synthetic_delivery");
    vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", identity.issuer);
    vi.stubEnv("STORYTIME_WEB_ORIGINS", origin);
    resetReverificationRateLimitForTests();
    vi.clearAllMocks();
    vi.stubGlobal("fetch", network);
    vi.mocked(headers).mockResolvedValue(
      new Headers({ origin }) as Awaited<ReturnType<typeof headers>>,
    );
    authMock.mockResolvedValue({ userId: identity.subject, sessionId: identity.sid, getToken });
    getToken.mockImplementation(async (options) =>
      options?.template ? convexToken : sessionToken,
    );
    verifyTokenMock.mockImplementation(async (token) => {
      if (token === sessionToken) return claims;
      if (token === convexToken) return { ...claims, aud: "convex" };
      throw new Error("Unexpected token in synthetic Clerk fixture");
    });
  });

  afterEach(() => {
    try {
      expect(network).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      vi.useRealTimers();
    }
  });

  it("issues a download proof and a same-session Convex token from the web helper", async () => {
    const result = await issueOnWeb(command);
    expect(result).toEqual({ ok: true, convexToken, recentAuthProof: expect.any(String) });
    if (!result.ok) throw new Error("Expected download proof");
    await expectDownloadBinding(result.recentAuthProof);
    expect(verifyTokenMock).toHaveBeenNthCalledWith(1, sessionToken, expect.any(Object));
    expect(verifyTokenMock).toHaveBeenNthCalledWith(
      2,
      convexToken,
      expect.objectContaining({ audience: "convex" }),
    );

    const request = await issueOnWeb(requestCommand);
    if (!request.ok) throw new Error("Expected request proof");
    const binding = { key, identity, environment: "test", proof: request.recentAuthProof, nowMs };
    await expect(verifyRecentAuthProof({ ...binding, ...requestCommand })).resolves.toBe(true);
    await expect(verifyRecentAuthProof({ ...binding, ...command })).resolves.toBe(false);
  });

  it("issues a fresh proof per call through the native bearer endpoint", async () => {
    const first = await issueForNative(command);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(first.headers.get("vary")).toBe("authorization");
    const firstBody = (await first.json()) as { recentAuthProof: string };
    expect(firstBody).toEqual({ recentAuthProof: expect.any(String) });
    await expectDownloadBinding(firstBody.recentAuthProof);

    vi.setSystemTime(nowMs + 1);
    const second = await issueForNative(command);
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as { recentAuthProof: string };
    expect(secondBody).toEqual({ recentAuthProof: expect.any(String) });
    expect(secondBody.recentAuthProof).not.toBe(firstBody.recentAuthProof);
    await expectDownloadBinding(secondBody.recentAuthProof, nowMs + 1);
    expect(verifyTokenMock.mock.calls).toEqual([
      [sessionToken, expect.any(Object)],
      [sessionToken, expect.any(Object)],
    ]);
    expect(authMock).not.toHaveBeenCalled();
  });

  it.each([
    ["a missing family", { ...command, payload: { requestId: payload.requestId } }],
    ["a malformed family", { ...command, payload: { ...payload, familyId: "family/other" } }],
    ["a missing request ID", { ...command, payload: { familyId: payload.familyId } }],
    ["a malformed request ID", { ...command, payload: { ...payload, requestId: "request_other" } }],
    ["an injected proof", { ...command, payload: { ...payload, recentAuthProof: "untrusted" } }],
    ["an extra field on the command", { ...command, policy: "synthetic_v1" }],
    ["an unregistered action", { ...command, action: "privacyExport:download" }],
  ])("rejects %s before verifying either session", async (_label, input) => {
    await expect(issueOnWeb(input)).resolves.toEqual({ ok: false, code: "invalid_request" });
    const native = await issueForNative(input);
    expect(native.status).toBe(400);
    await expect(native.json()).resolves.toEqual({ error: "invalid_request" });
    expect(authMock).not.toHaveBeenCalled();
    expect(verifyTokenMock).not.toHaveBeenCalled();
  });

  it("requires recent session claims in both issuers", async () => {
    verifyTokenMock.mockResolvedValue({ ...claims, fva: [5, -1] });
    await expect(issueOnWeb(command)).resolves.toEqual({
      ok: false,
      code: "recent_authentication_required",
    });
    const native = await issueForNative(command);
    expect(native.status).toBe(401);
    await expect(native.json()).resolves.toEqual({ error: "recent_authentication_required" });
  });

  it.each(["preview", "production"])("leaves both issuers disabled in %s", async (environment) => {
    vi.stubEnv("APP_ENV", environment);
    await expect(issueOnWeb(command)).resolves.toEqual({
      ok: false,
      code: "reverification_disabled",
    });
    const native = await issueForNative(command);
    expect(native.status).toBe(404);
    await expect(native.json()).resolves.toEqual({ error: "not_found" });
    expect(authMock).not.toHaveBeenCalled();
    expect(verifyTokenMock).not.toHaveBeenCalled();
  });
});
