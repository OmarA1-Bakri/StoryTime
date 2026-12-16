import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dismissAdultSafetyAlert, loadAdultSafetyAlerts } from "../app/app/calls/actions";
import { callViewSchema } from "../app/app/calls/model";

const { auth } = vi.hoisted(() => ({ auth: vi.fn() }));
vi.mock("@clerk/nextjs/server", () => ({ auth }));

const sessionId = "sess_fixture";
const alert = { callId: "call_fixture", childSafetyRequested: true };
const fetcher = vi.fn<typeof fetch>();

function reply(value: unknown) {
  return Response.json({ status: "success", value });
}

function requests() {
  return fetcher.mock.calls.map(([url, options]) => ({
    url,
    cache: options?.cache,
    body: JSON.parse(String(options?.body)),
  }));
}

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "http://127.0.0.1:3817");
  vi.stubEnv("APP_ENV", "test");
  vi.stubGlobal("fetch", fetcher);
  auth.mockResolvedValue({
    userId: "user_fixture",
    sessionId,
    sessionClaims: { aud: "convex" },
    getToken: async () => "synthetic-session-token",
  });
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("authenticated web safety notices", () => {
  it("reads pending notices independently of the call inbox and sends no actor selector", async () => {
    fetcher.mockResolvedValueOnce(reply([alert])).mockResolvedValueOnce(reply([]));
    await expect(loadAdultSafetyAlerts(sessionId)).resolves.toEqual({ ok: true, value: [alert] });
    await expect(loadAdultSafetyAlerts(sessionId)).resolves.toEqual({ ok: true, value: [] });
    expect(requests()).toEqual(
      Array.from({ length: 2 }, () => ({
        url: "http://127.0.0.1:3817/api/query",
        cache: "no-store",
        body: { path: "callInbox:pendingSafetyAlerts", args: [{}], format: "convex_encoded_json" },
      })),
    );
  });

  it("rejects cross-session reads and dismissals and invalid IDs before transport", async () => {
    await expect(loadAdultSafetyAlerts("sess_previous")).resolves.toMatchObject({
      ok: false,
      reason: "account_changed",
    });
    await expect(dismissAdultSafetyAlert("sess_previous", alert.callId)).resolves.toMatchObject({
      ok: false,
      reason: "account_changed",
    });
    await expect(dismissAdultSafetyAlert(sessionId, "call/invalid")).resolves.toMatchObject({
      ok: false,
      reason: "invalid",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    { callId: "call_fixture" },
    { ...alert, childSafetyRequested: false },
    { ...alert, extra: "synthetic content" },
  ])("rejects a malformed notice projection", async (projection) => {
    fetcher.mockResolvedValueOnce(reply([projection]));
    await expect(loadAdultSafetyAlerts(sessionId)).resolves.toEqual({
      ok: false,
      reason: "unavailable",
    });
  });

  it("propagates a backend authorization denial for reads and acknowledgments", async () => {
    const denied = (code: string) => Response.json({ status: "error", errorData: { code } });
    fetcher
      .mockResolvedValueOnce(denied("child_mode_locked"))
      .mockResolvedValueOnce(denied("call_access_denied"));
    await expect(loadAdultSafetyAlerts(sessionId)).resolves.toMatchObject({
      ok: false,
      reason: "denied",
    });
    await expect(dismissAdultSafetyAlert(sessionId, alert.callId)).resolves.toMatchObject({
      ok: false,
      reason: "denied",
    });
  });

  it("keeps failed acknowledgments retryable and accepts only an exact receipt", async () => {
    fetcher
      .mockRejectedValueOnce(new Error("synthetic transport error"))
      .mockResolvedValueOnce(reply({ ok: true, extra: "unexpected" }))
      .mockResolvedValueOnce(reply({ ok: true }));
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(dismissAdultSafetyAlert(sessionId, alert.callId)).resolves.toEqual({
        ok: false,
        reason: "unavailable",
      });
    }
    await expect(dismissAdultSafetyAlert(sessionId, alert.callId)).resolves.toEqual({
      ok: true,
      value: { ok: true },
    });
    expect(requests()).toEqual(
      Array.from({ length: 3 }, () => ({
        url: "http://127.0.0.1:3817/api/mutation",
        cache: "no-store",
        body: {
          path: "callInbox:acknowledgeSafetyAlert",
          args: [{ callId: alert.callId }],
          format: "convex_encoded_json",
        },
      })),
    );
  });

  it("accepts ordinary call detail and preserves only the literal safety marker", () => {
    const call = {
      callId: alert.callId,
      status: "CANCELLED",
      version: 2,
      authorityRevision: 2,
      expiresAt: 120,
      role: "recipient",
      canAcknowledge: false,
      canAccept: false,
      canDecline: false,
      canCancel: false,
    };
    expect(callViewSchema.parse(call)).toEqual(call);
    expect(callViewSchema.parse({ ...call, ...alert })).toEqual({ ...call, ...alert });
    expect(callViewSchema.safeParse({ ...call, childSafetyRequested: false }).success).toBe(false);
  });
});
