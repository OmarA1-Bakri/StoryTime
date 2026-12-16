import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  replayHeader,
  replayReaderPath,
  replaySliceLimit,
} from "../../../infra/replay-reader/protocol";
import worker from "../../../infra/replay-reader/worker";
import type { PrivateR2ReplayBucket } from "../../worker/src/providers/storage/R2ReplayReadTransport";
import { resetReverificationRateLimitForTests } from "../app/api/adult/reverification/rate-limit";
import { GET as captions } from "../app/api/replay/[chapterId]/captions/route";
import { POST as played } from "../app/api/replay/[chapterId]/played/route";
import { POST as session } from "../app/api/replay/[chapterId]/session/route";
import { GET as thumbnail } from "../app/api/replay/[chapterId]/thumbnail/route";
import { GET as video, HEAD as videoHead } from "../app/api/replay/[chapterId]/video/route";

const web = "https://preview.example";
const reader = "https://reader.example";
const issuer = "https://test-clerk.example";
const cloud = "https://test.convex.cloud/api/mutation";
const vault = "https://test.convex.site/internal/chapter-vault/";
const clerkKey = "sk_test_synthetic";
const readerKey = "ab".repeat(32);
const vaultKey = "x".repeat(32);
const adult = "user_adult";
const now = 1_800_000_000_000;
const chapter = { params: Promise.resolve({ chapterId: "chapter" }) };
const asset = {
  video: "replay.mp4",
  captions: "captions.vtt",
  thumbnail: "thumbnail.jpg",
} as const;
type Resource = keyof typeof asset;

const { verifyToken, getToken, getUser, getSession } = vi.hoisted(() => ({
  verifyToken: vi.fn(),
  getToken: vi.fn(),
  getUser: vi.fn(),
  getSession: vi.fn(),
}));
vi.mock("@clerk/nextjs/server", () => ({
  verifyToken,
  clerkClient: async () => ({ sessions: { getToken, getSession }, users: { getUser } }),
}));

let quarantined: boolean;
let grants: number;
let providerVersion: string;
let onGet: () => void;
const data = Buffer.alloc(replaySliceLimit + 3, "a");
const sha256 = createHash("sha256").update(data).digest("hex");
const checksum = Uint8Array.from(Buffer.from(sha256, "hex")).buffer;
const videoKey = "replays/test/" + "e".repeat(64) + "/" + asset.video;
function ref(resource: Resource) {
  return {
    key: videoKey.replace(asset.video, asset[resource]),
    version: "generation-1",
    sha256,
    byteLength: resource === "thumbnail" ? 3 : data.byteLength,
  };
}

const metadata = (key: string) => ({
  key,
  version: providerVersion,
  size: key.endsWith(asset.thumbnail) ? 3 : data.byteLength,
  httpEtag: '"same-etag"',
  checksums: { sha256: checksum },
});
const bucket = {
  head: vi.fn<PrivateR2ReplayBucket["head"]>(),
  get: vi.fn<PrivateR2ReplayBucket["get"]>(),
};
const readerEnv = {
  APP_ENV: "test",
  STORYTIME_REPLAY_READER_KEY: readerKey,
  REPLAY_BUCKET: bucket,
};

async function backend(url: string, init: RequestInit) {
  const headers = new Headers(init.headers);
  expect(init.redirect).toBe("error");
  expect(init.cache).toBe("no-store");
  if (url === reader + replayReaderPath) {
    expect(headers.get("authorization")).toBe("Bearer " + readerKey);
    expect(headers.has("cookie")).toBe(false);
    expect(headers.has("x-storytime-replay-gateway-key")).toBe(false);
    return worker.fetch(new Request(url, init), readerEnv);
  }
  expect(headers.get("authorization")).toBe("Bearer convex.jwt");
  if (url === cloud) {
    expect(JSON.parse(String(init.body)).path).toBe("chapterVault:issuePlaybackGrant");
    if (!quarantined) grants++;
    return Response.json({
      status: "success",
      value: quarantined ? null : { grantId: "grant", expiresAt: now + 30_000 },
    });
  }
  expect(headers.get("x-storytime-replay-gateway-key")).toBe(vaultKey);
  if (url === vault + "replay-usage") return Response.json(true);
  if (url === vault + "played" || url === vault + "authorize-playback") {
    const { grantId, resource } = JSON.parse(String(init.body));
    if (quarantined || grantId !== "grant") return new Response(null, { status: 403 });
    return Response.json(url.endsWith("played") ? true : ref(resource as Resource));
  }
  throw new Error("Unexpected backend request");
}
const transport = vi.fn(backend);

function call(
  handler = video,
  path = "video",
  headers: Record<string, string> = {},
  method = handler === session || handler === played ? "POST" : "GET",
) {
  return handler(
    new Request(web + "/api/replay/chapter/" + path, {
      method,
      headers: {
        authorization: "Bearer adult.jwt",
        "x-storytime-playback-id": "grant",
        ...headers,
      },
    }),
    chapter,
  );
}

function browser(handler: typeof video, path: string, cookie: string, range?: string) {
  return handler(
    new Request(web + "/api/replay/chapter/" + path, {
      method: handler === session || handler === played ? "POST" : "GET",
      headers: { origin: web, cookie, ...(range ? { range } : {}) },
    }),
    chapter,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  for (const [name, value] of Object.entries({
    NODE_ENV: "production",
    APP_ENV: "test",
    VERCEL_ENV: "preview",
    STORYTIME_HOSTED_REPLAY: "isolated-preview",
    STORYTIME_REPLAY_ADULT_SUBJECTS: adult,
    STORYTIME_REPLAY_READER_URL: reader,
    STORYTIME_REPLAY_READER_KEY: readerKey,
    STORYTIME_REPLAY_ROOT: undefined,
    CLERK_SECRET_KEY: clerkKey,
    CLERK_JWT_ISSUER_DOMAIN: issuer,
    STORYTIME_WEB_ORIGINS: web,
    NEXT_PUBLIC_CONVEX_URL: "https://test.convex.cloud",
    CONVEX_SITE_URL: "https://test.convex.site",
    REPLAY_GATEWAY_KEY: vaultKey,
  }))
    vi.stubEnv(name, value);
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(Date, "now").mockReturnValue(now);
  resetReverificationRateLimitForTests();
  quarantined = false;
  grants = 0;
  providerVersion = "generation-1";
  onGet = () => {};
  bucket.head.mockImplementation(async (key) => metadata(key));
  bucket.get.mockImplementation(async (key, { onlyIf, range }) => {
    expect(onlyIf).toEqual({ etagMatches: "same-etag" });
    onGet();
    return {
      ...metadata(key),
      range,
      body: new Response(data.subarray(range.offset, range.offset + range.length)).body!,
    };
  });
  verifyToken.mockImplementation(async (token, options) => {
    expect(options.secretKey).toBe(clerkKey);
    if (!["adult.jwt", "convex.jwt", "outsider.jwt"].includes(token)) throw new Error();
    return {
      iss: issuer,
      sub: token === "outsider.jwt" ? "user_outsider" : adult,
      sid: "session",
      azp: web,
      iat: now / 1000 - 5,
      exp: now / 1000 + 60,
      ...(token === "convex.jwt" && options.audience === "convex" ? { aud: "convex" } : {}),
    };
  });
  getToken.mockResolvedValue({ jwt: "convex.jwt" });
  getSession.mockResolvedValue({ id: "session", userId: adult, status: "active" });
  getUser.mockResolvedValue({
    id: adult,
    primaryEmailAddress: { verification: { status: "verified" } },
  });
  vi.stubGlobal("fetch", transport.mockImplementation(backend));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("mounts the browser session, HEAD, range, captions, thumbnail and played routes", async () => {
  const result = await browser(session, "session", "__session=adult.jwt");
  expect(result.status).toBe(200);
  expect(result.headers.get("set-cookie")).toMatch(
    /st_playback=grant;.*HttpOnly; SameSite=Strict;.*Secure$/,
  );
  expect(await result.json()).toEqual({ playbackId: "grant", expiresAt: now + 30_000 });
  const cookie = "__session=adult.jwt; st_playback=grant";
  const head = await videoHead(
    new Request(web + "/api/replay/chapter/video", {
      method: "HEAD",
      headers: { origin: web, cookie },
    }),
    chapter,
  );
  expect(head.status).toBe(200);
  expect(head.headers.get("content-length")).toBe(String(data.byteLength));
  expect(bucket.get).not.toHaveBeenCalled();
  for (const [handler, resource, status] of [
    [video, "video", 206],
    [captions, "captions", 206],
    [thumbnail, "thumbnail", 200],
  ] as const) {
    const response = await browser(handler, resource, cookie, "bytes=0-2");
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toContain("private, no-store");
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.has(replayHeader.key)).toBe(false);
    expect(response.headers.has(replayHeader.version)).toBe(false);
    expect(await response.text()).toBe("aaa");
  }
  expect((await browser(played, "played", cookie)).status).toBe(204);
});

it("denies the old grant and a new grant before expiry after quarantine", async () => {
  expect((await call(session, "session")).status).toBe(200);
  expect(await (await call(video, "video", { range: "bytes=0-2" })).text()).toBe("aaa");
  const reads = bucket.head.mock.calls.length;
  quarantined = true;
  for (const [handler, path, range, method] of [
    [video, "video", "bytes=0-2"],
    [video, "video", "bytes=3-5"],
    [videoHead, "video", "bytes=0-2", "HEAD"],
    [captions, "captions", "bytes=0-2"],
    [thumbnail, "thumbnail", "bytes=0-2"],
    [played, "played", ""],
    [session, "session", ""],
  ] as const) {
    const response = await call(handler, path, range ? { range } : {}, method);
    expect(response.status).toBe(403);
    for (const header of ["content-range", "set-cookie", "location"])
      expect(response.headers.has(header)).toBe(false);
    expect(await response.text()).toBe("");
  }
  expect(grants).toBe(1);
  expect(bucket.head).toHaveBeenCalledTimes(reads);
});

it("checks authority again before reading a later slice of an open response", async () => {
  const response = await call();
  expect(response.status).toBe(200);
  const stream = response.body!.getReader();
  expect((await stream.read()).value?.byteLength).toBe(replaySliceLimit);
  quarantined = true;
  await expect(stream.read()).rejects.toThrow("Replay interrupted");
  expect(bucket.get).toHaveBeenCalledTimes(1);
});

it("withholds the first slice if quarantine occurs during the read", async () => {
  onGet = () => {
    quarantined = true;
  };
  const response = await call(video, "video", { range: "bytes=0-2" });
  expect(response.status).toBe(403);
  expect(await response.text()).toBe("");
});

it("does not fall back to local replay in a misconfigured preview runtime", async () => {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("STORYTIME_HOSTED_REPLAY", undefined);
  expect((await call(played, "played")).status).toBe(503);
  expect(verifyToken).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
});

it.each([
  ["APP_ENV", "production"],
  ["VERCEL_ENV", "production"],
  ["STORYTIME_HOSTED_REPLAY", undefined],
  ["STORYTIME_HOSTED_REPLAY", "typo"],
  ["STORYTIME_REPLAY_ADULT_SUBJECTS", undefined],
  ["STORYTIME_REPLAY_READER_URL", "http://reader.example"],
  ["STORYTIME_REPLAY_READER_URL", "https://user:pass@reader.example"],
  ["STORYTIME_REPLAY_READER_KEY", "short"],
  ["CLERK_SECRET_KEY", "sk_live_synthetic"],
  ["NEXT_PUBLIC_CONVEX_URL", "http://localhost:3210"],
  ["CONVEX_SITE_URL", "https://other.convex.site"],
])("fails closed for %s=%s before authentication or issuance", async (name, value) => {
  vi.stubEnv(name!, value);
  expect((await call(session, "session")).status).toBe(503);
  expect((await call(played, "played")).status).toBe(503);
  expect((await call()).status).toBe(503);
  expect(verifyToken).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
});

it.each(["outsider", "unverified", "revoked", "anonymous"] as const)(
  "rejects the %s request before Convex or storage",
  async (variant) => {
    if (variant === "unverified") getUser.mockResolvedValue({ id: adult });
    if (variant === "revoked")
      getSession.mockResolvedValue({ id: "session", userId: adult, status: "revoked" });
    const response = await call(session, "session", {
      authorization:
        variant === "outsider"
          ? "Bearer outsider.jwt"
          : variant === "anonymous"
            ? ""
            : "Bearer adult.jwt",
    });
    expect(response.status).toBe(variant === "anonymous" ? 401 : 403);
    expect(response.headers.has("set-cookie")).toBe(false);
    expect(transport).not.toHaveBeenCalled();
  },
);

it("rejects a native generation replacement with an identical ETag and digest", async () => {
  onGet = () => {
    providerVersion = "generation-2";
  };
  const response = await call(video, "video", { range: "bytes=0-2" });
  expect(response.status).toBe(503);
  expect(await response.text()).toBe("");
});

it.each(["redirect", "digest", "size", "span", "short"] as const)(
  "rejects a reader response with invalid %s",
  async (variant) => {
    transport.mockImplementation(async (url, init) => {
      if (url !== reader + replayReaderPath || init.method !== "GET") return backend(url, init);
      if (variant === "redirect") return Response.redirect("https://untrusted.example");
      const original = await backend(url, init);
      const headers = new Headers(original.headers);
      if (variant === "digest") headers.set(replayHeader.sha256, "0".repeat(64));
      if (variant === "size") headers.set(replayHeader.size, "0x100003");
      if (variant === "span") headers.set("content-range", "bytes 1-3/" + data.byteLength);
      if (variant === "short") {
        await original.body?.cancel();
        return new Response("aa", { headers, status: 206 });
      }
      return new Response(original.body, { headers, status: 206 });
    });
    const response = await call(video, "video", { range: "bytes=0-2" });
    expect(response.status).toBe(503);
    expect(response.headers.has("location")).toBe(false);
    expect(await response.text()).toBe("");
  },
);

it("rejects unauthorized, out-of-namespace, mutation and oversized Worker requests", async () => {
  const url = reader + replayReaderPath;
  const base = { authorization: "Bearer " + readerKey, [replayHeader.key]: videoKey };
  const requests: [RequestInit, number][] = [
    [{ headers: { ...base, authorization: "Bearer " + "0".repeat(64) } }, 403],
    [
      {
        method: "HEAD",
        headers: { ...base, [replayHeader.key]: videoKey.replace("/test/", "/production/") },
      },
      400,
    ],
    [{ method: "DELETE", headers: base }, 404],
    [
      {
        headers: {
          ...base,
          [replayHeader.version]: "generation-1",
          "if-match": '"same-etag"',
          [replayHeader.offset]: "0",
          [replayHeader.length]: String(replaySliceLimit + 1),
        },
      },
      400,
    ],
  ];
  for (const [init, status] of requests) {
    const response = await worker.fetch(new Request(url, init), readerEnv);
    expect(response.status).toBe(status);
    expect(await response.text()).toBe("");
  }
  expect(bucket.head).not.toHaveBeenCalled();
  expect(bucket.get).not.toHaveBeenCalled();
});
