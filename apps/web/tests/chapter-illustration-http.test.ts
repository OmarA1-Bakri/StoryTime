import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chapterIllustrationKey } from "../../../packages/validators/src/chapterIllustration";
import { chapterTurnProcessingResponses } from "../../../packages/validators/src/chapterTurnProcessing";
import { GRANT_ID } from "./fixtures/callDb";
import { FAMILY_ID, ISSUED_AT, PROFILE_ID, type TestContext } from "./fixtures/invitationDb";
import { createRecordingFixture, devices, request } from "./fixtures/recordingDb";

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

const setupAuthority = vi.hoisted(() => ({ live: vi.fn(), setup: vi.fn() }));
vi.mock("../../../convex/lib/chapterSetup", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readLiveSetupAuthority: setupAuthority.live,
  readSetupAuthority: setupAuthority.live,
  readLockedSetup: setupAuthority.setup,
}));

type Handler = {
  _handler: (ctx: TestContext, args: unknown) => Promise<unknown>;
  exportArgs: () => string;
};
const turnHandlers = await vi.importActual<Record<string, Handler>>("../../../convex/chapterTurns");
const secret = "synthetic-turn-service-credential";

beforeEach(() => {
  run.mockReset();
  vi.stubEnv("CHAPTER_TURN_WORKER_SECRET", secret);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("CHAPTER_TURN_PROCESSING", "synthetic");
  vi.stubEnv("STORYTIME_SYNTHETIC_PROCESSOR_RETENTION", undefined);
  vi.stubEnv("STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE", undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function activeTurn() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  vi.stubEnv("VPC_PROVIDER", "mock");
  vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", "notice-call");
  vi.stubEnv("STORYTIME_CONSENT_TERMS_VERSION", "terms-call");
  vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", "privacy-call");

  const fixture = createRecordingFixture();
  await fixture.runMutation(() =>
    devices.register._handler(fixture.caller, { environment: "test", platform: "ios" }),
  );
  const call = {
    _id: "call",
    version: 8,
    authorityRevision: 4,
    environment: "test",
    chapterId: "chapter",
    profileId: PROFILE_ID,
    familyId: FAMILY_ID,
    open: true,
    status: "ACTIVE",
    consentGrantId: GRANT_ID,
    consentGrantVersion: 2,
  };
  const chapter = { _id: call.chapterId, version: 6, status: "STORY_ACTIVE" };
  const binding = {
    environment: "test",
    callId: call._id,
    chapterId: chapter._id,
    authorityRevision: 3,
    chapterRoomName: "room-chapter",
    roomSid: "RM_fixture",
    remoteParticipantId: "confirmed-remote",
    childParticipantId: "confirmed-child",
    supervisorParticipantId: "confirmed-supervisor",
  };
  const provision = {
    roomSid: binding.roomSid,
    handoffRevision: binding.authorityRevision,
    authorityRevision: call.authorityRevision,
  };
  const recording = {
    _id: "recording",
    callId: call._id,
    chapterId: chapter._id,
    version: 3,
    startedAt: ISSUED_AT - 1000,
    binding: { ...binding },
  };
  const connections = { remote: "PA_remote_fixture", child: "PA_child_fixture" };
  const setup = {
    _id: "setup",
    callId: call._id,
    recordingId: recording._id,
    choices: [
      { category: "character", optionId: "character-moon-cat" },
      { category: "setting", optionId: "setting-cloud-garden" },
      { category: "problem", optionId: "problem-lost-stars" },
      { category: "tone", optionId: "tone-cozy" },
      { category: "visualFormat", optionId: "visual-format-picture-book" },
    ],
  };
  const baton = {
    _id: "baton",
    schemaVersion: 1,
    setupId: setup._id,
    callId: call._id,
    callVersion: call.version,
    chapterId: chapter._id,
    chapterVersion: chapter.version,
    authorityRevision: call.authorityRevision,
    holderRole: "remote",
    holderParticipantId: binding.remoteParticipantId,
    status: "OPEN",
    openedAt: ISSUED_AT,
    expiresAt: ISSUED_AT + 120_000,
    version: 1,
  };
  const segment = {
    _id: "microphone-segment",
    chapter: { ...binding },
    recordingId: recording._id,
    role: "remote",
    source: "microphone",
    participantSid: connections.remote,
    trackSid: "TR_microphone_fixture",
    publishedAt: ISSUED_AT,
    confirmedAt: ISSUED_AT,
    open: true,
    stopRequested: false,
  };
  Object.assign(fixture.tables, {
    callSessions: [call],
    chapters: [chapter],
    chapterRecordings: [recording],
    chapterSetups: [setup],
    chapterBatons: [baton],
    chapterSegments: [segment],
  });
  await fixture.db.patch(GRANT_ID, {
    scopes: ["child_session", "chapter_capture", "submitted_turn_processing"],
  });
  setupAuthority.setup.mockReturnValue(setup);
  setupAuthority.live.mockImplementation(() => ({
    environment: "test",
    call,
    chapter,
    recording,
    connections,
    role: "remote",
    profile: { ageBand: "6-8" },
    room: { binding, media: { ...binding }, provision },
  }));
  const ctx = fixture.asAdult(null);
  const runAt = vi.fn(async () => "scheduled");
  Object.assign(ctx, { scheduler: { runAt } });
  Object.assign(fixture.caller, { scheduler: { runAt } });
  const invoke = (handler: string, args: unknown) =>
    fixture.runMutation(() =>
      turnHandlers[handler]._handler(handler === "command" ? fixture.caller : ctx, args),
    );

  const readArgs = { callId: call._id, participantSid: connections.remote };
  const command = (kind: string, requestId: string, version = baton.version) =>
    invoke("command", {
      ...readArgs,
      command: kind,
      requestId,
      expectedCallVersion: call.version,
      expectedAuthorityRevision: call.authorityRevision,
      expectedChapterVersion: chapter.version,
      expectedBatonVersion: version,
    });
  expect(await command("start", request(201))).toMatchObject({ phase: "capturing" });
  vi.setSystemTime(ISSUED_AT + 500);
  const submitVersion = baton.version;
  const submit = () => command("submit", request(202), submitVersion);
  return { fixture, invoke, submit };
}

const version = "123e4567-e89b-42d3-a456-426614174001";
const nextVersion = "123e4567-e89b-42d3-a456-426614174002";
const localStoreId = "123e4567-e89b-42d3-a456-426614174003";
const otherStoreId = "123e4567-e89b-42d3-a456-426614174004";
const fence = { jobId: "job", workerId: "worker", leaseToken: version };
const image = {
  key: chapterIllustrationKey("a".repeat(64)),
  sha256: "b".repeat(64),
  byteLength: 240,
  width: 32,
  height: 32,
  contentType: "image/webp",
};
const reserveBody = { ...fence, image };
const confirmBody = { ...fence, image: { ...image, version } };
const run = vi.fn<(name: string, args: unknown) => Promise<unknown>>();

type Action = {
  _handler: (
    ctx: { runMutation: (ref: FunctionReference<"mutation">, args: unknown) => Promise<unknown> },
    request: Request,
  ) => Promise<Response>;
};
const { default: http } = await vi.importActual<{ default: HttpRouter }>("../../../convex/http");

function post(operation: string, body: unknown, credential: string | null = secret) {
  const path = `/internal/chapter-turn/${operation}`;
  const match = http.lookup(path, "POST");
  if (!match) throw new Error(`Missing registered route ${path}`);
  const action = match[0] as unknown as Action;
  return action._handler(
    { runMutation: (ref, args) => run(getFunctionName(ref), args) },
    new Request(`https://synthetic.convex.site${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(credential ? { authorization: `Bearer ${credential}` } : {}),
      },
      body: JSON.stringify(body),
    }),
  );
}

async function expectAcceptance(response: Response, accepted: boolean) {
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ accepted });
}

describe.each([
  { operation: "reserve-illustration", body: reserveBody, mutation: "reserveIllustration" },
  { operation: "confirm-illustration", body: confirmBody, mutation: "confirmIllustration" },
])("$operation", ({ operation, body, mutation }) => {
  it("dispatches only an internal mutation", async () => {
    expect(turnHandlers[mutation]).toHaveProperty("isInternal", true);
    expect(turnHandlers[mutation]).toHaveProperty("isMutation", true);
    expect(turnHandlers[mutation]).not.toHaveProperty("isPublic", true);
    run.mockResolvedValueOnce({ accepted: true });
    await expectAcceptance(await post(operation, body), true);
    expect(run.mock.calls).toEqual([[`chapterTurns:${mutation}`, body]]);
  });

  it("validates and forwards a canonical top-level store ID to the internal mutation", async () => {
    expect(JSON.parse(turnHandlers[mutation].exportArgs()).value.localStoreId).toEqual({
      fieldType: { type: "string" },
      optional: true,
    });
    const marked = { ...body, localStoreId };
    run.mockResolvedValueOnce({ accepted: true });
    await expectAcceptance(await post(operation, marked), true);
    expect(run.mock.calls).toEqual([[`chapterTurns:${mutation}`, marked]]);
  });

  it.each([null, "synthetic-other-service-credential"])(
    "denies a missing or mismatched credential",
    async (credential) => {
      const response = await post(operation, body, credential);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ ok: false, error: "unauthorized" });
      expect(run).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["APP_ENV", "production"],
    ["NODE_ENV", "production"],
    ["CHAPTER_TURN_PROCESSING", "sample"],
  ])("denies %s=%s before dispatch", async (name, value) => {
    vi.stubEnv(name, value);
    const response = await post(operation, body);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ ok: false, error: "not_found" });
    expect(run).not.toHaveBeenCalled();
  });

  it("rejects unknown fields and invalid image metadata before dispatch", async () => {
    for (const invalid of [
      { ...body, chapterId: "substituted-chapter" },
      { ...body, localStoreId: localStoreId.toUpperCase() },
      { ...body, localStoreId: "123e4567-e89b-12d3-a456-426614174003" },
      { ...body, localStoreId: null },
      { ...body, image: { ...body.image, localStoreId } },
      { ...body, image: { ...body.image, originUrl: "https://fixture.invalid/image.webp" } },
      { ...body, image: { ...body.image, width: 0 } },
      { ...body, image: { ...body.image, version: "null" } },
    ]) {
      const response = await post(operation, invalid);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ ok: false, error: "invalid_command" });
    }
    expect(run).not.toHaveBeenCalled();
  });

  it("rejects mutation results outside the strict acceptance contract", async () => {
    for (const result of [{ accepted: "true" }, { accepted: true, image }]) {
      run.mockResolvedValueOnce(result);
      const response = await post(operation, body);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ ok: false, error: "worker_operation_unavailable" });
    }
  });
});

it("persists and rechecks the worker's store through the registered HTTP handlers", async () => {
  const { fixture, metadata, reserve, confirm, saved } = await leasedTurn();
  vi.stubEnv("STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE", localStoreId);
  const markedReservation = { ...reserve, localStoreId };
  const markedConfirmation = { ...confirm, localStoreId };

  await expectAcceptance(await post("reserve-illustration", reserve), false);
  await expectAcceptance(await post("reserve-illustration", markedReservation), true);
  await expectAcceptance(
    await post("confirm-illustration", { ...confirm, localStoreId: otherStoreId }),
    false,
  );
  expect(saved()).toEqual({ ...metadata, version: null });
  await expectAcceptance(await post("confirm-illustration", markedConfirmation), true);
  await expectAcceptance(await post("confirm-illustration", markedConfirmation), true);
  expect(saved()).toEqual({ ...metadata, version });
  expect(fixture.tables.chapterTurnJobs[0].illustrationLocalStoreId).toBe(localStoreId);
});

async function leasedTurn() {
  const { fixture, invoke, submit } = await activeTurn();
  expect(await submit()).toMatchObject({ phase: "processing" });
  run.mockImplementation((name, args) => {
    const [module, handler] = name.split(":");
    if (module !== "chapterTurns") throw new Error("Unexpected illustration route mutation");
    return invoke(handler, args);
  });

  const [row] = fixture.tables.chapterTurnJobs;
  // The in-memory index compares field names directly instead of resolving nested paths.
  Object.defineProperty(row, "illustration.key", {
    get: () => (row.illustration as { key?: string } | undefined)?.key,
  });
  const jobId = row._id;
  const claim = await post("claim", { jobId, workerId: "worker" });
  expect(claim.status).toBe(200);
  const { job } = chapterTurnProcessingResponses.claim.parse(await claim.json());
  if (!job) throw new Error("Missing test lease");
  const { workerId, leaseToken, seal, leaseUntil } = job;
  const fence = { jobId, workerId, leaseToken };
  const scope = JSON.stringify([seal.track.environment, seal.track.chapterId, seal.turnId]);
  const key = chapterIllustrationKey(createHash("sha256").update(scope).digest("hex"));
  const metadata = { ...image, key };
  return {
    fixture,
    metadata,
    leaseUntil,
    reserve: { ...fence, image: metadata },
    confirm: { ...fence, image: { ...metadata, version } },
    saved: () => fixture.tables.chapterTurnJobs[0].illustration,
  };
}

it("replays lost replies after each mutation commits without changing the saved object", async () => {
  const { fixture, metadata, reserve, confirm, saved } = await leasedTurn();

  // Discard the responses between the committed write and the worker's retry.
  expect(saved()).toBeUndefined();
  await post("reserve-illustration", reserve);
  expect(saved()).toEqual({ ...metadata, version: null });
  await expectAcceptance(await post("reserve-illustration", reserve), true);
  expect(saved()).toEqual({ ...metadata, version: null });

  await post("confirm-illustration", confirm);
  expect(saved()).toEqual({ ...metadata, version });
  await expectAcceptance(await post("confirm-illustration", confirm), true);
  await expectAcceptance(await post("reserve-illustration", reserve), true);
  await expectAcceptance(
    await post("confirm-illustration", {
      ...confirm,
      image: { ...metadata, version: nextVersion },
    }),
    false,
  );
  expect(saved()).toEqual({ ...metadata, version });
  expect(fixture.tables.chapterTurnScenes).toBeUndefined();
});

it("preserves the pending object when the worker presents a stale or expired lease", async () => {
  const { metadata, reserve, confirm, leaseUntil, saved } = await leasedTurn();
  await expectAcceptance(await post("confirm-illustration", confirm), false);
  expect(saved()).toBeUndefined();
  await expectAcceptance(await post("reserve-illustration", reserve), true);

  await expectAcceptance(
    await post("confirm-illustration", { ...confirm, leaseToken: nextVersion }),
    false,
  );
  vi.setSystemTime(leaseUntil);
  await expectAcceptance(await post("reserve-illustration", reserve), false);
  await expectAcceptance(await post("confirm-illustration", confirm), false);
  expect(saved()).toEqual({ ...metadata, version: null });
});

it("preserves the pending object when submitted-turn consent is withdrawn", async () => {
  const { fixture, metadata, reserve, confirm, saved } = await leasedTurn();
  await expectAcceptance(await post("reserve-illustration", reserve), true);
  await fixture.db.patch(GRANT_ID, { scopes: ["child_session", "chapter_capture"] });

  await expectAcceptance(await post("confirm-illustration", confirm), false);
  await expectAcceptance(await post("reserve-illustration", reserve), false);
  expect(saved()).toEqual({ ...metadata, version: null });
  expect(fixture.tables.chapterTurnScenes).toBeUndefined();
});
