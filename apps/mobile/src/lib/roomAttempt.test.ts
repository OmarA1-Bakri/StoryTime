import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveKitCredentialError } from "./livekitCredentials";
import { createRoomAttempt, type RoomAttemptState } from "./roomAttempt";

const fetchMock = vi.fn<typeof fetch>();

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function setup() {
  const update = vi.fn<(state: RoomAttemptState) => void>();
  const attempt = createRoomAttempt(update);
  attempt.activate();
  return { attempt, update };
}

beforeEach(() => {
  vi.stubEnv("EXPO_PUBLIC_STORYTIME_API_URL", "https://api.storytime.test");
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("room access attempt", () => {
  it.each([
    { kind: "missing", sessionId: undefined },
    { kind: "repeated", sessionId: ["chapter-1"] },
    { kind: "slash", sessionId: "chapter/1" },
    { kind: "newline", sessionId: "chapter-1\n" },
    { kind: "oversized", sessionId: "a".repeat(101) },
  ])("rejects $kind route input before Clerk or fetch", async ({ sessionId }) => {
    const { attempt, update } = setup();
    const getToken = vi.fn<() => Promise<string | null>>();

    await attempt.join(sessionId, getToken);

    expect(getToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(update.mock.calls).toEqual([
      [{ status: "idle" }],
      [{ status: "failed", message: new LiveKitCredentialError("invalid_session").message }],
    ]);
  });

  it("ignores duplicate taps and a token that resolves after leaving", async () => {
    const { attempt, update } = setup();
    const token = deferred<string>();
    const getToken = vi.fn(() => token.promise);
    const joining = attempt.join("chapter-1", getToken);
    await attempt.join("chapter-1", getToken);
    expect(getToken).toHaveBeenCalledTimes(1);

    attempt.cancel();
    await attempt.join("chapter-1", getToken);
    token.resolve("adult-token");
    await joining;

    expect(getToken).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(update.mock.calls).toEqual([[{ status: "idle" }], [{ status: "joining" }]]);
  });

  it("ignores an aborted request that finishes after a replacement starts", async () => {
    const { attempt, update } = setup();
    const staleResponse = deferred<Response>();
    const currentResponse = deferred<Response>();
    const requested = deferred<void>();
    fetchMock.mockImplementationOnce(() => {
      requested.resolve();
      return staleResponse.promise;
    });
    fetchMock.mockReturnValueOnce(currentResponse.promise);
    const stale = attempt.join("chapter-1", async () => "old-adult-token");
    await requested.promise;

    attempt.cancel();
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    attempt.activate();
    const current = attempt.join("chapter-2", async () => "new-adult-token");
    staleResponse.resolve(
      Response.json({ serverUrl: "wss://legacy.test", token: "old-grant", expiresInSeconds: 900 }),
    );
    await stale;

    expect(update).toHaveBeenLastCalledWith({ status: "joining" });
    await attempt.join("chapter-2", async () => "duplicate-token");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[1]?.signal?.aborted).toBe(false);

    currentResponse.resolve(new Response(null, { status: 403 }));
    await current;
    expect(update).toHaveBeenCalledTimes(5);
    expect(update).toHaveBeenLastCalledWith({
      status: "failed",
      message: new LiveKitCredentialError("denied").message,
    });
  });

  it("allows a manual retry with fresh authentication after denial", async () => {
    const { attempt, update } = setup();
    const retryResponse = deferred<Response>();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
    fetchMock.mockReturnValueOnce(retryResponse.promise);
    const getToken = vi
      .fn<() => Promise<string | null>>()
      .mockResolvedValueOnce("first-token")
      .mockResolvedValueOnce("retry-token");

    await attempt.join("chapter-1", getToken);
    expect(update).toHaveBeenLastCalledWith({
      status: "failed",
      message: new LiveKitCredentialError("media_authorization_unavailable").message,
    });

    const retry = attempt.join("chapter-1", getToken);
    expect(update).toHaveBeenLastCalledWith({ status: "joining" });
    retryResponse.resolve(
      Response.json({
        serverUrl: "wss://legacy.test",
        token: "legacy-grant",
        expiresInSeconds: 900,
      }),
    );
    await retry;

    expect(getToken).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[1]?.headers).toMatchObject({
      authorization: "Bearer retry-token",
    });
    expect(update).toHaveBeenLastCalledWith({
      status: "failed",
      message: new LiveKitCredentialError("unverified_legacy_grant").message,
    });
  });
});
