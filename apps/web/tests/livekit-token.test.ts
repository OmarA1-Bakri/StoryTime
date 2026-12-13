import { readFileSync } from "node:fs";
import { auth } from "@clerk/nextjs/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST } from "../app/api/livekit/token/route";

vi.mock("@clerk/nextjs/server", () => ({ auth: vi.fn() }));

const mockAuth = vi.mocked(auth);
const fetchSpy = vi.spyOn(globalThis, "fetch");
const originalLiveKitEnv = {
  LIVEKIT_API_KEY: process.env.LIVEKIT_API_KEY,
  LIVEKIT_API_SECRET: process.env.LIVEKIT_API_SECRET,
  LIVEKIT_URL: process.env.LIVEKIT_URL,
};
const validSessionId = "chapter_123-abc";
const validBody = { sessionId: validSessionId };

function request(body: unknown) {
  return new Request("http://localhost/api/livekit/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function rawRequest(body: string) {
  return new Request("http://localhost/api/livekit/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
}

function authenticate(userId: string | null = "adult-456") {
  mockAuth.mockResolvedValue({ userId } as Awaited<ReturnType<typeof auth>>);
}

function configureLiveKit() {
  process.env.LIVEKIT_API_KEY = "lk_synthetic_key";
  process.env.LIVEKIT_API_SECRET = "lk_synthetic_secret";
  process.env.LIVEKIT_URL = "wss://synthetic.livekit.cloud";
}

function clearLiveKit() {
  delete process.env.LIVEKIT_API_KEY;
  delete process.env.LIVEKIT_API_SECRET;
  delete process.env.LIVEKIT_URL;
}

async function expectDenied(response: Response, status: number, error: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = (await response.json()) as Record<string, unknown>;
  expect(body).toEqual({ error });
  expect(Object.keys(body)).toEqual(["error"]);
  expect(JSON.stringify(body)).not.toContain(validSessionId);
  expect(JSON.stringify(body)).not.toContain("token");
  expect(fetchSpy).not.toHaveBeenCalled();
}

afterEach(() => {
  for (const [key, value] of Object.entries(originalLiveKitEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.clearAllMocks();
});

describe("LiveKit token route", () => {
  it("requires an authenticated adult", async () => {
    configureLiveKit();
    authenticate(null);
    await expectDenied(await POST(request(validBody)), 401, "unauthorized");
  });

  it("rejects malformed json", async () => {
    configureLiveKit();
    authenticate();
    await expectDenied(await POST(rawRequest("{not-json")), 400, "invalid_json");
  });

  it.each([
    ["missing session", {}],
    ["empty session", { sessionId: "" }],
    ["whitespace session", { sessionId: "   " }],
    ["path characters", { sessionId: "room/escape" }],
    ["overlong session", { sessionId: "a".repeat(101) }],
    ["non-string session", { sessionId: 42 }],
    ["null body", null],
    ["array body", [{ sessionId: validSessionId }]],
  ])("rejects %s", async (_label, body) => {
    configureLiveKit();
    authenticate();
    await expectDenied(await POST(request(body)), 400, "invalid_request");
  });

  it.each([
    ["display name", { displayName: "Dad" }],
    ["participant type", { participantType: "remote_adult" }],
    ["nearby participant type", { participantType: "nearby_adult" }],
    ["child participant type", { participantType: "CHILD_MODE" }],
    ["role", { role: "admin" }],
    ["identity", { identity: "adult-456-remote_adult" }],
    ["room", { room: "storytime-chapter_123-abc" }],
    ["grants", { grants: { canPublish: true, roomAdmin: true } }],
    ["metadata", { metadata: { clerkUserId: "adult-456" } }],
    ["ttl", { ttl: "24h" }],
    ["credentials", { token: "forged", serverUrl: "wss://forged.invalid" }],
  ])("rejects client-selected %s", async (_label, extra) => {
    configureLiveKit();
    authenticate();
    await expectDenied(
      await POST(request({ sessionId: validSessionId, ...extra })),
      400,
      "invalid_request",
    );
  });

  it("rejects the legacy participant request shape", async () => {
    configureLiveKit();
    authenticate();
    await expectDenied(
      await POST(
        request({
          sessionId: validSessionId,
          displayName: "Dad",
          participantType: "remote_adult",
        }),
      ),
      400,
      "invalid_request",
    );
  });

  it.each([
    ["configured", true],
    ["absent", false],
  ])("denies issuance when LiveKit credentials are %s", async (_label, configured) => {
    if (configured) configureLiveKit();
    else clearLiveKit();
    authenticate();
    await expectDenied(await POST(request(validBody)), 503, "media_authorization_unavailable");
  });

  it("does not issue a token for an arbitrary caller-selected session", async () => {
    configureLiveKit();
    authenticate();
    for (const sessionId of ["session-one", "session_two", validSessionId]) {
      await expectDenied(
        await POST(request({ sessionId })),
        503,
        "media_authorization_unavailable",
      );
    }
  });

  it("returns an identical redacted denial for duplicate requests", async () => {
    configureLiveKit();
    authenticate();
    const first = await POST(request(validBody));
    const firstBody = await first.json();
    const second = await POST(request(validBody));
    const secondBody = await second.json();
    expect(first.status).toBe(503);
    expect(second.status).toBe(503);
    expect(firstBody).toEqual(secondBody);
    expect(firstBody).toEqual({ error: "media_authorization_unavailable" });
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(second.headers.get("cache-control")).toBe("no-store");
    expect(mockAuth).toHaveBeenCalledTimes(2);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("does not retain legacy signing or provider credential reads", () => {
    const source = readFileSync(
      new URL("../app/api/livekit/token/route.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toMatch(/livekit-server-sdk|AccessToken|addGrant|toJwt/);
    expect(source).not.toMatch(/LIVEKIT_(API_KEY|API_SECRET|URL)/);
    expect(source).not.toMatch(/displayName|participantType/);
  });
});
