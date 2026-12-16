import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bootWorker } from "../../worker/src/index";
import {
  createLocalIllustrationStorage,
  provisionLocalIllustrationStore,
} from "../../worker/src/providers/storage/LocalIllustrationIdentity";
import {
  LocalPrivateReplayStorage,
  type PrivateReplayObject,
} from "../../worker/src/providers/storage/PrivateReplayStorage";
import { privateIllustrationKey } from "../../worker/src/providers/storage/PrivateIllustrationStore";
import { seedSyntheticTurnSource } from "../../worker/src/providers/storage/SyntheticTurnHost";
import { MockTextProvider } from "../../worker/src/providers/text/TextProvider";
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

const site = "http://127.0.0.1:3211";
const turnSecret = "synthetic-turn-service-credential";
const purgeSecret = "synthetic-purge-service-credential";
const prefix = "storytime-illustration-boot-";
const submittedAt = ISSUED_AT + 500;
const deletionId = "boot-illustration-deletion";
const turnPath = "/internal/chapter-turn/";
const purgePath = "/internal/chapter-purge/";
const reservePath = turnPath + "reserve-illustration";
const confirmPath = turnPath + "confirm-illustration";
const finishPath = turnPath + "finish";
const commitPath = purgePath + "commit";
const reconcilePath = purgePath + "reconcile";
const storeEnvironment = "STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE";
const bytes = Buffer.from(
  "UklGRsYAAABXRUJQVlA4TLkAAAAvP8ALACdAlo3kz3TzSRzBj49DJm1juIb71scYYbbR/IlmMoF7HsT8x+8tgjochatIkhTrkQFSAAr2TsAj/6oWph//9lRE/xGmbZsEqnb75PGX9BrIpZ8D6u9WjbeqVscTshVyaYb6YYXMKoDRPlAeWzJzE6dSq8fbOdUeb2KwVS1RKWKL4Krav0fMEQdM94B9ZojYZYL7+N8tlT0cKQAnx1sAQAhAnI4KACBQAIA4AABhCgAADXz9AgA=",
  "base64",
);
const hash = (input: string | Buffer) => createHash("sha256").update(input).digest("hex");
const metadata = { sha256: hash(bytes), byteLength: bytes.length };
let sandbox: string;
let replayRoot: string;
let sourceRoot: string;

beforeEach(async () => {
  sandbox = await mkdtemp(join(tmpdir(), prefix));
  replayRoot = join(sandbox, "replay");
  sourceRoot = join(sandbox, "source");
  await Promise.all([mkdir(replayRoot), mkdir(sourceRoot)]);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  for (const [name, value] of Object.entries({
    APP_ENV: "test",
    NODE_ENV: "test",
    AI_MODE: "mock",
    CONVEX_SITE_URL: site,
    R2_BUCKET_PRIVATE: undefined,
    CHAPTER_TURN_PROCESSING: "synthetic",
    CHAPTER_TURN_WORKER_SECRET: turnSecret,
    CHAPTER_PURGE_WORKER_SECRET: purgeSecret,
    STORYTIME_REPLAY_ROOT: replayRoot,
    STORYTIME_SYNTHETIC_TURN_SOURCE_ROOT: sourceRoot,
    [storeEnvironment]: undefined,
    STORYTIME_CALL_NOTIFICATIONS: undefined,
    STORYTIME_CHAPTER_COMPOSITION: undefined,
    STORYTIME_CHAPTER_CAPTURE_IMPORT: undefined,
    STORYTIME_CHAPTER_PURGE: undefined,
    STORYTIME_CHAPTER_RETENTION: undefined,
    CHAPTER_CAPTURE_PRODUCER_STATE_ROOT: undefined,
    STORYTIME_PROCESSOR_DELETION: undefined,
    STORYTIME_SYNTHETIC_PROCESSOR_RETENTION: undefined,
    VPC_PROVIDER: "mock",
    STORYTIME_CONSENT_NOTICE_VERSION: "notice-call",
    STORYTIME_CONSENT_TERMS_VERSION: "terms-call",
    STORYTIME_CONSENT_PRIVACY_VERSION: "privacy-call",
  })) {
    vi.stubEnv(name, value);
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  if (dirname(resolve(sandbox)) !== resolve(tmpdir()) || !basename(sandbox).startsWith(prefix)) {
    throw new Error("Unexpected synthetic storage directory");
  }
  await rm(sandbox, { recursive: true, force: true });
});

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
  return { fixture, invoke, call, chapter, recording, segment };
}

type Dispatch = (ref: FunctionReference<"query" | "mutation">, args: unknown) => Promise<unknown>;
type RegisteredAction = {
  _handler(ctx: { runQuery: Dispatch; runMutation: Dispatch }, request: Request): Promise<Response>;
};

type Post = { path: string; body: unknown; status: number; result: unknown };

function registeredTransport(turn: Awaited<ReturnType<typeof activeTurn>>) {
  const posts: Post[] = [];
  const lostReplies = new Set<string>();
  const { fixture, invoke } = turn;
  const worker = fixture.asAdult(null);
  // The shared fixture supports numeric range queries. This list route ranges over status strings.
  const purgeListContext: TestContext = {
    ...worker,
    db: {
      ...worker.db,
      query(table) {
        const query = worker.db.query(table);
        expect(table).toBe("chapterDeletionRequests");
        return {
          ...query,
          withIndex(index, build) {
            expect(index).toBe("by_environment_status_updated");
            let environment: unknown;
            let minimum: string;
            let maximum: string;
            build({
              eq(field, value) {
                expect(field).toBe("environment");
                environment = value;
                return this;
              },
              gte(field, value) {
                expect(field).toBe("status");
                minimum = String(value);
                return this;
              },
              lte(field, value) {
                expect(field).toBe("status");
                maximum = String(value);
                return this;
              },
              lt: () => {
                throw new Error("Unexpected purge index comparison");
              },
              gt: () => {
                throw new Error("Unexpected purge index comparison");
              },
            });
            return {
              ...query,
              async paginate({ cursor, numItems }) {
                const rows = (await query.collect())
                  .filter(
                    ({ environment: rowEnv, status }) =>
                      rowEnv === environment &&
                      typeof status === "string" &&
                      status >= minimum &&
                      status <= maximum,
                  )
                  .sort(
                    (a, b) =>
                      String(a.status).localeCompare(String(b.status)) ||
                      Number(a.updatedAt) - Number(b.updatedAt),
                  );
                const offset = Number(cursor ?? 0);
                const page = rows.slice(offset, offset + numItems);
                const next = offset + page.length;
                return { page, isDone: next >= rows.length, continueCursor: String(next) };
              },
            };
          },
        };
      },
    },
  };
  const dispatch: Dispatch = (ref, args) => {
    const [module, name] = getFunctionName(ref).split(":");
    if (module === "chapterTurns") return invoke(name, args);
    if (module === "chapterPurge") {
      const context = name === "listReady" ? purgeListContext : worker;
      return fixture.runMutation(() => purgeHandlers[name]._handler(context, args));
    }
    throw new Error(`Unexpected boot route dispatch ${module}`);
  };

  // Stop on a registered response rather than waiting for the loop's polling interval.
  async function bootUntil(stop: (post: Post) => boolean) {
    const controller = new AbortController();
    let stopped = false;
    let failure: unknown;
    let requests = 0;
    const polled = new Set<string>();
    const transport: typeof fetch = async (input, init) => {
      if (stopped) {
        controller.abort();
        throw controller.signal.reason;
      }
      let post: Post;
      let response: Response;
      try {
        if (++requests > 64) throw new Error("Unexpected worker request count");
        const request = new Request(input, init);
        const { origin, pathname } = new URL(request.url);
        expect(origin).toBe(site);
        if (pathname.endsWith("/list-ready")) {
          expect(polled.has(pathname)).toBe(false);
          polled.add(pathname);
        }
        const match = http.lookup(pathname, "POST");
        if (!match) throw new Error(`Missing registered route ${pathname}`);
        const action = match[0] as unknown as RegisteredAction;
        const body: unknown = await request.clone().json();
        response = await action._handler({ runMutation: dispatch, runQuery: dispatch }, request);
        post = {
          path: pathname,
          body,
          status: response.status,
          result: await response.clone().json(),
        };
        posts.push(post);
      } catch (error) {
        failure = error;
        controller.abort();
        throw error;
      }
      if (lostReplies.delete(post.path)) {
        await response.body?.cancel();
        throw new Error("Synthetic lost acknowledgement after committed handler");
      }
      if (stop(post) || post.path === turnPath + "fail" || !response.ok) {
        stopped = true;
        // Let the client consume the terminal response before cancelling the next poll.
        setImmediate(() => controller.abort());
      }
      return response;
    };

    await bootWorker({ signal: controller.signal, fetchRequest: transport });
    if (failure) throw failure;
    expect(stopped).toBe(true);
  }

  return { bootUntil, posts, lostReplies };
}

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

async function physicalBodies(key: string) {
  return (await readdir(join(replayRoot, hash(key)), { recursive: true })).filter(
    (entry) => basename(entry) === "body",
  );
}

it("boots from an exact file-backed turn, saves one reviewed illustration, and purges it after restart", async () => {
  const forbidNetwork = vi.fn<typeof fetch>(async () => {
    throw new Error("Unexpected external network access");
  });
  vi.stubGlobal("fetch", forbidNetwork);
  const expectedId = await provisionLocalIllustrationStore(replayRoot);
  vi.stubEnv(storeEnvironment, expectedId);
  const turn = await activeTurn();
  const {
    fixture: { tables, db },
    chapter,
    call,
    recording,
    segment,
  } = turn;
  const [job] = tables.chapterTurnJobs;
  const { turnId, batonVersion } = job;
  if (typeof turnId !== "string" || typeof batonVersion !== "number") {
    throw new Error("Submitted turn is missing its sealed identity");
  }
  const scope = {
    status: "submitted",
    environment: "test",
    chapterId: chapter._id,
    turnId,
  } as const;
  const key = privateIllustrationKey(scope);
  Object.defineProperty(job, "illustration.key", {
    get: () => (job.illustration as { key?: string } | undefined)?.key,
  });
  const trace = registeredTransport(turn);
  const transcriptionInputs: Array<{ wav: Buffer; durationMs: number }> = [];
  const fixtureTranscribe = MockTextProvider.prototype.transcribe;
  const transcribe = vi
    .spyOn(MockTextProvider.prototype, "transcribe")
    .mockImplementation(function (this: MockTextProvider, input, signal) {
      // The worker clears the working WAV after processing.
      transcriptionInputs.push({ wav: Buffer.from(input.wav), durationMs: input.durationMs });
      return fixtureTranscribe.call(this, input, signal);
    });
  const write = vi.spyOn(LocalPrivateReplayStorage.prototype, "createImmutable");
  const storage = new LocalPrivateReplayStorage({ rootDirectory: replayRoot });

  // Seed the exact synthetic source before startup, independently of worker claim or clip output.
  const sampleRate = 16_000;
  const startMs = ISSUED_AT - recording.startedAt;
  const endMs = submittedAt - recording.startedAt;
  const expectedPcm = Buffer.alloc((sampleRate * (endMs - startMs) * 2) / 1_000);
  for (let offset = 0; offset < expectedPcm.length; offset += 2) {
    expectedPcm.writeInt16LE((offset % 1_024) - 512, offset);
  }
  await seedSyntheticTurnSource(
    sourceRoot,
    {
      status: scope.status,
      turnId,
      sealedBatonVersion: batonVersion,
      authorityRevision: call.authorityRevision,
      track: {
        environment: scope.environment,
        callId: call._id,
        chapterId: chapter._id,
        recordingId: recording._id,
        segmentId: segment._id,
        speaker: "remote",
        participantSid: segment.participantSid,
        trackSid: segment.trackSid,
      },
      startMs,
      endMs,
    },
    { firstSampleAtMs: startMs, sampleRate, pcm: expectedPcm },
  );

  trace.lostReplies.add(confirmPath);
  await trace.bootUntil((post) => post.path === finishPath);
  expect(trace.lostReplies.size).toBe(0);
  expect(transcribe).toHaveBeenCalledOnce();
  const [{ wav, durationMs }] = transcriptionInputs;
  expect(durationMs).toBe(500);
  expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
  expect(wav.readUInt32LE(24)).toBe(sampleRate);
  expect(wav.subarray(44)).toEqual(expectedPcm);

  const stored = await storage.head(key);
  if (!stored) throw new Error("Booted turn did not store its approved illustration");
  expect(stored).toMatchObject({ key, ...metadata });
  expect(await readBytes(storage, stored)).toEqual(bytes);
  expect(await physicalBodies(key)).toHaveLength(1);
  expect(write).toHaveBeenCalledOnce();
  const publication = trace.posts.filter(({ path }) =>
    [reservePath, confirmPath, finishPath].includes(path),
  );
  expect(publication.map(({ path }) => path)).toEqual([
    reservePath,
    confirmPath,
    confirmPath,
    finishPath,
  ]);
  expect(publication[1]).toEqual(publication[2]);
  expect(
    publication.every(
      ({ status, result }) =>
        status === 200 &&
        typeof result === "object" &&
        result !== null &&
        "accepted" in result &&
        result.accepted === true,
    ),
  ).toBe(true);
  expect(publication[0].body).toMatchObject({ localStoreId: expectedId, image: metadata });
  expect(publication[1].body).toMatchObject({ localStoreId: expectedId, image: stored });
  expect(publication[3].body).toMatchObject({
    output: {
      kind: "approved",
      image: { art: "stars", illustration: { sha256: metadata.sha256, version: stored.version } },
      usage: expect.arrayContaining([
        expect.objectContaining({ stage: "stt", status: "succeeded", provider: "fixture" }),
        expect.objectContaining({
          stage: "image_safety",
          status: "succeeded",
          provider: "fixture",
        }),
      ]),
    },
  });
  expect(job).toMatchObject({
    status: "published",
    illustration: stored,
    illustrationLocalStoreId: expectedId,
  });
  expect(tables.chapterTurnScenes).toMatchObject([
    { art: "stars", fallback: false, illustrationJobId: job._id },
  ]);

  const siblings = createLocalIllustrationStorage({ rootDirectory: replayRoot, expectedId });
  const sibling = await siblings.createImmutable(
    privateIllustrationKey({ ...scope, chapterId: "sibling-chapter" }),
    webpBody(),
    metadata,
  );
  // Capture and processor reconciliation are outside this fixture's physical-object phase.
  await db.patch(chapter._id, { status: "DELETING", version: chapter.version + 1 });
  await db.patch(call._id, { status: "ENDED", open: false });
  await db.insert("chapterPurgeProgress", { deletionId, step: "content", cursor: null });
  tables.chapterDeletionRequests = [
    {
      _id: deletionId,
      chapterId: chapter._id,
      callId: call._id,
      environment: "test",
      familyId: FAMILY_ID,
      profileId: PROFILE_ID,
      requestedByUserId: OWNER_ID,
      status: "purging",
      version: 1,
      updatedAt: Date.now(),
    },
  ];
  vi.stubEnv("CHAPTER_TURN_PROCESSING", undefined);
  vi.stubEnv("STORYTIME_SYNTHETIC_TURN_SOURCE_ROOT", undefined);
  vi.stubEnv("STORYTIME_CHAPTER_PURGE", "1");
  await trace.bootUntil((post) => post.path === reconcilePath);
  expect(tables.chapterPurgeTargets).toMatchObject([
    {
      kind: "illustration",
      state: "open",
      object: { key, versionId: stored.version, ...metadata },
    },
  ]);

  const wrongRoot = join(sandbox, "wrong");
  await mkdir(wrongRoot);
  await provisionLocalIllustrationStore(wrongRoot);
  const wrongFiles = await readdir(wrongRoot);
  const wrongBoot = new AbortController();
  const wrongTransport = vi.fn<typeof fetch>(async () => {
    wrongBoot.abort();
    throw new Error("Wrong store reached the worker transport");
  });
  const target = structuredClone(tables.chapterPurgeTargets[0]);
  vi.stubEnv("STORYTIME_REPLAY_ROOT", wrongRoot);
  await expect(
    Promise.resolve().then(() =>
      bootWorker({ signal: wrongBoot.signal, fetchRequest: wrongTransport }),
    ),
  ).rejects.toThrow("PRIVATE_ILLUSTRATION_STORE_IDENTITY_UNAVAILABLE");
  expect(wrongTransport).not.toHaveBeenCalled();
  expect(await readdir(wrongRoot)).toEqual(wrongFiles);
  expect(tables.chapterPurgeTargets).toEqual([target]);
  expect(await readBytes(storage, stored)).toEqual(bytes);

  vi.stubEnv("STORYTIME_REPLAY_ROOT", replayRoot);
  trace.lostReplies.add(commitPath);
  await trace.bootUntil((post) => post.path === reconcilePath);
  const commits = trace.posts.filter(({ path }) => path === commitPath);
  expect(commits).toHaveLength(2);
  expect(commits[0].body).toEqual(commits[1].body);
  expect(commits[0]).toMatchObject({
    status: 200,
    result: "committed",
    body: { outcome: "deleted" },
  });
  expect(commits[1]).toMatchObject({ status: 200, result: "duplicate" });
  expect(tables.chapterPurgeTargets).toMatchObject([{ state: "done", result: "deleted" }]);
  expect(await storage.head(key, stored.version)).toBeNull();
  expect(await physicalBodies(key)).toEqual([]);
  await expect(siblings.createImmutable(key, webpBody(), metadata)).rejects.toThrow(
    "PRIVATE_REPLAY_KEY_CONFLICT",
  );

  for (let pass = 0; pass < 32 && chapter.status !== "DELETED"; pass++) {
    await trace.bootUntil((post) => post.path === reconcilePath);
  }
  expect(chapter.status).toBe("DELETED");
  expect(tables.chapterDeletionRequests).toMatchObject([{ status: "completed" }]);
  expect(tables.chapterTurnJobs).toEqual([]);
  expect(tables.chapterTurnScenes).toEqual([]);
  expect(await readBytes(storage, sibling)).toEqual(bytes);
  expect(await physicalBodies(sibling.key)).toHaveLength(1);
  expect(forbidNetwork).not.toHaveBeenCalled();
});
