import { auth, reverificationError, verifyToken } from "@clerk/nextjs/server";
import { verifyRecentAuthProof } from "@storytime/validators";
import { headers } from "next/headers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetReverificationRateLimitForTests } from "../app/api/adult/reverification/rate-limit";
import {
  downloadPrivacyExport,
  readLatestPrivacyExport,
  submitPrivacyExport,
} from "../app/app/family/actions";

vi.mock("@clerk/nextjs/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@clerk/nextjs/server")>()),
  auth: vi.fn(),
  verifyToken: vi.fn(),
}));
vi.mock("next/headers", () => ({ headers: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const now = 1_800_000_000_000;
const origin = "https://storytime.test";
const convex = "https://convex.storytime.test";
const key = "synthetic-privacy-export-proof-key-at-least-32-bytes";
const identity = {
  issuer: "https://clerk.storytime.test",
  subject: "user_fixture",
  sid: "sess_fixture",
};
const sessionToken = "synthetic.session";
const convexToken = "synthetic.convex";
const payload = {
  familyId: "family_fixture",
  requestId: "c0000000-0000-4000-8000-000000000001",
};
const receipt = { requestId: payload.requestId, status: "queued", updatedAt: now };
const snapshot = {
  schemaVersion: 1,
  policy: "synthetic_v1",
  requestedAt: now,
  ownerMembership: { role: "owner", createdAt: now - 1_000 },
};
const downloadAction = "privacyExportDelivery:download";
const getToken = vi.fn<Awaited<ReturnType<typeof auth>>["getToken"]>();
const verify = vi.mocked(verifyToken);

const success = (value: unknown) => Response.json({ status: "success", value });

function fixture({
  owner = true,
  loss = false,
  status = null,
  deliver = async () => success(snapshot),
}: {
  owner?: boolean;
  loss?: boolean;
  status?: unknown;
  deliver?: () => Promise<Response>;
} = {}) {
  const paths: string[] = [];
  const downloadProofs: string[] = [];
  let latest = status;
  let writes = 0;
  const fetchFixture = vi.fn(async (url: URL | string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as {
      path: string;
      args: [Record<string, unknown>];
    };
    const [args] = body.args;
    paths.push(body.path);
    expect(init.method).toBe("POST");
    expect(init.cache).toBe("no-store");
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${convexToken}`);
    if (body.path === "privacyExport:request") {
      expect(String(url)).toBe(`${convex}/api/mutation`);
      const { recentAuthProof, ...received } = args;
      expect(received).toEqual(payload);
      if (typeof recentAuthProof !== "string") throw new Error("Missing synthetic proof");
      expect(
        await verifyRecentAuthProof({
          action: "privacyExport:request",
          payload: received,
          proof: recentAuthProof,
          key,
          identity,
          environment: "test",
          nowMs: now,
        }),
      ).toBe(true);
      expect(owner).toBe(true);
      writes++;
      latest = receipt;
      if (loss) throw new Error("Synthetic lost response after commit");
      return success(receipt);
    }
    if (body.path === downloadAction) {
      expect(String(url)).toBe(`${convex}/api/mutation`);
      const { recentAuthProof, ...received } = args;
      expect(received).toEqual(payload);
      if (typeof recentAuthProof !== "string") throw new Error("Missing synthetic proof");
      const bound = { payload: received, proof: recentAuthProof, key, identity, nowMs: now };
      expect(
        await verifyRecentAuthProof({ ...bound, environment: "test", action: downloadAction }),
      ).toBe(true);
      expect(
        await verifyRecentAuthProof({
          ...bound,
          environment: "test",
          action: "privacyExport:request",
        }),
      ).toBe(false);
      downloadProofs.push(recentAuthProof);
      return deliver();
    }
    expect(String(url)).toBe(`${convex}/api/query`);
    switch (body.path) {
      case "families:getMine":
        expect(args).toEqual({ familyId: payload.familyId });
        return success(owner ? { ...args, status: "active" } : null);
      case "privacyExport:latest":
        expect(args).toEqual({ familyId: payload.familyId });
        return success(owner ? latest : null);
      case "privacyExport:status":
        expect(args).toEqual(payload);
        return success(owner ? latest : null);
      default:
        throw new Error("Unexpected synthetic backend request");
    }
  });
  vi.stubGlobal("fetch", fetchFixture);
  return { fetchFixture, paths, downloadProofs, writes: () => writes };
}

describe("web privacy export actions", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers({ now });
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("STORYTIME_PRIVACY_EXPORT_POLICY", "synthetic_v1");
    vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", convex);
    vi.stubEnv("STORYTIME_REAUTH_SECRET", key);
    vi.stubEnv("CLERK_SECRET_KEY", "sk_test_synthetic_export");
    vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", identity.issuer);
    vi.stubEnv("STORYTIME_WEB_ORIGINS", origin);
    resetReverificationRateLimitForTests();
    vi.mocked(headers).mockResolvedValue(
      new Headers({ origin }) as Awaited<ReturnType<typeof headers>>,
    );
    vi.mocked(auth, { partial: true }).mockResolvedValue({
      userId: identity.subject,
      sessionId: identity.sid,
      getToken,
    });
    getToken.mockImplementation(async (options) =>
      options?.template === "convex" ? convexToken : sessionToken,
    );
    verify.mockImplementation(async (token) => {
      if (token !== sessionToken && token !== convexToken) throw new Error("Unexpected token");
      return {
        __raw: token,
        iss: identity.issuer,
        sub: identity.subject,
        sid: identity.sid,
        iat: now / 1_000 - 10,
        nbf: now / 1_000 - 10,
        exp: now / 1_000 + 120,
        fva: [0, -1],
        ...(token === convexToken ? { aud: "convex" } : {}),
      };
    });
    fixture();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("submits with a real web-issued, action-bound proof and no paid capability check", async () => {
    const backend = fixture();
    await expect(submitPrivacyExport(identity.sid, payload, true)).resolves.toEqual({
      ok: true,
      receipt,
    });
    expect(backend.paths).toEqual([
      "families:getMine",
      "privacyExport:status",
      "privacyExport:request",
    ]);
    expect(backend.writes()).toBe(1);
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it("recovers a lost response with the same request ID without issuing a second proof", async () => {
    const backend = fixture({ loss: true });
    await expect(submitPrivacyExport(identity.sid, payload, true)).resolves.toEqual({
      ok: false,
      reason: "unavailable",
    });
    verify.mockClear();
    await expect(submitPrivacyExport(identity.sid, payload, true)).resolves.toEqual({
      ok: true,
      receipt,
    });
    expect(backend.paths.slice(-2)).toEqual(["families:getMine", "privacyExport:status"]);
    expect(backend.writes()).toBe(1);
    expect(verify).not.toHaveBeenCalled();
  });

  it("checks latest for the selected family without sending a request ID or a proof", async () => {
    const backend = fixture();
    await expect(readLatestPrivacyExport(identity.sid, payload.familyId)).resolves.toEqual({
      ok: true,
      receipt: null,
    });
    expect(backend.paths).toEqual(["privacyExport:latest", "families:getMine"]);
    expect(verify).not.toHaveBeenCalled();
  });

  it.each(["queued", "processing", "ready", "failed", "expired"])(
    "recovers a %s receipt through latest",
    async (status) => {
      const state = { ...receipt, status };
      const backend = fixture({ status: state });
      await expect(readLatestPrivacyExport(identity.sid, payload.familyId)).resolves.toEqual({
        ok: true,
        receipt: state,
      });
      expect(backend.paths).toEqual(["privacyExport:latest"]);
    },
  );

  it("fails closed when the selected family is unavailable to the current owner", async () => {
    const backend = fixture({ owner: false, status: receipt });
    const denied = { ok: false, reason: "denied" };
    await expect(readLatestPrivacyExport(identity.sid, payload.familyId)).resolves.toEqual(denied);
    await expect(submitPrivacyExport(identity.sid, payload, true)).resolves.toEqual(denied);
    expect(backend.paths).toEqual(["privacyExport:latest", "families:getMine", "families:getMine"]);
    expect(verify).not.toHaveBeenCalled();
  });

  it("returns only the strict snapshot and reissues a distinct proof after transport loss", async () => {
    const deliver = vi.fn(async () => success(snapshot));
    deliver.mockRejectedValueOnce(new Error("Synthetic lost download response"));
    const backend = fixture({ deliver });
    await expect(downloadPrivacyExport(identity.sid, payload, true)).resolves.toEqual({
      ok: false,
      reason: "unavailable",
    });
    await expect(downloadPrivacyExport(identity.sid, payload, true)).resolves.toEqual({
      ok: true,
      snapshot,
    });
    expect(backend.paths).toEqual([
      "families:getMine",
      downloadAction,
      "families:getMine",
      downloadAction,
    ]);
    expect(new Set(backend.downloadProofs).size).toBe(2);
  });

  it.each([
    { ...snapshot, originUrl: "https://synthetic.storytime.test/" },
    { ...snapshot, ownerMembership: { ...snapshot.ownerMembership, id: "synthetic-internal" } },
    { ...snapshot, schemaVersion: 2 },
    { ...snapshot, requestedAt: -1 },
  ])("rejects unexpected fields, versions and timestamps from delivery (%#)", async (value) => {
    fixture({ deliver: async () => success(value) });
    await expect(downloadPrivacyExport(identity.sid, payload, true)).resolves.toEqual({
      ok: false,
      reason: "unavailable",
    });
  });

  it.each([
    ["privacy_export_denied", "denied"],
    ["privacy_export_unavailable", "export_unavailable"],
    ["privacy_export_rate_limited", "rate_limited"],
    ["privacy_export_request_invalid", "invalid"],
    ["recent_authentication_required", "recent_auth"],
  ])("normalizes the delivery code %s without exposing backend details", async (code, reason) => {
    fixture({
      deliver: async () =>
        Response.json(
          { status: "error", errorData: { code }, errorMessage: "Synthetic private detail" },
          { status: 560 },
        ),
    });
    await expect(downloadPrivacyExport(identity.sid, payload, false)).resolves.toEqual({
      ok: false,
      reason,
    });
  });

  it("rejects download proof injection, a replaced session and a family outside owner scope", async () => {
    const backend = fixture({ owner: false });
    await expect(
      downloadPrivacyExport(identity.sid, { ...payload, recentAuthProof: "injected" }, true),
    ).resolves.toEqual({ ok: false, reason: "invalid" });
    await expect(downloadPrivacyExport("sess_other", payload, true)).resolves.toEqual({
      ok: false,
      reason: "account_changed",
    });
    await expect(downloadPrivacyExport(identity.sid, payload, true)).resolves.toEqual({
      ok: false,
      reason: "denied",
    });
    expect(backend.paths).toEqual(["families:getMine"]);
    expect(verify).not.toHaveBeenCalled();
  });

  it("challenges a stale download session while keeping the delivery mutation behind verification", async () => {
    const backend = fixture();
    verify.mockRejectedValue(new Error("Synthetic stale session"));
    await expect(downloadPrivacyExport(identity.sid, payload, true)).resolves.toEqual({
      ok: false,
      reason: "recent_auth",
      ...reverificationError({ level: "first_factor", afterMinutes: 5 }),
    });
    await expect(downloadPrivacyExport(identity.sid, payload, false)).resolves.toEqual({
      ok: false,
      reason: "recent_auth",
    });
    expect(backend.paths).toEqual(["families:getMine", "families:getMine"]);
  });

  it.each([
    ["privacy_export_denied", "denied"],
    ["privacy_export_unavailable", "export_unavailable"],
    ["privacy_export_rate_limited", "rate_limited"],
  ])("normalizes the backend code %s", async (code, reason) => {
    const backend = fixture();
    backend.fetchFixture.mockImplementationOnce(async () =>
      success({ familyId: payload.familyId, status: "active" }),
    );
    backend.fetchFixture.mockImplementationOnce(async () => success(null));
    backend.fetchFixture.mockImplementationOnce(async () =>
      Response.json({ status: "error", errorData: { code } }, { status: 560 }),
    );
    await expect(submitPrivacyExport(identity.sid, payload, true)).resolves.toEqual({
      ok: false,
      reason,
    });
    expect(backend.fetchFixture).toHaveBeenCalledTimes(3);
  });

  it("does not try a mutation when verified web freshness is missing", async () => {
    const backend = fixture();
    verify.mockRejectedValue(new Error("Synthetic invalid session token"));
    await expect(submitPrivacyExport(identity.sid, payload, false)).resolves.toEqual({
      ok: false,
      reason: "recent_auth",
    });
    expect(backend.paths).toEqual(["families:getMine", "privacyExport:status"]);
  });

  it("returns Clerk’s first-factor challenge when the browser can prompt", async () => {
    const backend = fixture();
    verify.mockRejectedValue(new Error("Synthetic stale session"));
    await expect(submitPrivacyExport(identity.sid, payload, true)).resolves.toEqual({
      ok: false,
      reason: "recent_auth",
      ...reverificationError({ level: "first_factor", afterMinutes: 5 }),
    });
    expect(backend.paths).toEqual(["families:getMine", "privacyExport:status"]);
  });

  it("never passes through extra receipt fields", async () => {
    const backend = fixture({ status: { ...receipt, archive: "synthetic-internal" } });
    await expect(readLatestPrivacyExport(identity.sid, payload.familyId)).resolves.toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(backend.paths).toEqual(["privacyExport:latest"]);
  });

  it("does not prompt or submit with an invalid command or a different session", async () => {
    const backend = fixture();
    await expect(
      submitPrivacyExport(identity.sid, { ...payload, recentAuthProof: "injected" }, true),
    ).resolves.toEqual({ ok: false, reason: "invalid" });
    await expect(submitPrivacyExport("sess_other", payload, true)).resolves.toEqual({
      ok: false,
      reason: "account_changed",
    });
    expect(backend.fetchFixture).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
  });

  it.each(["production", "preview", undefined])(
    "does not expose the operations in environment %s",
    async (environment) => {
      vi.stubEnv("APP_ENV", environment);
      const backend = fixture();
      const unavailable = { ok: false, reason: "export_unavailable" };
      await expect(readLatestPrivacyExport(identity.sid, payload.familyId)).resolves.toEqual(
        unavailable,
      );
      await expect(submitPrivacyExport(identity.sid, payload, true)).resolves.toEqual(unavailable);
      await expect(downloadPrivacyExport(identity.sid, payload, true)).resolves.toEqual(
        unavailable,
      );
      expect(auth).not.toHaveBeenCalled();
      expect(backend.fetchFixture).not.toHaveBeenCalled();
    },
  );

  it("requires the synthetic policy opt-in even in test", async () => {
    vi.stubEnv("STORYTIME_PRIVACY_EXPORT_POLICY", undefined);
    const backend = fixture();
    const unavailable = { ok: false, reason: "export_unavailable" };
    await expect(readLatestPrivacyExport(identity.sid, payload.familyId)).resolves.toEqual(
      unavailable,
    );
    await expect(submitPrivacyExport(identity.sid, payload, true)).resolves.toEqual(unavailable);
    await expect(downloadPrivacyExport(identity.sid, payload, true)).resolves.toEqual(unavailable);
    expect(backend.fetchFixture).not.toHaveBeenCalled();
    expect(auth).not.toHaveBeenCalled();
  });
});
