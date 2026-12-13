import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  fetchLiveKitCredentials,
  LiveKitCredentialError,
  type LiveKitCredentialFailureCode,
} from "./livekitCredentials";

const apiBaseUrl = "https://api.storytime.test/";
const sessionId = "chapter_123-abc";
const sessionToken = "clerk-session-token";
const originalApiUrl = process.env.EXPO_PUBLIC_STORYTIME_API_URL;
const fetchMock = vi.fn<typeof fetch>();

function jsonResponse(body: unknown, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function expectFailure(
  promise: Promise<unknown>,
  code: LiveKitCredentialFailureCode,
): Promise<LiveKitCredentialError> {
  const error = await promise.then(
    () => null,
    (cause: unknown) => cause,
  );
  expect(error).toBeInstanceOf(LiveKitCredentialError);
  const credentialError = error as LiveKitCredentialError;
  expect(credentialError.code).toBe(code);
  return credentialError;
}

beforeEach(() => {
  process.env.EXPO_PUBLIC_STORYTIME_API_URL = apiBaseUrl;
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (originalApiUrl === undefined) delete process.env.EXPO_PUBLIC_STORYTIME_API_URL;
  else process.env.EXPO_PUBLIC_STORYTIME_API_URL = originalApiUrl;
});

describe("fetchLiveKitCredentials", () => {
  it("sends only the opaque session id with bearer authentication", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: "media_authorization_unavailable" }, 503));

    await expectFailure(
      fetchLiveKitCredentials({ sessionId }, sessionToken),
      "media_authorization_unavailable",
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.storytime.test/api/livekit/token");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toEqual({
      "content-type": "application/json",
      authorization: `Bearer ${sessionToken}`,
    });
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(body).toEqual({ sessionId });
    expect(Object.keys(body)).toEqual(["sessionId"]);
    expect(String(init?.body)).not.toMatch(/displayName|participantType|identity|room/);
  });

  it("refuses to request credentials without an adult session token", async () => {
    await expectFailure(fetchLiveKitCredentials({ sessionId }, null), "missing_authentication");
    await expectFailure(fetchLiveKitCredentials({ sessionId }, "   "), "missing_authentication");

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects malformed session identifiers before issuing a request", async () => {
    const invalidSessionIds = ["", "room/escape", "space room", "session.dot", "a".repeat(101)];

    for (const invalidSessionId of invalidSessionIds) {
      const error = await expectFailure(
        fetchLiveKitCredentials({ sessionId: invalidSessionId }, sessionToken),
        "invalid_session",
      );
      if (invalidSessionId) expect(error.message).not.toContain(invalidSessionId);
    }

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails closed when the API base URL is not configured", async () => {
    delete process.env.EXPO_PUBLIC_STORYTIME_API_URL;

    const error = await expectFailure(
      fetchLiveKitCredentials({ sessionId }, sessionToken),
      "configuration_error",
    );

    expect(error.message).not.toContain("EXPO_PUBLIC_STORYTIME_API_URL");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["non-json", () => new Response("<html>not-json</html>", { status: 200 })],
    ["empty", () => new Response(null, { status: 204 })],
    [
      "missing token",
      () => jsonResponse({ serverUrl: "wss://livekit.test", expiresInSeconds: 900 }, 200),
    ],
    [
      "wrong expiry type",
      () =>
        jsonResponse(
          { serverUrl: "wss://livekit.test", token: "opaque-token", expiresInSeconds: "900" },
          200,
        ),
    ],
    [
      "non-livekit url",
      () =>
        jsonResponse(
          { serverUrl: "https://attacker.test", token: "opaque-token", expiresInSeconds: 900 },
          200,
        ),
    ],
  ])("rejects a %s success payload as malformed", async (_label, makeResponse) => {
    fetchMock.mockResolvedValue(makeResponse());

    const error = await expectFailure(
      fetchLiveKitCredentials({ sessionId }, sessionToken),
      "malformed_response",
    );

    expect(error.message).not.toContain("attacker.test");
    expect(error.message).not.toContain("opaque-token");
  });

  it("refuses a legacy success response instead of joining with an unverified grant", async () => {
    const legacyToken = "eyJhbGciOi.legacy.signature";
    fetchMock.mockResolvedValue(
      jsonResponse(
        {
          serverUrl: "wss://legacy.livekit.cloud",
          token: legacyToken,
          expiresInSeconds: 900,
          displayName: "Dad",
          participantType: "remote_adult",
        },
        200,
      ),
    );

    const error = await expectFailure(
      fetchLiveKitCredentials({ sessionId }, sessionToken),
      "unverified_legacy_grant",
    );

    expect(error.message).not.toContain(legacyToken);
    expect(error.message).not.toContain("legacy.livekit.cloud");
    expect(error.message).not.toContain("Dad");
  });

  it("maps 503 media authorization denial to a safe retry message", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        {
          error: "media_authorization_unavailable",
          details: "LIVEKIT_API_SECRET=temporary-provider-secret",
        },
        503,
      ),
    );

    const error = await expectFailure(
      fetchLiveKitCredentials({ sessionId }, sessionToken),
      "media_authorization_unavailable",
    );

    expect(error.message).toMatch(/not available yet/i);
    expect(error.message).not.toContain("media_authorization_unavailable");
    expect(error.message).not.toContain("temporary-provider-secret");
    expect(error.message).not.toContain("LIVEKIT_API_SECRET");
  });

  it("maps a denied join to a safe permission message without echoing server text", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ error: "unassigned", details: "family-grant-internal-identifier" }, 403),
    );

    const error = await expectFailure(
      fetchLiveKitCredentials({ sessionId }, sessionToken),
      "denied",
    );

    expect(error.message).toMatch(/permission/i);
    expect(error.message).not.toContain("unassigned");
    expect(error.message).not.toContain("family-grant-internal-identifier");
  });

  it.each([
    [401, { error: "unauthorized" }, "missing_authentication", /sign in again/i],
    [400, { error: "invalid_request" }, "invalid_session", /link is invalid/i],
    [404, { error: "not_found" }, "not_found", /could not be found/i],
    [
      500,
      { error: "LIVEKIT_API_SECRET=stack-detail" },
      "media_authorization_unavailable",
      /not available yet/i,
    ],
  ] as const)(
    "maps status %i to a redacted %s failure",
    async (status, body, code, messagePattern) => {
      fetchMock.mockResolvedValue(jsonResponse(body, status));

      const error = await expectFailure(fetchLiveKitCredentials({ sessionId }, sessionToken), code);

      expect(error.message).toMatch(messagePattern);
      expect(error.message).not.toContain("stack-detail");
      expect(error.message).not.toContain("invalid_request");
      expect(error.message).not.toContain("unauthorized");
    },
  );

  it("maps network failures without exposing transport details", async () => {
    fetchMock.mockRejectedValue(
      new Error("getaddrinfo ENOTFOUND api.storytime.test with bearer secret"),
    );

    const error = await expectFailure(
      fetchLiveKitCredentials({ sessionId }, sessionToken),
      "network_error",
    );

    expect(error.message).toMatch(/connection/i);
    expect(error.message).not.toContain("ENOTFOUND");
    expect(error.message).not.toContain("api.storytime.test");
    expect(error.message).not.toContain("bearer secret");
  });
});
