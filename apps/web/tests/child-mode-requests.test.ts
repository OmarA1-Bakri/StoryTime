import { NextFetchEvent } from "next/dist/server/web/spec-extension/fetch-event";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import middleware, { config } from "../middleware";

const { authenticate, protect } = vi.hoisted(() => ({
  authenticate: vi.fn(),
  protect: vi.fn(),
}));

vi.mock("@clerk/nextjs/server", () => ({
  clerkMiddleware:
    (handler: (auth: typeof authenticate, request: NextRequest) => Promise<Response | undefined>) =>
    (request: NextRequest) =>
      handler(Object.assign(authenticate, { protect }), request),
}));

const fetchMode = vi.fn<typeof fetch>();
const getToken = vi.fn();
const site = "https://storytime.example";
const backend = "https://mode.example";
const signedOut = new Error("synthetic Clerk redirect");
const adult = { state: "adult" };
const child = {
  state: "child",
  lockId: "lock",
  revision: 1,
  callId: "call",
  canReturn: false,
};

function state(value: unknown) {
  return Response.json({ status: "success", value });
}

function invoke(path: string, init?: ConstructorParameters<typeof NextRequest>[1]) {
  const request = new NextRequest(new URL(path, site), init);
  return middleware(request, new NextFetchEvent({ request, page: path, context: undefined }));
}

function expectRecovery(response: Awaited<ReturnType<typeof invoke>>) {
  expect(response?.status).toBe(307);
  expect(response?.headers.get("location")).toBe(`${site}/app/child-mode`);
  expect(response?.headers.get("cache-control")).toBe("private, no-store");
  expect(response?.headers.get("x-middleware-next")).toBeNull();
}

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", "synthetic-publishable-key");
  vi.stubEnv("CLERK_SECRET_KEY", "synthetic-secret-key");
  vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", backend);
  vi.stubGlobal("fetch", fetchMode);
  authenticate.mockResolvedValue({
    userId: "adult",
    sessionId: "session_one",
    sessionClaims: { aud: "convex" },
    getToken,
  });
  protect.mockResolvedValue(undefined);
  getToken.mockResolvedValue("synthetic-session-token");
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("protected page requests", () => {
  it.each([
    { path: "/app", headers: {}, method: "GET" },
    { path: "/app/family?private=synthetic", headers: {}, method: "GET" },
    { path: "/app/library/item?_rsc=synthetic", headers: { rsc: "1" }, method: "GET" },
    {
      path: "/app/calls?_rsc=synthetic",
      headers: { rsc: "1", "next-router-prefetch": "1", purpose: "prefetch" },
      method: "GET",
    },
    { path: "/record-preview/session", headers: {}, method: "GET" },
    { path: "/record-preview/session", headers: {}, method: "HEAD" },
  ])("checks $method $path before rendering", async ({ path, headers, method }) => {
    const requestHeaders = new Headers();
    for (const [name, value] of Object.entries(headers)) {
      if (value) requestHeaders.set(name, value);
    }
    expect(
      unstable_doesMiddlewareMatch({
        config,
        url: path,
        headers: Object.fromEntries(requestHeaders),
      }),
    ).toBe(true);
    fetchMode.mockResolvedValueOnce(state(child));

    expectRecovery(await invoke(path, { headers: requestHeaders, method }));
    expect(protect).toHaveBeenCalledOnce();
    expect(fetchMode).toHaveBeenCalledOnce();
    const [url, options] = fetchMode.mock.calls[0];
    expect(String(url)).toBe(`${backend}/api/query`);
    expect(options).toMatchObject({
      method: "POST",
      cache: "no-store",
      redirect: "error",
      headers: { authorization: "Bearer synthetic-session-token" },
      body: JSON.stringify({ path: "childMode:state", args: [{}], format: "convex_encoded_json" }),
    });
  });

  it("checks the same session afresh and leaves a separate adult session usable", async () => {
    const otherToken = vi.fn().mockResolvedValue("synthetic-other-token");
    fetchMode.mockResolvedValueOnce(state(adult)).mockResolvedValueOnce(state(child));
    const first = await invoke("/app/library");
    expect(first?.headers.get("x-middleware-next")).toBe("1");
    expect(first?.headers.get("cache-control")).toBe("private, no-store");
    expect(getToken).toHaveBeenCalledWith();
    expectRecovery(await invoke("/app/library", { headers: { rsc: "1" } }));

    authenticate.mockResolvedValueOnce({
      userId: "adult",
      sessionId: "session_two",
      sessionClaims: { aud: "another-service" },
      getToken: otherToken,
    });
    fetchMode.mockResolvedValueOnce(state(adult));
    const response = await invoke("/app/library", {
      headers: {
        cookie: "storytime_handoff_session_one=call.a1111111-1111-4111-8111-111111111111",
        authorization: "Bearer untrusted-request-header",
      },
    });
    expect(response?.headers.get("x-middleware-next")).toBe("1");
    expect(otherToken).toHaveBeenCalledWith({ template: "convex" });
    expect(fetchMode.mock.calls[2][1]?.headers).toMatchObject({
      authorization: "Bearer synthetic-other-token",
    });
  });

  it("routes a pending session to recovery without treating the cookie as adult authority", async () => {
    expectRecovery(
      await invoke("/app/family", {
        headers: {
          cookie: "storytime_handoff_session_one=call.a1111111-1111-4111-8111-111111111111",
        },
      }),
    );
    expect(fetchMode).not.toHaveBeenCalled();
    fetchMode.mockResolvedValueOnce(state(child));
    expectRecovery(
      await invoke("/app/family", {
        headers: { cookie: "storytime_handoff_session_one=adult", "x-storytime-mode": "adult" },
      }),
    );
    expect(fetchMode).toHaveBeenCalledOnce();
  });

  it.each([
    ["denied", () => new Response(null, { status: 403 })],
    ["unavailable", () => new Response(null, { status: 503 })],
    ["application error", () => Response.json({ status: "error", value: adult })],
    ["malformed JSON", () => new Response("{")],
    ["malformed mode", () => state({ state: "adult", callId: "call" })],
    ["network timeout", () => Promise.reject(new DOMException("synthetic", "TimeoutError"))],
  ])("fails closed for %s", async (_name, response) => {
    fetchMode.mockImplementationOnce(async () => response());
    expectRecovery(await invoke("/app/family", { headers: { rsc: "1" } }));
    expect(fetchMode).toHaveBeenCalledOnce();
  });

  it("fails closed without a verified session or usable token", async () => {
    authenticate.mockResolvedValueOnce({ userId: "adult", sessionId: null, getToken });
    expectRecovery(await invoke("/record-preview/session"));
    getToken.mockResolvedValueOnce(null);
    expectRecovery(await invoke("/record-preview/session"));
    expect(fetchMode).not.toHaveBeenCalled();
  });

  it("rejects an invalid Convex origin before acquiring a token", async () => {
    vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", `${backend}/unexpected`);
    expectRecovery(await invoke("/app/metrics"));
    expect(getToken).not.toHaveBeenCalled();
    expect(fetchMode).not.toHaveBeenCalled();
  });

  it("lets Clerk handle signed-out requests before mode lookup", async () => {
    protect.mockRejectedValueOnce(signedOut);
    await expect(invoke("/app/family")).rejects.toBe(signedOut);
    expect(authenticate).not.toHaveBeenCalled();
    expect(fetchMode).not.toHaveBeenCalled();
  });

  it.each(["/app/child-mode", "/app/child-mode/"])(
    "keeps recovery reachable at %s",
    async (path) => {
      const response = await invoke(path, { headers: { rsc: "1" } });
      expect(response?.headers.get("x-middleware-next")).toBe("1");
      expect(response?.headers.get("cache-control")).toBe("private, no-store");
      expect(protect).toHaveBeenCalledOnce();
      expect(fetchMode).not.toHaveBeenCalled();
    },
  );

  it("guards nested adult requests despite a recovery-path prefix or action header", async () => {
    fetchMode.mockResolvedValueOnce(state(child));
    expectRecovery(await invoke("/app/child-mode/extra", { headers: { "next-action": "fake" } }));
  });

  it("leaves the authenticated Server Action POST for operation-specific authorization", async () => {
    const response = await invoke("/app/calls", {
      method: "POST",
      headers: { "next-action": "synthetic-action" },
    });
    expect(response).toBeUndefined();
    expect(protect).toHaveBeenCalledOnce();
    expect(fetchMode).not.toHaveBeenCalled();
  });

  it.each(["/", "/privacy", "/demo", "/appetite", "/record-previews/session"])(
    "leaves %s outside the middleware matcher",
    (url) => expect(unstable_doesMiddlewareMatch({ config, url })).toBe(false),
  );
});
