import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadChildChapterStatus,
  loadWebChildMode,
  reconcileWebHandoff,
  returnWebSessionToAdult,
  stopChildChapter,
} from "../app/app/calls/actions";
import { handoffKey, parseHandoff } from "../app/app/child-mode/pending";

const { auth, issueWebActionAuthorization } = vi.hoisted(() => ({
  auth: vi.fn(),
  issueWebActionAuthorization: vi.fn(),
}));
vi.mock("@clerk/nextjs/server", () => ({
  auth,
  reverificationError: () => ({ reverification: "first_factor" }),
}));
vi.mock("../app/api/adult/reverification/issuer", () => ({
  issueWebActionAuthorization,
}));

const session = "sess_nearby";
const requestId = "c8fe89d6-8325-407d-8c0d-b5678103c771";
const child = { state: "child", lockId: "lock_1", revision: 2, callId: "call_1", canReturn: false };
const returned = { state: "adult" };
const returnCommand = { lockId: child.lockId, expectedRevision: child.revision, requestId };
const intent = { callId: child.callId, requestId };
const fetcher = vi.fn<typeof fetch>();

function reply(value: unknown) {
  return Response.json({ status: "success", value });
}

function backendRequests() {
  return fetcher.mock.calls.map(([, options]) => JSON.parse(String(options?.body)));
}

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "http://127.0.0.1:3817");
  vi.stubEnv("APP_ENV", "test");
  vi.stubGlobal("fetch", fetcher);
  auth.mockResolvedValue({
    userId: "user_nearby",
    sessionId: session,
    sessionClaims: { aud: "convex" },
    getToken: async () => "synthetic-session-token",
  });
  issueWebActionAuthorization.mockResolvedValue({
    ok: true,
    convexToken: "synthetic-proof-session-token",
    recentAuthProof: "synthetic-return-proof",
  });
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("web child session bridge", () => {
  it("uses the verified Clerk session and validates the server lock projection", async () => {
    fetcher.mockResolvedValueOnce(reply(child));
    await expect(loadWebChildMode(session)).resolves.toEqual({ ok: true, value: child });
    expect(backendRequests()).toMatchObject([{ path: "childMode:state", args: [{}] }]);
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ cache: "no-store" });
  });

  it("fails closed on an unknown state, extra fields, wrong session and network loss", async () => {
    fetcher
      .mockResolvedValueOnce(reply({ state: "unknown" }))
      .mockResolvedValueOnce(reply({ state: "adult", lockId: child.lockId }))
      .mockRejectedValueOnce(new Error("synthetic network loss"));
    for (let retry = 0; retry < 3; retry++) {
      await expect(loadWebChildMode(session)).resolves.toEqual({
        ok: false,
        reason: "unavailable",
      });
    }
    await expect(loadWebChildMode("sess_independent")).resolves.toEqual({
      ok: false,
      reason: "account_changed",
    });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("reconciles the exact persisted call and request before accepting an adult result", async () => {
    fetcher.mockResolvedValueOnce(reply(returned));
    await expect(reconcileWebHandoff(session, intent)).resolves.toEqual({
      ok: true,
      value: returned,
    });
    expect(backendRequests()).toMatchObject([
      { path: "childMode:reconcileHandoff", args: [intent] },
    ]);
  });

  it("rejects an invalid reconciliation intent before calling the backend", async () => {
    await expect(reconcileWebHandoff(session, { ...intent, requestId: "bad" })).resolves.toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("checks the chapter only with its locked call ID", async () => {
    fetcher.mockResolvedValueOnce(reply(child)).mockResolvedValueOnce(reply({ status: "ACTIVE" }));
    await expect(loadChildChapterStatus(session, child.callId)).resolves.toEqual({
      ok: true,
      value: "ACTIVE",
    });
    fetcher.mockResolvedValueOnce(reply(child));
    await expect(loadChildChapterStatus(session, "call_other")).resolves.toEqual({
      ok: false,
      reason: "denied",
    });
    expect(backendRequests()).toMatchObject([
      { path: "childMode:state" },
      { path: "childMode:call", args: [{ callId: child.callId }] },
      { path: "childMode:state" },
    ]);
  });

  it("requests a scoped stop without turning its acknowledgement into adult authorization", async () => {
    fetcher.mockResolvedValueOnce(reply({ ok: true }));
    await expect(stopChildChapter(session, child.callId)).resolves.toEqual({
      ok: true,
      value: { ok: true },
    });
    expect(backendRequests()).toMatchObject([
      { path: "childMode:stop", args: [{ callId: child.callId }] },
    ]);
  });

  it("issues no return proof while the server reports teardown pending or a different revision", async () => {
    fetcher
      .mockResolvedValueOnce(reply(child))
      .mockResolvedValueOnce(reply({ ...child, canReturn: true, revision: 3 }));
    for (let retry = 0; retry < 2; retry++) {
      await expect(returnWebSessionToAdult(session, returnCommand)).resolves.toEqual({
        ok: false,
        reason: "stale",
      });
    }
    expect(issueWebActionAuthorization).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("sends a bound proof only to the return mutation and returns only the verified new state", async () => {
    fetcher
      .mockResolvedValueOnce(reply({ ...child, canReturn: true }))
      .mockResolvedValueOnce(reply(returned));
    await expect(returnWebSessionToAdult(session, returnCommand)).resolves.toEqual({
      ok: true,
      value: returned,
    });
    expect(issueWebActionAuthorization).toHaveBeenCalledWith({
      command: { action: "childMode:returnToAdult", payload: returnCommand },
      expectedSession: session,
    });
    expect(backendRequests()[1]).toMatchObject({
      path: "childMode:returnToAdult",
      args: [{ ...returnCommand, recentAuthProof: "synthetic-return-proof" }],
    });
    expect(fetcher.mock.calls[1]?.[1]?.headers).toMatchObject({
      Authorization: "Bearer synthetic-proof-session-token",
    });
  });

  it("offers one challenge for an insufficiently fresh factor and stays closed on retry", async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      fetcher
        .mockResolvedValueOnce(reply({ ...child, canReturn: true }))
        .mockResolvedValueOnce(
          Response.json(
            { status: "error", errorData: { code: "recent_authentication_required" } },
            { status: 560 },
          ),
        );
    }
    await expect(returnWebSessionToAdult(session, returnCommand, true)).resolves.toEqual({
      ok: false,
      reason: "recent_auth",
      reverification: "first_factor",
    });
    await expect(returnWebSessionToAdult(session, returnCommand)).resolves.toEqual({
      ok: false,
      reason: "recent_auth",
    });
  });
});

describe("pending handoff representation", () => {
  it("scopes the cookie to one session and accepts exact opaque call and request IDs", () => {
    expect(handoffKey(session)).not.toBe(handoffKey("sess_independent"));
    expect(parseHandoff(`${intent.callId}.${intent.requestId}`)).toEqual(intent);
    expect(parseHandoff(`bad/call.${intent.requestId}`)).toBeNull();
    expect(parseHandoff(`${intent.callId}.${intent.requestId}.extra`)).toBeNull();
    expect(() => handoffKey("sess; unsafe")).toThrow("Invalid browser session");
  });
});
