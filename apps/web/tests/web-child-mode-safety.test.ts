import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestWebChildSafetyStop } from "../app/app/child-mode/safety-action";

const { auth, getToken, fetcher } = vi.hoisted(() => ({
  auth: vi.fn(),
  getToken: vi.fn(),
  fetcher: vi.fn<typeof fetch>(),
}));
vi.mock("@clerk/nextjs/server", () => ({ auth }));

const session = "sess_nearby";
const command = {
  callId: "call_1",
  lockId: "lock_1",
  expectedRevision: 2,
  requestId: "c8fe89d6-8325-407d-8c0d-b5678103c771",
  action: "stop",
} as const;
const accepted = { ok: true, value: { ok: true } };

function reply(value: unknown) {
  return Response.json({ status: "success", value });
}

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "http://127.0.0.1:3817");
  vi.stubEnv("APP_ENV", "test");
  vi.stubGlobal("fetch", fetcher);
  getToken.mockResolvedValue("synthetic-session-token");
  auth.mockResolvedValue({
    userId: "user_nearby",
    sessionId: session,
    sessionClaims: { aud: "convex" },
    getToken,
  });
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("locked browser child safety bridge", () => {
  it.each(["stop", "help"] as const)(
    "forwards exact %s authority independently of media",
    async (action) => {
      const input = { ...command, action };
      fetcher.mockResolvedValueOnce(reply({ ok: true }));
      await expect(requestWebChildSafetyStop(session, input)).resolves.toEqual(accepted);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(fetcher).toHaveBeenCalledWith(
        "http://127.0.0.1:3817/api/mutation",
        expect.objectContaining({
          method: "POST",
          headers: {
            Authorization: "Bearer synthetic-session-token",
            "Content-Type": "application/json",
          },
          cache: "no-store",
          redirect: "error",
        }),
      );
      expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({
        path: "childMode:requestSafetyStop",
        args: [input],
        format: "convex_encoded_json",
      });
    },
  );

  it("denies a session change before issuing a token or contacting Convex", async () => {
    await expect(requestWebChildSafetyStop("sess_other", command)).resolves.toEqual({
      ok: false,
      reason: "account_changed",
    });
    expect(getToken).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects invalid or expanded bindings before authenticating", async () => {
    const expanded = { ...command, participantSid: "PA_stale" };
    for (const input of [
      expanded,
      { ...command, expectedRevision: 0 },
      { ...command, requestId: "bad" },
    ]) {
      await expect(requestWebChildSafetyStop(session, input)).resolves.toEqual({
        ok: false,
        reason: "invalid",
      });
    }
    expect(auth).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not treat a transport failure or unexpected recording/return state as acceptance", async () => {
    fetcher
      .mockRejectedValueOnce(new Error("synthetic network loss"))
      .mockResolvedValueOnce(reply({ ok: true, canReturn: true }))
      .mockResolvedValueOnce(reply({ ok: true }));
    for (const attempt of [1, 2]) {
      await expect(requestWebChildSafetyStop(session, command)).resolves.toEqual({
        ok: false,
        reason: "unavailable",
      });
      expect(fetcher).toHaveBeenCalledTimes(attempt);
    }
    await expect(requestWebChildSafetyStop(session, command)).resolves.toEqual(accepted);
    const requests = fetcher.mock.calls.map(([, options]) => options?.body);
    expect(new Set(requests).size).toBe(1);
  });
});
