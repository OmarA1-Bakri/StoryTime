import type { HttpRouter } from "convex/server";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { afterEach, expect, it, vi } from "vitest";
import { chapterCompositionCommandSchema } from "../../../packages/validators/src/chapterComposition";
import { chapterIllustrationRequests } from "../../../packages/validators/src/chapterIllustration";
import { composeClaimedChapter } from "../../worker/src/jobs/chapterComposition";
import type { ChapterCaptureManifest } from "../../worker/src/jobs/chapterCaptureImport";
import type { VerifiedChapterInput } from "../../worker/src/jobs/chapterRetention";
import {
  runChapterCaptureBatch,
  runChapterRetentionBatch,
} from "../../worker/src/jobs/chapterRetentionLoop";
import {
  publishSyntheticStoppedCapture,
  syntheticStoppedCaptureSchema,
} from "../../worker/src/jobs/syntheticCaptureProducer";
import { createChapterCompositionClient } from "../../worker/src/providers/chapterCompositionClient";
import { createChapterRetentionClient } from "../../worker/src/providers/chapterRetentionClient";
import { LocalChapterCaptureSource } from "../../worker/src/providers/storage/ChapterCaptureSource";
import { LocalPrivateReplayStorage } from "../../worker/src/providers/storage/PrivateReplayStorage";
import { seedSyntheticTurnSource } from "../../worker/src/providers/storage/SyntheticTurnHost";
import { GET as video } from "../app/api/replay/[chapterId]/video/route";
import { POST as playback } from "../app/api/replay/[chapterId]/session/route";
import { createRawTrack } from "./e2e/paired-chapter/replay";
import { CALLER_SESSION } from "./fixtures/callDb";
import {
  cloud,
  createCaptureReplayFixture,
  installOfflineTransport,
  mediaSecret,
  origin,
  participant,
  roomSecret,
} from "./fixtures/captureReplayLifecycle";
import { quarantine, verifyPhysicalPurge } from "./fixtures/captureReplayPurge";
import {
  createIllustrationReplaySandbox,
  decodeFrame,
  digest,
  runTurnUntilSaved,
  site,
  testFont,
  type Handlers,
} from "./fixtures/illustrationReplayChain";
import { FAMILY_ID } from "./fixtures/invitationDb";
import { resetReverificationRateLimitForTests } from "../app/api/adult/reverification/rate-limit";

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
  return { api: anyApi, internal: anyApi };
});
vi.mock("@clerk/nextjs/server", () => ({
  verifyToken: async (token: string) => {
    if (!["capture.adult.jwt", "capture.server.jwt"].includes(token))
      throw new Error("Unknown synthetic token");
    const now = Math.floor(Date.now() / 1000);
    return {
      iss: "https://synthetic.example",
      sid: CALLER_SESSION,
      sub: "owner",
      azp: origin,
      iat: now - 1,
      nbf: now - 1,
      exp: now + 120,
      ...(token === "capture.server.jwt" && { aud: "convex" }),
    };
  },
  clerkClient: async () => ({
    sessions: {
      getToken: async (session: string, template: string) => {
        expect([session, template]).toEqual([CALLER_SESSION, "convex"]);
        return { jwt: "capture.server.jwt" };
      },
    },
  }),
}));

const { default: router } = await vi.importActual<{ default: HttpRouter }>("../../../convex/http");
const { bootWorker } =
  await vi.importActual<typeof import("../../worker/src/index")>("../../worker/src/index");
const retentionSecret = "synthetic-capture-replay-retention-credential";
const compositionSecret = "synthetic-capture-replay-composition-credential";
const modules = {
  recordingOps: await vi.importActual<Handlers>("../../../convex/recordingOps"),
  handoffClosure: await vi.importActual<Handlers>("../../../convex/handoffClosure"),
  chapterProvision: await vi.importActual<Handlers>("../../../convex/chapterProvision"),
  chapterAccess: await vi.importActual<Handlers>("../../../convex/chapterAccess"),
  chapterPresence: await vi.importActual<Handlers>("../../../convex/chapterPresence"),
  chapterBoundary: await vi.importActual<Handlers>("../../../convex/chapterBoundary"),
  chapterRecording: await vi.importActual<Handlers>("../../../convex/chapterRecording"),
  chapterSegments: await vi.importActual<Handlers>("../../../convex/chapterSegments"),
  chapterSetup: await vi.importActual<Handlers>("../../../convex/chapterSetup"),
  chapterTurns: await vi.importActual<Handlers>("../../../convex/chapterTurns"),
  chapterShutdown: await vi.importActual<Handlers>("../../../convex/chapterShutdown"),
  chapterFinalization: await vi.importActual<Handlers>("../../../convex/chapterFinalization"),
  chapterRetention: await vi.importActual<Handlers>("../../../convex/chapterRetention"),
  chapterComposition: await vi.importActual<Handlers>("../../../convex/chapterComposition"),
  chapterVault: await vi.importActual<Handlers>("../../../convex/chapterVault"),
  replayUsage: await vi.importActual<Handlers>("../../../convex/replayUsage"),
  chapterDeletion: await vi.importActual<Handlers>("../../../convex/chapterDeletion"),
  chapterPurge: await vi.importActual<Handlers>("../../../convex/chapterPurge"),
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

it("replays and purges a normal stopped synthetic recording from its registered capture receipts", async () => {
  const fixture = await createCaptureReplayFixture(router, modules);
  const sandbox = await createIllustrationReplaySandbox();
  try {
    const roots = {
      rootDirectory: join(sandbox.sourceRoot, "spool"),
      producerStateDirectory: join(sandbox.sourceRoot, "producer"),
    };
    const turnRoot = join(sandbox.sourceRoot, "turn");
    const encodingRoot = join(sandbox.sourceRoot, "encoding");
    await Promise.all([...Object.values(roots), turnRoot, encodingRoot].map((path) => mkdir(path)));
    for (const [name, value] of Object.entries({
      NODE_ENV: "test",
      STORYTIME_WEB_ORIGIN: origin,
      STORYTIME_CHAPTER_MEDIA_SECRET: mediaSecret,
      STORYTIME_CHAPTER_ROOM_SECRET: roomSecret,
      STORYTIME_WEB_ORIGINS: origin,
      CLERK_JWT_ISSUER_DOMAIN: "https://synthetic.example",
      CLERK_SECRET_KEY: "synthetic-capture-clerk",
      NEXT_PUBLIC_CONVEX_URL: cloud,
      REPLAY_GATEWAY_KEY: "synthetic-capture-replay-gateway-credential",
      AI_MODE: "mock",
      FFREPORT: undefined,
      CONVEX_SITE_URL: site,
      R2_BUCKET_PRIVATE: undefined,
      CHAPTER_TURN_PROCESSING: "synthetic",
      CHAPTER_TURN_WORKER_SECRET: "synthetic-capture-turn-service-credential",
      CHAPTER_RETENTION_WORKER_SECRET: retentionSecret,
      CHAPTER_COMPOSITION_WORKER_SECRET: compositionSecret,
      STORYTIME_REPLAY_ROOT: sandbox.privateRoot,
      STORYTIME_SYNTHETIC_TURN_SOURCE_ROOT: turnRoot,
      STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE: sandbox.localIllustrationStore.expectedId,
      STORYTIME_CALL_NOTIFICATIONS: undefined,
      STORYTIME_CHAPTER_COMPOSITION: undefined,
      STORYTIME_CHAPTER_CAPTURE_IMPORT: undefined,
      STORYTIME_CHAPTER_PURGE: undefined,
      STORYTIME_CHAPTER_RETENTION: undefined,
      STORYTIME_PROCESSOR_DELETION: undefined,
      STORYTIME_SYNTHETIC_PROCESSOR_RETENTION: undefined,
      STORYTIME_SYNTHETIC_CAPTURE_PRODUCER: "1",
      CHAPTER_CAPTURE_SOURCE_ROOT: roots.rootDirectory,
      CHAPTER_CAPTURE_PRODUCER_STATE_ROOT: roots.producerStateDirectory,
    }))
      vi.stubEnv(name, value);
    resetReverificationRateLimitForTests();
    let shutdownCalls = 0;
    const offline = installOfflineTransport(fixture, { onShutdown: () => ++shutdownCalls === 1 });
    const { recordingId, startedAt } = await fixture.open();
    const chapterId = fixture.row("chapters")._id;
    const callId = fixture.row("callSessions")._id;
    const reconcile = () => fixture.invoke("chapterFinalization:reconcile", { recordingId });
    const segments = structuredClone(fixture.rows("chapterSegments"));
    const captureOffset = (index: number) => 50 * (index + 1);
    const microphoneIndex = segments.findIndex(
      ({ role, source }) => role === "remote" && source === "microphone",
    );
    const microphone = segments[microphoneIndex];
    if (!microphone) throw new Error("Missing the recorded remote microphone");
    vi.setSystemTime(startedAt + 500);
    expect(await fixture.turn("start")).toMatchObject({ phase: "capturing" });
    vi.setSystemTime(startedAt + 1_000);
    expect(await fixture.turn("submit")).toMatchObject({ phase: "processing" });
    const job = fixture.row("chapterTurnJobs");
    const pcm = Buffer.alloc(500 * 8 * 2);
    const firstSubmittedSample = (500 - captureOffset(microphoneIndex)) * 8;
    for (let sample = 0; sample < pcm.length / 2; sample++) {
      pcm.writeInt16LE(((sample + firstSubmittedSample) % 2048) - 1024, sample * 2);
    }
    await seedSyntheticTurnSource(
      turnRoot,
      {
        status: "submitted",
        turnId: String(job.turnId),
        sealedBatonVersion: Number(job.batonVersion),
        authorityRevision: Number(fixture.row("chapterRecordings").startAuthorityRevision),
        startMs: 500,
        endMs: 1_000,
        track: {
          environment: "test",
          callId,
          chapterId,
          recordingId,
          segmentId: microphone._id,
          speaker: "remote",
          participantSid: participant("remote"),
          trackSid: String(microphone.trackSid),
        },
      },
      { firstSampleAtMs: 500, sampleRate: 8_000, pcm },
    );
    await runTurnUntilSaved(fixture.workerTransport, bootWorker);
    const approved = chapterIllustrationRequests.confirm.shape.image.parse(
      fixture.row("chapterTurnJobs").illustration,
    );
    expect(fixture.row("chapterTurnScenes")).toMatchObject({
      illustrationJobId: job._id,
      fallback: false,
    });
    const approvedBytes = await sandbox.contents(approved);
    expect(digest(approvedBytes)).toBe(approved.sha256);

    const signal = AbortSignal.timeout(45_000);
    const encoding = {
      ...sandbox,
      storage: new LocalPrivateReplayStorage({ rootDirectory: encodingRoot }),
    };
    const captures = await Promise.all(
      segments.map(async (segment, index) => {
        const role: ChapterCaptureManifest["role"] = segment.role === "remote" ? "remote" : "child";
        const source: ChapterCaptureManifest["source"] =
          segment.source === "camera" ? "camera" : "microphone";
        const trackSid = String(segment.trackSid);
        const { egressId, objectKeyPrefix } = segment.observation as {
          egressId: string;
          objectKeyPrefix: string;
        };
        const objectKey = objectKeyPrefix + "-output.mp4";
        const { stored, expectation } = await createRawTrack(
          encoding,
          objectKey,
          source === "microphone",
          index,
        );
        const bytes = await buffer(await encoding.storage.readPinned(stored));
        return {
          segment,
          role,
          source,
          trackSid,
          egressId,
          objectKey,
          expectation,
          bytes,
          firstSampleAt: startedAt + captureOffset(index),
        };
      }),
    );
    vi.setSystemTime(startedAt + 4_400);
    await fixture.recordingCommand("stop");
    expect(await reconcile()).toBe("waiting_teardown");
    const intentId = fixture.row("chapterShutdownIntents")._id;
    await fixture.action("chapterShutdown:process", { intentId });
    expect(fixture.row("chapterShutdownIntents")).toMatchObject({
      status: "COMPLETED",
      roomAbsentConfirmedAt: Date.now(),
    });
    await fixture.action("chapterShutdown:process", { intentId });
    expect(shutdownCalls).toBe(1);
    await fixture.action("chapterRecording:revoke", { recordingId });
    expect(fixture.row("chapterRecordings").revocation).toMatchObject({ status: "confirmed" });
    const chapterAuthorityVersion = Number(fixture.row("callSessions").authorityRevision);
    const manifests: ChapterCaptureManifest[] = [];
    for (const capture of captures) {
      const { segment, role, source, trackSid, egressId, objectKey, firstSampleAt, expectation } =
        capture;
      const file = { sizeBytes: expectation.sizeBytes, durationMs: expectation.durationMs };
      offline.files.set(trackSid, file);
      await fixture.action("chapterSegments:process", { segmentId: segment._id });
      const stopped = await fixture.db.get(segment._id);
      expect(stopped).toMatchObject({
        attempt: Number(segment.attempt) + 1,
        open: false,
        observation: { egressId, phase: "stopped", objectKey, file },
      });
      manifests.push({
        schemaVersion: 1,
        environment: "test",
        familyId: FAMILY_ID,
        callId,
        chapterId,
        recordingId,
        segmentId: segment._id,
        participantSid: String(segment.participantSid),
        trackSid,
        egressId,
        role,
        source,
        generation: Number(segment.segmentIndex) + 1,
        transportAttempt: Number(segment.attempt) + 1,
        authorityVersion: chapterAuthorityVersion,
        objectKey,
        firstSampleAt,
        expectation,
      });
    }
    expect(await reconcile()).toBe("ended");
    expect(fixture.row("chapterRecordings")).toMatchObject({
      phase: "stopped",
      stoppedAt: startedAt + 4_400,
    });
    const retentionQueue = createChapterRetentionClient(
      site,
      retentionSecret,
      fixture.workerTransport,
    );
    const page = await retentionQueue.listCapture(null, signal);
    const candidates = page.candidates.map((candidate) =>
      syntheticStoppedCaptureSchema.shape.candidate.parse(candidate),
    );
    expect(candidates).toHaveLength(4);
    const source = new LocalChapterCaptureSource({ ...roots, environment: "test" });
    async function seal(index: number) {
      const manifest = manifests[index];
      const candidate = candidates.find(({ segmentId }) => segmentId === manifest.segmentId);
      if (!candidate) throw new Error("Registered stopped candidate is missing");
      await publishSyntheticStoppedCapture(candidate, manifest, captures[index].bytes, signal);
    }
    const retain = async () => {
      expect(
        await runChapterCaptureBatch(
          { queue: retentionQueue, source, storage: sandbox.storage },
          signal,
        ),
      ).toBeNull();
      await runChapterRetentionBatch(
        {
          queue: retentionQueue,
          storage: sandbox.storage,
          scratchRoot: sandbox.scratchRoot,
          environment: "test",
        },
        signal,
      );
    };
    for (let index = 0; index < 3; index++) await seal(index);
    await retain();
    expect(fixture.rows("chapterRetentionJobs").map(({ state }) => state)).toMatchObject(
      Array.from({ length: 3 }, () => ({ status: "verified" })),
    );
    expect(await reconcile()).toBe("recovering");
    expect(fixture.rows("chapterReplayBoundaries")).toEqual([]);
    expect(fixture.rows("chapterCompositionOutbox")).toEqual([]);
    expect(fixture.rows("chapterReplayPublications")).toEqual([]);
    expect(
      await fixture.invoke("chapterVault:issuePlaybackGrant", { chapterId }, fixture.caller),
    ).toBeNull();
    await seal(3);
    await retain();
    expect(await retentionQueue.listCapture(null, signal)).toEqual({
      candidates: [],
      cursor: null,
    });
    const jobs = fixture.rows("chapterRetentionJobs");
    expect(jobs).toHaveLength(4);
    const receipts = jobs.map(({ state }) => {
      expect(state).toMatchObject({
        status: "verified",
        receipt: { evidence: { decoded: true, scratchRemoved: true } },
      });
      return (state as { receipt: VerifiedChapterInput }).receipt;
    });
    for (const manifest of manifests) {
      const retained = receipts.find(({ binding }) => binding.segmentId === manifest.segmentId);
      expect(retained).toMatchObject({
        binding: {
          recordingId,
          egressId: manifest.egressId,
          objectKey: manifest.objectKey,
          offsetMs: manifest.firstSampleAt - startedAt,
          objectVersion: expect.any(String),
        },
        evidence: {
          sha256: manifest.expectation.sha256,
          sizeBytes: manifest.expectation.sizeBytes,
        },
      });
      const ref = await sandbox.storage.head(manifest.objectKey, retained?.binding.objectVersion);
      expect(ref).toMatchObject({
        sha256: manifest.expectation.sha256,
        byteLength: manifest.expectation.sizeBytes,
      });
    }
    expect(await reconcile()).toBe("stopped");
    expect(await reconcile()).toBe("ignored");
    const boundary = fixture.row("chapterReplayBoundaries");
    expect(boundary).toMatchObject({
      recordingId,
      inputs: expect.arrayContaining(receipts),
      shutdownIntentId: intentId,
    });

    const publicationState = () =>
      structuredClone({
        chapter: fixture.row("chapters"),
        publication: fixture.row("chapterReplayPublications"),
        job: fixture.row("chapterCompositionOutbox"),
        writes: fixture.rows("chapterCompositionWrites"),
      });
    let firstCommitState: ReturnType<typeof publicationState> | undefined;
    const commits: { body: string; accepted: unknown }[] = [];
    const queue = createChapterCompositionClient(site, compositionSecret, async (input, init) => {
      const body = String(init?.body);
      const command = chapterCompositionCommandSchema.parse(JSON.parse(body));
      const response = await fixture.workerTransport(input, init);
      if (command.op === "commit") {
        commits.push({ body, accepted: await response.clone().json() });
        if (commits.length === 1) {
          firstCommitState = publicationState();
          await response.body?.cancel();
          return new Response(null, { status: 503 });
        }
      }
      return response;
    });
    const claimed = await queue.execute({ op: "claim" }, signal);
    if (!claimed) throw new Error("Normally stopped recording was not claimable for composition");
    expect(claimed.source.verifiedSegments).toEqual(boundary.inputs);
    expect(claimed.scenes).toMatchObject([{ illustration: { image: approved } }]);
    expect(
      await composeClaimedChapter(
        claimed,
        {
          queue,
          storage: sandbox.storage,
          scratchRoot: sandbox.scratchRoot,
          fontPath: testFont(),
          localIllustrationStore: sandbox.localIllustrationStore,
        },
        signal,
      ),
      JSON.stringify(fixture.rows("chapterCompositionOutbox")),
    ).toBe("published");
    expect(commits).toHaveLength(2);
    expect(commits[0].accepted).toBe(true);
    expect(commits[1]).toEqual(commits[0]);
    expect(await queue.execute({ op: "claim" }, signal)).toBeNull();
    expect(publicationState()).toEqual(firstCommitState);
    expect(fixture.row("chapters").status).toBe("READY");
    expect(
      fixture.rows("auditLogs").filter(({ action }) => action === "chapter.replay.ready"),
    ).toHaveLength(1);
    const publication = fixture.row("chapterReplayPublications");
    expect(publication).toMatchObject({ chapterId, recordingId, boundaryId: boundary._id });
    const committed = chapterCompositionCommandSchema.parse(JSON.parse(commits[0].body));
    if (committed.op !== "commit") throw new Error("Missing composition commit receipt");
    expect(committed.verification).toMatchObject({
      status: "verified",
      decoded: true,
      captionCueCount: 1,
    });

    const context = { params: Promise.resolve({ chapterId }) };
    const url = origin + "/api/replay/" + chapterId;
    const auth = { authorization: "Bearer capture.adult.jwt" };
    const session = await playback(
      new Request(url + "/session", { method: "POST", headers: auth }),
      context,
    );
    expect(session.status).toBe(200);
    const { playbackId } = await session.json();
    const headers = { ...auth, "x-storytime-playback-id": playbackId };
    const { sizeBytes, sha256 } = committed.verification.finalObjects.video;
    const split = Math.floor(sizeBytes / 2);
    const range = (start: number, end: number) =>
      video(
        new Request(url + "/video", { headers: { ...headers, Range: `bytes=${start}-${end}` } }),
        context,
      );
    const parts: Buffer[] = [];
    for (const [start, end] of [
      [0, split - 1],
      [split, sizeBytes - 1],
    ]) {
      const reply = await range(start, end);
      expect(reply.status).toBe(206);
      expect(reply.headers.get("content-type")).toBe("video/mp4");
      expect(reply.headers.get("content-range")).toBe(`bytes ${start}-${end}/${sizeBytes}`);
      expect(reply.headers.get("cache-control")).toBe("private, no-store, no-transform");
      expect(reply.headers.get("location")).toBeNull();
      parts.push(Buffer.from(await reply.arrayBuffer()));
    }
    const replay = Buffer.concat(parts);
    expect(digest(replay)).toBe(sha256);
    const expectedFrame = decodeFrame(approvedBytes, "scale=16:12:flags=area");
    const frame = decodeFrame(
      replay,
      "select='gte(t,1.5)',crop=720:540:144:24,scale=16:12:flags=area",
    );
    expect(frame).toHaveLength(expectedFrame.length);
    expect(
      frame.reduce((sum, value, i) => sum + Math.abs(value - expectedFrame[i]), 0) / frame.length,
    ).toBeLessThan(8);

    const privateKeys = [
      ...new Set([
        ...manifests.map(({ objectKey }) => objectKey),
        approved.key,
        ...fixture.rows("chapterCompositionWrites").map(({ objectKey }) => String(objectKey)),
      ]),
    ];
    await quarantine(fixture);
    for (const [start, end] of [
      [split - 1, split],
      [split, sizeBytes - 1],
    ]) {
      const denied = await range(start, end);
      expect(denied.status).toBe(403);
      expect(await denied.arrayBuffer()).toHaveProperty("byteLength", 0);
      expect(denied.headers.get("location")).toBeNull();
    }
    await verifyPhysicalPurge(fixture, sandbox, roots, manifests, privateKeys, signal);
    expect(await sandbox.scratchFiles()).toEqual([]);
    expect(offline.unexpected).toEqual([]);
  } finally {
    await sandbox.close();
  }
}, 45_000);
