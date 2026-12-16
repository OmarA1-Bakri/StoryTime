import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  chapterTurnProcessingResponses,
  type ChapterTurnLease,
} from "../../../packages/validators/src/chapterTurnProcessing";
import { privateIllustrationKey } from "../../worker/src/providers/storage/PrivateIllustrationStore";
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

type Handler = { _handler: (ctx: TestContext, args: unknown) => Promise<unknown> };
type Helper = (ctx: TestContext, args: unknown, now: number) => Promise<unknown>;
const turnHandlers = await vi.importActual<Record<string, Handler>>("../../../convex/chapterTurns");
const helpers = await vi.importActual<Record<string, Helper>>(
  "../../../convex/lib/chapterTurnProcessing",
);

beforeEach(() => {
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
  return { fixture, ctx, chapter, segment, submit };
}

const version = "123e4567-e89b-42d3-a456-426614174001";
const otherVersion = "123e4567-e89b-42d3-a456-426614174002";
const localStoreId = "123e4567-e89b-42d3-a456-426614174003";
const otherStoreId = "123e4567-e89b-42d3-a456-426614174004";
const localStoreEnv = "STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE";

async function leasedTurn() {
  const { fixture, ctx, chapter, segment, submit } = await activeTurn();
  expect(await submit()).toMatchObject({ phase: "processing" });
  const [row] = fixture.tables.chapterTurnJobs;
  // The in-memory index compares field names directly instead of resolving nested paths.
  Object.defineProperty(row, "illustration.key", {
    get: () => (row.illustration as { key?: string } | undefined)?.key,
  });
  const jobId = row._id;
  const run = (name: string, args: unknown) =>
    fixture.runMutation(() => helpers[name](ctx, args, Date.now()));
  const { job } = chapterTurnProcessingResponses.claim.parse(
    await run("claimWorkerTurn", { jobId, workerId: "worker" }),
  );
  if (!job) throw new Error("Missing test lease");
  const { workerId, leaseToken, seal, leaseUntil }: ChapterTurnLease = job;
  const fence = { jobId, workerId, leaseToken };
  const key = privateIllustrationKey({
    status: seal.status,
    environment: seal.track.environment,
    chapterId: seal.track.chapterId,
    turnId: seal.turnId,
  });
  const image = {
    key,
    sha256: "a".repeat(64),
    byteLength: 240,
    width: 32,
    height: 32,
    contentType: "image/webp",
  };
  return {
    fixture,
    chapter,
    segment,
    leaseUntil,
    fence,
    image,
    saved: () => fixture.tables.chapterTurnJobs[0].illustration,
    reserve: (candidate = image, storeId?: string) =>
      run("reserveWorkerIllustration", { ...fence, image: candidate, localStoreId: storeId }),
    confirm: (candidate = { ...image, version }, storeId?: string) =>
      run("confirmWorkerIllustration", { ...fence, image: candidate, localStoreId: storeId }),
    run,
  };
}

it("commits intent and the immutable version before replying and accepts matching retries", async () => {
  const { fixture, image, saved, reserve, confirm } = await leasedTurn();
  // Deliberately discard successful responses and inspect the saved row before retrying.
  await reserve();
  expect(saved()).toEqual({ ...image, version: null });
  expect(await reserve()).toEqual({ accepted: true });
  await confirm();
  expect(saved()).toEqual({ ...image, version });
  expect(await confirm()).toEqual({ accepted: true });
  expect(await reserve()).toEqual({ accepted: true });
  expect(await confirm({ ...image, version: otherVersion })).toEqual({ accepted: false });
  expect(await reserve({ ...image, width: image.width + 1 })).toEqual({ accepted: false });
  expect(saved()).toEqual({ ...image, version });
  expect(fixture.tables.chapterTurnScenes).toBeUndefined();
});

it("requires the configured store ID on initial and repeated marked writes", async () => {
  const { fixture, image, saved, reserve, confirm } = await leasedTurn();
  vi.stubEnv(localStoreEnv, localStoreId);

  expect(await reserve()).toEqual({ accepted: false });
  expect(await reserve(image, otherStoreId)).toEqual({ accepted: false });
  expect(await confirm(undefined, localStoreId)).toEqual({ accepted: false });
  expect(saved()).toBeUndefined();

  expect(await reserve(image, localStoreId)).toEqual({ accepted: true });
  expect(fixture.tables.chapterTurnJobs[0]).toMatchObject({
    illustrationLocalStoreId: localStoreId,
  });
  expect(fixture.tables.chapterTurnJobs[0].illustrationStoreGeneration).toBeUndefined();
  expect(await reserve(image, localStoreId)).toEqual({ accepted: true });
  expect(await confirm()).toEqual({ accepted: false });
  expect(await confirm(undefined, otherStoreId)).toEqual({ accepted: false });
  expect(saved()).toEqual({ ...image, version: null });

  expect(await confirm(undefined, localStoreId)).toEqual({ accepted: true });
  expect(await confirm(undefined, localStoreId)).toEqual({ accepted: true });
  expect(await reserve(image, localStoreId)).toEqual({ accepted: true });
  expect(await reserve()).toEqual({ accepted: false });
  expect(await confirm()).toEqual({ accepted: false });
  expect(await confirm(undefined, otherStoreId)).toEqual({ accepted: false });
  expect(saved()).toEqual({ ...image, version });
});

it.each([undefined, "", "old-generation", localStoreId.toUpperCase(), otherStoreId])(
  "holds marked reservations and confirmations after the configuration changes to %s",
  async (changedStoreId) => {
    const { fixture, image, saved, reserve, confirm } = await leasedTurn();
    vi.stubEnv(localStoreEnv, localStoreId);
    expect(await reserve(image, localStoreId)).toEqual({ accepted: true });

    vi.stubEnv(localStoreEnv, changedStoreId);
    for (const presentedId of [undefined, localStoreId, changedStoreId]) {
      expect(await reserve(image, presentedId)).toEqual({ accepted: false });
      expect(await confirm(undefined, presentedId)).toEqual({ accepted: false });
    }
    expect(saved()).toEqual({ ...image, version: null });
    expect(fixture.tables.chapterTurnJobs[0].illustrationLocalStoreId).toBe(localStoreId);

    vi.stubEnv(localStoreEnv, localStoreId);
    expect(await confirm(undefined, localStoreId)).toEqual({ accepted: true });
    vi.stubEnv(localStoreEnv, changedStoreId);
    expect(await reserve(image, localStoreId)).toEqual({ accepted: false });
    expect(await confirm(undefined, localStoreId)).toEqual({ accepted: false });
    expect(saved()).toEqual({ ...image, version });
  },
);

it.each([undefined, "", "legacy-generation"])(
  "rejects a worker-only store ID or invalid config on a fresh reservation (%s)",
  async (configuration) => {
    const { fixture, image, saved, reserve } = await leasedTurn();
    vi.stubEnv(localStoreEnv, configuration);
    expect(await reserve(image, localStoreId)).toEqual({ accepted: false });
    if (configuration !== undefined) expect(await reserve()).toEqual({ accepted: false });
    expect(saved()).toBeUndefined();
    expect(fixture.tables.chapterTurnJobs[0].illustrationLocalStoreId).toBeUndefined();
  },
);

it.each([undefined, localStoreId])(
  "keeps saved legacy reservations unmarked even with matching configuration (legacy generation %s)",
  async (illustrationStoreGeneration) => {
    const { fixture, image, saved, reserve, confirm } = await leasedTurn();
    expect(await reserve()).toEqual({ accepted: true });
    const [row] = fixture.tables.chapterTurnJobs;
    await fixture.db.patch(row._id, { illustrationStoreGeneration });
    vi.stubEnv(localStoreEnv, localStoreId);

    expect(await reserve()).toEqual({ accepted: false });
    expect(await reserve(image, localStoreId)).toEqual({ accepted: false });
    expect(await confirm()).toEqual({ accepted: false });
    expect(await confirm(undefined, localStoreId)).toEqual({ accepted: false });
    expect(fixture.tables.chapterTurnJobs[0].illustrationLocalStoreId).toBeUndefined();
    expect(saved()).toEqual({ ...image, version: null });

    vi.stubEnv(localStoreEnv, undefined);
    expect(await confirm()).toEqual({ accepted: illustrationStoreGeneration === undefined });
  },
);

it("holds marked retries after the illustration key loses its unique owner", async () => {
  const { fixture, image, saved, reserve, confirm } = await leasedTurn();
  vi.stubEnv(localStoreEnv, localStoreId);
  expect(await reserve(image, localStoreId)).toEqual({ accepted: true });
  expect(await confirm(undefined, localStoreId)).toEqual({ accepted: true });
  await fixture.db.insert("chapterTurnJobs", { "illustration.key": image.key });

  expect(await reserve(image, localStoreId)).toEqual({ accepted: false });
  expect(await confirm(undefined, localStoreId)).toEqual({ accepted: false });
  expect(saved()).toEqual({ ...image, version });
});

it("keeps unconfigured confirmed rows with a legacy generation usable", async () => {
  const { fixture, reserve, confirm } = await leasedTurn();
  expect(await reserve()).toEqual({ accepted: true });
  expect(await confirm()).toEqual({ accepted: true });
  await fixture.db.patch(fixture.tables.chapterTurnJobs[0]._id, {
    illustrationStoreGeneration: "legacy-generation",
  });

  expect(await reserve()).toEqual({ accepted: true });
  expect(await confirm()).toEqual({ accepted: true });
});

it("keeps the reservation pending after a sentinel version until a valid confirmation", async () => {
  const { image, saved, reserve, confirm } = await leasedTurn();
  expect(await reserve()).toEqual({ accepted: true });
  expect(await confirm({ ...image, version: "null" })).toEqual({ accepted: false });
  expect(saved()).toEqual({ ...image, version: null });
  const uploaded = { ...image, version: "null_v2-A" };
  expect(await confirm(uploaded)).toEqual({ accepted: true });
  expect(saved()).toEqual(uploaded);
});

it("requires a reservation and rejects scope substitution and metadata drift", async () => {
  const { image, fence, saved, reserve, confirm, run } = await leasedTurn();
  expect(await confirm()).toEqual({ accepted: false });
  const otherKey = privateIllustrationKey({
    status: "submitted",
    environment: "test",
    chapterId: "other-chapter",
    turnId: "other-turn",
  });
  expect(await reserve({ ...image, key: otherKey })).toEqual({ accepted: false });
  expect(await run("reserveWorkerIllustration", { ...fence, workerId: "other", image })).toEqual({
    accepted: false,
  });
  expect(
    await run("reserveWorkerIllustration", { ...fence, leaseToken: otherVersion, image }),
  ).toEqual({ accepted: false });
  expect(saved()).toBeUndefined();
  expect(await reserve()).toEqual({ accepted: true });
  expect(await confirm({ ...image, key: otherKey, version })).toEqual({ accepted: false });
  expect(await confirm({ ...image, sha256: "b".repeat(64), version })).toEqual({ accepted: false });
  expect(saved()).toEqual({ ...image, version: null });
});

it("keeps one reservation and one version when conflicting requests overlap", async () => {
  const { image, saved, reserve, confirm } = await leasedTurn();
  expect(await Promise.all([reserve(), reserve({ ...image, height: image.height + 1 })])).toEqual([
    { accepted: true },
    { accepted: false },
  ]);
  expect(saved()).toEqual({ ...image, version: null });
  expect(await Promise.all([confirm(), confirm({ ...image, version: otherVersion })])).toEqual([
    { accepted: true },
    { accepted: false },
  ]);
  expect(saved()).toEqual({ ...image, version });
});

it("preserves a marked pending upload record when quarantine wins before confirmation", async () => {
  const { fixture, chapter, image, saved, reserve, confirm } = await leasedTurn();
  vi.stubEnv(localStoreEnv, localStoreId);
  expect(await reserve(image, localStoreId)).toEqual({ accepted: true });
  expect(saved()).toEqual({ ...image, version: null });

  // Model an upload whose receipt becomes available only after quarantine commits.
  let releaseReceipt: () => void = () => {
    throw new Error("Missing receipt release");
  };
  const receipt = new Promise<void>((resolve) => {
    releaseReceipt = resolve;
  });
  const completion = receipt.then(() => confirm(undefined, localStoreId));
  await fixture.db.insert("chapterDeletionRequests", {
    chapterId: chapter._id,
    status: "quarantined",
  });
  releaseReceipt();

  expect(await completion).toEqual({ accepted: false });
  expect(await reserve(image, localStoreId)).toEqual({ accepted: false });
  expect(fixture.tables.chapterTurnJobs[0]).toMatchObject({
    status: "cancelled",
    illustrationLocalStoreId: localStoreId,
  });
  expect(saved()).toEqual({ ...image, version: null });
  expect(fixture.tables.chapterTurnScenes).toBeUndefined();
});

it.each([
  "consent withdrawal",
  "microphone replacement",
  "lease expiration",
  "production",
  "wrong environment",
])("denies reserve and confirm after %s", async (change) => {
  const { fixture, segment, image, leaseUntil, saved, reserve, confirm } = await leasedTurn();
  expect(await reserve()).toEqual({ accepted: true });
  if (change === "consent withdrawal") {
    await fixture.db.patch(GRANT_ID, { scopes: ["child_session", "chapter_capture"] });
  } else if (change === "microphone replacement") {
    await fixture.db.patch(segment._id, { trackSid: "TR_replacement" });
  } else if (change === "lease expiration") {
    vi.setSystemTime(leaseUntil);
  } else if (change === "production") {
    vi.stubEnv("NODE_ENV", "production");
  } else {
    vi.stubEnv("APP_ENV", "development");
  }

  expect(await confirm()).toEqual({ accepted: false });
  expect(await reserve()).toEqual({ accepted: false });
  expect(saved()).toEqual({ ...image, version: null });
  expect(fixture.tables.chapterTurnScenes).toBeUndefined();
});
