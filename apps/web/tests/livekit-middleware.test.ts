import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@clerk/nextjs/server", () => ({
  auth: vi.fn(),
  clerkMiddleware: vi.fn((handler: unknown) => handler),
}));

import { auth, clerkMiddleware } from "@clerk/nextjs/server";
import middleware, { config } from "../middleware";
import { POST } from "../app/api/livekit/token/route";

const tokenPath = "/api/livekit/token";
const validSessionId = "chapter_123-abc";
const protectControlFlow = new Error("synthetic_clerk_protect");

type SyntheticAuth = {
  (options?: unknown): Promise<{ userId: string | null }>;
  protect: (options?: unknown) => Promise<unknown>;
};

type MiddlewareHandler = (
  auth: SyntheticAuth,
  request: NextRequest,
) => Promise<Response | undefined>;

const middlewareHandler = middleware as unknown as MiddlewareHandler;

function createAuth(userId: string | null): SyntheticAuth {
  return Object.assign(async () => ({ userId }), {
    protect: vi.fn(async () => {
      if (!userId) throw protectControlFlow;
      return { userId };
    }),
  });
}

function tokenRequest(options: { body?: string; headers?: Record<string, string> } = {}) {
  return new NextRequest(`http://localhost${tokenPath}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...options.headers },
    body: options.body ?? JSON.stringify({ sessionId: validSessionId }),
  });
}

function routeRequest(body: string, headers: Record<string, string> = {}) {
  return new Request(`http://localhost${tokenPath}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

function authenticate(userId: string | null = "adult-456") {
  vi.mocked(auth).mockResolvedValue({ userId } as Awaited<ReturnType<typeof auth>>);
}

async function expectUnauthorizedTokenResponse(response: Response | undefined) {
  if (!response) throw new Error("expected the middleware to deny the token request");
  expect(response.status).toBe(401);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("content-type")).toBe("application/json");
  expect(response.headers.get("location")).toBeNull();
  const body = await response.text();
  expect(body).toBe('{"error":"unauthorized"}');
  expect(body).not.toContain(validSessionId);
  expect(body.toLowerCase()).not.toContain("sign-in");
  return body;
}

afterEach(() => {
  vi.mocked(auth).mockReset();
});

describe("LiveKit token middleware", () => {
  it("is still registered through clerkMiddleware", () => {
    expect(vi.mocked(clerkMiddleware)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(clerkMiddleware).mock.calls[0]?.[0]).toBe(middleware);
  });

  it("keeps the existing protected path matcher", () => {
    expect(config.matcher).toEqual([
      "/app/:path*",
      "/record-preview/:path*",
      "/api/livekit/:path*",
    ]);
  });

  it.each([
    ["a valid request", tokenRequest()],
    ["a malformed body", tokenRequest({ body: "{not-json" })],
    [
      "no body or content type",
      new NextRequest(`http://localhost${tokenPath}`, { method: "POST" }),
    ],
    [
      "a document navigation",
      tokenRequest({ headers: { accept: "text/html", "sec-fetch-dest": "document" } }),
    ],
    ["a read request", new NextRequest(`http://localhost${tokenPath}`)],
    ["a trailing slash", new NextRequest(`http://localhost${tokenPath}/`)],
  ])(
    "returns a stable no-store 401 JSON denial for unauthenticated %s",
    async (_label, request) => {
      const syntheticAuth = createAuth(null);
      const response = await middlewareHandler(syntheticAuth, request);

      await expectUnauthorizedTokenResponse(response);
      expect(syntheticAuth.protect).not.toHaveBeenCalled();
    },
  );

  it("returns the same denial on repeated unauthenticated requests", async () => {
    const first = await middlewareHandler(createAuth(null), tokenRequest());
    const second = await middlewareHandler(createAuth(null), tokenRequest());

    const firstBody = await expectUnauthorizedTokenResponse(first);
    const secondBody = await expectUnauthorizedTokenResponse(second);
    expect(firstBody).toBe(secondBody);
  });

  it.each([
    ["missing", {}],
    ["malformed bearer", { authorization: "Bearer" }],
    ["opaque bearer", { authorization: "Bearer not-a-session-token" }],
    ["basic", { authorization: "Basic dXNlcjpwYXNz" }],
    ["jwt-shaped bearer", { authorization: "Bearer a.b.c" }],
  ])("does not trust or parse caller credentials: %s", async (_label, headers) => {
    const syntheticAuth = createAuth(null);
    const response = await middlewareHandler(
      syntheticAuth,
      tokenRequest({ headers: { "content-type": "application/json", ...headers } }),
    );

    await expectUnauthorizedTokenResponse(response);
    expect(syntheticAuth.protect).not.toHaveBeenCalled();
  });

  it("lets an authenticated bearer request reach the handler, which still denies 503", async () => {
    const syntheticAuth = createAuth("adult-456");
    const middlewareResponse = await middlewareHandler(
      syntheticAuth,
      tokenRequest({ headers: { authorization: "Bearer synthetic.session.token" } }),
    );

    expect(middlewareResponse).toBeUndefined();
    expect(syntheticAuth.protect).toHaveBeenCalledTimes(1);

    authenticate("adult-456");
    const handlerResponse = await POST(
      routeRequest(JSON.stringify({ sessionId: validSessionId }), {
        authorization: "Bearer synthetic.session.token",
      }),
    );

    expect(handlerResponse.status).toBe(503);
    expect(handlerResponse.headers.get("cache-control")).toBe("no-store");
    const body = (await handlerResponse.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: "media_authorization_unavailable" });
    expect(JSON.stringify(body)).not.toContain("synthetic.session.token");
    expect(vi.mocked(auth)).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["invalid json", "{not-json", 400, "invalid_json"],
    ["an invalid request shape", JSON.stringify({ sessionId: 42 }), 400, "invalid_request"],
  ])(
    "preserves handler-side rejection for an authenticated request with %s",
    async (_label, body, status, error) => {
      const syntheticAuth = createAuth("adult-456");
      const middlewareResponse = await middlewareHandler(syntheticAuth, tokenRequest({ body }));

      expect(middlewareResponse).toBeUndefined();
      expect(syntheticAuth.protect).toHaveBeenCalledTimes(1);

      authenticate("adult-456");
      const handlerResponse = await POST(routeRequest(body));
      expect(handlerResponse.status).toBe(status);
      expect(handlerResponse.headers.get("cache-control")).toBe("no-store");
      expect(await handlerResponse.json()).toEqual({ error });
    },
  );

  it.each([
    "/app/library",
    "/record-preview/chapter_123",
    "/api/livekit/rooms",
    "/api/livekit/token/extra",
  ])("keeps the existing protection for %s", async (path) => {
    const signedOut = createAuth(null);
    await expect(
      middlewareHandler(signedOut, new NextRequest(`http://localhost${path}`)),
    ).rejects.toBe(protectControlFlow);
    expect(signedOut.protect).toHaveBeenCalledTimes(1);

    const signedIn = createAuth("adult-456");
    await expect(
      middlewareHandler(signedIn, new NextRequest(`http://localhost${path}`)),
    ).resolves.toBeUndefined();
    expect(signedIn.protect).toHaveBeenCalledTimes(1);
  });

  it("delegates token verification to Clerk without parsing credentials", () => {
    const source = readFileSync(new URL("../middleware.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/verifyToken|decodeJwt|jwtVerify|jsonwebtoken|jose/i);
    expect(source).not.toMatch(/authorization/i);
    expect(source).not.toMatch(/sessionId/);
  });
});
