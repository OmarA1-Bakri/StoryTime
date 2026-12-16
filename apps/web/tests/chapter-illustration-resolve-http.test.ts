import { createHash } from "node:crypto";
import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chapterIllustrationKey } from "../../../packages/validators/src/chapterIllustration";
import { GRANT_ID } from "./fixtures/callDb";
import { FAMILY_ID, ISSUED_AT, PROFILE_ID, type TestContext } from "./fixtures/invitationDb";
import { setupRecordingTest } from "./fixtures/recordingDb";

vi.mock("./_generated/server", async () => {
  const server = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    httpAction: server.httpActionGeneric,
    action: server.actionGeneric,
    internalAction: server.internalActionGeneric,
    internalMutation: server.internalMutationGeneric,
    internalQuery: server.internalQueryGeneric,
    mutation: server.mutationGeneric,
    query: server.queryGeneric,
  };
});

vi.mock("./_generated/api", async () => {
  const { anyApi } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internal: anyApi };
});

const setup = vi.hoisted(() => ({ authority: vi.fn(), locked: vi.fn() }));
vi.mock("../../../convex/lib/chapterSetup", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readSetupAuthority: setup.authority,
  readLockedSetup: setup.locked,
}));

const path = "/internal/chapter-turn/resolve-illustration";
const gatewayKey = "synthetic-scene-resolution-gateway-key";
const command = { callId: "call", participantSid: "PA_remote_fixture", sceneVersion: 1 };
const json = JSON.stringify(command);
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const image = {
  key: chapterIllustrationKey(hash(JSON.stringify(["test", "chapter", "published-turn"]))),
  sha256: hash("synthetic WebP fixture"),
  version: "synthetic-version",
  byteLength: 42,
  width: 16,
  height: 12,
  contentType: "image/webp",
};
const { default: http } = await vi.importActual<{ default: HttpRouter }>("../../../convex/http");
const { resolveIllustration, read } = await vi.importActual<{
  resolveIllustration: {
    isInternal: boolean;
    isQuery: boolean;
    _handler: (ctx: TestContext, args: typeof command) => Promise<unknown>;
  };
  read: { isPublic: boolean };
}>("../../../convex/chapterTurns");

function context(actor?: TestContext) {
  return {
    auth: { getUserIdentity: vi.fn(async () => actor?.auth.getUserIdentity() ?? null) },
    runQuery: vi.fn(async (ref: FunctionReference<"query">, args: typeof command) => {
      expect(getFunctionName(ref)).toBe("chapterTurns:resolveIllustration");
      if (!actor) throw new Error("Unexpected query without an actor");
      return resolveIllustration._handler(actor, args);
    }),
  };
}

async function post(
  ctx: ReturnType<typeof context>,
  body: BodyInit | null = json,
  overrides: Record<string, string | null> = {},
) {
  const route = http.lookup(path, "POST");
  if (!route) throw new Error("Illustration resolution route is missing");
  const { _handler } = route[0] as unknown as {
    _handler: (ctx: ReturnType<typeof context>, request: Request) => Promise<Response>;
  };
  const headers = new Headers({
    authorization: "Bearer synthetic-convex-token",
    "content-type": "application/json",
    "x-storytime-replay-gateway-key": gatewayKey,
  });
  for (const [name, value] of Object.entries(overrides)) {
    if (value === null) headers.delete(name);
    else headers.set(name, value);
  }
  return _handler(
    ctx,
    new Request(`https://synthetic.example${path}`, { method: "POST", headers, body }),
  );
}

async function expectResponse(response: Response, status: number, body: unknown) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(await response.json()).toEqual(body);
}

const denied = { ok: false, error: "illustration_denied" };
const invalid = { ok: false, error: "illustration_request_invalid" };
const unavailable = { ok: false, error: "illustration_unavailable" };

beforeEach(() => {
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("CHAPTER_TURN_PROCESSING", "synthetic");
  vi.stubEnv("REPLAY_GATEWAY_KEY", gatewayKey);
});

afterEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function publishedScene(participantSid = command.participantSid) {
  const { db, callerDeviceId } = await setupRecordingTest();
  const { callId } = command;
  const call = {
    _id: callId,
    chapterId: "chapter",
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    version: 8,
    authorityRevision: 4,
    consentGrantId: GRANT_ID,
    consentGrantVersion: 2,
  };
  const chapter = { _id: call.chapterId, version: 6, status: "STORY_ACTIVE" };
  const recording = { _id: "recording", startedAt: ISSUED_AT - 1000 };
  const scene = {
    _id: "scene",
    schemaVersion: 1,
    sampleVersion: 1,
    chapterId: chapter._id,
    turnId: "published-turn",
    illustrationJobId: "job",
    source: "reviewed_sample",
    version: 1,
    publishedAt: ISSUED_AT,
    art: "stars",
    caption: "A synthetic scene",
    fallback: false,
  };
  const baton = {
    _id: "baton",
    schemaVersion: 1,
    setupId: "setup",
    callId,
    callVersion: call.version,
    chapterId: chapter._id,
    chapterVersion: chapter.version,
    authorityRevision: call.authorityRevision,
    holderParticipantId: "confirmed-remote",
    holderRole: "remote",
    status: "OPEN",
    currentTurnId: "open-turn",
    sceneId: scene._id,
    version: 4,
  };
  const turn = {
    schemaVersion: 1,
    callId,
    chapterId: chapter._id,
    batonId: baton._id,
    recordingId: recording._id,
  };
  const job = {
    _id: scene.illustrationJobId,
    schemaVersion: 1,
    environment: "test",
    processingMode: "synthetic",
    status: "published",
    callId,
    chapterId: chapter._id,
    turnId: scene.turnId,
    terminalAt: scene.publishedAt,
    batonVersion: 3,
    attempt: 1,
    illustration: image,
    "illustration.key": image.key,
    settlements: [
      {
        attempt: 1,
        outcome: "finished",
        sceneDigest: hash(
          JSON.stringify([scene.art, scene.caption, false, [image.sha256, image.version]]),
        ),
      },
    ],
  };
  Object.assign(db.tables, {
    chapterBatons: [baton],
    chapterTurnScenes: [scene],
    chapterTurns: [
      {
        ...turn,
        _id: scene.turnId,
        openedBatonVersion: 1,
        state: { kind: "published", sceneId: scene._id, publishedAt: scene.publishedAt },
      },
      {
        ...turn,
        _id: baton.currentTurnId,
        role: baton.holderRole,
        speakerId: baton.holderParticipantId,
        state: { kind: "open" },
      },
    ],
    chapterTurnJobs: [job],
  });
  await db.db.patch(GRANT_ID, {
    scopes: ["child_session", "chapter_capture", "submitted_turn_processing"],
  });
  Object.assign(db.caller.db, {
    normalizeId: (table: string, id: string) =>
      table === "callSessions" && id === callId ? id : null,
  });
  setup.locked.mockReturnValue({ _id: baton.setupId });
  // The scene suite exercises the full handoff and room checks. Here the registered query
  // reads real consent and publication state after the fixture supplies live setup authority.
  setup.authority.mockImplementation((_ctx, environment, device, requestedCall, sid) =>
    environment === "test" &&
    device._id === callerDeviceId &&
    requestedCall === callId &&
    sid === participantSid
      ? {
          environment,
          call,
          chapter,
          recording,
          room: { binding: { remoteParticipantId: baton.holderParticipantId } },
        }
      : null,
  );
  return { db, ctx: context(db.caller) };
}

it("resolves the current participant through the registered internal query on every request", async () => {
  expect(http.lookup(path, "GET")).toBeNull();
  expect(http.lookup(`${path}/extra`, "POST")).toBeNull();
  expect(resolveIllustration.isInternal).toBe(true);
  expect(resolveIllustration.isQuery).toBe(true);
  expect(read.isPublic).toBe(true);
  const { db, ctx } = await publishedScene();
  const before = db.snapshot();
  await expectResponse(await post(ctx, json.padEnd(1024)), 200, { image });
  await expectResponse(await post(ctx), 200, { image });
  expect(ctx.runQuery.mock.calls.map(([, args]) => args)).toEqual([command, command]);
  expect(db.snapshot()).toEqual(before);
});

it("accepts the full supported 256-character participant SID", async () => {
  const participantSid = `PA_${"x".repeat(253)}`;
  const { ctx } = await publishedScene(participantSid);
  await expectResponse(await post(ctx, JSON.stringify({ ...command, participantSid })), 200, {
    image,
  });
});

it("denies stale versions, mismatched participants and invalid call IDs without a descriptor", async () => {
  const { ctx } = await publishedScene();
  for (const args of [
    { ...command, sceneVersion: 2 },
    { ...command, participantSid: "PA_different" },
    { ...command, callId: "not-a-call-id" },
  ]) {
    await expectResponse(await post(ctx, JSON.stringify(args)), 403, denied);
  }
  expect(ctx.runQuery).toHaveBeenCalledTimes(3);
});

it("denies a repeat request after submitted-turn consent is lost", async () => {
  const { db, ctx } = await publishedScene();
  await expectResponse(await post(ctx), 200, { image });
  await db.db.patch(GRANT_ID, { scopes: ["child_session", "chapter_capture"] });
  await expectResponse(await post(ctx), 403, denied);
  expect(ctx.runQuery).toHaveBeenCalledTimes(2);
});

it.each([
  ["missing", null],
  ["malformed", "short"],
  ["wrong", "x".repeat(gatewayKey.length)],
])("denies a %s service key before checking identity", async (_label, key) => {
  const ctx = context();
  await expectResponse(
    await post(ctx, "{", { "x-storytime-replay-gateway-key": key }),
    403,
    denied,
  );
  expect(ctx.auth.getUserIdentity).not.toHaveBeenCalled();
  expect(ctx.runQuery).not.toHaveBeenCalled();
});

it("denies a gateway request without a bearer or a verified Convex identity before querying", async () => {
  const ctx = context();
  await expectResponse(await post(ctx, "{", { authorization: null }), 403, denied);
  expect(ctx.auth.getUserIdentity).not.toHaveBeenCalled();
  await expectResponse(await post(ctx, "{"), 403, denied);
  expect(ctx.auth.getUserIdentity).toHaveBeenCalledTimes(1);
  expect(ctx.runQuery).not.toHaveBeenCalled();
});

it.each<[string, BodyInit | null]>([
  ["missing body", null],
  ["invalid JSON", "{"],
  ["invalid UTF-8", new Uint8Array([0xff])],
  ["oversized body without a declared length", json.padEnd(1025)],
  ["invalid participant prefix", JSON.stringify({ ...command, participantSid: "not-a-sid" })],
  [
    "oversized participant SID",
    JSON.stringify({ ...command, participantSid: `PA_${"x".repeat(254)}` }),
  ],
  [
    "missing scene version",
    JSON.stringify({ callId: command.callId, participantSid: command.participantSid }),
  ],
  ["unsafe version", JSON.stringify({ ...command, sceneVersion: Number.MAX_SAFE_INTEGER + 1 })],
  ["extra field", JSON.stringify({ ...command, role: "remote" })],
])("rejects %s before querying", async (_label, body) => {
  const { ctx } = await publishedScene();
  await expectResponse(await post(ctx, body), 400, invalid);
  expect(ctx.runQuery).not.toHaveBeenCalled();
});

it("rejects a declared length above the route limit", async () => {
  const { ctx } = await publishedScene();
  await expectResponse(await post(ctx, json, { "content-length": "1025" }), 400, invalid);
  expect(ctx.runQuery).not.toHaveBeenCalled();
});

it.each([
  ["APP_ENV", "production"],
  ["APP_ENV", "preview"],
  ["NODE_ENV", "production"],
  ["CHAPTER_TURN_PROCESSING", undefined],
])("disables resolution with %s set to %s", async (name, value) => {
  vi.stubEnv(name, value);
  const ctx = context();
  await expectResponse(await post(ctx), 404, { ok: false, error: "not_found" });
  expect(ctx.auth.getUserIdentity).not.toHaveBeenCalled();
  expect(ctx.runQuery).not.toHaveBeenCalled();
});

it("returns a fixed unavailable error when the gateway is unconfigured", async () => {
  vi.stubEnv("REPLAY_GATEWAY_KEY", undefined);
  const ctx = context();
  await expectResponse(await post(ctx), 503, unavailable);
  expect(ctx.auth.getUserIdentity).not.toHaveBeenCalled();
  expect(ctx.runQuery).not.toHaveBeenCalled();
});

it("sanitizes query exceptions and rejects a malformed descriptor", async () => {
  const { ctx } = await publishedScene();
  ctx.runQuery.mockRejectedValueOnce(new Error(image.key));
  ctx.runQuery.mockResolvedValueOnce({ ...image, originUrl: "https://synthetic.example/object" });
  await expectResponse(await post(ctx), 503, unavailable);
  await expectResponse(await post(ctx), 503, unavailable);
});
