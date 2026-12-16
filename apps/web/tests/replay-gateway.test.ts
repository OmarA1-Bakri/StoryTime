import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { verifyToken } from "@clerk/nextjs/server";
import {
  replayUsageCommandSchema,
  type ReplayUsageCommand,
} from "../../../packages/validators/src/deliveryUsage";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  LocalPrivateReplayStorage,
  type PrivateReplayObject,
} from "../../worker/src/providers/storage/PrivateReplayStorage";
import { resetReverificationRateLimitForTests } from "../app/api/adult/reverification/rate-limit";
import { GET, HEAD } from "../app/api/replay/[chapterId]/video/route";
import { GET as captions } from "../app/api/replay/[chapterId]/captions/route";
import { POST as played } from "../app/api/replay/[chapterId]/played/route";
import { POST } from "../app/api/replay/[chapterId]/session/route";
import { GET as thumbnail } from "../app/api/replay/[chapterId]/thumbnail/route";

const now = 1800000000000;
const origin = "https://app.example";
const issuer = "https://issuer.example";
let root: string;
let ref: PrivateReplayObject;
let revoked: boolean;
let time: number;
let commands: ReplayUsageCommand[];
let settled: Promise<ReplayUsageCommand>;
let settle: (command: ReplayUsageCommand) => void;
const vaultPath = "https://test.convex.site/internal/chapter-vault/";
async function respond(url: string, init: RequestInit) {
  if (
    init.redirect !== "error" ||
    init.cache !== "no-store" ||
    new Headers(init.headers).get("authorization") !== "Bearer server.jwt"
  )
    throw new Error();
  const data = JSON.parse(String(init.body));
  if (
    url === "https://test.convex.cloud/api/mutation" &&
    data.path === "chapterVault:issuePlaybackGrant"
  )
    return Response.json({
      status: "success",
      value: { grantId: "grant", expiresAt: now + 300000 },
    });
  if (new Headers(init.headers).get("x-storytime-replay-gateway-key") !== "x".repeat(32))
    throw new Error();
  if (url === vaultPath + "replay-usage") {
    init.signal?.throwIfAborted();
    const command = replayUsageCommandSchema.parse(data);
    commands.push(command);
    if (command.kind === "checkpoint" && command.final) settle(command);
    return Response.json(true);
  }
  if (url !== vaultPath + "authorize-playback" && url !== vaultPath + "played") throw new Error();
  if (revoked || data.chapterId !== "chapter" || data.grantId !== "grant" || time >= now + 300000)
    return new Response(null, { status: 403 });
  return Response.json(url === vaultPath + "played" ? true : ref);
}
const vault = vi.fn(respond);
const authorizationCalls = () =>
  vault.mock.calls.filter(([url]) => url === vaultPath + "authorize-playback");
function nextSettlement() {
  return new Promise<ReplayUsageCommand>((resolve) => (settle = resolve));
}
type VerifiedToken = Awaited<ReturnType<typeof verifyToken>>;
const { verifyClerkToken, getClerkToken } = vi.hoisted(() => ({
  verifyClerkToken:
    vi.fn<(jwt: string, options: Parameters<typeof verifyToken>[1]) => Promise<unknown>>(),
  getClerkToken: vi.fn<(sid: string, template: string) => Promise<{ jwt: string }>>(async () => ({
    jwt: "server.jwt",
  })),
}));
vi.mock("@clerk/nextjs/server", () => ({
  verifyToken: verifyClerkToken,
  clerkClient: async () => ({ sessions: { getToken: getClerkToken } }),
}));
function tokenClaims(jwt: string): VerifiedToken {
  return {
    __raw: "synthetic",
    iss: issuer,
    sub: "adult",
    sid: jwt === "other" ? "wrong" : "sid",
    azp: origin,
    iat: time / 1000 - 5,
    nbf: time / 1000 - 5,
    exp: time / 1000 + 60,
    fva: [0, -1],
    ...(jwt === "server.jwt" ? { aud: "convex" } : {}),
  };
}
async function put(bytes: Buffer) {
  const storage = new LocalPrivateReplayStorage({ rootDirectory: root });
  return storage.createImmutable("private/" + bytes.length, Readable.from([bytes]), {
    byteLength: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
}
beforeEach(async () => {
  time = now;
  revoked = false;
  commands = [];
  settled = nextSettlement();
  root = await mkdtemp(join(tmpdir(), "st-gateway-"));
  for (const [name, value] of Object.entries({
    APP_ENV: "test",
    STORYTIME_REPLAY_ROOT: root,
    CLERK_SECRET_KEY: "synthetic",
    CLERK_JWT_ISSUER_DOMAIN: issuer,
    STORYTIME_WEB_ORIGINS: origin,
    NEXT_PUBLIC_CONVEX_URL: "https://test.convex.cloud",
    CONVEX_SITE_URL: "https://test.convex.site",
    REPLAY_GATEWAY_KEY: "x".repeat(32),
  }))
    vi.stubEnv(name, value);
  vi.spyOn(Date, "now").mockImplementation(() => time);
  vi.spyOn(console, "info").mockImplementation(() => {});
  verifyClerkToken.mockReset().mockImplementation(async (jwt) => tokenClaims(jwt));
  getClerkToken.mockClear();
  vi.stubGlobal("fetch", vault.mockImplementation(respond));
  resetReverificationRateLimitForTests();
  ref = await put(Buffer.from("abcdefghij"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vault.mockReset();
  await rm(root, { recursive: true, force: true });
});
const native = { authorization: "Bearer adult.jwt", "x-storytime-playback-id": "grant" };
const browser = { cookie: "__session=browser; st_playback=grant", origin };
function reportPlayed(
  init: RequestInit & { duplex?: "half" } = {},
  chapterId = "chapter",
  query = "",
) {
  return played(
    new Request(`${origin}/api/replay/${chapterId}/played${query}`, {
      headers: native,
      ...init,
      method: "POST",
    }),
    { params: Promise.resolve({ chapterId }) },
  );
}
function run(
  handler = GET,
  headers: Record<string, string> = native,
  chapterId = "chapter",
  signal?: AbortSignal,
) {
  const method = handler === POST ? "POST" : "GET";
  const resource = handler === thumbnail ? "thumbnail" : "video";
  return handler(
    new Request(origin + "/api/replay/" + chapterId + "/" + resource, { method, headers, signal }),
    { params: Promise.resolve({ chapterId }) },
  );
}
function head(headers: Record<string, string> = native) {
  return HEAD(new Request(origin + "/api/replay/chapter/video", { headers, method: "HEAD" }), {
    params: Promise.resolve({ chapterId: "chapter" }),
  });
}
it.each([
  ["browser", browser, "browser", ""],
  ["native", native, "adult.jwt", undefined],
] as const)(
  "reports %s playback with one private Vault request",
  async (_audience, headers, jwt, body) => {
    vi.stubEnv("STORYTIME_REPLAY_ROOT", undefined);
    const head = vi.spyOn(LocalPrivateReplayStorage.prototype, "head");
    const read = vi.spyOn(LocalPrivateReplayStorage.prototype, "readPinned");
    const response = await reportPlayed({ headers, body });

    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
    expect(Object.fromEntries(response.headers)).toEqual({
      "cache-control": "private, no-store, no-transform",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      "cross-origin-resource-policy": "same-origin",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    });
    expect(verifyClerkToken.mock.calls).toEqual([
      [jwt, { secretKey: "synthetic" }],
      ["server.jwt", { secretKey: "synthetic", audience: "convex" }],
    ]);
    expect(getClerkToken.mock.calls).toEqual([["sid", "convex"]]);
    expect(vault).toHaveBeenCalledTimes(1);
    expect(vault).toHaveBeenCalledWith(vaultPath + "played", {
      method: "POST",
      body: JSON.stringify({ chapterId: "chapter", grantId: "grant" }),
      cache: "no-store",
      redirect: "error",
      signal: expect.any(AbortSignal),
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer server.jwt",
        "x-storytime-replay-gateway-key": "x".repeat(32),
      },
    });
    expect(vi.mocked(console.info).mock.calls).toEqual([["replay", "played", 204]]);
    expect(head).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  },
);

it("requires an empty report with a valid chapter and no query parameters", async () => {
  for (const response of [
    await reportPlayed({ body: '{"playhead":12}' }),
    await reportPlayed({ body: " " }),
    await reportPlayed({ headers: { ...native, "content-length": "1" } }),
    await reportPlayed({}, "chapter", "?at=12"),
    await reportPlayed({}, "chapter.invalid"),
  ]) {
    expect(response.status).toBe(403);
    expect(response.body).toBeNull();
  }
  expect(vault).not.toHaveBeenCalled();
});

it("denies unauthenticated, mixed and ambiguous replay report credentials", async () => {
  for (const [headers, status] of [
    [{}, 401],
    [{ ...native, cookie: browser.cookie }, 401],
    [{ ...native, cookie: "st_playback=grant" }, 403],
    [{ ...browser, "x-storytime-playback-id": "grant" }, 403],
    [{ ...browser, cookie: browser.cookie + "; st_playback=other" }, 401],
    [{ ...browser, cookie: "__session=browser" }, 403],
    [{ authorization: native.authorization }, 403],
    [{ ...native, "x-storytime-playback-id": "grant, other" }, 403],
  ] satisfies Array<[HeadersInit, number]>) {
    expect((await reportPlayed({ headers })).status).toBe(status);
  }
  expect(vault).not.toHaveBeenCalled();
});

it("requires the browser session's origin and refuses cross-site reports for either audience", async () => {
  const other = "https://other.example";
  expect((await reportPlayed({ headers: { cookie: browser.cookie } })).status).toBe(403);
  expect((await reportPlayed({ headers: { ...browser, origin: other } })).status).toBe(403);
  expect((await reportPlayed({ headers: { ...native, origin: other } })).status).toBe(403);
  for (const headers of [browser, native]) {
    expect(
      (await reportPlayed({ headers: { ...headers, "sec-fetch-site": "cross-site" } })).status,
    ).toBe(403);
  }
  vi.stubEnv("STORYTIME_WEB_ORIGINS", `${origin},${other}`);
  expect((await reportPlayed({ headers: { ...browser, origin: other } })).status).toBe(401);
  expect(vault).not.toHaveBeenCalled();
});

it("delegates wrong-chapter, expired and withdrawn grant denials to Vault", async () => {
  const foreign = await reportPlayed({}, "other");
  revoked = true;
  const withdrawn = await reportPlayed();
  revoked = false;
  time = now + 300000;
  const expired = await reportPlayed();
  for (const response of [foreign, withdrawn, expired]) {
    expect(response.status).toBe(403);
    expect(response.body).toBeNull();
    expect(response.headers.get("cache-control")).toContain("no-store");
  }
  expect(vault.mock.calls.map(([url]) => url)).toEqual(Array<string>(3).fill(vaultPath + "played"));
});

it.each([
  ["false", () => Response.json(false)],
  ["a string", () => Response.json("true")],
  ["an envelope", () => Response.json({ value: true })],
  ["malformed JSON", () => new Response("true false")],
  ["no body", () => new Response(null, { status: 204 })],
] as const)("rejects %s as a report acknowledgement", async (_kind, reply) => {
  vault.mockResolvedValueOnce(reply());
  const response = await reportPlayed();
  expect(response.status).toBe(503);
  expect(response.body).toBeNull();
  expect(vault).toHaveBeenCalledTimes(1);
});

it.each(["deadline", "client abort"] as const)("bounds report transport on %s", async (outcome) => {
  const deadline = new AbortController();
  const client = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  vault.mockImplementationOnce(async (_url, { signal }) => {
    expect(signal?.aborted).toBe(false);
    (outcome === "deadline" ? deadline : client).abort();
    signal?.throwIfAborted();
    return Response.json(true);
  });
  const response = await reportPlayed({ signal: client.signal });
  expect(response.status).toBe(503);
  expect(response.body).toBeNull();
  expect(timeout.mock.calls).toEqual([[5000]]);
  expect(vault).toHaveBeenCalledTimes(1);
});

it("times out a stalled request body before sending a report", async () => {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
    queueMicrotask(() => deadline.abort());
    return deadline.signal;
  });
  const cancel = vi.fn();
  const response = await reportPlayed({ body: new ReadableStream({ cancel }), duplex: "half" });
  expect(response.status).toBe(503);
  expect(timeout.mock.calls).toEqual([[1000]]);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(vault).not.toHaveBeenCalled();
});

it.each([
  ["NODE_ENV", "production"],
  ["APP_ENV", "production"],
] as const)("disables playback reports in production %s", async (name, value) => {
  vi.stubEnv(name, value);
  expect((await reportPlayed()).status).toBe(503);
  expect(verifyClerkToken).not.toHaveBeenCalled();
  expect(vault).not.toHaveBeenCalled();
});

it("binds browser grant to path, supplies captions and emits only bounded metrics", async () => {
  const web = { cookie: "__session=browser", origin };
  const session = await run(POST, web);
  expect(session.status).toBe(200);
  expect(await session.json()).toEqual({ playbackId: "grant", expiresAt: now + 300000 });
  expect(session.headers.get("set-cookie")).toContain(
    "st_playback=grant; Path=/api/replay/chapter/; HttpOnly; SameSite=Strict",
  );
  const res = await run(captions, { ...web, cookie: web.cookie + "; st_playback=grant" });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/vtt");
  expect(await res.text()).toBe("abcdefghij");
  expect(await settled).toMatchObject({ resource: "captions", bytes: 10, final: true });
  expect(JSON.parse(String(vault.mock.calls[1][1].body))).toEqual({
    chapterId: "chapter",
    resource: "captions",
    grantId: "grant",
  });
  expect(vi.mocked(console.info).mock.calls).toEqual([
    ["replay", "session", 200],
    ["replay", "captions", 200],
  ]);
});
it("serves the pinned thumbnail as a whole private JPEG at the byte limit", async () => {
  const bytes = Buffer.alloc(262144, 0x10);
  ref = await put(bytes);
  const read = vi.spyOn(LocalPrivateReplayStorage.prototype, "readPinned");
  const res = await run(thumbnail, {
    cookie: "__session=browser; st_playback=grant",
    "sec-fetch-site": "same-origin",
    range: "bytes=0-1",
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("image/jpeg");
  expect(res.headers.get("content-length")).toBe("262144");
  expect(res.headers.get("cache-control")).toBe("private, no-store, no-transform");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  expect(res.headers.has("content-range")).toBe(false);
  expect(res.headers.has("accept-ranges")).toBe(false);
  expect(JSON.stringify([...res.headers])).not.toMatch(/private\/|jwt|grant|https:/);
  expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
  expect(await settled).toMatchObject({ resource: "thumbnail", bytes: bytes.length, final: true });
  expect(authorizationCalls()).toHaveLength(1);
  expect(JSON.parse(String(vault.mock.calls[0][1].body))).toEqual({
    chapterId: "chapter",
    resource: "thumbnail",
    grantId: "grant",
  });
  expect(read).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledWith(ref, expect.objectContaining({ offset: 0, length: 262144 }));
});
it.each([0, 262145])("rejects thumbnail length %i before touching storage", async (byteLength) => {
  ref = { ...ref, byteLength };
  const head = vi.spyOn(LocalPrivateReplayStorage.prototype, "head");
  const read = vi.spyOn(LocalPrivateReplayStorage.prototype, "readPinned");
  const res = await run(thumbnail);
  expect(res.status).toBe(503);
  expect(res.body).toBeNull();
  expect(res.headers.has("content-length")).toBe(false);
  expect(head).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});
it("denies missing, wrong-chapter, expired and withdrawn thumbnail access before storage", async () => {
  const authorized = await run(thumbnail);
  expect(authorized.status).toBe(200);
  await authorized.arrayBuffer();
  await settled;
  const head = vi.spyOn(LocalPrivateReplayStorage.prototype, "head");
  const read = vi.spyOn(LocalPrivateReplayStorage.prototype, "readPinned");
  expect((await run(thumbnail, {})).status).toBe(401);
  expect((await run(thumbnail, { authorization: native.authorization })).status).toBe(403);
  const wrongChapter = await run(thumbnail, native, "other");
  revoked = true;
  const withdrawn = await run(thumbnail);
  revoked = false;
  time = now + 300000;
  const expired = await run(thumbnail);
  for (const res of [wrongChapter, withdrawn, expired]) {
    expect(res.status).toBe(403);
    expect(res.body).toBeNull();
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(res.headers.has("content-length")).toBe(false);
  }
  expect(authorizationCalls()).toHaveLength(4);
  expect(head).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});
it("does not touch thumbnail storage after cancellation during authorization", async () => {
  const stop = new AbortController();
  const head = vi.spyOn(LocalPrivateReplayStorage.prototype, "head");
  const read = vi.spyOn(LocalPrivateReplayStorage.prototype, "readPinned");
  let started!: () => void;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => (started = resolve));
  const barrier = new Promise<void>((resolve) => (release = resolve));
  vault.mockImplementationOnce(async (url, init) => {
    const response = await respond(url, init);
    started();
    await barrier;
    return response;
  });
  const request = run(thumbnail, native, "chapter", stop.signal);
  await pending;
  stop.abort();
  release();
  const res = await request;
  expect(res.status).toBe(503);
  expect(res.body).toBeNull();
  expect(head).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});
it("withholds a prepared thumbnail when the request is aborted before the body is read", async () => {
  const stop = new AbortController();
  const res = await run(thumbnail, native, "chapter", stop.signal);
  expect(res.status).toBe(200);
  stop.abort();
  await expect(res.arrayBuffer()).rejects.toThrow("Replay interrupted");
  expect(await settled).toMatchObject({ bytes: 0, final: true });
});
it("caps native expiry at bearer lifetime and never sets a cookie", async () => {
  const res = await run(POST, { authorization: native.authorization });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ playbackId: "grant", expiresAt: now + 60000 });
  expect(res.headers.has("set-cookie")).toBe(false);
  expect(getClerkToken).toHaveBeenCalledTimes(1);
  expect(getClerkToken).toHaveBeenCalledWith("sid", "convex");
  expect(verifyClerkToken.mock.calls).toEqual([
    ["adult.jwt", { secretKey: "synthetic" }],
    ["server.jwt", { secretKey: "synthetic", audience: "convex" }],
  ]);
});
it.each(["session", "template"] as const)(
  "denies thrown, malformed and nested-only %s claims before Vault or origin access",
  async (stage) => {
    const head = vi.spyOn(LocalPrivateReplayStorage.prototype, "head");
    const read = vi.spyOn(LocalPrivateReplayStorage.prototype, "readPinned");
    const jwt = stage === "session" ? "adult.jwt" : "server.jwt";
    const direct = tokenClaims(jwt);
    const invalidResults = [
      () => Promise.reject(new Error("synthetic provider error")),
      () => Promise.resolve({ ...direct, exp: "invalid" }),
      () => Promise.resolve({ data: direct }),
    ];
    for (const invalid of invalidResults) {
      if (stage === "template") verifyClerkToken.mockResolvedValueOnce(tokenClaims("adult.jwt"));
      verifyClerkToken.mockImplementationOnce(invalid);
      const res = await run(GET, { ...native, range: "bytes=0-1" });
      expect(res.status).toBe(401);
      expect(res.body).toBeNull();
      expect(res.headers.has("content-range")).toBe(false);
    }
    expect(getClerkToken).toHaveBeenCalledTimes(stage === "session" ? 0 : invalidResults.length);
    expect(vault).not.toHaveBeenCalled();
    expect(head).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  },
);
it.each([
  ["subject", { sub: "other" }],
  ["session", { sid: "other" }],
  ["audience", { aud: "other" }],
])("denies a mismatched template %s before Vault or origin access", async (_claim, override) => {
  const head = vi.spyOn(LocalPrivateReplayStorage.prototype, "head");
  const read = vi.spyOn(LocalPrivateReplayStorage.prototype, "readPinned");
  verifyClerkToken.mockResolvedValueOnce(tokenClaims("adult.jwt"));
  verifyClerkToken.mockResolvedValueOnce({ ...tokenClaims("server.jwt"), ...override });
  const res = await run(GET, { ...native, range: "bytes=0-1" });
  expect(res.status).toBe(401);
  expect(res.body).toBeNull();
  expect(vault).not.toHaveBeenCalled();
  expect(head).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});
it.each([
  ["bytes=0-1", "ab", "0-1"],
  ["bytes=7-", "hij", "7-9"],
  ["bytes=-4", "ghij", "6-9"],
  ["bytes=8-40", "ij", "8-9"],
])("serves %s", async (range, body, span) => {
  const res = await run(GET, { ...native, range });
  expect(res.status).toBe(206);
  expect(res.headers.get("content-range")).toBe("bytes " + span + "/10");
  expect(res.headers.get("content-length")).toBe(String(body.length));
  expect(res.headers.get("cache-control")).toContain("no-store");
  expect(JSON.stringify([...res.headers])).not.toMatch(/private\/|jwt|grant|https:/);
  expect(await res.text()).toBe(body);
  expect(await settled).toMatchObject({ resource: "video", bytes: body.length, final: true });
});
it.each(["bytes=-0", "bytes=10-", "bytes=4-2", "bytes=1-2,4-6", "bytes=-", "pages=1-2"])(
  "rejects %s only after authorization",
  async (range) => {
    const res = await run(GET, { ...native, range });
    expect(res.status).toBe(416);
    expect(res.headers.get("content-range")).toBe("bytes */10");
    expect(vault).toHaveBeenCalledTimes(1);
    expect(commands).toEqual([]);
  },
);
it("rechecks withdrawals after a successful seek and before HEAD or caption metadata", async () => {
  const before = await head();
  expect(before.status).toBe(200);
  expect(before.body).toBeNull();
  expect(commands).toEqual([]);
  const seek = () => run(GET, { ...native, range: "bytes=0-2" });
  expect(await (await seek()).text()).toBe("abc");
  revoked = true;
  for (const response of [await seek(), await head(), await run(captions)]) {
    expect(response.status).toBe(403);
    expect(response.headers.has("content-length")).toBe(false);
    expect(response.body).toBeNull();
  }
  expect(authorizationCalls()).toHaveLength(5);
});
it("authorizes range HEAD without opening a meter or reading the body", async () => {
  const read = vi.spyOn(LocalPrivateReplayStorage.prototype, "readPinned");
  const response = await head({ ...native, range: "bytes=1-2" });
  expect(response.status).toBe(206);
  expect(response.headers.get("content-length")).toBe("2");
  expect(response.body).toBeNull();
  expect(read).not.toHaveBeenCalled();
  expect(vault).toHaveBeenCalledTimes(1);
});
it("does not fetch the next slice after withdrawal while reading", async () => {
  ref = await put(Buffer.alloc(1024 * 1024 + 1));
  const read = vi.spyOn(LocalPrivateReplayStorage.prototype, "readPinned");
  const reader = (await run()).body!.getReader();
  expect((await reader.read()).value?.length).toBe(1024 * 1024);
  revoked = true;
  await expect(reader.read()).rejects.toThrow("Replay interrupted");
  expect(read).toHaveBeenCalledTimes(1);
  expect(authorizationCalls()).toHaveLength(2);
  expect(await settled).toMatchObject({ bytes: 1024 * 1024, final: true });
});
it("stops an aborted request even if Vault resolves after cancellation", async () => {
  const stop = new AbortController();
  const read = vi.spyOn(LocalPrivateReplayStorage.prototype, "readPinned");
  vault.mockImplementationOnce(async (url, init) => {
    const response = await respond(url, init);
    stop.abort();
    return response;
  });
  expect((await run(GET, native, "chapter", stop.signal)).status).toBe(503);
  expect(read).not.toHaveBeenCalled();
});
it("uses Vault's new grant and server clock when renewing with 12 seconds left", async () => {
  const web = { cookie: "__session=browser", origin };
  const first = await run(POST, web);
  expect(first.status).toBe(200);
  time = now + 288000;
  vault.mockResolvedValueOnce(
    Response.json({
      status: "success",
      value: { grantId: "fresh", expiresAt: time + 300000 },
    }),
  );
  const renewal = await run(POST, { ...web, cookie: web.cookie + "; st_playback=grant" });
  const body = await renewal.json();
  expect(body.expiresAt - Date.parse(renewal.headers.get("date")!)).toBe(300000);
  expect(renewal.headers.get("set-cookie")).toContain("st_playback=fresh;");
  expect(vault).toHaveBeenCalledTimes(2);
});
it("does not set a renewal cookie after denial or cancellation during issuance", async () => {
  const web = { cookie: "__session=browser", origin };
  vault.mockResolvedValueOnce(Response.json({ status: "success", value: null }));
  const denied = await run(POST, web);
  expect(denied.status).toBe(403);
  expect(denied.headers.has("set-cookie")).toBe(false);
  const stop = new AbortController();
  vault.mockImplementationOnce(async (url, init) => {
    const response = await respond(url, init);
    stop.abort();
    return response;
  });
  const cancelled = await run(POST, web, "chapter", stop.signal);
  expect(cancelled.status).toBe(503);
  expect(cancelled.headers.has("set-cookie")).toBe(false);
});
it("cancels before the next read", async () => {
  ref = await put(Buffer.alloc(1024 * 1024 + 1));
  const reader = (await run()).body!.getReader();
  await reader.read();
  await reader.cancel();
  expect(authorizationCalls()).toHaveLength(1);
  expect(await settled).toMatchObject({ bytes: 1024 * 1024, final: true });
});
it("accounts for each physical range response with its own server-generated ID", async () => {
  const headers = { ...native, range: "bytes=1-2", "x-response-id": "spoof", "x-bytes": "99" };
  const first = await run(GET, headers);
  expect(await first.text()).toBe("bc");
  const firstFinal = await settled;
  const secondSettlement = nextSettlement();
  const second = await run(GET, headers);
  expect(await second.text()).toBe("bc");
  const secondFinal = await secondSettlement;
  expect(secondFinal.responseId).not.toBe(firstFinal.responseId);
  expect(commands).toEqual(
    [firstFinal.responseId, secondFinal.responseId].flatMap((responseId) => [
      { kind: "open", responseId, chapterId: "chapter", resource: "video", grantId: "grant" },
      {
        kind: "checkpoint",
        responseId,
        chapterId: "chapter",
        resource: "video",
        bytes: 2,
        final: true,
      },
    ]),
  );
  expect(first.headers.has("x-response-id")).toBe(false);
});
it("accounts for a full multi-slice response and a separate seek from the next-slice boundary", async () => {
  const slice = 1024 * 1024;
  ref = await put(Buffer.alloc(2 * slice + 73));
  const first = await run();
  expect((await first.arrayBuffer()).byteLength).toBe(2 * slice + 73);
  expect(await settled).toMatchObject({ bytes: 2 * slice + 73 });
  const resumed = nextSettlement();
  const seek = await run(GET, { ...native, range: `bytes=${slice}-` });
  expect(seek.status).toBe(206);
  expect((await seek.arrayBuffer()).byteLength).toBe(slice + 73);
  expect(await resumed).toMatchObject({ bytes: slice + 73 });
  expect(authorizationCalls()).toHaveLength(5);
});
it("flushes a zero-byte checkpoint when enqueue throws", async () => {
  const enqueue = ReadableStreamDefaultController.prototype.enqueue;
  vi.spyOn(ReadableStreamDefaultController.prototype, "enqueue").mockImplementation(function (
    this: ReadableStreamDefaultController<unknown>,
    chunk: unknown,
  ) {
    if (chunk instanceof Uint8Array && Buffer.from(chunk).toString() === "abcdefghij")
      throw new Error("synthetic enqueue failure");
    enqueue.call(this, chunk);
  });
  const response = await run();
  expect(response.headers.get("content-length")).toBe("10");
  await expect(response.text()).rejects.toThrow("Replay interrupted");
  expect(await settled).toMatchObject({ bytes: 0, final: true });
  expect(commands.filter((command) => command.kind === "checkpoint")).toHaveLength(1);
});
it("retries the exact final payload after an invalid acknowledgement", async () => {
  const bodies: BodyInit[] = [];
  vault.mockImplementation(async (url, init) => {
    if (url === vaultPath + "replay-usage") {
      const command = replayUsageCommandSchema.parse(JSON.parse(String(init.body)));
      if (command.kind === "checkpoint" && command.final) {
        bodies.push(init.body!);
        if (bodies.length === 1) return Response.json({ value: true });
      }
    }
    return respond(url, init);
  });
  expect(await (await run()).text()).toBe("abcdefghij");
  expect(await settled).toMatchObject({ bytes: 10, final: true });
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toBe(bodies[0]);
});
it("delivers the body while a metering attempt is stalled and bounds retries", async () => {
  const deadlines = [new AbortController(), new AbortController()];
  const originalTimeout = AbortSignal.timeout;
  let started!: () => void;
  let retryStarted!: () => void;
  const first = new Promise<void>((resolve) => (started = resolve));
  const second = new Promise<void>((resolve) => (retryStarted = resolve));
  let attempts = 0;
  vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
    return milliseconds === 1000 ? deadlines[attempts].signal : originalTimeout(milliseconds);
  });
  vault.mockImplementation(async (url, init) => {
    if (url !== vaultPath + "replay-usage") return respond(url, init);
    const signal = init.signal!;
    return new Promise<Response>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      if (attempts++ === 0) started();
      else retryStarted();
    });
  });
  const response = await run();
  await first;
  expect(await response.text()).toBe("abcdefghij");
  deadlines[0].abort();
  await second;
  deadlines[1].abort();
  const usageCalls = vault.mock.calls.filter(([url]) => url === vaultPath + "replay-usage");
  expect(usageCalls).toHaveLength(2);
  expect(usageCalls[1][1].body).toBe(usageCalls[0][1].body);
});
it.each(["short", "throw", "abort", "cancel"] as const)(
  "excludes partially consumed second slices after %s",
  async (outcome) => {
    const slice = 1024 * 1024;
    ref = await put(Buffer.alloc(2 * slice + 73));
    const stop = new AbortController();
    let reached!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => (reached = resolve));
    const barrier = new Promise<void>((resolve) => (release = resolve));
    const original = LocalPrivateReplayStorage.prototype.readPinned;
    const read = vi
      .spyOn(LocalPrivateReplayStorage.prototype, "readPinned")
      .mockImplementation(async function (this: LocalPrivateReplayStorage, object, input) {
        if (!input || input.offset === 0) return original.call(this, object, input);
        return Readable.from(
          (async function* () {
            yield Buffer.alloc(11);
            reached();
            await barrier;
            if (outcome === "throw") throw new Error("synthetic read failure");
            if (outcome === "abort" || outcome === "cancel") yield Buffer.alloc(slice - 11);
          })(),
        );
      });
    const res = await run(GET, native, "chapter", stop.signal);
    expect(res.headers.get("content-length")).toBe(String(2 * slice + 73));
    const reader = res.body!.getReader();
    expect((await reader.read()).value?.length).toBe(slice);
    const second = reader.read();
    const result =
      outcome === "cancel"
        ? expect(second).resolves.toEqual({ done: true, value: undefined })
        : expect(second).rejects.toThrow("Replay interrupted");
    const cancelledRead = new Promise<void>((resolve) => {
      if (outcome !== "cancel") resolve();
      else
        vi.mocked(console.info).mockImplementation((...event: unknown[]) => {
          if (event[2] === "cancelled") resolve();
        });
    });
    await entered;
    expect(authorizationCalls()).toHaveLength(2);
    const cancelled = outcome === "cancel" ? reader.cancel() : undefined;
    if (outcome === "abort") stop.abort();
    release();
    await result;
    await cancelled;
    await cancelledRead;
    expect(await settled).toMatchObject({ bytes: slice, final: true });
    expect(read).toHaveBeenCalledTimes(2);
    expect(commands.every((command) => command.kind === "open" || command.bytes === slice)).toBe(
      true,
    );
  },
);
it("denies wrong family, missing grants, stale grants and mixed carriers", async () => {
  expect((await run(GET, native, "other")).status).toBe(403);
  expect((await run(GET, {})).status).toBe(401);
  expect((await run(GET, { ...native, cookie: "__session=browser" })).status).toBe(401);
  expect((await run(GET, { ...native, authorization: "Bearer other" })).status).toBe(401);
  expect((await run(GET, { authorization: native.authorization })).status).toBe(403);
  expect(
    (await run(POST, { cookie: "__session=browser", origin: "https://other.example" })).status,
  ).toBe(403);
  time += 300000;
  expect((await run()).status).toBe(403);
});
it("fails closed on stale versions, short reads, outages and production", async () => {
  const original = ref;
  ref = { ...ref, version: "changed" };
  expect((await run()).status).toBe(503);
  ref = original;
  vi.spyOn(LocalPrivateReplayStorage.prototype, "readPinned").mockResolvedValueOnce(
    Readable.from([Buffer.from("a")]),
  );
  expect((await run()).status).toBe(503);
  vault.mockRejectedValueOnce(new Error("sensitive"));
  const failure = await run();
  expect(failure.status).toBe(503);
  expect(await failure.text()).toBe("");
  vi.stubEnv("NODE_ENV", "production");
  expect((await run()).status).toBe(503);
});
it("throttles by verified adult before another Vault call", async () => {
  for (let i = 0; i < 240; i++) await run(GET, { authorization: native.authorization });
  expect((await run()).status).toBe(429);
  const response = await reportPlayed();
  expect(response.status).toBe(429);
  expect(response.headers.get("retry-after")).toBe("60");
  expect(vault).not.toHaveBeenCalled();
});
