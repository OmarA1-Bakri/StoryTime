import { createHash } from "node:crypto";
import { mkdtemp, open, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalPrivateReplayStorage } from "../../worker/src/providers/storage/PrivateReplayStorage";
import { resetReverificationRateLimitForTests } from "../app/api/adult/reverification/rate-limit";
import { createChapterIllustrationRoute } from "../app/api/chapter-illustration/gateway";
import { POST } from "../app/api/chapter-illustration/route";

const { verifyToken, getToken } = vi.hoisted(() => ({
  verifyToken: vi.fn(),
  getToken: vi.fn(),
}));
vi.mock("@clerk/nextjs/server", () => ({
  verifyToken,
  clerkClient: async () => ({ sessions: { getToken } }),
}));

const origin = "https://app.example";
const issuer = "https://issuer.example";
const internal = "http://127.0.0.1:3211";
const gatewayKey = "x".repeat(32);
const endpoint = "/internal/chapter-turn/resolve-illustration";
const command = { callId: "call_1", participantSid: "PA_child", sceneVersion: 1 };
const web = { cookie: "__session=browser.jwt", origin, "sec-fetch-site": "same-origin" };
const native = { authorization: "Bearer native.jwt" };
const startTime = 1_800_000_000_000;
const webp = Buffer.from("UklGRhwAAABXRUJQVlA4TA8AAAAvD8ACAAcQ9Y/+ByKi/wEA", "base64");
const scopeKey = "private/illustrations/v1/" + "a".repeat(64) + ".webp";
const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const resolver = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
let root: string;
let storage: LocalPrivateReplayStorage;
let image: Awaited<ReturnType<typeof put>>;
let time: number;

async function put(bytes: Buffer, key = scopeKey) {
  const object = await storage.createImmutable(key, Readable.from([bytes]), {
    sha256: digest(bytes),
    byteLength: bytes.length,
  });
  return { ...object, contentType: "image/webp", width: 16, height: 12 } as const;
}

function request(
  headers: Record<string, string> = native,
  body = JSON.stringify(command),
  opts: { query?: string; signal?: AbortSignal } = {},
) {
  return new Request(origin + "/api/chapter-illustration" + (opts.query ?? ""), {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
    signal: opts.signal,
  });
}

function deferred() {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => (release = resolve));
  return { reached, release };
}

async function expectDenied(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("private, no-store, no-transform");
  for (const header of ["content-type", "location", "etag", "content-range", "set-cookie"])
    expect(response.headers.has(header)).toBe(false);
  expect(await response.text()).toBe("");
}

beforeEach(async () => {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("CHAPTER_TURN_PROCESSING", "synthetic");
  vi.stubEnv("CLERK_SECRET_KEY", "synthetic");
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
  vi.stubEnv("STORYTIME_WEB_ORIGINS", origin);
  vi.stubEnv("CONVEX_SITE_URL", internal + "/");
  vi.stubEnv("REPLAY_GATEWAY_KEY", gatewayKey);
  root = await mkdtemp(join(tmpdir(), "st-illustration-gateway-"));
  vi.stubEnv("STORYTIME_REPLAY_ROOT", root);
  storage = new LocalPrivateReplayStorage({ rootDirectory: root });
  image = await put(webp);
  time = startTime;
  vi.spyOn(Date, "now").mockImplementation(() => time);
  verifyToken.mockReset().mockImplementation(async (jwt: string) => {
    if (!["native.jwt", "browser.jwt", "convex.jwt"].includes(jwt))
      throw new Error("synthetic private detail");
    return {
      iss: issuer,
      sub: "subject",
      sid: "session",
      azp: origin,
      iat: startTime / 1000 - 1,
      exp: startTime / 1000 + (jwt === "convex.jwt" ? 30 : 60),
      ...(jwt === "convex.jwt" ? { aud: "convex" } : {}),
    };
  });
  getToken.mockReset().mockResolvedValue({ jwt: "convex.jwt" });
  resolver.mockReset().mockImplementation(async (url, init) => {
    expect(url).toBe(internal + endpoint);
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    expect(init.cache).toBe("no-store");
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe("Bearer convex.jwt");
    expect(headers.get("x-storytime-replay-gateway-key")).toBe(gatewayKey);
    expect(headers.has("cookie")).toBe(false);
    expect(JSON.parse(String(init.body))).toEqual(command);
    return Response.json({ image });
  });
  vi.stubGlobal("fetch", resolver);
  resetReverificationRateLimitForTests();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it.each([
  ["browser", web],
  ["native", native],
] as const)(
  "delivers exact pinned bytes for %s after two resolver calls",
  async (_kind, headers) => {
    const response = await POST(request(headers));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/webp");
    expect(response.headers.get("cache-control")).toBe("private, no-store, no-transform");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.has("location")).toBe(false);
    expect(response.headers.has("etag")).toBe(false);
    expect(response.headers.has("content-range")).toBe(false);
    expect(response.headers.has("set-cookie")).toBe(false);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(webp);
    expect(resolver).toHaveBeenCalledTimes(2);
    expect(getToken).toHaveBeenCalledTimes(1);
    expect(getToken).toHaveBeenCalledWith("session", "convex");
  },
);

it("accepts maximum-length live call and participant IDs", async () => {
  const maxCommand = {
    ...command,
    callId: "c".repeat(256),
    participantSid: "PA_" + "s".repeat(253),
  };
  resolver.mockImplementation(async (_url, init) => {
    expect(JSON.parse(String(init.body))).toEqual(maxCommand);
    return Response.json({ image });
  });
  expect((await POST(request(native, JSON.stringify(maxCommand)))).status).toBe(200);
  expect(resolver).toHaveBeenCalledTimes(2);
});

const authCases: [string, Record<string, string>, number][] = [
  ["missing credentials", {}, 401],
  ["invalid bearer", { authorization: "Bearer invalid" }, 401],
  ["mixed credentials", { ...web, ...native }, 401],
  ["duplicate cookies", { ...web, cookie: "__session=browser.jwt; __session=browser.jwt" }, 401],
  ["missing web origin", { cookie: web.cookie, "sec-fetch-site": "same-origin" }, 403],
  ["untrusted web origin", { ...web, origin: "https://outside.example" }, 403],
  ["cross-site browser", { ...web, "sec-fetch-site": "cross-site" }, 403],
  ["untrusted bearer origin", { ...native, origin: "https://outside.example" }, 403],
];
it.each(authCases)("rejects %s before contacting Convex", async (_name, headers, status) => {
  await expectDenied(await POST(request(headers)), status);
  expect(resolver).not.toHaveBeenCalled();
});

it("rejects a minted credential for another session", async () => {
  verifyToken.mockImplementationOnce(async () => ({
    iss: issuer,
    sub: "subject",
    sid: "other",
    iat: startTime / 1000 - 1,
    exp: startTime / 1000 + 60,
  }));
  await expectDenied(await POST(request()), 401);
  expect(resolver).not.toHaveBeenCalled();
});

it.each([
  "{",
  JSON.stringify({ ...command, key: scopeKey }),
  JSON.stringify({ ...command, callId: "call\n" }),
  JSON.stringify({ ...command, participantSid: "actor" }),
  JSON.stringify({ ...command, sceneVersion: 0 }),
  JSON.stringify({ ...command, sceneVersion: 1.5 }),
  JSON.stringify({ ...command, sceneVersion: Number.MAX_SAFE_INTEGER + 1 }),
  JSON.stringify({ ...command, sceneVersion: "1" }),
  JSON.stringify({ ...command, callId: "x".repeat(257) }),
  JSON.stringify({ ...command, participantSid: "PA_" + "s".repeat(254) }),
  JSON.stringify(command) + " ".repeat(1024),
])("rejects malformed or oversized commands without authenticating", async (body) => {
  await expectDenied(await POST(request(native, body)), 403);
  expect(verifyToken).not.toHaveBeenCalled();
  expect(resolver).not.toHaveBeenCalled();
});

it("rejects alternate content types and query parameters", async () => {
  await expectDenied(await POST(request({ ...native, "content-type": "text/plain" })), 403);
  await expectDenied(await POST(request(native, undefined, { query: "?image=other" })), 403);
  expect(resolver).not.toHaveBeenCalled();
});

it.each([
  ["APP_ENV", "production"],
  ["NODE_ENV", "production"],
  ["CHAPTER_TURN_PROCESSING", "live"],
  ["CONVEX_SITE_URL", "https://hosted.convex.site"],
  ["CONVEX_SITE_URL", "http://127.0.0.1:3211/other"],
  ["CONVEX_SITE_URL", "http://127.0.0.1:3211@outside.example"],
  ["REPLAY_GATEWAY_KEY", "weak"],
])("rejects unsafe server configuration %s=%s", async (name, value) => {
  vi.stubEnv(name, value);
  await expectDenied(await POST(request()), 503);
  expect(verifyToken).not.toHaveBeenCalled();
  expect(resolver).not.toHaveBeenCalled();
});

it.each([
  [403, 403],
  [404, 403],
  [302, 503],
  [500, 503],
  [429, 429],
])("sanitizes internal HTTP %s and opens no storage", async (upstream, status) => {
  const createReader = vi.fn(() => storage);
  resolver.mockResolvedValueOnce(
    new Response("private detail", {
      status: upstream,
      headers: { location: "https://outside.example" },
    }),
  );
  const response = await createChapterIllustrationRoute(createReader)(request());
  await expectDenied(response, status);
  if (status === 429) expect(response.headers.get("retry-after")).toBe("60");
  expect(createReader).not.toHaveBeenCalled();
});

it.each([
  { version: null },
  { key: "private/illustrations/v1/../../origin.webp" },
  { sha256: "not-a-digest" },
  { byteLength: 4 * 1024 * 1024 + 1 },
  { width: 2049 },
  { contentType: "image/png" },
  { url: "https://outside.example" },
])("rejects an invalid descriptor before opening storage", async (fields) => {
  const createReader = vi.fn(() => storage);
  resolver.mockResolvedValueOnce(Response.json({ image: { ...image, ...fields } }));
  await expectDenied(await createChapterIllustrationRoute(createReader)(request()), 503);
  expect(createReader).not.toHaveBeenCalled();
});

it("rejects an oversized resolver response before opening storage", async () => {
  const createReader = vi.fn(() => storage);
  resolver.mockResolvedValueOnce(new Response(JSON.stringify({ image }) + " ".repeat(2048)));
  await expectDenied(await createChapterIllustrationRoute(createReader)(request()), 503);
  expect(createReader).not.toHaveBeenCalled();
});

it("rejects a wrong storage version and permits a clean retry", async () => {
  resolver.mockResolvedValueOnce(
    Response.json({
      image: {
        ...image,
        version: "55d9f68f-84ab-46a3-a173-28d4c5393102",
      },
    }),
  );
  await expectDenied(await POST(request()), 503);
  expect(resolver).toHaveBeenCalledTimes(1);
  const retried = await POST(request());
  expect(retried.status).toBe(200);
  expect(Buffer.from(await retried.arrayBuffer())).toEqual(webp);
  expect(resolver).toHaveBeenCalledTimes(3);
});

it("rejects same-size corruption of the real pinned object", async () => {
  const directory = join(root, digest(scopeKey));
  const candidates = await readdir(directory, { withFileTypes: true });
  const entry = candidates.find((candidate) => candidate.isDirectory());
  expect(entry).toBeDefined();
  const file = await open(join(directory, entry!.name, "body"), "r+");
  try {
    const position = 64 + webp.length - 2;
    await file.write(Buffer.from([webp.at(-2)! ^ 1]), 0, 1, position);
  } finally {
    await file.close();
  }
  await expectDenied(await POST(request()), 503);
  expect(resolver).toHaveBeenCalledTimes(1);
});

it("rejects matched pinned bytes with invalid WebP framing", async () => {
  const invalid = Buffer.from(webp);
  invalid.write("FAIL", 8);
  image = await put(invalid, scopeKey.replace("a".repeat(64), "b".repeat(64)));
  await expectDenied(await POST(request()), 503);
  expect(resolver).toHaveBeenCalledTimes(1);
});

it("rejects a descriptor with a valid but incorrect coded dimension", async () => {
  resolver.mockResolvedValueOnce(Response.json({ image: { ...image, width: 17 } }));
  await expectDenied(await POST(request()), 503);
  expect(resolver).toHaveBeenCalledTimes(1);
});

it.each([webp.subarray(0, -1), Buffer.concat([webp, Buffer.of(0)])])(
  "rejects a truncated or overlong storage stream",
  async (bytes) => {
    const route = createChapterIllustrationRoute(() => ({
      readPinned: async () => Readable.from([bytes]),
    }));
    await expectDenied(await route(request()), 503);
    expect(resolver).toHaveBeenCalledTimes(1);
  },
);

it.each(["revoked", "drifted"] as const)(
  "rechecks an authority that has %s during the pinned read",
  async (change) => {
    const entered = deferred();
    const continueRead = deferred();
    const route = createChapterIllustrationRoute(() => ({
      async readPinned(ref, options) {
        const pinned = await storage.readPinned(ref, options);
        entered.release();
        await continueRead.reached;
        return pinned;
      },
    }));
    const pending = route(request());
    await entered.reached;
    expect(resolver).toHaveBeenCalledTimes(1);
    resolver.mockResolvedValueOnce(
      change === "revoked"
        ? new Response("private detail", { status: 403 })
        : Response.json({ image: { ...image, width: 17 } }),
    );
    continueRead.release();
    await expectDenied(await pending, 403);
    expect(resolver).toHaveBeenCalledTimes(2);
  },
);

it("checks expiry after the final authorization completes", async () => {
  const entered = deferred();
  const finish = deferred();
  resolver.mockResolvedValueOnce(Response.json({ image })).mockImplementationOnce(async () => {
    entered.release();
    await finish.reached;
    return Response.json({ image });
  });
  const pending = POST(request());
  await entered.reached;
  time = startTime + 30_000;
  finish.release();
  await expectDenied(await pending, 401);
});

it.each(["disconnect", "deadline"] as const)(
  "returns a sanitized failure on %s during a stalled read",
  async (kind) => {
    const cancelled = new AbortController();
    const deadline = new AbortController();
    if (kind === "deadline") {
      vi.spyOn(AbortSignal, "timeout").mockImplementationOnce((ms) => {
        expect(ms).toBe(10_000);
        return deadline.signal;
      });
    }
    const entered = deferred();
    const waitForRead = deferred();
    const source = Readable.from([webp]);
    const readPinned = vi.fn<LocalPrivateReplayStorage["readPinned"]>(async () => {
      entered.release();
      await waitForRead.reached;
      return source;
    });
    const route = createChapterIllustrationRoute(() => ({ readPinned }));
    const pending = route(request(native, undefined, { signal: cancelled.signal }));
    await entered.reached;
    (kind === "deadline" ? deadline : cancelled).abort();
    await expectDenied(await pending, 503);
    expect(readPinned.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    const closed = new Promise<void>((resolve) => source.once("close", resolve));
    waitForRead.release();
    await closed;
    expect(resolver).toHaveBeenCalledTimes(1);
  },
);
