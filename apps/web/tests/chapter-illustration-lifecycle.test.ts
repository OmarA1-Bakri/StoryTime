import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runChapterPurgePass } from "../../worker/src/jobs/chapterPurge";
import { preparePrivateChapterIllustration } from "../../worker/src/jobs/privateChapterIllustration";
import { createChapterPurgeClient } from "../../worker/src/providers/chapterPurgeClient";
import {
  createChapterIllustrationClient,
  createChapterTurnClient,
} from "../../worker/src/providers/chapterTurnClient";
import { FalImageProvider } from "../../worker/src/providers/image/ImageProvider";
import { OpenAiSafetyProvider } from "../../worker/src/providers/safety/SafetyProvider";
import {
  createLocalIllustrationStorage,
  provisionLocalIllustrationStore,
} from "../../worker/src/providers/storage/LocalIllustrationIdentity";
import {
  PrivateIllustrationStore,
  privateIllustrationKey,
  type PrivateIllustrationScope,
} from "../../worker/src/providers/storage/PrivateIllustrationStore";
import {
  LocalPrivateReplayStorage,
  type PrivateReplayObject,
} from "../../worker/src/providers/storage/PrivateReplayStorage";
import { GRANT_ID } from "./fixtures/callDb";
import {
  FAMILY_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  type TestContext,
} from "./fixtures/invitationDb";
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
const purgeHandlers = await vi.importActual<Record<string, Handler>>(
  "../../../convex/chapterPurge",
);
const { default: http } = await vi.importActual<{ default: HttpRouter }>("../../../convex/http");

const site = "https://synthetic.convex.site";
const turnSecret = "synthetic-turn-service-credential";
const purgeSecret = "synthetic-purge-service-credential";
const encoded = "UklGRhwAAABXRUJQVlA4TA8AAAAvD8ACAAcQ9Y/+ByKi/wEA";
const bytes = Buffer.from(encoded, "base64");
const checksum = createHash("sha256").update(bytes).digest("hex");
const deletionId = "illustration-deletion";
const reservePath = "/internal/chapter-turn/reserve-illustration";
const confirmPath = "/internal/chapter-turn/confirm-illustration";
const purgeClaimPath = "/internal/chapter-purge/claim";
const purgeAuthorizePath = "/internal/chapter-purge/authorize";
const purgeCommitPath = "/internal/chapter-purge/commit";
const localStoreEnvironment = "STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE";
const prefix = "storytime-illustration-lifecycle-";
const submittedAt = ISSUED_AT + 500;
let sandbox: string;
let root: string;

beforeEach(async () => {
  sandbox = await mkdtemp(join(tmpdir(), prefix));
  root = join(sandbox, "original");
  await mkdir(root);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  for (const [name, value] of Object.entries({
    APP_ENV: "test",
    NODE_ENV: "test",
    CHAPTER_TURN_PROCESSING: "synthetic",
    CHAPTER_TURN_WORKER_SECRET: turnSecret,
    CHAPTER_PURGE_WORKER_SECRET: purgeSecret,
    VPC_PROVIDER: "mock",
    STORYTIME_CONSENT_NOTICE_VERSION: "notice-call",
    STORYTIME_CONSENT_TERMS_VERSION: "terms-call",
    STORYTIME_CONSENT_PRIVACY_VERSION: "privacy-call",
    FAL_PRIVATE_OUTPUT_VERIFIED: "true",
    FAL_MEDIA_RETENTION_VERIFIED: "true",
    [localStoreEnvironment]: undefined,
    STORYTIME_SYNTHETIC_PROCESSOR_RETENTION: undefined,
  }))
    vi.stubEnv(name, value);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  if (dirname(resolve(sandbox)) !== resolve(tmpdir()) || !basename(sandbox).startsWith(prefix)) {
    throw new Error("Unexpected synthetic storage directory");
  }
  await rm(sandbox, { recursive: true, force: true });
});

async function enableLocalStore() {
  const expectedId = await provisionLocalIllustrationStore(root);
  vi.stubEnv(localStoreEnvironment, expectedId);
  return { rootDirectory: root, expectedId };
}

async function activeTurn() {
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
  const chapter = {
    _id: call.chapterId,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    version: 6,
    status: "STORY_ACTIVE",
  };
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
  vi.setSystemTime(submittedAt);
  expect(await command("submit", request(202))).toMatchObject({ phase: "processing" });
  return { fixture, invoke, call, chapter };
}

type Dispatch = (ref: FunctionReference<"query" | "mutation">, args: unknown) => Promise<unknown>;
type RegisteredAction = {
  _handler(ctx: { runQuery: Dispatch; runMutation: Dispatch }, request: Request): Promise<Response>;
};

async function lifecycle(
  localIllustrationStore?: Parameters<typeof createLocalIllustrationStorage>[0],
) {
  const { fixture, invoke, call, chapter } = await activeTurn();
  const { tables, db, runMutation } = fixture;
  const worker = fixture.asAdult(null);
  const signal = new AbortController().signal;
  const storage = new LocalPrivateReplayStorage({ rootDirectory: root });
  const imageStorage = localIllustrationStore
    ? createLocalIllustrationStorage(localIllustrationStore)
    : storage;
  const posts: { path: string; body: unknown; status: number; result: unknown }[] = [];
  let beforeConfirm: (() => Promise<void>) | undefined;
  const lostReplies = new Set<string>();
  const unreachableRoutes = new Set<string>();

  const dispatch: Dispatch = (ref, args) => {
    const [module, name] = getFunctionName(ref).split(":");
    if (module === "chapterTurns") return invoke(name, args);
    if (module === "chapterPurge") {
      return runMutation(() => purgeHandlers[name]._handler(worker, args));
    }
    throw new Error("Unexpected lifecycle route dispatch");
  };

  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const { origin, pathname } = new URL(request.url);
    expect(origin).toBe(site);
    if (unreachableRoutes.has(pathname)) throw new Error("Synthetic transport interruption");
    const match = http.lookup(pathname, "POST");
    if (!match) throw new Error(`Missing registered route ${pathname}`);
    if (pathname === confirmPath) await beforeConfirm?.();
    const action = match[0] as unknown as RegisteredAction;
    const body: unknown = await request.clone().json();
    const response = await action._handler({ runMutation: dispatch, runQuery: dispatch }, request);
    posts.push({
      path: pathname,
      body,
      status: response.status,
      result: await response.clone().json(),
    });
    if (lostReplies.delete(pathname)) {
      await response.body?.cancel();
      throw new Error("Synthetic lost reply after registered handler returned");
    }
    return response;
  };

  const turns = createChapterTurnClient(site, turnSecret, transport);
  const [{ _id: jobId }] = tables.chapterTurnJobs;
  const { job: lease } = await turns.claim({ jobId, workerId: "lifecycle-worker" }, signal);
  if (!lease) throw new Error("Missing submitted-turn lease");
  const { workerId, leaseToken, seal } = lease;
  const fence = { jobId, workerId, leaseToken };
  const scope: PrivateIllustrationScope = {
    status: seal.status,
    environment: seal.track.environment,
    chapterId: seal.track.chapterId,
    turnId: seal.turnId,
  };
  const key = privateIllustrationKey(scope);
  const imageUrl = `data:image/webp;base64,${encoded}`;
  const generate = vi.fn<typeof fetch>(async () =>
    Response.json({
      images: [{ url: imageUrl, content_type: "image/webp" }],
      has_nsfw_concepts: [false],
    }),
  );
  const review = vi.fn<typeof fetch>(async (_input, init) => {
    expect(JSON.parse(String(init?.body))).toEqual({
      model: "omni-moderation-latest",
      input: [{ type: "image_url", image_url: { url: imageUrl } }],
    });
    return Response.json({ results: [{ flagged: false, categories: { violence: false } }] });
  });
  const write = vi.spyOn(imageStorage, "createImmutable");
  const prepared = await preparePrivateChapterIllustration(
    { scope, imagePrompt: "A paper boat beneath the stars" },
    {
      image: new FalImageProvider("synthetic", "https://fal.run/synthetic/image", generate),
      safety: new OpenAiSafetyProvider("synthetic", undefined, review, {
        zdrApproved: true,
        imageReviewApproved: true,
        transport: review,
      }),
      storage: new PrivateIllustrationStore(imageStorage, imageStorage),
      authorize: async (_scope, active) => (await turns.heartbeat(fence, active)).job !== null,
      ...createChapterIllustrationClient(
        site,
        turnSecret,
        lease,
        transport,
        localIllustrationStore,
      ),
    },
    signal,
  );
  const purgeClient = () => createChapterPurgeClient(site, purgeSecret, transport);
  const job = tables.chapterTurnJobs[0];
  // The in-memory DB fixture looks up flat fields. Expose the same nested key Convex indexes.
  Object.defineProperty(job, "illustration.key", {
    get: () => (job.illustration as { key?: string } | undefined)?.key,
  });

  async function reachPurgeContent() {
    // Start after provider/capture reconciliation. Keep the real turn and job rows from the routes.
    await db.patch(chapter._id, { status: "DELETING", version: chapter.version + 1 });
    await db.patch(call._id, { status: "ENDED", open: false });
    await db.insert("chapterPurgeProgress", { deletionId, step: "content", cursor: null });
    tables.chapterDeletionRequests = [
      {
        _id: deletionId,
        chapterId: chapter._id,
        callId: call._id,
        environment: scope.environment,
        familyId: FAMILY_ID,
        profileId: PROFILE_ID,
        requestedByUserId: OWNER_ID,
        status: "purging",
        version: 1,
        updatedAt: Date.now(),
      },
    ];
  }

  return {
    fixture,
    job,
    chapter,
    scope,
    key,
    signal,
    write,
    generate,
    review,
    posts,
    purge: purgeClient(),
    purgeClient,
    storage,
    imageStorage,
    persist: () => prepared.persist(signal),
    finishWithFallback: () => turns.fail({ ...fence, code: "blocked", usage: [] }, signal),
    recoverAfterWithdrawal: async () => {
      vi.setSystemTime(lease.fallbackAt);
      await invoke("claim", { jobId });
    },
    withdrawConsent: () => db.patch(GRANT_ID, { scopes: ["child_session", "chapter_capture"] }),
    reachPurgeContent,
    beforeConfirmation: (hook: typeof beforeConfirm) => {
      beforeConfirm = hook;
    },
    lostReplies,
    unreachableRoutes,
  };
}

const imageMetadata = {
  sha256: checksum,
  byteLength: bytes.length,
  width: 16,
  height: 12,
  contentType: "image/webp",
};

async function* webpBody() {
  yield bytes;
}

async function readBytes(
  storage: Pick<LocalPrivateReplayStorage, "readPinned">,
  object: PrivateReplayObject,
) {
  const chunks: Buffer[] = [];
  for await (const chunk of await storage.readPinned(object)) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

it.each([false, true])(
  "handles withdrawal between PUT and confirmation with local recovery opt-in %s",
  async (recoverLocally) => {
    const localIllustrationStore = recoverLocally ? await enableLocalStore() : undefined;
    const localStoreId = localIllustrationStore?.expectedId;
    const test = await lifecycle(localIllustrationStore);
    const withdrawal: { stored?: PrivateReplayObject | null } = {};
    test.beforeConfirmation(async () => {
      // The worker reached the confirmation transport only after immutable PUT and pinned readback.
      withdrawal.stored = await test.storage.head(test.key);
      await test.withdrawConsent();
    });
    await expect(test.persist()).rejects.toThrow("PRIVATE_ILLUSTRATION_CONFIRM_FAILED");
    const { stored: storedBeforeWithdrawal } = withdrawal;
    if (!storedBeforeWithdrawal) throw new Error("Expected a stored WebP before withdrawal");
    expect(await readBytes(test.imageStorage, storedBeforeWithdrawal)).toEqual(bytes);
    const reservations = test.posts.filter(({ path }) => path === reservePath);
    const confirmations = test.posts.filter(({ path }) => path === confirmPath);
    expect(reservations).toHaveLength(1);
    expect(confirmations).toMatchObject([
      {
        body: { image: { ...storedBeforeWithdrawal, ...imageMetadata } },
        status: 200,
        result: { accepted: false },
      },
    ]);
    for (const { body } of [...reservations, ...confirmations]) {
      if (localStoreId) expect(body).toHaveProperty("localStoreId", localStoreId);
      else expect(body).not.toHaveProperty("localStoreId");
    }
    expect(test.job.illustration).toEqual({ key: test.key, ...imageMetadata, version: null });
    expect(test.job.illustrationLocalStoreId).toBe(localStoreId);
    expect(test.fixture.tables.chapterTurnScenes ?? []).toEqual([]);
    await test.recoverAfterWithdrawal();
    expect(test.job).toMatchObject({
      status: "cancelled",
      terminalAt: submittedAt,
      illustration: { key: test.key, ...imageMetadata, version: null },
    });
    expect(test.job).not.toHaveProperty("leaseToken");
    const pendingEvidence = structuredClone(test.job.illustration);
    await test.reachPurgeContent();

    if (!localIllustrationStore) {
      // Enabling this store after a reservation cannot establish historical provenance.
      const configured = await enableLocalStore();
      for (const elapsed of [0, 60_000]) {
        vi.setSystemTime(Date.now() + elapsed);
        if (elapsed) {
          // A legacy generation label is insufficient even when it matches the configured ID.
          await test.fixture.db.patch(test.job._id, {
            illustrationStoreGeneration: configured.expectedId,
          });
        }
        expect(await test.purge.reconcile({ deletionId }, test.signal)).toBe("partial");
        expect(await test.purge.claim({ deletionId }, test.signal)).toBeNull();
        expect(test.fixture.tables.chapterPurgeTargets ?? []).toEqual([]);
        expect(test.job.illustration).toEqual(pendingEvidence);
        expect(await test.storage.head(test.key)).toEqual(storedBeforeWithdrawal);
        expect(test.chapter.status).toBe("DELETING");
      }
      return;
    }

    const siblingKey = privateIllustrationKey({ ...test.scope, chapterId: "sibling-chapter" });
    const sibling = await test.imageStorage.createImmutable(siblingKey, webpBody(), imageMetadata);
    expect(await test.purge.reconcile({ deletionId }, test.signal)).toBe("partial");
    expect(test.fixture.tables.chapterPurgeTargets).toMatchObject([
      { kind: "illustration", state: "open", object: { key: test.key, versionId: null } },
    ]);

    const wrongRoot = join(sandbox, "empty");
    await mkdir(wrongRoot);
    const report = vi.fn();
    const genericPurge = vi.spyOn(test.storage, "purgeKey");
    const deps = { queue: test.purge, storage: test.storage, localIllustrationStore };
    expect(
      await runChapterPurgePass(
        {
          ...deps,
          localIllustrationStore: { ...localIllustrationStore, rootDirectory: wrongRoot },
        },
        test.signal,
        report,
      ),
    ).toBe(false);
    expect(report).toHaveBeenCalledWith("target_deferred");
    expect(test.posts.filter(({ path }) => path === purgeClaimPath)).toMatchObject([
      {
        status: 200,
        result: { target: { kind: "object", key: test.key, versionId: null, localStoreId } },
      },
    ]);
    expect(test.posts.filter(({ path }) => path === purgeCommitPath)).toMatchObject([
      { body: { outcome: "retryable" }, status: 200, result: "committed" },
    ]);
    expect(test.posts.some(({ path }) => path === purgeAuthorizePath)).toBe(false);
    expect(genericPurge).not.toHaveBeenCalled();
    expect(await readdir(wrongRoot)).toEqual([]);
    expect(await test.storage.head(test.key)).toEqual(storedBeforeWithdrawal);
    expect(await readBytes(test.imageStorage, storedBeforeWithdrawal)).toEqual(bytes);
    expect(test.fixture.tables.chapterPurgeTargets).toMatchObject([
      { attempt: 1, state: "open", result: "retryable", object: { versionId: null } },
    ]);
    expect(test.job.illustration).toEqual(pendingEvidence);
    expect(test.chapter.status).toBe("DELETING");

    report.mockClear();
    test.unreachableRoutes.add(purgeCommitPath);
    vi.setSystemTime(Date.now() + 60_000);
    expect(await runChapterPurgePass(deps, test.signal, report)).toBe(false);
    expect(report).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith("receipt_unconfirmed");
    expect(await test.storage.head(test.key, storedBeforeWithdrawal.version)).toBeNull();
    expect(test.fixture.tables.chapterPurgeTargets).toMatchObject([
      { attempt: 2, state: "open", object: { versionId: storedBeforeWithdrawal.version } },
    ]);
    expect(test.job.illustration).toEqual(pendingEvidence);
    expect(test.chapter.status).toBe("DELETING");

    test.unreachableRoutes.delete(purgeCommitPath);
    vi.setSystemTime(Date.now() + 60_000);
    const queue = test.purgeClient();
    const reopened = { ...deps, queue };
    expect(await runChapterPurgePass(reopened, test.signal, report)).toBe(true);
    expect(test.fixture.tables.chapterPurgeTargets).toMatchObject([
      { attempt: 3, state: "done", result: "absent" },
    ]);
    for (let pass = 0; pass < 32 && test.chapter.status !== "DELETED"; pass++) {
      await runChapterPurgePass(reopened, test.signal, report);
    }
    expect(test.chapter.status).toBe("DELETED");
    expect(test.fixture.tables.chapterDeletionRequests).toMatchObject([{ status: "completed" }]);
    expect(test.fixture.tables.chapterTurnJobs).toEqual([]);
    expect(test.fixture.tables.chapterTurnScenes ?? []).toEqual([]);
    expect(genericPurge).not.toHaveBeenCalled();
    expect(await test.storage.head(sibling.key)).toEqual(sibling);
    expect(
      await readBytes(createLocalIllustrationStorage(localIllustrationStore), sibling),
    ).toEqual(bytes);
  },
);

it("fences an absent key and waits for an admitted late PUT before accepting absence", async () => {
  const localIllustrationStore = await enableLocalStore();
  const test = await lifecycle(localIllustrationStore);
  test.write.mockRestore();
  const write = test.imageStorage.createImmutable.bind(test.imageStorage);
  let sourceStarted!: () => void;
  let releaseSource!: () => void;
  const started = new Promise<void>((resolve) => {
    sourceStarted = resolve;
  });
  const resume = new Promise<void>((resolve) => {
    releaseSource = resolve;
  });
  vi.spyOn(test.imageStorage, "createImmutable").mockImplementationOnce((key, source, options) => {
    async function* pausedSource() {
      sourceStarted();
      await resume;
      yield* source;
    }
    return write(key, pausedSource(), options);
  });
  const pending = test.persist().catch((error: unknown) => error);
  const report = vi.fn();
  const deps = { queue: test.purge, storage: test.storage, localIllustrationStore };
  try {
    await Promise.race([
      started,
      pending.then(() => {
        throw new Error("Expected the admitted PUT to pause");
      }),
    ]);
    expect(await test.storage.head(test.key)).toBeNull();
    await test.withdrawConsent();
    await test.recoverAfterWithdrawal();
    expect(test.job).toMatchObject({ status: "cancelled", illustration: { version: null } });
    await test.reachPurgeContent();
    expect(await test.purge.reconcile({ deletionId }, test.signal)).toBe("partial");
    expect(await runChapterPurgePass(deps, test.signal, report)).toBe(false);
    expect(report).toHaveBeenCalledWith("target_deferred");
    expect(test.fixture.tables.chapterPurgeTargets).toMatchObject([
      { attempt: 1, state: "open", result: "retryable", object: { versionId: null } },
    ]);
    expect(test.chapter.status).toBe("DELETING");
  } finally {
    releaseSource();
    await pending;
  }

  expect(await pending).toEqual(new Error("PRIVATE_ILLUSTRATION_STORE_FAILED"));
  expect(test.posts.some(({ path }) => path === confirmPath)).toBe(false);
  vi.setSystemTime(Date.now() + 2_000);
  const reopened = createLocalIllustrationStorage(localIllustrationStore);
  await expect(reopened.createImmutable(test.key, webpBody(), imageMetadata)).rejects.toThrow(
    "PRIVATE_REPLAY_KEY_CONFLICT",
  );
  const resumed = { ...deps, queue: test.purgeClient() };
  expect(await runChapterPurgePass(resumed, test.signal, report)).toBe(true);
  expect(test.fixture.tables.chapterPurgeTargets).toMatchObject([
    { attempt: 2, state: "done", result: "absent" },
  ]);
  for (let pass = 0; pass < 32 && test.chapter.status !== "DELETED"; pass++) {
    await runChapterPurgePass(resumed, test.signal, report);
  }
  expect(test.chapter.status).toBe("DELETED");
  expect(await test.storage.head(test.key)).toBeNull();
  expect(test.fixture.tables.chapterTurnScenes ?? []).toEqual([]);
});

it.each([bytes.length, bytes.length + 1])(
  "holds a local storage conflict with %s bytes",
  async (length) => {
    const localIllustrationStore = await enableLocalStore();
    const test = await lifecycle(localIllustrationStore);
    test.lostReplies.add(reservePath);
    await expect(test.persist()).rejects.toThrow("PRIVATE_ILLUSTRATION_RESERVE_FAILED");
    expect(test.job.illustrationLocalStoreId).toBe(localIllustrationStore.expectedId);

    const different = Buffer.alloc(length, 1);
    async function* differentBody() {
      yield different;
    }
    const conflict = await test.imageStorage.createImmutable(test.key, differentBody(), {
      sha256: createHash("sha256").update(different).digest("hex"),
      byteLength: length,
    });
    await test.withdrawConsent();
    await test.recoverAfterWithdrawal();
    await test.reachPurgeContent();
    expect(await test.purge.reconcile({ deletionId }, test.signal)).toBe("partial");
    expect(
      await runChapterPurgePass(
        { queue: test.purge, storage: test.storage, localIllustrationStore },
        test.signal,
        vi.fn(),
      ),
    ).toBe(false);
    expect(test.fixture.tables.chapterPurgeTargets).toMatchObject([
      { state: "failed", result: "conflict", object: { versionId: null } },
    ]);
    expect(test.posts.some(({ path }) => path === purgeAuthorizePath)).toBe(false);
    expect(await readBytes(test.imageStorage, conflict)).toEqual(different);
    expect(test.chapter.status).toBe("DELETING");
    expect(test.fixture.tables.chapterTurnJobs).toHaveLength(1);
    expect(test.fixture.tables.chapterTurnScenes ?? []).toEqual([]);
  },
);

it.each([false, true])(
  "replays committed replies and purges only the saved WebP version with attachment %s",
  async (marked) => {
    const localIllustrationStore = marked ? await enableLocalStore() : undefined;
    const test = await lifecycle(localIllustrationStore);
    expect(test.job.illustration).toBeUndefined();
    test.lostReplies.add(reservePath);
    await expect(test.persist()).rejects.toThrow("PRIVATE_ILLUSTRATION_RESERVE_FAILED");
    const reservation = { key: test.key, ...imageMetadata, version: null };
    expect(test.job.illustration).toEqual(reservation);
    expect(await test.storage.head(test.key)).toBeNull();
    expect(test.write).not.toHaveBeenCalled();

    if (!marked) {
      await enableLocalStore();
      await expect(test.persist()).rejects.toThrow("PRIVATE_ILLUSTRATION_RESERVE_FAILED");
      expect(test.posts.at(-1)).toMatchObject({
        path: reservePath,
        status: 200,
        result: { accepted: false },
      });
      expect(test.job.illustration).toEqual(reservation);
      expect(test.job.illustrationLocalStoreId).toBeUndefined();
      expect(await test.storage.head(test.key)).toBeNull();
      expect(test.write).not.toHaveBeenCalled();
      vi.stubEnv(localStoreEnvironment, undefined);
    }
    test.lostReplies.add(confirmPath);
    await expect(test.persist()).rejects.toThrow("PRIVATE_ILLUSTRATION_CONFIRM_FAILED");
    const stored = await test.storage.head(test.key);
    if (!stored) throw new Error("Expected immutable object before the lost confirm reply");
    expect(test.job.illustration).toEqual({ ...stored, ...imageMetadata });
    expect(test.job.illustrationLocalStoreId).toBe(localIllustrationStore?.expectedId);
    expect(await readBytes(test.imageStorage, stored)).toEqual(bytes);
    const receipt = await test.persist();
    expect(receipt).toEqual(test.job.illustration);
    expect(await test.persist()).toEqual(receipt);
    expect(test.generate).toHaveBeenCalledOnce();
    expect(test.review).toHaveBeenCalledOnce();
    expect(test.write).toHaveBeenCalledOnce();
    for (const path of [reservePath, confirmPath]) {
      const attempts = test.posts.filter((post) => post.path === path);
      expect(attempts).toHaveLength(path === reservePath && !marked ? 3 : 2);
      expect(attempts.at(-1)).toEqual(attempts[0]);
      expect(attempts[0]).toMatchObject({ status: 200, result: { accepted: true } });
    }
    expect(test.fixture.tables.chapterTurnScenes ?? []).toEqual([]);
    expect(await test.finishWithFallback()).toEqual({ accepted: true });
    expect(test.job).toMatchObject({
      status: "published",
      terminalAt: Date.now(),
      illustration: receipt,
    });
    expect(test.job).not.toHaveProperty("leaseToken");
    expect(test.fixture.tables.chapterTurnScenes).toMatchObject([
      { source: "reviewed_sample", art: "stars", fallback: true },
    ]);

    const siblingKey = privateIllustrationKey({ ...test.scope, chapterId: "sibling-chapter" });
    const sibling = await test.imageStorage.createImmutable(siblingKey, webpBody(), imageMetadata);
    const reopened = new LocalPrivateReplayStorage({ rootDirectory: root });
    if (!marked) await enableLocalStore();
    await test.reachPurgeContent();
    expect(await test.purge.reconcile({ deletionId }, test.signal)).toBe("partial");
    expect(test.fixture.tables.chapterPurgeTargets).toMatchObject([
      {
        deletionId,
        kind: "illustration",
        state: "open",
        object: {
          source: "illustration",
          key: receipt.key,
          versionId: receipt.version,
          sha256: receipt.sha256,
          byteLength: receipt.byteLength,
        },
      },
    ]);
    expect(await reopened.head(receipt.key, receipt.version)).toMatchObject({
      sha256: checksum,
      version: receipt.version,
    });

    const report = vi.fn();
    const deps = { queue: test.purge, storage: reopened, localIllustrationStore };
    expect(await runChapterPurgePass(deps, test.signal, report)).toBe(true);
    expect(test.fixture.tables.chapterPurgeTargets).toMatchObject([
      { state: "done", result: "deleted" },
    ]);
    expect(await reopened.head(receipt.key)).toBeNull();
    expect(await reopened.head(receipt.key, receipt.version)).toBeNull();
    expect(await reopened.head(sibling.key)).toEqual(sibling);
    expect(await readBytes(reopened, sibling)).toEqual(bytes);

    for (let pass = 0; pass < 32 && test.chapter.status !== "DELETED"; pass++) {
      await runChapterPurgePass(deps, test.signal, report);
    }
    expect(report).not.toHaveBeenCalled();
    expect(test.fixture.tables.chapterDeletionRequests).toMatchObject([{ status: "completed" }]);
    expect(test.chapter.status).toBe("DELETED");
    expect(test.fixture.tables.chapterTurnJobs).toEqual([]);
    expect(await reopened.head(sibling.key)).toEqual(sibling);
  },
);
