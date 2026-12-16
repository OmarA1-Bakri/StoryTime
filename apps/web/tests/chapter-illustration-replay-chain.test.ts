import type { HttpRouter } from "convex/server";
import { afterEach, expect, it, vi } from "vitest";
import { composeClaimedChapter } from "../../worker/src/jobs/chapterComposition";
import { buildChapterManifest } from "../../worker/src/jobs/chapterManifest";
import { createChapterCompositionClient } from "../../worker/src/providers/chapterCompositionClient";
import { seedSyntheticTurnSource } from "../../worker/src/providers/storage/SyntheticTurnHost";
import { chapterCompositionCommandSchema } from "../../../packages/validators/src/chapterComposition";
import { chapterIllustrationRequests } from "../../../packages/validators/src/chapterIllustration";
import type { VerifiedChapterInput } from "../../worker/src/jobs/chapterRetention";
import { GRANT_ID } from "./fixtures/callDb";
import {
  createIllustrationReplaySandbox,
  createReplayInputs,
  decodeFrame,
  digest,
  routeWorkerRequests,
  runTurnUntilSaved,
  site,
  testFont,
  type Handlers,
} from "./fixtures/illustrationReplayChain";
import { FAMILY_ID, ISSUED_AT, PROFILE_ID, type Database } from "./fixtures/invitationDb";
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

const authority = vi.hoisted(() => ({
  live: vi.fn(),
  participant: vi.fn(),
  setup: vi.fn(),
  inputs: vi.fn(),
  teardown: vi.fn(),
}));
vi.mock("../../../convex/lib/chapterSetup", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  readLiveSetupAuthority: authority.live,
  readSetupAuthority: authority.participant,
  readLockedSetup: authority.setup,
}));
vi.mock("../../../convex/lib/chapterRetention", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  readVerifiedChapterInputs: authority.inputs,
}));
vi.mock("../../../convex/lib/chapterShutdown", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  readStoppedChapterTeardown: authority.teardown,
}));

const turnHandlers = await vi.importActual<Handlers>("../../../convex/chapterTurns");
const compositionHandlers = await vi.importActual<Handlers>("../../../convex/chapterComposition");
const finalization = await vi.importActual<Handlers>("../../../convex/chapterFinalization");
const credits = await vi.importActual<Handlers>("../../../convex/chapterCredits");
const { lockTurnsAtHardEnd } = await vi.importActual<{
  lockTurnsAtHardEnd(
    ctx: Parameters<Handlers[string]["_handler"]>[0],
    call: object,
    chapter: object,
    recording: object,
    now: number,
  ): Promise<void>;
}>("../../../convex/lib/chapterTurns");
const { readReplaySceneIllustration } = await vi.importActual<{
  readReplaySceneIllustration(
    ctx: Parameters<Handlers[string]["_handler"]>[0],
    boundaryId: string,
    sceneId: string,
    now: number,
  ): Promise<unknown>;
}>("../../../convex/lib/chapterReplayIllustration");
const { default: router } = await vi.importActual<{ default: HttpRouter }>("../../../convex/http");
const { bootWorker } =
  await vi.importActual<typeof import("../../worker/src/index")>("../../worker/src/index");

const scope = {
  environment: "test",
  familyId: FAMILY_ID,
  profileId: PROFILE_ID,
  callId: "call",
  chapterId: "chapter",
  recordingId: "recording",
} as const;
const startedAt = ISSUED_AT;
const stoppedAt = startedAt + 4_000;
const approvedAt = startedAt + 1_000;
const catalogueAt = startedAt + 2_500;
const compositionSecret = "synthetic-composition-service-credential";
const storeEnvironment = "STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE";
const approvedSha256 = "610348a37e3e63f62fb58088e2994ccdaa79dbefe7ae247490d904044f215990";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

type Query = ReturnType<Database["query"]>;

function immutableRows(query: Query, sequence = false, descending = false): Query {
  const collect = async () => {
    const rows = structuredClone(await query.collect());
    if (sequence)
      rows.sort((a, b) => (descending ? -1 : 1) * (Number(a.sequence) - Number(b.sequence)));
    return rows;
  };
  return {
    ...query,
    collect,
    withIndex: (index, build) =>
      immutableRows(query.withIndex(index, build), index === "by_chapter_sequence"),
    order: (direction) => immutableRows(query.order(direction), sequence, direction === "desc"),
    first: async () => (await collect())[0] ?? null,
    take: async (limit) => (await collect()).slice(0, limit),
  };
}

async function startChapter(inputs: VerifiedChapterInput[]) {
  const fixture = createRecordingFixture();
  const { db, tables } = fixture;
  const get = db.get;
  const query = db.query;
  db.get = async (id) => structuredClone(await get(id));
  db.query = (table) => {
    const base = immutableRows(query(table));
    if (table !== "chapterTurnJobs") return base;
    return {
      ...base,
      withIndex(index, build) {
        if (index !== "by_illustration_key") return base.withIndex(index, build);
        let key: unknown;
        base.withIndex(index, (range) =>
          build({
            ...range,
            eq(field, value) {
              expect(field).toBe("illustration.key");
              key = value;
              return this;
            },
          }),
        );
        const collect = async () =>
          structuredClone(
            (await base.collect()).filter(({ illustration }) => {
              return (
                typeof illustration === "object" &&
                illustration !== null &&
                Reflect.get(illustration, "key") === key
              );
            }),
          );
        return {
          ...base,
          collect,
          take: async (limit) => (await collect()).slice(0, limit),
          first: async () => (await collect())[0] ?? null,
        };
      },
    };
  };
  Object.assign(db, {
    normalizeId: (table: string, id: string) =>
      tables[table]?.some(({ _id }) => _id === id) ? id : null,
  });
  for (const context of [fixture.caller, fixture.recipient]) {
    await fixture.runMutation(() =>
      devices.register._handler(context, { environment: "test", platform: "ios" }),
    );
  }

  const call = {
    _id: scope.callId,
    schemaVersion: 1,
    ...scope,
    version: 8,
    authorityRevision: 4,
    open: true,
    status: "ACTIVE",
    consentGrantId: GRANT_ID,
    consentGrantVersion: 2,
  };
  const chapter = {
    _id: scope.chapterId,
    schemaVersion: 1,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    version: 6,
    status: "STORY_ACTIVE",
  };
  const binding = {
    environment: scope.environment,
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
    _id: scope.recordingId,
    schemaVersion: 1,
    callId: call._id,
    chapterId: chapter._id,
    version: 3,
    phase: "recording",
    startedAt,
    startAuthorityRevision: call.authorityRevision,
    binding,
  };
  const connections = { remote: "PA_remote_fixture", child: "PA_child_fixture" };
  const choices = [
    { category: "character", optionId: "character-moon-cat" },
    { category: "setting", optionId: "setting-cloud-garden" },
    { category: "problem", optionId: "problem-lost-stars" },
    { category: "tone", optionId: "tone-cozy" },
    { category: "visualFormat", optionId: "visual-format-picture-book" },
  ].map((choice, index) => ({
    ...choice,
    sequence: index + 1,
    decidedAt: startedAt + index + 1,
    role: index % 2 === 0 ? "child" : "remote",
  }));
  const setup = {
    _id: "setup",
    ...scope,
    phase: "locked",
    binding,
    lockedAt: startedAt + 10,
    seed: Object.fromEntries(choices.map(({ category, optionId }) => [category, optionId])),
    choices,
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
    openedAt: setup.lockedAt,
    expiresAt: startedAt + 30_000,
    version: 1,
  };
  const segments = inputs.map(({ binding: { segmentId, role, source, trackSid } }) => ({
    _id: segmentId,
    chapter: binding,
    recordingId: recording._id,
    role,
    source,
    participantSid: connections[role],
    trackSid,
    publishedAt: startedAt,
    confirmedAt: startedAt,
    open: true,
    stopRequested: false,
  }));
  Object.assign(tables, {
    callSessions: [call],
    chapters: [{ ...chapter, status: "RECORDING_STARTING" }],
    chapterRecordings: [recording],
    chapterSetupStates: [setup],
    chapterBatons: [baton],
    chapterSegments: segments,
  });
  const internal = fixture.asAdult(null);
  const invoke = (handler: Handlers[string], args: unknown) =>
    fixture.runMutation(() => handler._handler(internal, args));
  expect(await invoke(credits.reserveRecordedChapter, { callId: call._id })).toBe(true);
  await db.patch(chapter._id, { status: chapter.status });
  await db.patch(GRANT_ID, {
    scopes: ["child_session", "chapter_capture", "submitted_turn_processing", "private_replay"],
  });
  function live(role: "remote" | "child") {
    return {
      environment: "test",
      call,
      chapter,
      recording,
      connections,
      role,
      profile: { ageBand: "6-8" },
      room: { binding, media: binding, provision },
    };
  }
  authority.setup.mockReturnValue(setup);
  authority.live.mockImplementation(() => live("remote"));
  authority.participant.mockImplementation((_ctx, _env, _device, _call, sid: string) =>
    live(sid === connections.remote ? "remote" : "child"),
  );
  const event = {
    schemaVersion: 1,
    setupId: setup._id,
    callId: call._id,
    chapterId: chapter._id,
    callVersion: call.version,
    chapterVersion: chapter.version,
    authorityRevision: call.authorityRevision,
  };
  for (const { category, optionId, sequence, decidedAt, role } of choices) {
    await db.insert("chapterSetupEvents", {
      ...event,
      chapterVersion: chapter.version - 2,
      kind: "seed_choice",
      batonVersion: 0,
      category,
      optionId,
      sequence,
      role,
      occurredAt: decidedAt,
      recordingOffsetMs: decidedAt - startedAt,
    });
  }
  for (const [index, kind] of ["seed_lock", "baton_open"].entries()) {
    await db.insert("chapterSetupEvents", {
      ...event,
      chapterVersion: chapter.version - 1 + index,
      kind,
      sequence: 6 + index,
      batonVersion: index,
      role: "remote",
      occurredAt: setup.lockedAt,
      recordingOffsetMs: setup.lockedAt - startedAt,
    });
  }
  async function submit(role: "remote" | "child", at: number, requestNumber: number) {
    const context = role === "remote" ? fixture.caller : fixture.recipient;
    const command = (kind: string, id: number) =>
      fixture.runMutation(() =>
        turnHandlers.command._handler(context, {
          callId: call._id,
          participantSid: connections[role],
          command: kind,
          requestId: request(id),
          expectedCallVersion: call.version,
          expectedAuthorityRevision: call.authorityRevision,
          expectedChapterVersion: chapter.version,
          expectedBatonVersion: tables.chapterBatons[0].version,
        }),
      );
    vi.setSystemTime(at - 500);
    expect(await command("start", requestNumber)).toMatchObject({ phase: "capturing" });
    vi.setSystemTime(at);
    expect(await command("submit", requestNumber + 1)).toMatchObject({ phase: "processing" });
    const job = tables.chapterTurnJobs.at(-1);
    if (!job || typeof job.turnId !== "string" || typeof job.batonVersion !== "number")
      throw new Error("Turn submission did not save its seal");
    return { jobId: job._id, turnId: job.turnId, sealedBatonVersion: job.batonVersion };
  }

  async function closeChapter() {
    const teardown = { stoppedAt, shutdownIntentId: "shutdown", revocationRequestId: "revoke" };
    authority.inputs.mockImplementation(async () => structuredClone(inputs));
    authority.teardown.mockResolvedValue(teardown);
    vi.setSystemTime(stoppedAt);
    await fixture.runMutation(() =>
      lockTurnsAtHardEnd(internal, call, chapter, recording, stoppedAt - 1),
    );
    await db.patch(call._id, {
      open: false,
      status: "ENDED",
      version: call.version + 1,
      authorityRevision: call.authorityRevision + 1,
    });
    await db.patch(chapter._id, { status: "FINALIZING", version: chapter.version + 1 });
    await db.patch(recording._id, {
      phase: "stopped",
      version: recording.version + 1,
      stoppedAt,
      finalizationDueAt: stoppedAt,
      revocation: { status: "confirmed" },
    });
    expect(await invoke(finalization.reconcile, { recordingId: recording._id })).toBe("stopped");
    expect(tables.chapterReplayBoundaries).toHaveLength(1);
    expect(tables.chapterCompositionOutbox).toMatchObject([{ status: "PENDING", attempt: 0 }]);
  }

  const transport = routeWorkerRequests(
    router,
    { chapterTurns: turnHandlers, chapterComposition: compositionHandlers },
    invoke,
  );
  const readClosedIllustration = (boundaryId: string, sceneId: string) =>
    readReplaySceneIllustration(internal, boundaryId, sceneId, Date.now());
  return {
    tables,
    db,
    submit,
    invoke,
    transport,
    closeChapter,
    connections,
    readClosedIllustration,
  };
}

it("publishes the saved approved WebP in a committed replay after a lost commit reply", async () => {
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("NODE_ENV", "test");
  const sandbox = await createIllustrationReplaySandbox();
  try {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(startedAt);
    const offline = vi.fn<typeof fetch>(async () => {
      throw new Error("Unexpected external network access");
    });
    vi.stubGlobal("fetch", offline);
    for (const [name, value] of Object.entries({
      AI_MODE: "mock",
      FFREPORT: undefined,
      CONVEX_SITE_URL: site,
      R2_BUCKET_PRIVATE: undefined,
      CHAPTER_TURN_PROCESSING: "synthetic",
      CHAPTER_TURN_WORKER_SECRET: "synthetic-turn-service-credential",
      CHAPTER_COMPOSITION_WORKER_SECRET: compositionSecret,
      STORYTIME_REPLAY_ROOT: sandbox.privateRoot,
      STORYTIME_SYNTHETIC_TURN_SOURCE_ROOT: sandbox.sourceRoot,
      [storeEnvironment]: sandbox.localIllustrationStore.expectedId,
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

    const inputs = await createReplayInputs(sandbox, scope);
    const chapter = await startChapter(inputs);
    const { db, tables, transport } = chapter;
    const seal = await chapter.submit("remote", approvedAt, 201);
    const { jobId, ...submitted } = seal;
    const sampleRate = 8_000;
    const pcm = Buffer.alloc(500 * 8 * 2);
    for (let sample = 0; sample < pcm.length / 2; sample++) {
      pcm.writeInt16LE(((sample + 4_000) % 2048) - 1024, sample * 2);
    }
    await seedSyntheticTurnSource(
      sandbox.sourceRoot,
      {
        ...submitted,
        status: "submitted",
        authorityRevision: 4,
        track: {
          environment: scope.environment,
          callId: scope.callId,
          chapterId: scope.chapterId,
          recordingId: scope.recordingId,
          segmentId: "remote-microphone",
          speaker: "remote",
          participantSid: chapter.connections.remote,
          trackSid: "TR_remote-microphone",
        },
        startMs: 500,
        endMs: 1_000,
      },
      { firstSampleAtMs: 500, sampleRate, pcm },
    );
    await runTurnUntilSaved(transport, bootWorker);
    const saved = await db.get(jobId);
    if (!saved) throw new Error("Approved turn settlement is missing");
    const original = chapterIllustrationRequests.confirm.shape.image.parse(saved.illustration);
    expect(original).toMatchObject({
      sha256: approvedSha256,
      byteLength: 206,
      contentType: "image/webp",
    });
    expect(saved).toMatchObject({
      status: "published",
      illustrationLocalStoreId: sandbox.localIllustrationStore.expectedId,
    });
    const approvedBytes = await sandbox.contents(original);
    expect(digest(approvedBytes)).toBe(original.sha256);
    expect(approvedBytes).toHaveLength(original.byteLength);

    vi.stubEnv("CHAPTER_TURN_PROCESSING", "sample");
    const catalogue = await chapter.submit("child", catalogueAt, 203);
    await chapter.invoke(turnHandlers.claim, { jobId: catalogue.jobId });
    await chapter.invoke(turnHandlers.complete, { jobId: catalogue.jobId, attempt: 1 });
    expect(tables.chapterTurnScenes).toMatchObject([
      { version: 1, turnId: seal.turnId, illustrationJobId: jobId, fallback: false },
      { version: 2, turnId: catalogue.turnId, fallback: false },
    ]);
    expect(tables.chapterTurnScenes[1]).not.toHaveProperty("illustrationJobId");
    await chapter.closeChapter();

    const boundary = structuredClone(tables.chapterReplayBoundaries[0]);
    const publicationState = () =>
      structuredClone({
        chapters: tables.chapters,
        jobs: tables.chapterCompositionOutbox,
        writes: tables.chapterCompositionWrites,
        publications: tables.chapterReplayPublications,
        readyAudits: tables.auditLogs.filter(({ action }) => action === "chapter.replay.ready"),
      });
    let firstCommitState: ReturnType<typeof publicationState> | undefined;
    const commits: { body: string; result: unknown }[] = [];
    const queue = createChapterCompositionClient(site, compositionSecret, async (url, init) => {
      const command = chapterCompositionCommandSchema.parse(JSON.parse(String(init?.body)));
      if (command.op === "commit" && commits.length === 0) {
        expect(tables.chapters[0]).toMatchObject({
          status: "COMPOSING",
          version: Number(boundary.chapterVersion) + 1,
        });
        expect(tables.chapterCompositionOutbox[0]).toMatchObject({ stageVerified: true });
        expect(tables.chapterReplayPublications).toEqual([]);
      }
      const response = await transport(url, init);
      if (command.op === "commit") {
        commits.push({ body: String(init?.body), result: await response.clone().json() });
        if (commits.length === 1 && commits[0].result === true) {
          firstCommitState = publicationState();
          await response.body?.cancel();
          return new Response(null, { status: 503 });
        }
      }
      return response;
    });
    const signal = AbortSignal.timeout(45_000);
    const claimed = await queue.execute({ op: "claim" }, signal);
    if (!claimed) throw new Error("Sealed chapter was not claimable");
    expect(claimed.source.ledger).toEqual(boundary.ledger);
    expect(claimed.source.verifiedSegments).toEqual(boundary.inputs);
    expect(claimed.source.assets).toEqual([]);
    expect(buildChapterManifest(claimed.source)).toEqual({
      status: "rejected",
      code: "asset_conflict",
    });
    expect(claimed.scenes).toMatchObject([
      {
        turnId: seal.turnId,
        interval: { startMs: 1_000, endMs: 2_500 },
        illustration: { image: original, localStoreId: sandbox.localIllustrationStore.expectedId },
      },
      { turnId: catalogue.turnId, interval: { startMs: 2_500, endMs: 4_000 } },
    ]);
    expect(claimed.scenes[1]).not.toHaveProperty("illustration");
    expect(tables.chapterReplayPublications).toEqual([]);
    const load = () => queue.execute({ op: "load", lease: claimed.lease }, signal);
    const beforeChecks = publicationState();
    const grant = await db.get(GRANT_ID);
    expect(grant?.scopes).toContain("private_replay");
    const lookupIllustration = () =>
      chapter.readClosedIllustration(boundary._id, tables.chapterTurnScenes[0]._id);
    expect(await lookupIllustration()).toMatchObject({ kind: "approved", image: original });
    await db.patch(GRANT_ID, {
      scopes: ["child_session", "chapter_capture", "submitted_turn_processing"],
    });
    expect(await lookupIllustration()).toEqual({ kind: "invalid" });
    await db.patch(GRANT_ID, { scopes: grant?.scopes });
    expect(await load()).toEqual(claimed);
    expect(publicationState()).toEqual(beforeChecks);
    const result = await composeClaimedChapter(
      claimed,
      {
        queue,
        storage: sandbox.storage,
        scratchRoot: sandbox.scratchRoot,
        fontPath: testFont(),
        localIllustrationStore: sandbox.localIllustrationStore,
      },
      signal,
    );
    expect(
      result,
      JSON.stringify(
        tables.chapterCompositionOutbox.map(({ status, failureCode }) => ({ status, failureCode })),
      ),
    ).toBe("published");
    expect(commits).toHaveLength(2);
    expect(commits[0].result).toBe(true);
    expect(commits[1]).toEqual(commits[0]);
    expect(publicationState()).toEqual(firstCommitState);
    expect(await queue.execute({ op: "claim" }, signal)).toBeNull();

    const ready = publicationState();
    const readyVersion = Number(boundary.chapterVersion) + 2;
    expect(ready.chapters).toMatchObject([{ status: "READY", version: readyVersion }]);
    expect(ready.jobs).toMatchObject([
      {
        status: "READY",
        attempt: 1,
        attemptId: claimed.lease.attemptId,
        chapterVersion: readyVersion,
        stageVerified: true,
        sceneSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    ]);
    expect(ready.publications).toHaveLength(1);
    expect(ready.readyAudits).toHaveLength(1);
    const command = chapterCompositionCommandSchema.parse(JSON.parse(commits[0].body));
    if (command.op !== "commit") throw new Error("Missing commit evidence");
    // A committed retry must recheck both fences without changing the saved publication.
    vi.stubEnv(storeEnvironment, "00000000-0000-4000-8000-000000000111");
    expect(await queue.execute(command, signal)).toBe(false);
    vi.stubEnv(storeEnvironment, sandbox.localIllustrationStore.expectedId);
    const pendingDeletion = await db.insert("chapterDeletionRequests", {
      chapterId: scope.chapterId,
      status: "requested",
    });
    expect(await queue.execute(command, signal)).toBe(false);
    await db.delete(pendingDeletion);
    expect(await queue.execute(command, signal)).toBe(true);
    expect(publicationState()).toEqual(firstCommitState);
    const { finalObjects, receipt } = command.verification;
    expect(command.verification).toMatchObject({
      status: "verified",
      decoded: true,
      captionCueCount: 2,
    });
    expect(ready.publications[0]).toMatchObject({
      ...finalObjects,
      chapterVersion: readyVersion,
      boundaryId: boundary._id,
      jobId: claimed.lease.jobId,
      manifestSha256: receipt.manifestSha256,
    });

    const attemptPrefix = "composition-assets/test/" + claimed.lease.attemptId + "/";
    async function readAsset(name: string) {
      const object = await sandbox.storage.head(attemptPrefix + name);
      if (!object) throw new Error("Missing registered attempt asset " + name);
      expect(ready.writes.filter(({ objectKey }) => objectKey === object.key)).toMatchObject([
        { objectVersion: object.version, sha256: object.sha256, sizeBytes: object.byteLength },
      ]);
      return { object, bytes: await sandbox.contents(object) };
    }

    const approved = await readAsset("1.webp");
    expect(approved.object).toMatchObject({
      sha256: original.sha256,
      byteLength: original.byteLength,
    });
    expect(approved.bytes).toEqual(approvedBytes);
    expect(await sandbox.physicalVersions(original.key)).toHaveLength(1);
    expect(await sandbox.physicalVersions(approved.object.key)).toHaveLength(1);
    const png = await readAsset("2.png");
    expect(png.bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    const { objectKey: videoKey, objectVersion, sha256, sizeBytes } = finalObjects.video;
    expect(finalObjects.video).toMatchObject({
      sha256: receipt.video.sha256,
      sizeBytes: receipt.video.sizeBytes,
    });
    expect(objectVersion).not.toBe(receipt.video.objectVersion);
    const video = await sandbox.contents({
      key: videoKey,
      version: objectVersion,
      sha256,
      byteLength: sizeBytes,
    });
    expect(video).toHaveLength(sizeBytes);
    expect(digest(video)).toBe(sha256);
    expect(await sandbox.physicalVersions(videoKey)).toHaveLength(1);
    const captions = await sandbox.contents({
      key: finalObjects.captions.objectKey,
      version: finalObjects.captions.objectVersion,
      sha256: finalObjects.captions.sha256,
      byteLength: finalObjects.captions.sizeBytes,
    });
    const vtt = captions.toString("utf8");
    expect(vtt).toMatch(/^WEBVTT\b/);
    expect(vtt).toContain("00:00:01.000 --> 00:00:02.500");
    expect(vtt).toContain("00:00:02.500 --> 00:00:04.000");
    for (const scene of claimed.scenes) expect(vtt).toContain(scene.caption);

    const reference = decodeFrame(approvedBytes, "scale=16:12:flags=area");
    const approvedFrame = decodeFrame(
      video,
      "select='gte(t,1.5)',crop=720:540:144:24,scale=16:12:flags=area",
    );
    const catalogueFrame = decodeFrame(
      video,
      "select='gte(t,3)',crop=960:540:24:24,scale=16:12:flags=area",
    );
    const catalogueReference = decodeFrame(png.bytes, "scale=16:12:flags=area");
    const distance = (a: Buffer, b: Buffer) =>
      a.reduce((sum, channel, index) => sum + Math.abs(channel - b[index]), 0) / a.length;
    expect(approvedFrame).toHaveLength(reference.length);
    expect(catalogueFrame).toHaveLength(reference.length);
    expect(distance(approvedFrame, reference)).toBeLessThan(8);
    expect(distance(catalogueFrame, catalogueReference)).toBeLessThan(8);
    expect(distance(catalogueFrame, reference)).toBeGreaterThan(18);
    expect(await sandbox.scratchFiles()).toEqual([]);
    expect(offline).not.toHaveBeenCalled();
  } finally {
    await sandbox.close();
  }
}, 90_000);
