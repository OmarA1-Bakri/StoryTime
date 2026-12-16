import { readFileSync } from "node:fs";
import { NextFetchEvent } from "next/dist/server/web/spec-extension/fetch-event";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { middlewareAuth } = vi.hoisted(() => ({ middlewareAuth: vi.fn<() => SyntheticAuth>() }));

vi.mock("@clerk/nextjs/server", () => ({
  auth: vi.fn(),
  clerkMiddleware: vi.fn((handler: MiddlewareHandler) =>
    vi.fn((request: NextRequest, _event: NextFetchEvent) => handler(middlewareAuth(), request)),
  ),
}));

import { auth, clerkMiddleware } from "@clerk/nextjs/server";
import middleware, { config } from "../middleware";
import { POST } from "../app/api/livekit/token/route";

const tokenPath = "/api/livekit/token";
const validSessionId = "chapter_123-abc";
const protectControlFlow = new Error("synthetic_clerk_protect");
const convexOrigin = "https://synthetic-convex.example";
const convexToken = "synthetic-convex-session-token";
const fetchMode = vi.fn<typeof fetch>();

type SyntheticSession = {
  userId: string | null;
  sessionId: string | null;
  sessionClaims: { aud: string } | null;
  getToken: (options?: { template: string }) => Promise<string | null>;
};

type SyntheticAuth = {
  (): Promise<SyntheticSession>;
  protect: (options?: unknown) => Promise<unknown>;
};

type MiddlewareHandler = (
  auth: SyntheticAuth,
  request: NextRequest,
) => Promise<Response | undefined>;

function invokeMiddleware(request: NextRequest) {
  return middleware(
    request,
    new NextFetchEvent({ request, page: request.nextUrl.pathname, context: undefined }),
  );
}

function middlewareHandler(syntheticAuth: SyntheticAuth, request: NextRequest) {
  middlewareAuth.mockReturnValueOnce(syntheticAuth);
  return invokeMiddleware(request);
}

function createAuth(
  userId: string | null,
  { sessionId = userId ? "sess_synthetic" : null, token = userId ? convexToken : null } = {},
) {
  const getToken = vi.fn<SyntheticSession["getToken"]>().mockResolvedValue(token);
  const session: SyntheticSession = {
    userId,
    sessionId,
    sessionClaims: userId ? { aud: "convex" } : null,
    getToken,
  };
  return Object.assign(vi.fn<() => Promise<SyntheticSession>>().mockResolvedValue(session), {
    getToken,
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

async function expectUnauthorizedTokenResponse(response: Awaited<ReturnType<typeof middleware>>) {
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

beforeEach(() => {
  vi.mocked(clerkMiddleware).mockClear();
  vi.stubEnv("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", "synthetic-publishable-key");
  vi.stubEnv("CLERK_SECRET_KEY", "synthetic-server-key");
  vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", convexOrigin);
  vi.stubGlobal("fetch", fetchMode);
});

afterEach(() => {
  vi.mocked(auth).mockReset();
  middlewareAuth.mockReset();
  fetchMode.mockReset();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("LiveKit token middleware", () => {
  it("passes the Next request and event to Clerk when configured", async () => {
    const request = tokenRequest();
    const event = new NextFetchEvent({ request, page: tokenPath, context: undefined });
    const syntheticAuth = createAuth("adult-456");
    middlewareAuth.mockReturnValueOnce(syntheticAuth);

    await expect(middleware(request, event)).resolves.toBeUndefined();
    expect(vi.mocked(clerkMiddleware)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(clerkMiddleware).mock.results[0]?.value).toHaveBeenCalledWith(request, event);
    expect(syntheticAuth.protect).toHaveBeenCalledTimes(1);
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
    // The bearer request is denied by the retained legacy body path before the native Clerk
    // verifier runs, so the handler never falls back to the cookie session.
    expect(vi.mocked(auth)).not.toHaveBeenCalled();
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
  ])("lets Clerk deny a signed-out request for %s", async (path) => {
    const signedOut = createAuth(null);
    await expect(
      middlewareHandler(signedOut, new NextRequest(`http://localhost${path}`)),
    ).rejects.toBe(protectControlFlow);
    expect(signedOut.protect).toHaveBeenCalledTimes(1);
    expect(fetchMode).not.toHaveBeenCalled();
  });

  it.each(["/api/livekit/rooms", "/api/livekit/token/extra"])(
    "passes a signed-in request for %s through to the API handler",
    async (path) => {
      const signedIn = createAuth("adult-456");
      await expect(
        middlewareHandler(signedIn, new NextRequest(`http://localhost${path}`)),
      ).resolves.toBeUndefined();
      expect(signedIn.protect).toHaveBeenCalledTimes(1);
      expect(signedIn).not.toHaveBeenCalled();
      expect(fetchMode).not.toHaveBeenCalled();
    },
  );

  it("delegates token verification to Clerk without parsing credentials", () => {
    const source = readFileSync(new URL("../middleware.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/verifyToken|decodeJwt|jwtVerify|jsonwebtoken|jose/i);
    expect(source).not.toMatch(/authorization/i);
    expect(source).not.toMatch(/sessionId/);
  });
});

describe("adult page middleware", () => {
  it.each(["/app/family", "/app/library", "/record-preview/chapter_123"])(
    "passes a verified adult session through to %s with private, no-store headers",
    async (path) => {
      const signedIn = createAuth("adult-456");
      fetchMode.mockResolvedValueOnce(
        Response.json({ status: "success", value: { state: "adult" } }),
      );

      const response = await middlewareHandler(
        signedIn,
        new NextRequest(`http://localhost${path}`),
      );

      expect(signedIn.protect).toHaveBeenCalledOnce();
      expect(signedIn).toHaveBeenCalledOnce();
      expect(signedIn.getToken).toHaveBeenCalledOnce();
      expect(signedIn.getToken).toHaveBeenCalledWith();
      expect(fetchMode).toHaveBeenCalledOnce();
      expect(fetchMode).toHaveBeenCalledWith(
        new URL("/api/query", convexOrigin),
        expect.objectContaining({
          headers: expect.objectContaining({ authorization: `Bearer ${convexToken}` }),
          cache: "no-store",
        }),
      );
      expect(response?.status).toBe(200);
      expect(response?.headers.get("x-middleware-next")).toBe("1");
      expect(response?.headers.get("cache-control")).toBe("private, no-store");
      expect(response?.headers.get("location")).toBeNull();
    },
  );

  it.each([
    { reason: "missing session", session: { sessionId: null }, lookup: null },
    { reason: "missing token", session: { token: null }, lookup: null },
    { reason: "unavailable mode", session: {}, lookup: () => new Response(null, { status: 503 }) },
    {
      reason: "locked session",
      session: {},
      lookup: () =>
        Response.json({
          status: "success",
          value: { state: "child", lockId: "lock", revision: 1, callId: "call", canReturn: false },
        }),
    },
  ])("redirects to recovery for a signed-in request with $reason", async ({ session, lookup }) => {
    const signedIn = createAuth("adult-456", session);
    if (lookup) fetchMode.mockResolvedValueOnce(lookup());

    const response = await middlewareHandler(
      signedIn,
      new NextRequest("http://localhost/app/family"),
    );

    expect(signedIn.protect).toHaveBeenCalledOnce();
    expect(signedIn).toHaveBeenCalledOnce();
    expect(signedIn.getToken).toHaveBeenCalledTimes(session.sessionId === null ? 0 : 1);
    expect(fetchMode).toHaveBeenCalledTimes(lookup ? 1 : 0);
    expect(response?.status).toBe(307);
    expect(response?.headers.get("location")).toBe("http://localhost/app/child-mode");
    expect(response?.headers.get("cache-control")).toBe("private, no-store");
    expect(response?.headers.get("x-middleware-next")).toBeNull();
  });
});

describe("protected routes without Clerk configuration", () => {
  it.each([
    ["NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", undefined, "GET", "/app/family"],
    ["CLERK_SECRET_KEY", undefined, "GET", "/app"],
    ["NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", " ", "HEAD", "/record-preview/chapter_123"],
    ["CLERK_SECRET_KEY", " ", "GET", "/app/family"],
  ])("redirects when %s is unavailable (%s) for %s %s", async (key, value, method, path) => {
    vi.stubEnv(key, value);
    const request = new NextRequest(`http://localhost${path}?family=synthetic-family`, { method });
    const response = await invokeMiddleware(request);

    expect(response?.status).toBe(307);
    expect(response?.headers.get("location")).toBe("http://localhost/sign-in");
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect(clerkMiddleware).not.toHaveBeenCalled();
  });

  it.each([
    tokenRequest(),
    new NextRequest(`http://localhost${tokenPath}/`),
    new NextRequest("http://localhost/api/livekit/rooms"),
    new NextRequest("http://localhost/app/family", {
      method: "POST",
      headers: { "next-action": "synthetic-action" },
      body: "synthetic-action-payload",
    }),
  ])(
    "denies API requests and mutations before Clerk ($method $nextUrl.pathname)",
    async (request) => {
      vi.stubEnv("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", undefined);
      vi.stubEnv("CLERK_SECRET_KEY", undefined);

      await expectUnauthorizedTokenResponse(await invokeMiddleware(request));
      expect(clerkMiddleware).not.toHaveBeenCalled();
    },
  );
});
