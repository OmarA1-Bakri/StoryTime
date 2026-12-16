import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chapterIllustrationKey } from "../../../packages/validators/src/chapterIllustration";
import {
  chapterTurnProcessingResponses,
  chapterTurnStages,
  type ChapterTurnUsage,
} from "../../../packages/validators/src/chapterTurnProcessing";
import { PrivateIllustrationStore } from "../../worker/src/providers/storage/PrivateIllustrationStore";
import { LocalPrivateReplayStorage } from "../../worker/src/providers/storage/PrivateReplayStorage";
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
const turnHandlers = await vi.importActual<Record<string, Handler>>("../../../convex/chapterTurns");
const secret = "synthetic-turn-service-credential";

beforeEach(() => {
  run.mockReset();
  vi.stubEnv("CHAPTER_TURN_WORKER_SECRET", secret);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("CHAPTER_TURN_PROCESSING", "synthetic");
  vi.stubEnv("STORYTIME_SYNTHETIC_PROCESSOR_RETENTION", undefined);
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
      turnHandlers[handler]._handler(
        handler === "command" || handler === "read" ? fixture.caller : ctx,
        args,
      ),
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
  return { fixture, invoke, submit, read: () => invoke("read", readArgs) };
}

const run = vi.fn<(name: string, args: unknown) => Promise<unknown>>();

type Action = {
  _handler: (
    ctx: { runMutation: (ref: FunctionReference<"mutation">, args: unknown) => Promise<unknown> },
    request: Request,
  ) => Promise<Response>;
};
const { default: http } = await vi.importActual<{ default: HttpRouter }>("../../../convex/http");

function post(operation: string, body: unknown) {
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
        authorization: `Bearer ${secret}`,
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

const hash = (input: string | Buffer) => createHash("sha256").update(input).digest("hex");
const bytes = Buffer.from("UklGRhwAAABXRUJQVlA4TA8AAAAvD8ACAAcQ9Y/+ByKi/wEA", "base64");
const verifiedImage = {
  sha256: hash(bytes),
  byteLength: bytes.byteLength,
  contentType: "image/webp" as const,
  width: 16,
  height: 12,
};
const version = "123e4567-e89b-42d3-a456-426614174001";
const otherVersion = "123e4567-e89b-42d3-a456-426614174002";
const approved = {
  kind: "approved",
  caption: "The stars are gone, but one little sparkle is waiting by the path.",
  storyBeat: "A synthetic story beat",
  nextTurnPrompt: "What waits on the path?",
  usage: chapterTurnStages.map((stage, index): ChapterTurnUsage => ({
    stage,
    status: "succeeded",
    provider: "fixture",
    model: `fixture-${stage}`,
    units: index === 0 ? 500 : 1,
    unit: index === 0 ? "audio_ms" : "request",
    costMicros: 0,
  })),
};

async function leasedTurn() {
  const { fixture, invoke, submit, read } = await activeTurn();
  expect(await submit()).toMatchObject({ phase: "processing" });
  run.mockImplementation((name, args) => {
    const [module, handler] = name.split(":");
    if (module !== "chapterTurns") throw new Error("Unexpected turn route mutation");
    for (const row of fixture.tables.chapterTurnJobs) {
      // The in-memory fixture matches index fields by name, including this nested field.
      Object.defineProperty(row, "illustration.key", {
        configurable: true,
        get: () => (row.illustration as { key?: string } | undefined)?.key,
      });
    }
    return invoke(handler, args);
  });
  const [job] = fixture.tables.chapterTurnJobs;
  const claim = await post("claim", { jobId: job._id, workerId: "worker" });
  expect(claim.status).toBe(200);
  const { job: lease } = chapterTurnProcessingResponses.claim.parse(await claim.json());
  if (!lease) throw new Error("Missing test lease");
  const { workerId, leaseToken, seal } = lease;
  const fence = { jobId: lease.jobId, workerId, leaseToken };
  const scope = {
    status: seal.status,
    environment: seal.track.environment,
    chapterId: seal.track.chapterId,
    turnId: seal.turnId,
  };
  const key = chapterIllustrationKey(
    hash(JSON.stringify([scope.environment, scope.chapterId, scope.turnId])),
  );
  const image = { ...verifiedImage, key };
  const evidence = { sha256: image.sha256, version };
  const reserve = () => post("reserve-illustration", { ...fence, image });
  const confirm = (objectVersion = version) =>
    post("confirm-illustration", { ...fence, image: { ...image, version: objectVersion } });
  const finish = (candidate: unknown = evidence, caption = approved.caption) =>
    post("finish", {
      ...fence,
      output: { ...approved, caption, image: { art: "stars", illustration: candidate } },
    });

  return {
    fixture,
    invoke,
    read,
    job,
    fence,
    lease,
    scope,
    image,
    evidence,
    reserve,
    confirm,
    finish,
  };
}

it.each(["missing", "reserved", "checksum", "version", "key", "duplicate", "invalid metadata"])(
  "denies publication with %s confirmation before writing a settlement",
  async (defect) => {
    const { fixture, job, image, evidence, reserve, confirm, finish } = await leasedTurn();
    if (defect !== "missing") await expectAcceptance(await reserve(), true);
    if (defect !== "missing" && defect !== "reserved")
      await expectAcceptance(await confirm(), true);
    if (defect === "key") {
      await fixture.db.patch(job._id, {
        illustration: { ...image, version, key: chapterIllustrationKey("f".repeat(64)) },
      });
    } else if (defect === "duplicate") {
      await fixture.db.insert("chapterTurnJobs", { ...job, chapterId: "foreign-chapter" });
    } else if (defect === "invalid metadata") {
      await fixture.db.patch(job._id, { illustration: { ...image, version, width: 0 } });
    }
    const snapshot = fixture.snapshot();
    await expectAcceptance(
      await finish({
        sha256: defect === "checksum" ? "f".repeat(64) : evidence.sha256,
        version: defect === "version" ? otherVersion : evidence.version,
      }),
      false,
    );
    expect(fixture.snapshot()).toEqual(snapshot);
    expect(job.settlements).toBeUndefined();
    expect(fixture.tables.chapterTurnScenes).toBeUndefined();
  },
);

it("rejects null and unexpected object fields before dispatching finish", async () => {
  const { evidence, finish } = await leasedTurn();
  run.mockClear();
  for (const candidate of [null, { ...evidence, version: null }, { ...evidence, key: "private" }]) {
    const response = await finish(candidate);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: "invalid_command" });
  }
  expect(run).not.toHaveBeenCalled();
});

it.each(["withdrawal", "quarantine", "expired lease"])(
  "denies a confirmed object after %s",
  async (boundary) => {
    const { fixture, job, lease, reserve, confirm, finish } = await leasedTurn();
    await expectAcceptance(await reserve(), true);
    await expectAcceptance(await confirm(), true);
    if (boundary === "withdrawal") {
      await fixture.db.patch(GRANT_ID, { scopes: ["child_session", "chapter_capture"] });
    } else if (boundary === "quarantine") {
      await fixture.db.insert("chapterDeletionRequests", {
        chapterId: job.chapterId,
        status: "quarantined",
      });
    } else {
      vi.setSystemTime(lease.leaseUntil);
    }
    await expectAcceptance(await finish(), false);
    expect(job.settlements).toBeUndefined();
    expect(fixture.tables.chapterTurnScenes).toBeUndefined();
  },
);

it("publishes a confirmed private WebP once and replays a lost finish reply", async () => {
  const { fixture, invoke, read, job, fence, scope, image, reserve, confirm, finish } =
    await leasedTurn();
  expect(turnHandlers.finishWorker).toHaveProperty("isInternal", true);
  expect(turnHandlers.finishWorker).toHaveProperty("isMutation", true);
  expect(turnHandlers.finishWorker).not.toHaveProperty("isPublic", true);
  const directory = await mkdtemp(join(tmpdir(), "storytime-illustration-publication-"));
  try {
    const storage = new LocalPrivateReplayStorage({ rootDirectory: directory });
    const store = new PrivateIllustrationStore(storage, storage);
    await expectAcceptance(await reserve(), true);
    const receipt = await store.store({
      scope,
      image: { ...verifiedImage, bytes },
      independentReview: { flagged: false, categories: [], sha256: image.sha256 },
      authorize: async () => {
        const response = await post("heartbeat", fence);
        expect(response.status).toBe(200);
        return chapterTurnProcessingResponses.heartbeat.parse(await response.json()).job !== null;
      },
      signal: new AbortController().signal,
    });
    expect(receipt).toEqual({ ...image, version: expect.any(String) });
    expect(await buffer(await storage.readPinned(receipt))).toEqual(bytes);
    await expectAcceptance(await confirm(receipt.version), true);
    expect(fixture.tables.chapterTurnScenes).toBeUndefined();
    expect(job.illustration).toEqual(receipt);

    const evidence = { sha256: receipt.sha256, version: receipt.version };
    run.mockImplementationOnce(async (name, args) => {
      expect(name).toBe("chapterTurns:finishWorker");
      // Commit, then simulate a lost response from the mutation transport.
      await invoke("finishWorker", args);
      throw new Error("synthetic lost finish reply");
    });
    const lost = await finish(evidence);
    expect(lost.status).toBe(503);
    expect(await lost.json()).toEqual({ ok: false, error: "worker_operation_unavailable" });
    const [scene] = fixture.tables.chapterTurnScenes;
    expect(scene).toMatchObject({
      turnId: job.turnId,
      art: "stars",
      caption: approved.caption,
      fallback: false,
      illustrationJobId: job._id,
    });
    expect(job).toMatchObject({
      status: "published",
      settlements: [
        {
          usage: approved.usage,
          sceneDigest: hash(
            JSON.stringify(["stars", approved.caption, false, [receipt.sha256, receipt.version]]),
          ),
        },
      ],
    });
    expect(fixture.tables.chapterTurns[0].state).toMatchObject({
      kind: "published",
      sceneId: scene._id,
    });
    expect(fixture.tables.chapterBatons[0]).toMatchObject({ status: "OPEN", holderRole: "child" });

    const snapshot = fixture.snapshot();
    await expectAcceptance(await finish(evidence), true);
    await expectAcceptance(await finish({ ...evidence, version: otherVersion }), false);
    const catalogue = { ...approved, image: { art: "stars" } };
    await expectAcceptance(await post("finish", { ...fence, output: catalogue }), false);
    expect(fixture.snapshot()).toEqual(snapshot);
    const publicationEvents = fixture.tables.chapterSetupEvents.filter(
      ({ kind }) => kind === "scene_published" || kind === "baton_passed",
    );
    expect(publicationEvents).toMatchObject([
      { kind: "scene_published", turnId: job.turnId, sceneVersion: 1 },
      { kind: "baton_passed", turnId: job.turnId },
    ]);
    const view = await read();
    expect(view).toMatchObject({
      scene: { version: 1, art: "stars", caption: approved.caption, fallback: false },
    });
    const publicData = JSON.stringify({ view, publicationEvents });
    for (const value of [job._id, image.key, image.sha256, receipt.version, "illustration"]) {
      expect(publicData).not.toContain(value);
    }

    await fixture.db.insert("chapterDeletionRequests", {
      chapterId: job.chapterId,
      status: "quarantined",
    });
    await expectAcceptance(await finish(evidence), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it.each([true, false])(
  "keeps the catalogue scene when finish omits evidence (confirmed=%s)",
  async (confirmed) => {
    const { fixture, job, fence, reserve, confirm, finish } = await leasedTurn();
    if (confirmed) {
      await expectAcceptance(await reserve(), true);
      await expectAcceptance(await confirm(), true);
    }
    const catalogue = { ...fence, output: { ...approved, image: { art: "stars" } } };
    await expectAcceptance(await post("finish", catalogue), true);
    expect(job.settlements).toEqual([
      expect.objectContaining({
        sceneDigest: hash(JSON.stringify(["stars", approved.caption, false])),
      }),
    ]);
    expect(fixture.tables.chapterTurnScenes[0]).not.toHaveProperty("illustrationJobId");
    const snapshot = fixture.snapshot();
    await expectAcceptance(await post("finish", catalogue), true);
    await expectAcceptance(await finish(), false);
    expect(fixture.snapshot()).toEqual(snapshot);
  },
);

it("never attaches a confirmed image when independent caption review selects a fallback", async () => {
  const { fixture, fence, evidence, reserve, confirm, finish } = await leasedTurn();
  await expectAcceptance(await reserve(), true);
  await expectAcceptance(await confirm(), true);
  const caption = "An unreviewed synthetic caption";
  await expectAcceptance(await finish(evidence, caption), true);
  expect(fixture.tables.chapterTurnScenes[0]).toMatchObject({ fallback: true });
  expect(fixture.tables.chapterTurnScenes[0]).not.toHaveProperty("illustrationJobId");
  expect(fixture.storedJson()).not.toContain(caption);
  const snapshot = fixture.snapshot();
  await expectAcceptance(await finish(evidence, caption), true);
  await expectAcceptance(
    await post("finish", { ...fence, output: { ...approved, caption, image: { art: "stars" } } }),
    false,
  );
  expect(fixture.snapshot()).toEqual(snapshot);
});

it("retains the confirmed object for cleanup when the worker settles as blocked", async () => {
  const { fixture, job, fence, image, reserve, confirm } = await leasedTurn();
  await expectAcceptance(await reserve(), true);
  await expectAcceptance(await confirm(), true);
  const failure = { ...fence, code: "blocked", usage: [] };
  await expectAcceptance(await post("fail", failure), true);
  expect(job).toMatchObject({
    status: "published",
    illustration: { ...image, version },
    settlements: [{ outcome: "blocked" }],
  });
  expect(fixture.tables.chapterTurnScenes[0]).toMatchObject({ fallback: true });
  expect(fixture.tables.chapterTurnScenes[0]).not.toHaveProperty("illustrationJobId");
  const snapshot = fixture.snapshot();
  await expectAcceptance(await post("fail", failure), true);
  expect(fixture.snapshot()).toEqual(snapshot);
});
