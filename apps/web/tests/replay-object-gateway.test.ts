import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  replayUsageCommandSchema,
  type ReplayUsageCommand,
} from "../../../packages/validators/src/deliveryUsage";
import {
  ObjectReplayReader,
  type PrivateReplayReadRequest,
  type PrivateReplayReadResponse,
} from "../../worker/src/providers/storage/ObjectReplayReader";
import { resetReverificationRateLimitForTests } from "../app/api/adult/reverification/rate-limit";
import { createReplayRoute } from "../app/api/replay/gateway";

vi.mock("@clerk/nextjs/server", () => ({
  verifyToken: async (jwt: string) => ({
    sub: "adult",
    sid: "session",
    iss: "https://issuer.example",
    exp: Math.floor(Date.now() / 1000) + 60,
    iat: Math.floor(Date.now() / 1000) - 5,
    ...(jwt === "server.jwt" ? { aud: "convex" } : {}),
  }),
  clerkClient: async () => ({
    sessions: { getToken: async () => ({ jwt: "server.jwt" }) },
  }),
}));

const origin = "https://app.example";
const vault = "https://test.convex.site/internal/chapter-vault/";
const credentials = { authorization: "Bearer adult.jwt", "x-storytime-playback-id": "grant" };
const slice = 1024 * 1024;
const etag = '"same-validator"';
const video = Buffer.concat([Buffer.alloc(slice, 97), Buffer.from("bcdef")]);
const captions = Buffer.from("WEBVTT\n\n00:00.000 --> 00:01.000\nA synthetic caption.\n");
type Resource = "video" | "captions" | "played";
type GetRequest = Extract<PrivateReplayReadRequest, { method: "GET" }>;

function object(key: string, bytes: Buffer) {
  return {
    key,
    version: "storage-generation-1",
    byteLength: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

function fixture(bytes = video, resource: Resource = "video") {
  const ref = object("private/" + resource, bytes);
  const events: string[] = [];
  let revoked = false;
  let finalize!: (command: ReplayUsageCommand) => void;
  const final = new Promise<ReplayUsageCommand>((resolve) => (finalize = resolve));
  const fetchVault = vi.fn(async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer server.jwt");
    expect(init.redirect).toBe("error");
    expect(init.cache).toBe("no-store");
    init.signal?.throwIfAborted();
    const data: unknown = JSON.parse(String(init.body));
    switch (url) {
      case vault + "authorize-playback":
        events.push("authorize");
        expect(data).toEqual({ chapterId: "chapter", resource, grantId: "grant" });
        return revoked ? new Response(null, { status: 403 }) : Response.json(ref);
      case vault + "played":
        events.push("played");
        expect(data).toEqual({ chapterId: "chapter", grantId: "grant" });
        return Response.json(true);
      case vault + "replay-usage": {
        const command = replayUsageCommandSchema.parse(data);
        if (command.kind === "checkpoint" && command.final) finalize(command);
        return Response.json(true);
      }
      default:
        throw new Error("Unexpected synthetic fetch");
    }
  });
  vi.stubGlobal("fetch", fetchVault);

  const readRange = vi.fn((input: GetRequest): PrivateReplayReadResponse => {
    const { offset, length } = input;
    return {
      status: 206,
      headers: new Headers({
        etag,
        "content-range": `bytes ${offset}-${offset + length - 1}/${bytes.length}`,
        "content-length": String(length),
      }),
      metadata: ref,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.subarray(offset, offset + length));
          controller.close();
        },
      }),
    };
  });
  const request = vi.fn(
    async (input: PrivateReplayReadRequest): Promise<PrivateReplayReadResponse> => {
      events.push(input.method);
      expect(input).toMatchObject({ key: ref.key, redirect: "error" });
      if (input.method === "GET") {
        expect(input).toMatchObject({
          version: ref.version,
          ifMatch: etag,
          signal: expect.any(AbortSignal),
        });
        return readRange(input);
      }
      return {
        status: 200,
        headers: new Headers({ etag, "content-length": String(bytes.length) }),
        metadata: ref,
      };
    },
  );
  const factory = vi.fn(() => {
    events.push("factory");
    return new ObjectReplayReader({ request });
  });
  const handler = createReplayRoute(resource, factory);

  return {
    events,
    final,
    fetchVault,
    factory,
    readRange,
    request,
    revoke: () => (revoked = true),
    run(init: RequestInit = {}) {
      return handler(
        new Request(`${origin}/api/replay/chapter/${resource}`, {
          method: resource === "played" ? "POST" : "GET",
          headers: credentials,
          ...init,
        }),
        { params: Promise.resolve({ chapterId: "chapter" }) },
      );
    },
  };
}

beforeEach(() => {
  for (const [key, value] of Object.entries({
    NODE_ENV: "test",
    APP_ENV: "test",
    STORYTIME_REPLAY_ROOT: undefined,
    CLERK_SECRET_KEY: "synthetic",
    CLERK_JWT_ISSUER_DOMAIN: "https://issuer.example",
    CONVEX_SITE_URL: "https://test.convex.site",
    REPLAY_GATEWAY_KEY: "x".repeat(32),
  })) {
    vi.stubEnv(key, value);
  }
  resetReverificationRateLimitForTests();
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("serves an authorized range with a conditional object read and private headers", async () => {
  const test = fixture();
  const response = await test.run({
    headers: { ...credentials, range: `bytes=${slice}-${slice + 1}` },
  });
  expect(response.status).toBe(206);
  expect(Object.fromEntries(response.headers)).toEqual({
    "accept-ranges": "bytes",
    "cache-control": "private, no-store, no-transform",
    "content-length": "2",
    "content-range": `bytes ${slice}-${slice + 1}/${video.length}`,
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
    "content-type": "video/mp4",
    "cross-origin-resource-policy": "same-origin",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  });
  expect(await response.text()).toBe("bc");
  expect(test.events).toEqual(["authorize", "factory", "HEAD", "HEAD", "GET"]);
  expect(test.readRange).toHaveBeenCalledTimes(1);
  expect(test.readRange).toHaveBeenCalledWith(
    expect.objectContaining({ offset: slice, length: 2 }),
  );
  expect(await test.final).toMatchObject({ resource: "video", bytes: 2, final: true });
});

it("serves the authorized caption sidecar and meters its bytes", async () => {
  const test = fixture(captions, "captions");
  const response = await test.run();
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/vtt; charset=utf-8");
  expect(Buffer.from(await response.arrayBuffer())).toEqual(captions);
  expect(test.events).toEqual(["authorize", "factory", "HEAD", "HEAD", "GET"]);
  expect(await test.final).toMatchObject({
    resource: "captions",
    bytes: captions.length,
    final: true,
  });
});

it.each([
  ["HEAD", "bytes=1-2", 206, "bytes 1-2/" + video.length],
  ["GET", "bytes=99999999-", 416, "bytes */" + video.length],
] as const)(
  "answers %s %s without reading an object body",
  async (method, range, status, contentRange) => {
    const test = fixture();
    const response = await test.run({ method, headers: { ...credentials, range } });
    expect(response.status).toBe(status);
    expect(response.headers.get("content-range")).toBe(contentRange);
    expect(response.body).toBeNull();
    expect(test.events).toEqual(["authorize", "factory", "HEAD"]);
    expect(test.fetchVault).toHaveBeenCalledTimes(1);
  },
);

it("reauthorizes before the next storage slice and stops after revocation", async () => {
  const test = fixture();
  const response = await test.run();
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  expect(Buffer.from((await reader.read()).value!).equals(video.subarray(0, slice))).toBe(true);
  test.revoke();
  await expect(reader.read()).rejects.toThrow("Replay interrupted");
  expect(test.events).toEqual(["authorize", "factory", "HEAD", "HEAD", "GET", "authorize"]);
  expect(await test.final).toMatchObject({ bytes: slice, final: true });
});

it("rejects a same-size generation replacement after the second conditional read starts", async () => {
  const test = fixture();
  const original = test.readRange.getMockImplementation()!;
  const discarded = vi.fn();
  test.readRange.mockImplementation((input) => {
    const response = original(input);
    return input.offset === 0
      ? response
      : {
          ...response,
          metadata: { ...response.metadata, version: "storage-generation-2" },
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(Buffer.from("other"));
            },
            cancel: discarded,
          }),
        };
  });
  const response = await test.run();
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  expect(Buffer.from((await reader.read()).value!).equals(video.subarray(0, slice))).toBe(true);
  await expect(reader.read()).rejects.toThrow("Replay interrupted");
  expect(test.events).toEqual([
    "authorize",
    "factory",
    "HEAD",
    "HEAD",
    "GET",
    "authorize",
    "HEAD",
    "GET",
  ]);
  expect(discarded).toHaveBeenCalledTimes(1);
  expect(await test.final).toMatchObject({ bytes: slice, final: true });
});

it("maps an initial object precondition failure to an empty 503 without usage", async () => {
  const test = fixture();
  test.readRange.mockReturnValueOnce({ status: 412, headers: new Headers() });
  const response = await test.run();
  expect(response.status).toBe(503);
  expect(response.body).toBeNull();
  expect(response.headers.get("content-range")).toBeNull();
  expect(test.events).toEqual(["authorize", "factory", "HEAD", "HEAD", "GET"]);
  expect(test.fetchVault).toHaveBeenCalledTimes(1);
});

it("cancels an in-flight second object slice and meters only the first", async () => {
  const test = fixture();
  const original = test.readRange.getMockImplementation()!;
  let beginPull!: () => void;
  const pulling = new Promise<void>((resolve) => (beginPull = resolve));
  const interrupted = new Promise<void>((resolve) => {
    vi.mocked(console.info).mockImplementation((...args: unknown[]) => {
      if (args[0] === "replay" && args[1] === "video" && args[2] === "cancelled") resolve();
    });
  });
  const canceled = vi.fn();
  test.readRange.mockImplementation((input) => {
    const response = original(input);
    return input.offset === 0
      ? response
      : {
          ...response,
          body: new ReadableStream({ pull: beginPull, cancel: canceled }, { highWaterMark: 0 }),
        };
  });
  const response = await test.run();
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  expect(Buffer.from((await reader.read()).value!).equals(video.subarray(0, slice))).toBe(true);
  const next = reader.read();
  await pulling;
  await reader.cancel();
  await expect(next).resolves.toEqual({ done: true, value: undefined });
  await interrupted;
  expect(test.readRange.mock.calls[1][0].signal?.aborted).toBe(true);
  expect(canceled).toHaveBeenCalledTimes(1);
  expect(await test.final).toMatchObject({ bytes: slice, final: true });
});

it("does not create storage for missing credentials or a revoked grant", async () => {
  const test = fixture();
  expect((await test.run({ headers: {} })).status).toBe(401);
  test.revoke();
  expect((await test.run()).status).toBe(403);
  expect(test.events).toEqual(["authorize"]);
  expect(test.factory).not.toHaveBeenCalled();
  expect(test.request).not.toHaveBeenCalled();
});

it("reports played without creating storage", async () => {
  const test = fixture(video, "played");
  const response = await test.run();
  expect(response.status).toBe(204);
  expect(response.body).toBeNull();
  expect(test.events).toEqual(["played"]);
  expect(test.factory).not.toHaveBeenCalled();
  expect(test.request).not.toHaveBeenCalled();
});

it.each(["APP_ENV", "NODE_ENV"] as const)(
  "denies injected storage in production %s",
  async (key) => {
    const test = fixture();
    vi.stubEnv(key, "production");
    const response = await test.run();
    expect(response.status).toBe(503);
    expect(response.body).toBeNull();
    expect(test.fetchVault).not.toHaveBeenCalled();
    expect(test.factory).not.toHaveBeenCalled();
  },
);
