import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChapterRetentionFence,
  ChapterRetentionJob,
  ChapterRetentionLease,
  VerifiedChapterInput,
} from "../../worker/src/jobs/chapterRetention";
import { GRANT_ID, PHONE_SESSION } from "./fixtures/callDb";
import {
  GUARDIAN_ID,
  ISSUED_AT,
  OWNER_ID,
  type Row,
  type TestContext,
} from "./fixtures/invitationDb";
import {
  lobby,
  presenceEvent,
  RECORDING_NOTICE_VERSION,
  request,
  setupRecordingTest,
  verificationArgs,
} from "./fixtures/recordingDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalAction: convex.internalActionGeneric,
    internalMutation: convex.internalMutationGeneric,
    internalQuery: convex.internalQueryGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

type Handler<Args, Result = unknown> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Result>;
};
type RecordingId = { recordingId: string };
type IntentId = { intentId: string };
type ShutdownLease = IntentId & { attempt: number };
type RevocationLease = RecordingId & { requestId: string; attempt: number };
type Key = { callId: string };
type Handoff = Key & {
  version: number;
  authorityRevision: number;
  handoff: { handoffId: string };
};
type Boundary = {
  environment: "test";
  callId: string;
  chapterId: string;
  chapterRoomName: string;
  remoteParticipantId: string;
  childParticipantId: string;
  supervisorParticipantId: string;
  authorityRevision: number;
};
type RetentionMetadata = Omit<
  ChapterRetentionFence["binding"],
  "offsetMs" | "role" | "source" | "familyId" | "callId" | "chapterId"
> & {
  schemaVersion: 1;
  visibility: "private";
  immutable: true;
  participantSid: string;
  transportAttempt: number;
  authorityVersion: number;
  firstSampleAt: number;
  expectation: ChapterRetentionFence["expectation"];
};

const finalization = await vi.importActual<{
  reconcile: Handler<RecordingId, string>;
  recoverDue: Handler<Record<string, never>, number>;
}>("../../../convex/chapterFinalization");
const credits = await vi.importActual<{
  reserveRecordedChapter: Handler<Key, boolean>;
  consumeStoppedChapter: Handler<Key, boolean>;
  releaseCancelledChapter: Handler<Key, boolean>;
}>("../../../convex/chapterCredits");
const capture = await vi.importActual<{
  refresh: Handler<RecordingId>;
  claimRevocationLease: Handler<RecordingId, RevocationLease | null>;
  settleRevocationResult: Handler<RevocationLease & { outcome: { kind: "confirmed" } }>;
}>("../../../convex/chapterRecording");
const captureLib = await vi.importActual<{
  closeTimedRecording: (
    ctx: TestContext,
    call: Row,
    chapter: Row,
    recording: Row,
    now: number,
    status: "ENDING",
  ) => Promise<unknown>;
}>("../../../convex/lib/chapterRecording");
const turns = await vi.importActual<{
  interruptChapterTurns: (
    ctx: TestContext,
    call: Row,
    recording: Row,
    now: number,
    terminal: boolean,
  ) => Promise<void>;
}>("../../../convex/lib/chapterTurns");
const shutdown = await vi.importActual<{
  claim: Handler<IntentId, ShutdownLease | null>;
  settle: Handler<ShutdownLease & { roomAbsent: true }>;
}>("../../../convex/chapterShutdown");
const retention = await vi.importActual<{
  admit: Handler<{ metadata: RetentionMetadata }, string | null>;
  claim: Handler<{ jobId: string }, ChapterRetentionJob | null>;
  loadLease: Handler<{ job: ChapterRetentionJob }, ChapterRetentionLease | null>;
  commit: Handler<{ fence: ChapterRetentionFence; receipt: VerifiedChapterInput }, string>;
}>("../../../convex/chapterRetention");
const handoff = await vi.importActual<{
  accept: Handler<
    Key & {
      expectedCallVersion: number;
      expectedAuthorityRevision: number;
      noticeVersion: string;
      requestId: string;
    }
  >;
  confirmHandoff: Handler<ReturnType<typeof verificationArgs>, Handoff>;
}>("../../../convex/recordingOps");
const closure = await vi.importActual<{
  claim: Handler<IntentId, ShutdownLease | null>;
  heartbeat: Handler<ShutdownLease>;
  settle: Handler<ShutdownLease & { roomAbsent: true }>;
}>("../../../convex/handoffClosure");
const media = await vi.importActual<{
  prepare: Handler<
    Key & { handoffId: string; expectedCallVersion: number; expectedAuthorityRevision: number },
    Boundary
  >;
}>("../../../convex/chapterMedia");

let fixture: Awaited<ReturnType<typeof setupRecordingTest>>;
const stoppedAt = ISSUED_AT + 10_000;
const roomSid = "RM_synthetic_finalize";
const categories = ["character", "setting", "problem", "tone", "visualFormat"] as const;

const mutate = <Args, Result>(handler: Handler<Args, Result>, args: Args) =>
  fixture.invoke(handler, fixture.internal, args);
const rows = (table: string) => fixture.db.tables[table] ?? [];
const call = () => rows("callSessions")[0];
const chapter = () => rows("chapters")[0];
const recording = () => rows("chapterRecordings")[0];
const key = (): RecordingId => ({ recordingId: recording()._id });
const reconcile = () => mutate(finalization.reconcile, key());
const movements = () => rows("chapterCreditLedger").map((entry) => entry.kind);
const wakeCount = () =>
  rows("scheduledCallJobs").filter((row) => row.functionName === "chapterFinalization:reconcile")
    .length;

beforeEach(async () => {
  fixture = await setupRecordingTest();
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("synthetic suite has no network")));
  const db = fixture.db.db;
  const get = db.get;
  db.get = async (id) => structuredClone(await get(id));
  Object.assign(db, {
    normalizeId: (table: string, value: string) =>
      rows(table).some((candidate) => candidate._id === value) ? value : null,
  });
  const query = db.query;
  db.query = (table) => {
    const result = query(table);
    if (table === "chapterRecordings") {
      return {
        ...result,
        withIndex(index, build) {
          if (index !== "by_phase_finalization_due") return result.withIndex(index, build);
          let environment: unknown;
          const indexed = result.withIndex(index, (range) =>
            build({
              ...range,
              eq(field, value) {
                if (field === "binding.environment") environment = value;
                else range.eq(field, value);
                return range;
              },
            }),
          );
          return {
            ...indexed,
            async take(limit) {
              return (await indexed.collect())
                .filter((row) => (row.binding as Boundary).environment === environment)
                .slice(0, limit);
            },
          };
        },
      };
    }
    if (table !== "chapterSetupEvents") return result;
    return {
      ...result,
      withIndex(index, range) {
        const indexed = result.withIndex(index, range);
        const eventsBySequence = async (direction: "asc" | "desc") => {
          const events = await indexed.collect();
          return events.sort(
            (a, b) => (Number(a.sequence) - Number(b.sequence)) * (direction === "asc" ? 1 : -1),
          );
        };
        return {
          ...indexed,
          async take(limit) {
            return (await eventsBySequence("asc")).slice(0, limit);
          },
          order(direction) {
            const ordered = indexed.order(direction);
            return {
              ...ordered,
              async first() {
                return (await eventsBySequence(direction))[0] ?? null;
              },
            };
          },
        };
      },
    };
  };
  await db.patch(GRANT_ID, { scopes: ["child_session", "chapter_capture", "private_replay"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function prepareRecording({ withStory = true, suspended = false, replacement = false } = {}) {
  const { db, invoke } = fixture;
  const claimed = await fixture.claim();
  const room = (await fixture.begin(claimed)) as typeof claimed & {
    roomName: string;
    roomSid: string;
    remoteIdentity: string;
    nearbyIdentity: string;
  };
  await mutate(lobby.recordPresence, presenceEvent(room, "remote"));
  const joined = await mutate(lobby.recordPresence, presenceEvent(room, "nearby"));
  const nearby = db.asAdult(GUARDIAN_ID, {
    issuer: "https://synthetic.example",
    sid: PHONE_SESSION,
    storytime_reauthenticated_at: Date.now(),
  });
  const verified = await invoke(lobby.verify, nearby, verificationArgs(joined));
  const notice = {
    callId: verified.callId,
    expectedCallVersion: verified.version,
    expectedAuthorityRevision: verified.authorityRevision,
    noticeVersion: RECORDING_NOTICE_VERSION,
  };
  await invoke(handoff.accept, db.caller, { ...notice, requestId: request(201) });
  await invoke(handoff.accept, nearby, { ...notice, requestId: request(202) });
  const committed = await invoke(
    handoff.confirmHandoff,
    nearby,
    verificationArgs(verified, request(203)),
  );
  const closureLease = await mutate(closure.claim, {
    intentId: rows("handoffClosureIntents")[0]._id,
  });
  if (!closureLease) throw new Error("fixture did not claim lobby closure");
  await mutate(closure.heartbeat, closureLease);
  await mutate(closure.settle, { ...closureLease, roomAbsent: true });
  const prepared = await mutate(media.prepare, {
    callId: committed.callId,
    handoffId: committed.handoff.handoffId,
    expectedCallVersion: committed.version,
    expectedAuthorityRevision: committed.authorityRevision,
  });
  const binding = {
    environment: prepared.environment,
    callId: prepared.callId,
    chapterId: prepared.chapterId,
    chapterRoomName: prepared.chapterRoomName,
    remoteParticipantId: prepared.remoteParticipantId,
    childParticipantId: prepared.childParticipantId,
    supervisorParticipantId: prepared.supervisorParticipantId,
    authorityRevision: prepared.authorityRevision,
    roomSid,
  };
  await db.db.patch(rows("chapterProvisionIntents")[0]._id, {
    status: "COMPLETED",
    operation: "verify",
    completedAt: ISSUED_AT,
    attempt: 1,
    roomSid,
    chapterRoomName: binding.chapterRoomName,
    remoteParticipantId: binding.remoteParticipantId,
    childParticipantId: binding.childParticipantId,
    supervisorParticipantId: binding.supervisorParticipantId,
  });
  expect(await mutate(credits.reserveRecordedChapter, { callId: call()._id })).toBe(true);
  const startCallVersion = Number(call().version);
  const startAuthorityRevision = Number(call().authorityRevision);
  await db.db.patch(call()._id, { status: "ACTIVE", version: startCallVersion + 1 });
  await db.db.patch(chapter()._id, {
    status: withStory ? "STORY_ACTIVE" : "RECORDING_STARTING",
    version: 5,
  });
  const remoteParticipantSid = "PA_synthetic_finalize_remote";
  const childParticipantSid = "PA_synthetic_finalize_child";
  const recordingId = await db.db.insert("chapterRecordings", {
    schemaVersion: 1,
    callId: call()._id,
    chapterId: chapter()._id,
    binding,
    phase: withStory ? "recording" : "starting",
    boundaryVersion: 1,
    version: 1,
    startedAt: ISSUED_AT,
    startCallVersion,
    startAuthorityRevision,
    remoteParticipantSid,
    childParticipantSid,
    activation: {
      requestId: request(204),
      status: withStory ? "confirmed" : "pending",
      attempt: withStory ? 1 : 0,
      dueAt: ISSUED_AT,
      ...(withStory && { confirmedAt: ISSUED_AT, remoteParticipantSid, childParticipantSid }),
    },
  });
  if (withStory) {
    await addStory(binding, recordingId, startAuthorityRevision);
    for (const role of ["remote", "child"] as const) {
      for (const source of ["microphone", "camera"] as const) {
        const prefix = `private/chapter-fixture/${role}-${source}`;
        await db.db.insert("chapterSegments", {
          schemaVersion: 1,
          recordingId,
          chapter: binding,
          role,
          source,
          participantSid: role === "remote" ? remoteParticipantSid : childParticipantSid,
          trackSid: `TR_${role}_${source}`,
          segmentIndex: 0,
          publishedAt: ISSUED_AT,
          stopRequested: true,
          open: false,
          startDispatched: true,
          observation: {
            egressId: `EG_${role}_${source}`,
            phase: "stopped",
            objectKeyPrefix: prefix,
            outputPath: prefix,
            objectKey: prefix + "-output",
            file: { sizeBytes: 2048, durationMs: 4_000 },
          },
          attempt: 1,
          failures: 0,
          lateRecoveryUsed: false,
        });
      }
    }
  }
  if (replacement) {
    const initial = rows("chapterSegments").find(
      (segment) => segment.role === "remote" && segment.source === "camera",
    )!;
    const { _id, _creationTime, ...segment } = initial;
    const prefix = "private/chapter-fixture/remote-camera-replaced";
    await db.db.insert("chapterSegments", {
      ...segment,
      trackSid: "TR_remote_camera_replaced",
      participantSid: "PA_synthetic_finalize_remote_rejoined",
      segmentIndex: 1,
      publishedAt: ISSUED_AT + 5000,
      observation: {
        egressId: "EG_remote_camera_replaced",
        phase: "stopped",
        objectKeyPrefix: prefix,
        outputPath: prefix,
        objectKey: prefix + "-output",
        file: { sizeBytes: 2048, durationMs: 4000 },
      },
    });
  }
  if (suspended) {
    const baton = rows("chapterBatons")[0];
    const turn = rows("chapterTurns")[0];
    const mic = rows("chapterSegments")[0];
    const startedAt = ISSUED_AT + 8;
    const start = {
      segmentId: mic._id,
      trackSid: mic.trackSid,
      participantSid: mic.participantSid,
      peerSid: childParticipantSid,
      recordingVersion: recording().version,
      callVersion: call().version,
      authorityRevision: call().authorityRevision,
      chapterVersion: chapter().version,
      startedAt,
      startOffsetMs: 8,
    };
    await db.db.patch(baton._id, { status: "CAPTURING", version: 2 });
    await db.db.patch(turn._id, { state: { kind: "capturing", capture: start } });
    await db.db.insert("chapterSetupEvents", {
      schemaVersion: 1,
      setupId: baton.setupId,
      chapterId: chapter()._id,
      callId: call()._id,
      sequence: 8,
      kind: "turn_started",
      role: "remote",
      turnId: turn._id,
      authorityRevision: start.authorityRevision,
      callVersion: start.callVersion,
      chapterVersion: start.chapterVersion,
      batonVersion: 2,
      occurredAt: startedAt,
      recordingOffsetMs: 8,
    });
    vi.setSystemTime(stoppedAt - 1);
    await db.runMutation(() =>
      turns.interruptChapterTurns(fixture.internal, call(), recording(), Date.now(), false),
    );
    expect(rows("chapterBatons")[0]).toMatchObject({ status: "LOCKED", resumeOnRecovery: true });
  }
  vi.setSystemTime(stoppedAt);
  await db.runMutation(() =>
    captureLib.closeTimedRecording(
      fixture.internal,
      call(),
      chapter(),
      recording(),
      Date.now(),
      "ENDING",
    ),
  );
  expect(wakeCount()).toBeGreaterThan(0);
}

async function addStory(binding: Boundary, recordingId: string, authorityRevision: number) {
  const db = fixture.db.db;
  const choices = categories.map((category, index) => ({
    category,
    optionId: `choice-${category}`,
    label: "synthetic choice",
    role: index % 2 ? "child" : "remote",
    sequence: index + 1,
    decidedAt: ISSUED_AT + index + 1,
  }));
  const scope = { schemaVersion: 1, callId: call()._id, chapterId: chapter()._id };
  const setupId = await db.insert("chapterSetupStates", {
    ...scope,
    binding,
    recordingId,
    choices,
    familyId: call().familyId,
    profileId: call().profileId,
    environment: "test",
    phase: "locked",
    seed: Object.fromEntries(choices.map(({ category, optionId }) => [category, optionId])),
    lockedAt: ISSUED_AT + 6,
    chapterVersion: 5,
    batonVersion: 1,
  });
  const batonId = await db.insert("chapterBatons", {
    ...scope,
    setupId,
    authorityRevision,
    status: "OPEN",
    version: 1,
    holderRole: "remote",
    holderParticipantId: binding.remoteParticipantId,
    chapterVersion: 5,
    callVersion: call().version,
    dueAt: stoppedAt + 60_000,
  });
  const turnId = await db.insert("chapterTurns", {
    ...scope,
    batonId,
    recordingId,
    role: "remote",
    speakerId: binding.remoteParticipantId,
    sequence: 1,
    openedBatonVersion: 1,
    openedAt: ISSUED_AT + 6,
    state: { kind: "open" },
  });
  await db.patch(batonId, { currentTurnId: turnId });
  const eventBase = { ...scope, setupId, authorityRevision, callVersion: call().version };
  for (const { category, optionId, label, role, sequence, decidedAt } of choices) {
    await db.insert("chapterSetupEvents", {
      ...eventBase,
      kind: "seed_choice",
      category,
      optionId,
      label,
      role,
      sequence,
      chapterVersion: 3,
      batonVersion: 0,
      occurredAt: decidedAt,
      recordingOffsetMs: decidedAt - ISSUED_AT,
    });
  }
  await db.insert("chapterSetupEvents", {
    ...eventBase,
    sequence: 6,
    kind: "seed_lock",
    role: "remote",
    chapterVersion: 4,
    batonVersion: 0,
    occurredAt: ISSUED_AT + 6,
    recordingOffsetMs: 6,
  });
  await db.insert("chapterSetupEvents", {
    ...eventBase,
    sequence: 7,
    kind: "baton_open",
    role: "remote",
    chapterVersion: 5,
    batonVersion: 1,
    occurredAt: ISSUED_AT + 6,
    recordingOffsetMs: 6,
  });
}

async function confirmRoom() {
  const count = wakeCount();
  const lease = await mutate(shutdown.claim, { intentId: rows("chapterShutdownIntents")[0]._id });
  if (!lease) throw new Error("fixture did not claim exact shutdown");
  await mutate(shutdown.settle, { ...lease, roomAbsent: true });
  expect(wakeCount()).toBe(count + 1);
}

async function confirmRevocation() {
  const count = wakeCount();
  const lease = await mutate(capture.claimRevocationLease, key());
  if (!lease) throw new Error("fixture did not claim revocation");
  await mutate(capture.settleRevocationResult, { ...lease, outcome: { kind: "confirmed" } });
  expect(wakeCount()).toBe(count + 1);
}

async function confirmStopped() {
  const count = wakeCount();
  await mutate(capture.refresh, key());
  expect(recording()).toMatchObject({ phase: "stopped" });
  expect(wakeCount()).toBe(count + 1);
}

async function teardown() {
  await confirmStopped();
  await confirmRevocation();
  await confirmRoom();
  expect(await reconcile()).toBe("ended");
}

async function verifyInputs(omitLast = false, skip = 0) {
  const segments = rows("chapterSegments");
  for (const [index, segment] of segments.entries()) {
    if (index < skip) continue;
    if (omitLast && index === segments.length - 1) break;
    const evidence = segment.observation as { egressId: string; objectKey: string };
    const kind = segment.source === "microphone" ? "audio" : "video";
    const generation = Number(segment.segmentIndex) + 1;
    const admitted = await mutate(retention.admit, {
      metadata: {
        schemaVersion: 1,
        environment: "test",
        visibility: "private",
        immutable: true,
        recordingId: recording()._id,
        segmentId: segment._id,
        participantSid: String(segment.participantSid),
        trackSid: String(segment.trackSid),
        egressId: evidence.egressId,
        generation,
        transportAttempt: 1,
        authorityVersion: Number(call().authorityRevision),
        objectKey: evidence.objectKey,
        objectVersion: `object-version-${index}`,
        firstSampleAt: ISSUED_AT + (generation === 1 ? 1_000 : 5_000),
        expectation: {
          kind,
          codec: kind === "audio" ? "opus" : "h264",
          container: "matroska",
          timebase: "1/1000",
          durationMs: 4_000,
          durationToleranceMs: 0,
          sizeBytes: 2048,
          sha256: String(index + 1).repeat(64),
        },
      },
    });
    if (!admitted) throw new Error("fixture did not admit private input");
    const job = await mutate(retention.claim, { jobId: admitted });
    if (!job) throw new Error("fixture did not claim private input");
    const lease = await mutate(retention.loadLease, { job });
    if (!lease) throw new Error("fixture did not load private input");
    const { expiresAt, authorityVersion, binding, expectation } = lease;
    const wakeBefore = wakeCount();
    expect(
      await mutate(retention.commit, {
        fence: { job, expiresAt, authorityVersion, binding, expectation },
        receipt: {
          schemaVersion: 1,
          binding,
          evidence: {
            ...expectation,
            schemaVersion: 1,
            status: "verified",
            streamCount: 1,
            decoded: true,
            scratchRemoved: true,
            expectedDurationMs: expectation.durationMs,
          },
        },
      }),
    ).toBe("committed");
    expect(wakeCount()).toBe(wakeBefore + 1);
  }
}

describe("chapter finalization", () => {
  it("closes once after independent evidence and atomically settles four verified inputs", async () => {
    await prepareRecording({ replacement: true });
    const { version, authorityRevision } = call();
    await confirmRoom();
    expect(await reconcile()).toBe("waiting_teardown");
    expect(call()).toMatchObject({ status: "ENDING", open: true, version });
    await confirmRevocation();
    expect(await reconcile()).toBe("ended");
    expect(call()).toMatchObject({
      status: "ENDED",
      open: false,
      endedAt: stoppedAt,
      version: Number(version) + 1,
      authorityRevision,
    });
    expect(await reconcile()).toBe("recovering");
    expect(movements()).toEqual(["RESERVE"]);
    await verifyInputs(true);
    expect(await reconcile()).toBe("recovering");
    await verifyInputs(false, 4);
    expect(await Promise.all([reconcile(), reconcile()])).toEqual(["stopped", "ignored"]);
    expect(chapter().status).toBe("STOPPED");
    expect(rows("chapterReplayBoundaries")).toEqual([
      expect.objectContaining({
        callVersion: call().version,
        recordingVersion: recording().version,
        ledger: expect.objectContaining({ closedSequence: 9, events: expect.any(Array) }),
        inputs: expect.arrayContaining([
          expect.objectContaining({
            binding: expect.objectContaining({ offsetMs: 1000 }),
          }),
          expect.objectContaining({
            binding: expect.objectContaining({
              offsetMs: 5000,
              generation: 2,
              trackSid: "TR_remote_camera_replaced",
            }),
          }),
        ]),
      }),
    ]);
    expect(rows("chapterReplayBoundaries")[0].inputs).toHaveLength(5);
    expect(rows("chapterCompositionOutbox")).toEqual([
      expect.objectContaining({
        kind: "COMPOSE_REPLAY",
        status: "PENDING",
        boundaryId: rows("chapterReplayBoundaries")[0]._id,
      }),
    ]);
    expect(movements()).toEqual(["RESERVE", "CONSUME"]);
    expect(rows("chapterCreditAccounts")[0]).toMatchObject({ reserved: 0, consumed: 1 });
    expect(rows("entitlements")[0].remainingAdventureCredits).toBe(0);
    expect(rows("auditLogs").filter((row) => row.action === "chapter.call.ended")).toHaveLength(1);
    expect(await mutate(credits.consumeStoppedChapter, { callId: call()._id })).toBe(true);
    expect(movements()).toEqual(["RESERVE", "CONSUME"]);
  });

  it("keeps a dispatched null-key stream in recovery after stop, revocation and room absence", async () => {
    await prepareRecording();
    const last = rows("chapterSegments").at(-1)!;
    await fixture.db.db.patch(last._id, {
      observation: { ...(last.observation as object), objectKey: null, file: null },
    });
    await teardown();
    await verifyInputs(true);
    expect(await reconcile()).toBe("recovering");
    expect(chapter().status).toBe("RECOVERING");
    expect(rows("chapterCompositionOutbox")).toHaveLength(0);
    expect(movements()).toEqual(["RESERVE"]);
    await fixture.db.db.patch(chapter()._id, { status: "STOPPED" });
    expect(await mutate(credits.consumeStoppedChapter, { callId: call()._id })).toBe(false);
    await fixture.db.db.patch(chapter()._id, { status: "CANCELLED" });
    expect(await mutate(credits.releaseCancelledChapter, { callId: call()._id })).toBe(false);
  });

  it("seals a stop after suspension only after the interrupted baton loses its resume authority", async () => {
    await prepareRecording({ suspended: true });
    expect(rows("chapterSetupEvents").at(-1)).toMatchObject({
      kind: "baton_locked",
      reason: "interrupted",
    });
    await teardown();
    await verifyInputs();
    const baton = rows("chapterBatons")[0];
    await fixture.db.db.patch(baton._id, { resumeOnRecovery: true, dueAt: Date.now() + 1 });
    expect(await reconcile()).toBe("recovering");
    expect(movements()).toEqual(["RESERVE"]);
    await fixture.db.db.patch(baton._id, { resumeOnRecovery: undefined, dueAt: undefined });
    expect(await reconcile()).toBe("stopped");
    expect(movements()).toEqual(["RESERVE", "CONSUME"]);
  });

  it.each([0, 1])(
    "uses the actual stopped time for a reviewed ending with %i ms of display",
    async (duration) => {
      await prepareRecording();
      const db = fixture.db.db;
      const { _id, _creationTime, ...lock } = rows("chapterSetupEvents").at(-1)!;
      const sequence = Number(lock.sequence);
      await db.insert("chapterSetupEvents", {
        ...lock,
        sequence,
        kind: "chapter_ending",
        role: "remote",
        turnId: undefined,
        reason: undefined,
      });
      await db.patch(_id, { sequence: sequence + 1 });
      await db.insert("chapterTurnScenes", {
        schemaVersion: 1,
        chapterId: chapter()._id,
        source: "reviewed_ending",
        sampleVersion: 1,
        publishedAt: stoppedAt,
        version: 1,
        art: "stars",
        caption: "Synthetic ending",
        fallback: false,
      });
      await db.insert("chapterSetupEvents", {
        ...lock,
        sequence: sequence + 2,
        kind: "scene_published",
        role: "remote",
        sceneVersion: 1,
        turnId: undefined,
        reason: undefined,
      });
      vi.setSystemTime(stoppedAt + duration);
      await teardown();
      await verifyInputs();
      expect(await reconcile()).toBe(duration === 0 ? "recovering" : "stopped");
      expect(movements()).toEqual(duration === 0 ? ["RESERVE"] : ["RESERVE", "CONSUME"]);
      if (duration > 0)
        expect(rows("chapterReplayBoundaries")[0].stoppedAt).toBe(stoppedAt + duration);
    },
  );

  it("rejects stale revocation and the completed receipt of a different room", async () => {
    await prepareRecording();
    await confirmStopped();
    const lease = await mutate(capture.claimRevocationLease, key());
    if (!lease) throw new Error("fixture did not claim revocation");
    await mutate(capture.settleRevocationResult, {
      ...lease,
      attempt: lease.attempt - 1,
      outcome: { kind: "confirmed" },
    });
    await confirmRoom();
    expect(await reconcile()).toBe("waiting_teardown");
    await mutate(capture.settleRevocationResult, { ...lease, outcome: { kind: "confirmed" } });
    const intent = rows("chapterShutdownIntents")[0];
    await fixture.db.db.patch(intent._id, { roomSid: "RM_wrong_finalize" });
    expect(await reconcile()).toBe("waiting_teardown");
    expect(call()).toMatchObject({ status: "ENDING", open: true });
    expect(movements()).toEqual(["RESERVE"]);
  });

  it.each(["gap", "unresolvedJob", "deletion", "revocation"] as const)(
    "holds verified inventory when %s fences settlement",
    async (fence) => {
      await prepareRecording();
      await teardown();
      await verifyInputs();
      if (fence === "gap") {
        await fixture.db.db.patch(rows("chapterSetupEvents")[2]._id, { sequence: 10 });
      } else if (fence === "unresolvedJob") {
        await fixture.db.db.insert("chapterTurnJobs", {
          chapterId: chapter()._id,
          callId: call()._id,
          environment: "test",
          turnId: rows("chapterTurns")[0]._id,
          status: "running",
          dueAt: Date.now(),
        });
      } else if (fence === "deletion") {
        await fixture.db.db.insert("dataRemovalRequests", {
          requestedByUserId: OWNER_ID,
          scope: "account",
          status: "processing",
          requestedAt: Date.now(),
        });
      } else {
        await fixture.db.db.patch(GRANT_ID, { status: "WITHDRAWN", version: 3 });
      }
      expect(await reconcile()).toBe("recovering");
      expect(call()).toMatchObject({ status: "ENDED", open: false });
      expect(chapter().status).toBe("RECOVERING");
      expect(rows("chapterReplayBoundaries")).toHaveLength(0);
      expect(rows("chapterCompositionOutbox")).toHaveLength(0);
      expect(movements()).toEqual(["RESERVE"]);
    },
  );

  it("rolls back STOPPED, snapshot, outbox and consumption when settlement is denied", async () => {
    await prepareRecording();
    await teardown();
    await verifyInputs();
    const plan = rows("entitlements")[0];
    await fixture.db.db.patch(plan._id, { remainingAdventureCredits: 0 });
    const before = fixture.db.snapshot();
    await expect(reconcile()).rejects.toThrow("chapter_credit_consume_denied");
    expect(fixture.db.snapshot()).toEqual(before);
    await fixture.db.db.patch(plan._id, { remainingAdventureCredits: 1 });
    expect(await reconcile()).toBe("stopped");
  });

  it("cancels and releases a stopped pre-dispatch recording in one transaction", async () => {
    await prepareRecording({ withStory: false });
    await teardown();
    const account = rows("chapterCreditAccounts")[0];
    await fixture.db.db.patch(account._id, { reserved: 0 });
    const before = fixture.db.snapshot();
    await expect(reconcile()).rejects.toThrow("chapter_credit_release_denied");
    expect(fixture.db.snapshot()).toEqual(before);
    await fixture.db.db.patch(account._id, { reserved: 1 });
    expect(await Promise.all([reconcile(), reconcile()])).toEqual(["cancelled", "ignored"]);
    expect(chapter().status).toBe("CANCELLED");
    expect(rows("chapterCompositionOutbox")).toHaveLength(0);
    expect(movements()).toEqual(["RESERVE", "RELEASE"]);
    expect(rows("entitlements")[0].remainingAdventureCredits).toBe(1);
  });

  it("re-arms a lost wake and recovers an interrupted revocation lease on a stopped recording", async () => {
    await prepareRecording();
    await confirmStopped();
    await confirmRoom();
    const lease = await mutate(capture.claimRevocationLease, key());
    if (!lease) throw new Error("fixture did not claim revocation");
    await fixture.db.db.patch(recording()._id, { finalizationDueAt: undefined });
    vi.setSystemTime(stoppedAt + 31_000);
    const before = wakeCount();
    expect(await mutate(finalization.recoverDue, {})).toBe(1);
    expect(wakeCount()).toBe(before + 1);
    expect(await mutate(finalization.recoverDue, {})).toBe(0);
    expect(await reconcile()).toBe("waiting_teardown");
    expect(recording().revocation).toMatchObject({ status: "pending", attempt: lease.attempt });
    await mutate(capture.settleRevocationResult, { ...lease, outcome: { kind: "confirmed" } });
    expect(recording().revocation).toMatchObject({ status: "pending", attempt: lease.attempt });
    await confirmRevocation();
    expect(await reconcile()).toBe("ended");
    expect(await reconcile()).toBe("recovering");
    expect(movements()).toEqual(["RESERVE"]);
  });
});
