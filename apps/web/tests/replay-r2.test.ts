import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  ChapterPlaybackGrant,
  ChapterPlaybackObject,
  ChapterPlaybackRequest,
} from "../../../packages/validators/src/chapterVault";
import {
  replayUsageCommandSchema,
  type ReplayUsageCommand,
} from "../../../packages/validators/src/deliveryUsage";
import type { PrivateR2ReplayBucket } from "../../worker/src/providers/storage/R2ReplayReadTransport";
import { resetReverificationRateLimitForTests } from "../app/api/adult/reverification/rate-limit";
import { createR2ReplayRoute } from "../app/api/replay/r2";
import { CALLER_SESSION, createCallFixture } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    httpAction: convex.httpActionGeneric,
    internalMutation: convex.internalMutationGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

vi.mock("@clerk/nextjs/server", () => ({
  verifyToken: async (jwt: string) => ({
    sub: OWNER_ID,
    sid: CALLER_SESSION,
    iss: "https://synthetic.example",
    exp: ISSUED_AT / 1000 + 60,
    iat: ISSUED_AT / 1000 - 5,
    ...(jwt === "server.jwt" ? { aud: "convex" } : {}),
  }),
  clerkClient: async () => ({
    sessions: { getToken: async () => ({ jwt: "server.jwt" }) },
  }),
}));

type Handler<Args, Result> = { _handler: (ctx: TestContext, args: Args) => Promise<Result> };
type AuthorizationContext = {
  auth: TestContext["auth"];
  runMutation: (
    ref: unknown,
    args: ChapterPlaybackRequest,
  ) => Promise<ChapterPlaybackObject | null>;
};
const vault = await vi.importActual<{
  issuePlaybackGrant: Handler<{ chapterId: string }, ChapterPlaybackGrant | null>;
  authorizePlayback: Handler<ChapterPlaybackRequest, ChapterPlaybackObject | null>;
  handlePlaybackAuthorization(ctx: AuthorizationContext, request: Request): Promise<Response>;
}>("../../../convex/chapterVault");
const devices = await vi.importActual<{
  register: Handler<{ environment: "test"; platform: "ios" }, { deviceId: string }>;
}>("../../../convex/devices");

const chapterId = "chapter-r2";
const callId = "call-r2";
const publicationId = "publication-r2";
const chapterVersion = 6;
const gatewayKey = "synthetic-r2-gateway-key-for-testing";
const vaultPrefix = "https://test.convex.site/internal/chapter-vault/";
const slice = 1024 * 1024;
type Resource = ChapterPlaybackRequest["resource"];

function storedObject(name: string, version: string, bytes: Buffer) {
  const key = "replays/test/synthetic-chapter/" + name;
  const sha256 = createHash("sha256").update(bytes).digest();
  const etag = createHash("md5").update(bytes).digest("hex");
  return {
    bytes,
    etag,
    metadata: {
      key,
      version,
      size: bytes.length,
      httpEtag: '"' + etag + '"',
      checksums: { sha256: Uint8Array.from(sha256).buffer },
    },
    publication: {
      objectKey: key,
      objectVersion: version,
      sizeBytes: bytes.length,
      sha256: sha256.toString("hex"),
    },
  };
}

const objects = {
  video: storedObject(
    "replay.mp4",
    "7a94a781237e45389403dd5cc8e065bb",
    Buffer.concat([Buffer.alloc(slice, 97), Buffer.from("bcdef")]),
  ),
  thumbnail: storedObject(
    "thumbnail.jpg",
    "1bc54ccba70543e6be5997c95453a431",
    Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
  ),
  captions: storedObject(
    "captions.vtt",
    "a8c6df735a954ce885c89122d02f66ad",
    Buffer.from("WEBVTT\n\n00:00.000 --> 00:01.000\nSynthetic caption.\n"),
  ),
};

function barrier() {
  let open!: () => void;
  const ready = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { ready, open };
}

async function fixture(resource: Resource, publicationVersion?: string) {
  const db = createCallFixture();
  db.tables.chapters.push({
    _id: chapterId,
    schemaVersion: 1,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    status: "READY",
    version: chapterVersion,
    createdAt: ISSUED_AT - 5000,
    updatedAt: ISSUED_AT - 1000,
  });
  db.tables.callSessions.push({
    _id: callId,
    environment: "test",
    chapterId,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    callerAdultId: OWNER_ID,
    recipientAdultId: GUARDIAN_ID,
    status: "ENDED",
    open: false,
  });
  const object = objects[resource];
  db.tables.chapterReplayPublications.push({
    _id: publicationId,
    schemaVersion: 2,
    environment: "test",
    chapterId,
    chapterVersion,
    callId,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    durationMs: 1000,
    captionCueCount: 1,
    createdAt: ISSUED_AT,
    video: objects.video.publication,
    thumbnail: objects.thumbnail.publication,
    captions: objects.captions.publication,
    [resource]: {
      ...object.publication,
      objectVersion: publicationVersion ?? object.metadata.version,
    },
  });
  db.tables.chapterPlaybackGrants = [];
  db.tables.dataRemovalRequests = [];
  db.tables.recordingHandoffs = [];
  for (const consent of db.tables.consentGrants) {
    consent.scopes = ["child_session", "private_replay"];
  }
  Object.assign(db.db, {
    normalizeId: (table: string, id: string) =>
      db.tables[table]?.some((row) => row._id === id) ? id : null,
  });
  const { deviceId } = await db.runMutation(() =>
    devices.register._handler(db.caller, { environment: "test", platform: "ios" }),
  );
  const grant = await db.runMutation(() =>
    vault.issuePlaybackGrant._handler(db.caller, { chapterId }),
  );
  if (grant) {
    expect(db.tables.chapterPlaybackGrants).toEqual([
      expect.objectContaining({
        _id: grant.grantId,
        chapterId,
        chapterVersion,
        publicationId,
        deviceId,
        expiresAt: grant.expiresAt,
      }),
    ]);
  }

  const events: string[] = [];
  const cancel = vi.fn();
  let completeUsage!: (command: ReplayUsageCommand) => void;
  const finalUsage = new Promise<ReplayUsageCommand>((resolve) => (completeUsage = resolve));
  const authorize = vi.fn((_ref: unknown, args: ChapterPlaybackRequest) => {
    expect(args).toEqual({ chapterId, resource, grantId: expect.any(String) });
    events.push("authorize");
    return db.runMutation(() => vault.authorizePlayback._handler(db.caller, args));
  });
  const fetchVault = vi.fn(async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer server.jwt");
    if (url === vaultPrefix + "authorize-playback") {
      return vault.handlePlaybackAuthorization(
        { auth: db.caller.auth, runMutation: authorize },
        new Request(url, init),
      );
    }
    expect(url).toBe(vaultPrefix + "replay-usage");
    const command = replayUsageCommandSchema.parse(JSON.parse(String(init.body)));
    if (command.kind === "open") expect(command.grantId).toBe(grant?.grantId);
    if (command.kind === "checkpoint" && command.final) completeUsage(command);
    return Response.json(true);
  });
  vi.stubGlobal("fetch", fetchVault);

  const head = vi.fn<PrivateR2ReplayBucket["head"]>(async (key) => {
    events.push("head");
    expect(key).toBe(object.metadata.key);
    return object.metadata;
  });
  const get = vi.fn<PrivateR2ReplayBucket["get"]>(async (key, { onlyIf, range }) => {
    events.push("get");
    expect(key).toBe(object.metadata.key);
    expect(onlyIf).toEqual({ etagMatches: object.etag });
    const { offset, length } = range;
    return {
      ...object.metadata,
      range,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(object.bytes.subarray(offset, offset + length));
          controller.close();
        },
        cancel,
      }),
    };
  });
  const handler = createR2ReplayRoute(resource, { head, get });
  return {
    authorize,
    cancel,
    events,
    fetchVault,
    finalUsage,
    get,
    grant,
    head,
    object,
    revoke: () => db.runMutation(() => db.db.delete(grant!.grantId)),
    run({ id = grant?.grantId ?? "missing-grant", range }: { id?: string; range?: string } = {}) {
      return handler(
        new Request(`https://app.example/api/replay/${chapterId}/${resource}`, {
          headers: {
            authorization: "Bearer adult.jwt",
            "x-storytime-playback-id": id,
            ...(range ? { range } : {}),
          },
        }),
        { params: Promise.resolve({ chapterId }) },
      );
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  for (const [key, value] of Object.entries({
    NODE_ENV: "test",
    APP_ENV: "test",
    VPC_PROVIDER: "mock",
    STORYTIME_CONSENT_NOTICE_VERSION: "notice-call",
    STORYTIME_CONSENT_TERMS_VERSION: "terms-call",
    STORYTIME_CONSENT_PRIVACY_VERSION: "privacy-call",
    STORYTIME_REPLAY_ROOT: undefined,
    CLERK_SECRET_KEY: "synthetic",
    CLERK_JWT_ISSUER_DOMAIN: "https://synthetic.example",
    CONVEX_SITE_URL: "https://test.convex.site",
    REPLAY_GATEWAY_KEY: gatewayKey,
  })) {
    vi.stubEnv(key, value);
  }
  resetReverificationRateLimitForTests();
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each([
  ["video", "video/mp4", 206, slice, 2, `bytes=${slice}-${slice + 1}`],
  ["thumbnail", "image/jpeg", 200, 0, objects.thumbnail.bytes.length, "bytes=1-1"],
  ["captions", "text/vtt; charset=utf-8", 200, 0, objects.captions.bytes.length, undefined],
] as const)(
  "serves exact %s bytes from the saved publication with a conditional R2 GET",
  async (resource, contentType, status, offset, length, range) => {
    const test = await fixture(resource);
    const { metadata, bytes, etag, publication } = test.object;
    const response = await test.run({ range });
    expect(response.status).toBe(status);
    expect(response.headers.get("content-type")).toBe(contentType);
    expect(response.headers.get("cache-control")).toBe("private, no-store, no-transform");
    expect(response.headers.get("content-length")).toBe(String(length));
    expect(response.headers.get("content-range")).toBe(
      status === 206 ? `bytes ${offset}-${offset + length - 1}/${bytes.length}` : null,
    );
    expect(response.headers.get("etag")).toBeNull();
    expect(response.headers.get("location")).toBeNull();
    expect(Buffer.from(await response.arrayBuffer())).toEqual(
      bytes.subarray(offset, offset + length),
    );
    expect(test.events).toEqual(["authorize", "head", "head", "get"]);
    expect(test.head.mock.calls).toEqual([[metadata.key], [metadata.key]]);
    expect(test.get.mock.calls).toEqual([
      [metadata.key, { onlyIf: { etagMatches: etag }, range: { offset, length } }],
    ]);
    await expect(test.authorize.mock.results[0].value).resolves.toEqual({
      key: metadata.key,
      version: metadata.version,
      byteLength: bytes.length,
      sha256: publication.sha256,
    });
    await expect(test.finalUsage).resolves.toMatchObject({ resource, bytes: length });
  },
);

it("denies a request with an unknown grant without touching the bucket", async () => {
  const test = await fixture("video");
  expect(test.grant).not.toBeNull();
  const response = await test.run({ id: "other-grant" });
  expect(response.status).toBe(403);
  expect(response.body).toBeNull();
  expect(test.events).toEqual(["authorize"]);
  expect(test.fetchVault).toHaveBeenCalledTimes(1);
});

it("refuses grant issuance when the saved publication generation is unsupported", async () => {
  const test = await fixture("video", "unsupported:version");
  expect(test.grant).toBeNull();
  expect((await test.run()).status).toBe(403);
  expect(test.events).toEqual(["authorize"]);
});

it("does not serve a publication without a native SHA-256 in bucket metadata", async () => {
  const test = await fixture("video");
  const readMetadata = test.head.getMockImplementation()!;
  test.head.mockImplementationOnce(async (key) => {
    const metadata = await readMetadata(key);
    return metadata && { ...metadata, checksums: {} };
  });
  const response = await test.run();
  expect(response.status).toBe(503);
  expect(response.body).toBeNull();
  expect(test.events).toEqual(["authorize", "head"]);
});

it("fails before success headers when R2 returns metadata without a conditional body", async () => {
  const test = await fixture("video");
  test.get.mockResolvedValueOnce({ ...test.object.metadata, httpEtag: '"different-etag"' });
  const response = await test.run();
  expect(response.status).toBe(503);
  expect(response.body).toBeNull();
  expect(response.headers.get("content-range")).toBeNull();
  expect(test.get).toHaveBeenCalledTimes(1);
  expect(test.fetchVault).toHaveBeenCalledTimes(1);
});

it("stops before reading another R2 slice after the saved grant is revoked", async () => {
  const test = await fixture("video");
  const response = await test.run();
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const first = await reader.read();
  expect(first.done).toBe(false);
  expect(Buffer.from(first.value!).equals(test.object.bytes.subarray(0, slice))).toBe(true);
  await test.revoke();
  await expect(reader.read()).rejects.toThrow("Replay interrupted");
  expect(test.events).toEqual(["authorize", "head", "head", "get", "authorize"]);
  await expect(test.finalUsage).resolves.toMatchObject({ bytes: slice });
  expect((await test.run()).status).toBe(403);
  expect(test.events.at(-1)).toBe("authorize");
  expect(test.head).toHaveBeenCalledTimes(2);
  expect(test.get).toHaveBeenCalledTimes(1);
});

it("discards a same-ETag replacement returned after the conditional range starts", async () => {
  const test = await fixture("video");
  const started = barrier();
  const replaced = barrier();
  const readCurrent = test.get.getMockImplementation()!;
  test.get.mockImplementationOnce(async (key, options) => {
    const original = await readCurrent(key, options);
    started.open();
    await replaced.ready;
    return original && { ...original, version: "689f34c65def4810a6d76db61dc3b18a" };
  });
  const request = test.run({ range: "bytes=0-1" });
  await Promise.race([started.ready, request]);
  replaced.open();
  const response = await request;
  expect(response.status).toBe(503);
  expect(response.body).toBeNull();
  expect(test.events).toEqual(["authorize", "head", "head", "get"]);
  expect(test.cancel).toHaveBeenCalledOnce();
  expect(test.fetchVault).toHaveBeenCalledTimes(1);
});

it("refuses the injected bucket under the existing production gateway guard", async () => {
  const test = await fixture("video");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("APP_ENV", "production");
  const response = await test.run();
  expect(response.status).toBe(503);
  expect(response.body).toBeNull();
  expect(test.events).toEqual([]);
  expect(test.fetchVault).not.toHaveBeenCalled();
});
