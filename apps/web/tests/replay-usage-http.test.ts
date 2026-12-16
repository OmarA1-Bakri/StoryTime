import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChapterPlaybackGrant } from "../../../packages/validators/src/chapterVault";
import type { ReplayUsageCommand } from "../../../packages/validators/src/deliveryUsage";
import { createCallFixture } from "./fixtures/callDb";
import { FAMILY_ID, GUARDIAN_ID, ISSUED_AT, OWNER_ID, PROFILE_ID } from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    httpAction: convex.httpActionGeneric,
    internalMutation: convex.internalMutationGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});
vi.mock("./_generated/api", async () => {
  const { anyApi } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internal: anyApi };
});

type Fixture = ReturnType<typeof createCallFixture>;
type Actor = Fixture["caller"];
type Handler<Args, Result> = {
  _handler: (ctx: Actor, args: Args) => Promise<Result>;
  isInternal?: boolean;
};

const { default: http } = await vi.importActual<{ default: HttpRouter }>("../../../convex/http");
const devices = await vi.importActual<{
  register: Handler<{ environment: "test"; platform: "web" }, { deviceId: string }>;
}>("../../../convex/devices");
const vault = await vi.importActual<{
  issuePlaybackGrant: Handler<{ chapterId: string }, ChapterPlaybackGrant | null>;
  expirePlaybackGrant: Handler<{ grantId: string }, void>;
}>("../../../convex/chapterVault");

const path = "/internal/chapter-vault/replay-usage";
const gatewayKey = "synthetic-replay-gateway-key-usage-only";
const responseId = "da430060-7408-4ecb-aa6c-4832e89e7321";
const otherResponse = "da430060-7408-4ecb-aa6c-4832e89e7322";
const chapterId = "chapter-replay-usage";
const publicationId = "publication-usage";
const callId = "call-replay-usage";
const chapter = {
  _id: chapterId,
  familyId: FAMILY_ID,
  profileId: PROFILE_ID,
  status: "READY",
  version: 6,
  updatedAt: ISSUED_AT - 1_000,
};
const scope = { responseId, chapterId, resource: "video" } as const;
let fixture: Fixture;
let grant: ChapterPlaybackGrant;
let siblingSession: Actor;

function run<Args, Result>(handler: Handler<Args, Result>, actor: Actor, args: Args) {
  return fixture.runMutation(() => handler._handler(actor, args));
}

function transfers() {
  return fixture.tables.replayUsageTransfers;
}

function usage() {
  return fixture.tables.chapters.find((row) => row._id === chapterId)?.deliveryUsage;
}

function open(overrides: object = {}) {
  return { kind: "open", ...scope, grantId: grant.grantId, ...overrides };
}

function checkpoint(bytes: number, final = false, overrides: object = {}) {
  return { kind: "checkpoint", ...scope, bytes, final, ...overrides };
}

async function replay() {
  return vi.importActual<{
    apply: Handler<{ command: ReplayUsageCommand }, boolean>;
    expire: Handler<{ transferId: string }, void>;
  }>("../../../convex/replayUsage");
}

function postRaw(body: string, actor: Actor = fixture.caller, key = gatewayKey) {
  const match = http.lookup(path, "POST");
  if (!match) throw new Error(`Missing registered POST ${path}`);
  const handler = match[0] as unknown as {
    _handler: (
      ctx: {
        auth: Actor["auth"];
        runMutation: (
          ref: FunctionReference<"mutation">,
          args: { command: ReplayUsageCommand },
        ) => Promise<boolean>;
      },
      request: Request,
    ) => Promise<Response>;
  };
  return handler._handler(
    {
      auth: actor.auth,
      runMutation: async (ref, args) => {
        expect(getFunctionName(ref)).toBe("replayUsage:apply");
        const { apply } = await replay();
        expect(apply.isInternal).toBe(true);
        return run(apply, actor, args);
      },
    },
    new Request(`https://synthetic.example${path}`, {
      method: "POST",
      headers: {
        authorization: "Bearer synthetic-fixture-token",
        "content-type": "application/json",
        "x-storytime-replay-gateway-key": key,
      },
      body,
    }),
  );
}

function post(command: object, actor?: Actor) {
  return postRaw(JSON.stringify(command), actor);
}

async function acknowledged(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toBe(true);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("VPC_PROVIDER", "mock");
  vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", "notice-call");
  vi.stubEnv("STORYTIME_CONSENT_TERMS_VERSION", "terms-call");
  vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", "privacy-call");
  vi.stubEnv("REPLAY_GATEWAY_KEY", gatewayKey);
  fixture = createCallFixture();
  fixture.tables.chapters.push({ ...chapter });
  fixture.tables.callSessions.push({
    _id: callId,
    chapterId,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    environment: "test",
    callerAdultId: OWNER_ID,
    recipientAdultId: GUARDIAN_ID,
    status: "ENDED",
    open: false,
  });
  fixture.tables.chapterPlaybackGrants = [];
  fixture.tables.replayUsageTransfers = [];
  fixture.tables.dataRemovalRequests = [];
  fixture.tables.recordingHandoffs = [];
  const object = (name: string, sizeBytes: number) => ({
    objectKey: `replays/test/synthetic/${name}`,
    objectVersion: "fixture-version",
    sha256: "a".repeat(64),
    sizeBytes,
  });
  fixture.tables.chapterReplayPublications = [
    {
      _id: publicationId,
      schemaVersion: 2,
      chapterId,
      callId,
      familyId: FAMILY_ID,
      profileId: PROFILE_ID,
      recordingId: "recording-usage",
      chapterVersion: chapter.version,
      environment: "test",
      video: object("replay.mp4", 120),
      captions: object("captions.vtt", 20),
      thumbnail: object("thumbnail.jpg", 30),
      durationMs: 45_000,
      captionCueCount: 3,
    },
  ];
  for (const consent of fixture.tables.consentGrants) {
    consent.scopes = ["child_session", "private_replay"];
    consent.expiresAt = ISSUED_AT + 900_000;
  }
  Object.assign(fixture.db, {
    normalizeId: (table: string, id: string) =>
      fixture.tables[table]?.some((row) => row._id === id) ? id : null,
  });
  siblingSession = fixture.bind(OWNER_ID, "sess_Sibling");
  for (const actor of [fixture.caller, fixture.recipient, siblingSession]) {
    await run(devices.register, actor, { environment: "test", platform: "web" });
  }
  const issued = await run(vault.issuePlaybackGrant, fixture.caller, { chapterId });
  if (!issued) throw new Error("Missing synthetic playback grant");
  grant = issued;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("requires a bounded gateway-authenticated POST with verified adult identity", async () => {
  expect(http.lookup(path, "GET")).toBeNull();
  expect(http.lookup(`${path}/extra`, "POST")).toBeNull();
  expect(
    (await postRaw(JSON.stringify(open()), fixture.caller, "x".repeat(gatewayKey.length))).status,
  ).toBe(403);
  expect((await post(open(), fixture.asAdult(null))).status).toBe(403);
  for (const body of [
    "{",
    " ".repeat(1_025),
    JSON.stringify(open({ responseId: "not-a-uuid" })),
    JSON.stringify(checkpoint(1, false, { grantId: grant.grantId })),
    JSON.stringify(checkpoint(-1)),
    JSON.stringify(checkpoint(Number.MAX_SAFE_INTEGER + 1)),
  ]) {
    expect((await postRaw(body)).status).toBe(400);
  }
  expect(transfers()).toEqual([]);
});

it("settles only increasing enqueues across retries, races, and distinct responses", async () => {
  for (const attempt of await Promise.all([post(open()), post(open())]))
    await acknowledged(attempt);
  expect(transfers()).toHaveLength(1);
  expect(transfers()[0]).toMatchObject({ grantDigest: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(JSON.stringify(transfers()[0])).not.toContain(grant.grantId);
  expect(usage()).toBeUndefined();
  for (const attempt of await Promise.all([
    post(checkpoint(45)),
    post(checkpoint(70)),
    post(checkpoint(70)),
  ]))
    await acknowledged(attempt);
  await acknowledged(await post(checkpoint(65, true)));
  expect(transfers()[0]).toMatchObject({ bytes: 70, final: false, maxBytes: 120 });
  await acknowledged(await post(checkpoint(85, true)));
  await acknowledged(await post(checkpoint(85, true)));
  await acknowledged(await post(checkpoint(40)));
  expect((await post(checkpoint(86))).status).toBe(403);
  await acknowledged(await post(open({ responseId: otherResponse })));
  await acknowledged(await post(checkpoint(85, true, { responseId: otherResponse })));
  expect(usage()).toMatchObject({ videoBytes: 170, captionsBytes: 0, thumbnailBytes: 0 });
  expect(fixture.tables.chapters.find((row) => row._id === chapterId)).toMatchObject(chapter);
  expect(fixture.tables.chapterPlaybackGrants).toHaveLength(1);
  expect(transfers()).toHaveLength(2);
});

it("binds every response to its chapter, resource, device, adult, environment and publication", async () => {
  expect((await post(checkpoint(10))).status).toBe(403);
  expect((await post(open(), fixture.recipient)).status).toBe(403);
  await acknowledged(await post(open()));
  expect((await post(open({ resource: "captions" }))).status).toBe(403);
  expect((await post(checkpoint(10, true, { chapterId: "different-chapter" }))).status).toBe(403);
  expect((await post(checkpoint(10, true, { resource: "thumbnail" }))).status).toBe(403);
  expect((await post(checkpoint(10), siblingSession)).status).toBe(403);
  expect((await post(checkpoint(10), fixture.recipient)).status).toBe(403);
  expect((await post(checkpoint(121))).status).toBe(403);
  vi.stubEnv("APP_ENV", "development");
  expect((await post(checkpoint(10))).status).toBe(403);
  vi.stubEnv("APP_ENV", "test");
  await fixture.db.patch(publicationId, { chapterVersion: chapter.version - 1 });
  expect((await post(checkpoint(10))).status).toBe(403);
  expect(usage()).toBeUndefined();
  expect(transfers()[0]).toMatchObject({ bytes: 0, final: false });
});

it("settles captions and thumbnails independently and leaves zero-byte finals unobserved", async () => {
  await acknowledged(await post(open()));
  await acknowledged(await post(checkpoint(0, true)));
  expect(usage()).toBeUndefined();
  expect(transfers()[0]).toMatchObject({ bytes: 0, final: true });
  expect((await post(checkpoint(1))).status).toBe(403);
  for (const [resource, bytes, value] of [
    ["captions", 20, otherResponse],
    ["thumbnail", 30, "da430060-7408-4ecb-aa6c-4832e89e7323"],
  ] as const) {
    const binding = { responseId: value, resource };
    await acknowledged(await post(open(binding)));
    expect((await post(checkpoint(bytes + 1, true, binding))).status).toBe(403);
    await acknowledged(await post(checkpoint(bytes, true, binding)));
  }
  expect(usage()).toMatchObject({ videoBytes: 0, captionsBytes: 20, thumbnailBytes: 30 });
});

it("allows late accounting for already-enqueued bytes and expires the deduplication row once", async () => {
  await acknowledged(await post(open()));
  const [transfer] = transfers();
  const { expire } = await replay();
  expect(expire.isInternal).toBe(true);
  expect(fixture.tables.scheduledCallJobs).toContainEqual(
    expect.objectContaining({
      timestamp: grant.expiresAt + 60_000,
      functionName: "replayUsage:expire",
      args: { transferId: transfer._id },
    }),
  );
  await run(expire, fixture.asAdult(null), { transferId: transfer._id });
  expect(transfers()).toHaveLength(1);
  vi.setSystemTime(grant.expiresAt);
  await run(vault.expirePlaybackGrant, fixture.asAdult(null), { grantId: grant.grantId });
  expect((await post(open())).status).toBe(403);
  await fixture.db.patch(fixture.tables.consentGrants[0]._id, { scopes: ["child_session"] });
  await acknowledged(await post(checkpoint(40, true)));
  expect(fixture.tables.chapterPlaybackGrants).toEqual([]);
  vi.setSystemTime(grant.expiresAt + 60_000);
  expect((await post(checkpoint(40, true))).status).toBe(403);
  for (let attempt = 0; attempt < 2; attempt++) {
    await run(expire, fixture.asAdult(null), { transferId: transfer._id });
  }
  expect((await post(open())).status).toBe(403);
  expect(transfers()).toEqual([]);
  expect(usage()).toMatchObject({ videoBytes: 40 });
});

it("does not let an overlapping renewed grant reopen a used response ID", async () => {
  await acknowledged(await post(open()));
  await acknowledged(await post(checkpoint(40, true)));
  vi.setSystemTime(grant.expiresAt - 20_000);
  const renewed = await run(vault.issuePlaybackGrant, fixture.caller, { chapterId });
  if (!renewed) throw new Error("Missing overlapping grant");
  expect(renewed.grantId).not.toBe(grant.grantId);
  expect((await post(open({ grantId: renewed.grantId }))).status).toBe(403);
  await acknowledged(await post(open({ responseId: responseId.toUpperCase() })));
  expect((await post(checkpoint(41))).status).toBe(403);
  expect(transfers()).toHaveLength(1);
  expect(usage()).toMatchObject({ videoBytes: 40 });
  await acknowledged(await post(open({ responseId: otherResponse, grantId: renewed.grantId })));
});

it("refuses writes during adult account quarantine and cleans up the expired transfer", async () => {
  await acknowledged(await post(open()));
  const [transfer] = transfers();
  fixture.tables.dataRemovalRequests.push({
    _id: "account-removal",
    requestedByUserId: OWNER_ID,
    scope: "account",
    status: "requested",
  });
  expect((await post(checkpoint(40, true))).status).toBe(403);
  expect((await post(open({ responseId: otherResponse }))).status).toBe(403);
  expect(usage()).toBeUndefined();
  vi.setSystemTime(grant.expiresAt + 60_000);
  const { expire } = await replay();
  await run(expire, fixture.asAdult(null), { transferId: transfer._id });
  expect(transfers()).toEqual([]);
});

it("fences late settlements before and after purge and leaves chapter usage absent", async () => {
  await acknowledged(await post(open()));
  fixture.tables.chapterDeletionRequests = [{ _id: "pending", chapterId }];
  expect((await post(checkpoint(0, true))).status).toBe(403);
  expect((await post(checkpoint(40, true))).status).toBe(403);
  expect((await post(open({ responseId: otherResponse }))).status).toBe(403);
  expect(transfers()[0]).toMatchObject({ bytes: 0, final: false });
  await fixture.db.delete(transfers()[0]._id);
  await fixture.db.patch(chapterId, { status: "DELETED" });
  expect((await post(checkpoint(40, true))).status).toBe(403);
  expect((await post(open())).status).toBe(403);
  expect(transfers()).toEqual([]);
  expect(usage()).toBeUndefined();
});

it("rolls back a failed cursor write with its chapter delta and redacts the error", async () => {
  await acknowledged(await post(open()));
  const transferId = transfers()[0]._id;
  const patch = fixture.db.patch;
  const failed = vi.spyOn(fixture.db, "patch").mockImplementation(async (id, fields) => {
    if (id === transferId) throw new Error(`synthetic internal failure ${gatewayKey}`);
    return patch(id, fields);
  });
  const response = await post(checkpoint(50, true));
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ code: "replay_unavailable" });
  expect(transfers()[0]).toMatchObject({ bytes: 0, final: false });
  expect(usage()).toBeUndefined();
  failed.mockRestore();
  await acknowledged(await post(checkpoint(50, true)));
  expect(usage()).toMatchObject({ videoBytes: 50 });
});
