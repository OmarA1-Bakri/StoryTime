import type {
  ChapterRoomAdmissionRequest,
  ChapterRoomSettlementRequest,
} from "@storytime/validators/src/chapterRoomAdmission";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PHONE_SESSION } from "./fixtures/callDb";
import { GUARDIAN_ID, type TestContext } from "./fixtures/invitationDb";
import {
  RECORDING_NOTICE_VERSION,
  presenceEvent,
  request,
  setupRecordingTest,
  verificationArgs,
} from "./fixtures/recordingDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    action: convex.actionGeneric,
    internalAction: convex.internalActionGeneric,
    internalMutation: convex.internalMutationGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

type Handler<Args, Output = unknown> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Output>;
  isInternal?: boolean;
  isPublic?: boolean;
};

type Room = {
  roomName: string;
  roomSid: string;
  remoteIdentity: string;
  nearbyIdentity: string;
};
type LobbyResult = {
  callId: string;
  status: string;
  version: number;
  authorityRevision: number;
};
type CallRow = {
  _id: string;
  status: string;
  open: boolean;
  version: number;
  authorityRevision: number;
};
type ChapterRow = { _id: string; status: string; version: number };
type RecordingRow = {
  _id: string;
  phase: string;
  boundaryVersion: number;
  remoteParticipantSid: string;
  childParticipantSid: string;
  binding: Record<string, unknown>;
  activation: { status: string; attempt: number; requestId: string };
};
type SegmentRow = {
  _id: string;
  recordingId: string;
  chapter: Record<string, unknown>;
  role: "remote" | "child";
  source: "camera" | "microphone";
  participantSid: string;
  trackSid: string;
  segmentIndex: number;
  publishedAt: number;
  stopRequested: boolean;
  open: boolean;
  startDispatched: boolean;
  observation: {
    egressId: string;
    phase: "active";
    objectKeyPrefix: string;
    outputPath: string;
    objectKey: null;
    file: null;
  };
  confirmedAt: number;
  attempt: number;
  failures: number;
  lateRecoveryUsed: boolean;
};
type SetupView = {
  callId: string;
  version: number;
  authorityRevision: number;
  chapterVersion: number;
  role: "remote" | "child";
  phase: "choosing" | "confirming" | "locked";
  actor: "remote" | "child";
  category: "character" | "setting" | "problem" | "tone" | "visualFormat" | null;
  options: Array<{ id: string; label: string }>;
  choices: Array<{
    category: "character" | "setting" | "problem" | "tone" | "visualFormat";
    optionId: string;
    label: string;
    role: "remote" | "child";
  }>;
  batonVersion: number;
  continuation?: { chapterNumber: number; title: string; summary: string };
};
type ReadArgs = { callId: string; participantSid: string };
type Command = {
  callId: string;
  participantSid: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  expectedChapterVersion: number;
  requestId: string;
  command: "choose" | "lock";
  optionId?: string;
};

const lobbyApi = await vi.importActual<{
  recordPresence: Handler<Record<string, unknown>, LobbyResult & Room>;
  verify: Handler<Record<string, unknown>, LobbyResult & Room>;
}>("../../../convex/adultLobby");
const recordingOps = await vi.importActual<{
  accept: Handler<Record<string, unknown>, { acceptanceId: string }>;
  confirmHandoff: Handler<
    Record<string, unknown>,
    LobbyResult & { chapterId: string; handoff: { handoffId: string } }
  >;
}>("../../../convex/recordingOps");
const closure = await vi.importActual<{
  claim: Handler<{ intentId: string }, { intentId: string; attempt: number } | null>;
  settle: Handler<{ intentId: string; attempt: number; roomAbsent: boolean }, null>;
}>("../../../convex/handoffClosure");
type ProvisionLease = { intentId: string; attempt: number };
const provision = await vi.importActual<{
  claim: Handler<{ intentId: string }, (ProvisionLease & { kind: "prepare" }) | null>;
  dispatchPrepare: Handler<ProvisionLease, ChapterRoomAdmissionRequest | null>;
  admitPrepare: Handler<ChapterRoomAdmissionRequest, { admitted: boolean }>;
  settlePrepare: Handler<ChapterRoomSettlementRequest, boolean>;
  complete: Handler<ProvisionLease, { kind: string }>;
}>("../../../convex/chapterProvision");
const presence = await vi.importActual<{
  ingest: Handler<Record<string, unknown>, boolean>;
}>("../../../convex/chapterPresence");
const boundary = await vi.importActual<{
  command: Handler<Record<string, unknown>, Record<string, unknown> | null>;
}>("../../../convex/chapterBoundary");
type RecordingView = {
  callId: string;
  version: number;
  authorityRevision: number;
  boundaryVersion: number;
  role: "remote" | "child";
  phase: string;
  canPublish: boolean;
  canStart: boolean;
  canStop: boolean;
  activeStreams: number;
};
type ActivationLease = {
  recordingId: string;
  attempt: number;
  requestId: string;
};
const recordingApi = await vi.importActual<{
  read: Handler<ReadArgs, RecordingView | null>;
  command: Handler<Record<string, unknown>, RecordingView | null>;
  refresh: Handler<{ recordingId: string }, null>;
  claimActivationLease: Handler<{ recordingId: string }, ActivationLease | null>;
  settleActivationResult: Handler<Record<string, unknown>, null>;
}>("../../../convex/chapterRecording");
const setup = await vi.importActual<{
  read: Handler<ReadArgs, SetupView | null>;
  command: Handler<Command, SetupView | null>;
}>("../../../convex/chapterSetup");

const REMOTE_SID = "PA_synthetic_setup_remote";
const CHILD_SID = "PA_synthetic_setup_child";
const ROOM_SID = "RM_synthetic_setup_room";

const savedSeedIds = {
  character: "character-moon-cat",
  setting: "setting-cloud-garden",
  problem: "problem-lost-stars",
  tone: "tone-giggly",
  visualFormat: "visual-format-picture-book",
};
const lineage = { chapterNumber: 3, lineageKey: "a".repeat(64) };
const recap = {
  chapterNumber: 3,
  title: "Moon Cat at the Cloud Garden",
  summary:
    "The previous chapter followed Moon Cat at the Cloud Garden. The stars had gone missing.",
};

type Fixture = Awaited<ReturnType<typeof setupRecordingTest>>;
type Ready = {
  callId: string;
  chapterId: string;
  recordingId: string;
  chapterRoomName: string;
  roomSid: string;
  remoteIdentity: string;
  childIdentity: string;
  chapterVersion: number;
};

let fixture: Fixture;
let ready: Ready;
let requestSequence = 700;
let eventSequence = 0;

function nextRequest() {
  return request(++requestSequence);
}

function nextEvent(kind: string) {
  return `EV_setup_${kind}_${++eventSequence}`;
}

function currentCall(): CallRow {
  return fixture.db.tables.callSessions[0] as unknown as CallRow;
}

function currentChapter(): ChapterRow {
  return fixture.db.tables.chapters[0] as unknown as ChapterRow;
}

function currentRecording(): RecordingRow {
  return (fixture.db.tables.chapterRecordings?.[0] ?? {}) as RecordingRow;
}

function segmentRows(): SegmentRow[] {
  fixture.db.tables.chapterSegments = fixture.db.tables.chapterSegments ?? [];
  return fixture.db.tables.chapterSegments as unknown as SegmentRow[];
}

function setupStateRows() {
  return fixture.db.tables.chapterSetupStates ?? [];
}

function setupEventRows() {
  return fixture.db.tables.chapterSetupEvents ?? [];
}

function setupReceiptRows() {
  return fixture.db.tables.chapterSetupReceipts ?? [];
}

function batonRows() {
  return fixture.db.tables.chapterBatons ?? [];
}

async function saveContinuation(seedIds: unknown = savedSeedIds, metadata: unknown = lineage) {
  await fixture.db.db.patch(ready.callId, { continuationSeedOptionIds: seedIds ?? undefined });
  await fixture.db.db.patch(ready.chapterId, { continuation: metadata ?? undefined });
}

function invoke<Args, Output>(handler: Handler<Args, Output>, ctx: TestContext, args: Args) {
  return fixture.invoke(handler, ctx, args);
}

type TestScheduler = {
  runAt: (timestamp: number, ref: unknown, args: unknown) => Promise<unknown>;
  runAfter?: (delay: number, ref: unknown, args: unknown) => Promise<unknown>;
};

/** The shared fixture predates `runAfter`; mirror it onto the same recorded job table. */
function installScheduler(ctx: TestContext) {
  const scheduler = (ctx as unknown as { scheduler?: TestScheduler }).scheduler;
  if (scheduler && !scheduler.runAfter) {
    scheduler.runAfter = (delay, ref, args) =>
      scheduler.runAt(Date.now() + delay, ref as never, args);
  }
  return ctx;
}

function nearbyContext() {
  return fixture.db.asAdult(GUARDIAN_ID, {
    issuer: "https://synthetic.example",
    sid: PHONE_SESSION,
    storytime_reauthenticated_at: Date.now(),
  });
}

function roleContext(role: "remote" | "child") {
  return role === "remote" ? fixture.db.caller : fixture.db.recipient;
}

function sidFor(role: "remote" | "child") {
  return role === "remote" ? REMOTE_SID : CHILD_SID;
}

function readArgs(role: "remote" | "child"): ReadArgs {
  return { callId: ready.callId, participantSid: sidFor(role) };
}

function commandBase(role: "remote" | "child") {
  return {
    callId: ready.callId,
    participantSid: sidFor(role),
    expectedCallVersion: currentCall().version,
    expectedAuthorityRevision: currentCall().authorityRevision,
    expectedChapterVersion: currentChapter().version,
  };
}

function chooseArgs(role: "remote" | "child", optionId: string, overrides: Partial<Command> = {}) {
  return {
    ...commandBase(role),
    requestId: nextRequest(),
    command: "choose" as const,
    optionId,
    ...overrides,
  };
}

function lockArgs(role: "remote" | "child", overrides: Partial<Command> = {}) {
  return {
    ...commandBase(role),
    requestId: nextRequest(),
    command: "lock" as const,
    ...overrides,
  };
}

function read(role: "remote" | "child", overrides: Partial<ReadArgs> = {}) {
  return invoke(setup.read, roleContext(role), { ...readArgs(role), ...overrides });
}

function choose(role: "remote" | "child", optionId: string, overrides: Partial<Command> = {}) {
  return invoke(setup.command, roleContext(role), chooseArgs(role, optionId, overrides));
}

function lock(role: "remote" | "child", overrides: Partial<Command> = {}) {
  return invoke(setup.command, roleContext(role), lockArgs(role, overrides));
}

function presenceArgs(role: "remote" | "child", overrides: Record<string, unknown> = {}) {
  return {
    roomName: ready.chapterRoomName,
    roomSid: ready.roomSid,
    identity: role === "remote" ? ready.remoteIdentity : ready.childIdentity,
    connectionId: sidFor(role),
    eventId: nextEvent(role),
    kind: "joined",
    occurredAt: Date.now(),
    ...overrides,
  };
}

function addSegment(role: "remote" | "child", source: "camera" | "microphone") {
  const recording = currentRecording();
  const rows = segmentRows();
  if (rows.length === 0) fixture.db.tables.chapterSegments = rows;
  const index = rows.length;
  rows.push({
    _id: `synthetic-setup-segment-${index + 1}`,
    recordingId: recording._id,
    chapter: { ...recording.binding },
    role,
    source,
    participantSid: role === "remote" ? REMOTE_SID : CHILD_SID,
    trackSid: `TR_setup_${index + 1}`,
    segmentIndex: 0,
    publishedAt: Date.now(),
    stopRequested: false,
    open: true,
    startDispatched: true,
    observation: {
      egressId: `EG_setup_${index + 1}`,
      phase: "active",
      objectKeyPrefix: `chapter-egress/v1/test/${role}-${source}/synthetic`,
      outputPath: "synthetic",
      objectKey: null,
      file: null,
    },
    confirmedAt: Date.now(),
    attempt: 1,
    failures: 0,
    lateRecoveryUsed: false,
  });
}

function addAllFourStreams() {
  for (const role of ["remote", "child"] as const) {
    for (const source of ["camera", "microphone"] as const) addSegment(role, source);
  }
}

async function setupReady(): Promise<Ready> {
  const claimed = await fixture.claim();
  const room = await fixture.begin(claimed);
  await invoke(lobbyApi.recordPresence, fixture.internal, {
    ...presenceEvent(room, "remote"),
  });
  const joined = await invoke(lobbyApi.recordPresence, fixture.internal, {
    ...presenceEvent(room, "nearby"),
  });
  const nearby = nearbyContext();
  const verified = await invoke(lobbyApi.verify, nearby, verificationArgs(joined));
  const notice = {
    callId: verified.callId,
    expectedCallVersion: verified.version,
    expectedAuthorityRevision: verified.authorityRevision,
    noticeVersion: RECORDING_NOTICE_VERSION,
  };
  await invoke(recordingOps.accept, fixture.db.caller, { ...notice, requestId: request(201) });
  await invoke(recordingOps.accept, nearby, { ...notice, requestId: request(202) });
  const committed = await invoke(
    recordingOps.confirmHandoff,
    nearby,
    verificationArgs(verified, request(203)),
  );

  const closureRow = fixture.db.tables.handoffClosureIntents.find(
    (row) => row.handoffId === committed.handoff.handoffId,
  )!;
  const closureLease = await invoke(closure.claim, fixture.internal, {
    intentId: String(closureRow._id),
  });
  expect(closureLease).not.toBeNull();
  await invoke(closure.settle, fixture.internal, {
    intentId: closureLease!.intentId,
    attempt: closureLease!.attempt,
    roomAbsent: true,
  });
  const provisionRow = fixture.db.tables.chapterProvisionIntents.find(
    (row) => row.closureIntentId === closureRow._id,
  )!;
  const work = await invoke(provision.claim, fixture.internal, {
    intentId: String(provisionRow._id),
  });
  expect(work).toMatchObject({ kind: "prepare" });
  if (!work) throw new Error("Expected a provision lease");
  const lease = { intentId: work.intentId, attempt: work.attempt };
  const admission = await invoke(provision.dispatchPrepare, fixture.internal, lease);
  if (!admission) throw new Error("Expected a persisted prepare dispatch");
  expect(await invoke(provision.admitPrepare, fixture.internal, admission)).toEqual({
    admitted: true,
  });
  expect(
    await invoke(provision.settlePrepare, fixture.internal, { ...admission, roomSid: ROOM_SID }),
  ).toBe(true);
  expect(await invoke(provision.complete, fixture.internal, lease)).toMatchObject({
    kind: "completed",
  });
  const preparedView = admission.binding;

  expect(
    await invoke(presence.ingest, fixture.internal, {
      roomName: preparedView.chapterRoomName,
      roomSid: ROOM_SID,
      identity: preparedView.remoteParticipantId,
      connectionId: REMOTE_SID,
      eventId: nextEvent("remote_join"),
      kind: "joined",
      occurredAt: Date.now(),
    }),
  ).toBe(true);
  expect(
    await invoke(presence.ingest, fixture.internal, {
      roomName: preparedView.chapterRoomName,
      roomSid: ROOM_SID,
      identity: preparedView.childParticipantId,
      connectionId: CHILD_SID,
      eventId: nextEvent("child_join"),
      kind: "joined",
      occurredAt: Date.now(),
    }),
  ).toBe(true);

  const begun = await invoke(boundary.command, fixture.db.caller, {
    callId: verified.callId,
    participantSid: REMOTE_SID,
    expectedCallVersion: currentCall().version,
    expectedAuthorityRevision: currentCall().authorityRevision,
    expectedBoundaryVersion: 0,
    requestId: nextRequest(),
    command: "begin",
  });
  expect(begun).toMatchObject({ phase: "announcing", boundaryVersion: 1 });
  await invoke(boundary.command, fixture.db.caller, {
    callId: verified.callId,
    participantSid: REMOTE_SID,
    expectedCallVersion: currentCall().version,
    expectedAuthorityRevision: currentCall().authorityRevision,
    expectedBoundaryVersion: 1,
    requestId: nextRequest(),
    command: "acknowledge",
  });
  await invoke(boundary.command, fixture.db.recipient, {
    callId: verified.callId,
    participantSid: CHILD_SID,
    expectedCallVersion: currentCall().version,
    expectedAuthorityRevision: currentCall().authorityRevision,
    expectedBoundaryVersion: 1,
    requestId: nextRequest(),
    command: "acknowledge",
  });

  const started = await invoke(recordingApi.command, fixture.db.caller, {
    callId: verified.callId,
    participantSid: REMOTE_SID,
    expectedCallVersion: currentCall().version,
    expectedAuthorityRevision: currentCall().authorityRevision,
    expectedBoundaryVersion: 1,
    requestId: nextRequest(),
    command: "start",
  });
  expect(started).toMatchObject({ phase: "starting" });

  const recordingId = currentRecording()._id;
  const activation = await invoke(recordingApi.claimActivationLease, fixture.internal, {
    recordingId,
  });
  expect(activation).not.toBeNull();
  await invoke(recordingApi.settleActivationResult, fixture.internal, {
    recordingId,
    attempt: activation!.attempt,
    requestId: activation!.requestId,
    outcome: { kind: "confirmed" },
  });
  addAllFourStreams();
  await invoke(recordingApi.refresh, fixture.internal, { recordingId });
  expect(currentChapter().status).toBe("SETUP_IN_PROGRESS");
  expect(currentRecording().phase).toBe("recording");

  return {
    callId: verified.callId,
    chapterId: String(committed.chapterId),
    recordingId,
    chapterRoomName: preparedView.chapterRoomName,
    roomSid: ROOM_SID,
    remoteIdentity: preparedView.remoteParticipantId,
    childIdentity: preparedView.childParticipantId,
    chapterVersion: currentChapter().version,
  };
}

async function chooseNext(role: "remote" | "child"): Promise<SetupView> {
  const view = await read(role);
  expect(view).not.toBeNull();
  expect(view!.phase).toBe("choosing");
  expect(view!.actor).toBe(role);
  expect(view!.options.length).toBeGreaterThanOrEqual(3);
  const chosen = await choose(role, view!.options[0].id);
  expect(chosen).not.toBeNull();
  return chosen!;
}

async function completeChoices(): Promise<SetupView> {
  for (let index = 0; index < 5; index += 1) {
    const view = await read("remote");
    if (!view || view.phase !== "choosing") break;
    const chosen = await choose(view.actor, view.options[0].id);
    expect(chosen).not.toBeNull();
  }
  const confirming = await read("remote");
  expect(confirming).not.toBeNull();
  return confirming!;
}

beforeEach(async () => {
  fixture = await setupRecordingTest();
  installScheduler(fixture.internal);
  installScheduler(fixture.db.caller);
  installScheduler(fixture.db.recipient);
  ready = await setupReady();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("chapter setup projection and authority", () => {
  it("reads the exact choosing projection without creating state, with an approved catalogue", async () => {
    expect(setupStateRows()).toHaveLength(0);

    const remote = await read("remote");
    expect(remote).not.toBeNull();
    expect(Object.keys(remote!).sort()).toEqual([
      "actor",
      "authorityRevision",
      "batonVersion",
      "callId",
      "category",
      "chapterVersion",
      "choices",
      "options",
      "phase",
      "role",
      "version",
    ]);
    expect(remote).toMatchObject({
      callId: ready.callId,
      version: currentCall().version,
      authorityRevision: currentCall().authorityRevision,
      chapterVersion: currentChapter().version,
      role: "remote",
      phase: "choosing",
      actor: "child",
      category: "character",
      choices: [],
      batonVersion: 0,
    });
    expect(remote!.options.length).toBeGreaterThanOrEqual(3);
    expect(new Set(remote!.options.map((option) => option.id)).size).toBe(remote!.options.length);
    for (const option of remote!.options) {
      expect(Object.keys(option).sort()).toEqual(["id", "label"]);
      expect(option.label.trim().length).toBeGreaterThan(0);
    }
    expect(setupStateRows()).toHaveLength(0);
    expect(setupEventRows()).toHaveLength(0);

    const child = await read("child");
    expect(child).not.toBeNull();
    expect(child).toMatchObject({ ...remote!, role: "child" });
    expect(child!.options).toEqual(remote!.options);
  });

  it("orders five attributed choices child-first and replays a duplicate request idempotently", async () => {
    const initial = await read("remote");
    const firstArgs = chooseArgs("child", initial!.options[0].id);
    const first = await invoke(setup.command, fixture.db.recipient, firstArgs);
    expect(first).toMatchObject({
      phase: "choosing",
      actor: "remote",
      category: "setting",
      chapterVersion: ready.chapterVersion,
      batonVersion: 0,
    });
    expect(first!.choices).toEqual([
      {
        category: "character",
        optionId: initial!.options[0].id,
        label: initial!.options[0].label,
        role: "child",
      },
    ]);
    expect(currentChapter().version).toBe(ready.chapterVersion);
    expect(setupStateRows()).toHaveLength(1);
    expect(setupEventRows()).toHaveLength(1);
    expect(setupReceiptRows()).toHaveLength(1);

    const replay = await invoke(setup.command, fixture.db.recipient, firstArgs);
    expect(replay).toEqual(first);
    expect(
      await invoke(setup.command, fixture.db.recipient, {
        ...firstArgs,
        optionId: initial!.options[1].id,
      }),
    ).toBeNull();
    expect(setupStateRows()).toHaveLength(1);
    expect(setupEventRows()).toHaveLength(1);
    expect(setupReceiptRows()).toHaveLength(1);

    const second = await chooseNext("remote");
    expect(second.choices.map((choice) => choice.role)).toEqual(["child", "remote"]);
    expect(second).toMatchObject({ phase: "choosing", actor: "child", category: "problem" });
    const third = await chooseNext("child");
    expect(third).toMatchObject({ phase: "choosing", actor: "remote", category: "tone" });
    const fourth = await chooseNext("remote");
    expect(fourth).toMatchObject({ phase: "choosing", actor: "child", category: "visualFormat" });
    const fifth = await chooseNext("child");
    expect(fifth).toMatchObject({
      phase: "confirming",
      actor: "remote",
      category: null,
      options: [],
      batonVersion: 0,
      chapterVersion: ready.chapterVersion,
    });
    expect(fifth.choices).toHaveLength(5);
    expect(fifth.choices.map((choice) => choice.category)).toEqual([
      "character",
      "setting",
      "problem",
      "tone",
      "visualFormat",
    ]);
    expect(setupEventRows()).toHaveLength(5);
    expect(setupStateRows()[0]).toMatchObject({ phase: "confirming", batonVersion: 0 });
    expect(setupStateRows()[0].seed).toBeUndefined();
  });

  it("rejects out-of-turn, out-of-order, unknown, stale and free-text setup commands", async () => {
    const initial = await read("remote");
    expect(await choose("remote", initial!.options[0].id)).toBeNull();
    expect(setupStateRows()).toHaveLength(0);
    expect(await lock("remote")).toBeNull();

    expect(await choose("child", "character-not-a-real-option")).toBeNull();
    expect(await choose("child", "tone-cozy")).toBeNull();
    expect(await choose("child", initial!.options[0].id, { requestId: "not-a-uuid" })).toBeNull();
    expect(
      await choose("child", initial!.options[0].id, {
        expectedChapterVersion: ready.chapterVersion - 1,
      }),
    ).toBeNull();
    expect(
      await choose("child", initial!.options[0].id, {
        expectedCallVersion: currentCall().version - 1,
      }),
    ).toBeNull();
    expect(
      await choose("child", initial!.options[0].id, {
        expectedAuthorityRevision: currentCall().authorityRevision - 1,
      }),
    ).toBeNull();
    expect(await choose("child", initial!.options[0].id)).not.toBeNull();

    const afterFirst = await read("remote");
    expect(afterFirst).toMatchObject({ phase: "choosing", actor: "remote", category: "setting" });
    expect(await choose("remote", "character-moon-cat")).toBeNull();
    expect(await choose("remote", "tone-cozy")).toBeNull();
    expect(await choose("remote", afterFirst!.options[0].id)).not.toBeNull();
    expect(await lock("remote", { expectedChapterVersion: ready.chapterVersion })).toBeNull();

    const afterSecond = await read("remote");
    expect(afterSecond).toMatchObject({ phase: "choosing", actor: "child", category: "problem" });
    expect(await lock("child", { optionId: "character-moon-cat" })).toBeNull();
    expect(setupEventRows()).toHaveLength(2);
  });

  it("rejects a concurrent duplicate choice and settles concurrent locks once", async () => {
    const initial = await read("remote");
    const firstArgs = chooseArgs("child", initial!.options[0].id);
    const results = await Promise.all([
      invoke(setup.command, fixture.db.recipient, firstArgs),
      invoke(setup.command, fixture.db.recipient, { ...firstArgs, requestId: nextRequest() }),
    ]);
    expect(results.filter((result) => result !== null)).toHaveLength(1);
    expect(setupStateRows()).toHaveLength(1);

    await completeChoices();
    const beforeVersion = currentChapter().version;
    const firstLock = lockArgs("remote");
    const secondLock = lockArgs("remote");
    const locked = await Promise.all([
      invoke(setup.command, fixture.db.caller, firstLock),
      invoke(setup.command, fixture.db.caller, secondLock),
    ]);
    expect(locked.filter((result) => result !== null)).toHaveLength(1);
    expect(currentChapter().version).toBe(beforeVersion + 2);
    expect(batonRows()).toHaveLength(1);
    expect(setupEventRows()).toHaveLength(7);
  });
});

describe("chapter setup continuation", () => {
  it("shows the approved recap to both roles through five fresh choices, then omits it at lock", async () => {
    await saveContinuation();
    const previousChapter = await fixture.db.db.insert("chapters", {
      status: "READY",
      version: 7,
      continuation: { ...lineage, chapterNumber: 2 },
    });
    const previousBefore = structuredClone(await fixture.db.db.get(previousChapter));
    const beforeRead = structuredClone(fixture.db.tables);
    expect(await read("remote")).toMatchObject({
      continuation: recap,
      choices: [],
      actor: "child",
      category: "character",
      batonVersion: 0,
    });
    expect((await read("child"))?.continuation).toEqual(recap);
    expect(fixture.db.tables).toEqual(beforeRead);
    expect(await lock("remote")).toBeNull();

    for (const [index, role] of (
      ["child", "remote", "child", "remote", "child"] as const
    ).entries()) {
      const view = await read(role);
      expect(view?.continuation).toEqual(recap);
      const optionId = view!.options[1].id;
      expect(Object.values(savedSeedIds)).not.toContain(optionId);
      const args = chooseArgs(role, optionId);
      const result = await invoke(setup.command, roleContext(role), args);
      expect(result?.continuation).toEqual(recap);
      expect(result?.choices).toHaveLength(index + 1);
      expect(result?.choices.at(-1)?.optionId).toBe(optionId);
      expect(result).toEqual(await read(role));
      expect(await invoke(setup.command, roleContext(role), args)).toEqual(result);
    }

    for (const role of ["remote", "child"] as const) {
      const view = await read(role);
      expect(view?.phase).toBe("confirming");
      expect(view?.continuation).toEqual(recap);
    }
    expect(batonRows()).toHaveLength(0);
    const args = lockArgs("remote");
    const locked = await invoke(setup.command, fixture.db.caller, args);
    expect(locked?.phase).toBe("locked");
    expect(locked).not.toHaveProperty("continuation");
    expect(await invoke(setup.command, fixture.db.caller, args)).toEqual(locked);
    expect(await read("remote")).toEqual(locked);
    expect(await read("child")).toEqual({ ...locked, role: "child" });
    expect(batonRows()).toHaveLength(1);
    expect(setupStateRows()).toHaveLength(1);
    expect(setupEventRows()).toHaveLength(7);
    expect(setupReceiptRows()).toHaveLength(6);
    for (const rows of [setupStateRows(), setupEventRows(), setupReceiptRows()]) {
      expect(JSON.stringify(rows)).not.toContain(recap.title);
    }
    expect(await fixture.db.db.get(previousChapter)).toEqual(previousBefore);
  });

  it.each([
    ["ordinary chapter", null, savedSeedIds],
    ["missing saved seed", lineage, null],
    ["first chapter number", { ...lineage, chapterNumber: 1 }, savedSeedIds],
    ["fractional chapter number", { ...lineage, chapterNumber: 2.5 }, savedSeedIds],
    ["unsafe chapter number", { ...lineage, chapterNumber: 2 ** 53 }, savedSeedIds],
    ["invalid lineage key", { ...lineage, lineageKey: "invalid" }, savedSeedIds],
    ["incomplete saved seed", lineage, { character: savedSeedIds.character }],
    ["mixed age bands", lineage, { ...savedSeedIds, tone: "tone-funny" }],
    ["unexpected seed field", lineage, { ...savedSeedIds, summary: "Synthetic extra text" }],
  ])("omits the recap for %s while leaving fresh setup available", async (_name, metadata, ids) => {
    await saveContinuation(ids, metadata);
    const view = await read("child");
    expect(view?.choices).toEqual([]);
    expect(view).not.toHaveProperty("continuation");
    const chosen = await choose("child", view!.options[0].id);
    expect(chosen?.choices).toHaveLength(1);
    expect(chosen).not.toHaveProperty("continuation");
  });

  it("withholds reads, new commands and a matching receipt once live authority is lost", async () => {
    await saveContinuation();
    const args = chooseArgs("child", savedSeedIds.character);
    expect((await invoke(setup.command, fixture.db.recipient, args))?.continuation).toEqual(recap);

    const streams = segmentRows();
    streams.pop();
    expect(await read("child")).toBeNull();
    expect(await read("remote")).toBeNull();
    expect(await choose("remote", savedSeedIds.setting)).toBeNull();
    expect(await invoke(setup.command, fixture.db.recipient, args)).toBeNull();
    expect(setupEventRows()).toHaveLength(1);
    expect(setupReceiptRows()).toHaveLength(1);
  });
});

describe("chapter setup lock and immutable seed", () => {
  it("locks only after five choices and atomically opens the first remote baton", async () => {
    const options: Array<{ id: string; label: string }> = [];
    for (let index = 0; index < 5; index += 1) {
      const view = await read("remote");
      expect(view).not.toBeNull();
      expect(view!.phase).toBe("choosing");
      expect(view!.options.length).toBeGreaterThanOrEqual(3);
      options.push(view!.options[0]);
      const chosen = await choose(view!.actor, view!.options[0].id);
      expect(chosen).not.toBeNull();
    }
    expect(options).toHaveLength(5);
    const confirming = await read("remote");
    expect(confirming).toMatchObject({
      phase: "confirming",
      actor: "remote",
      category: null,
      options: [],
      batonVersion: 0,
    });
    expect(confirming!.choices).toHaveLength(5);

    expect(await lock("child")).toBeNull();
    expect(await lock("remote", { expectedChapterVersion: ready.chapterVersion - 1 })).toBeNull();
    expect(currentChapter().status).toBe("SETUP_IN_PROGRESS");
    expect(batonRows()).toHaveLength(0);

    const beforeCallVersion = currentCall().version;
    const beforeAuthorityRevision = currentCall().authorityRevision;
    const lockCommand = lockArgs("remote");
    const locked = await invoke(setup.command, fixture.db.caller, lockCommand);
    expect(locked).toMatchObject({
      callId: ready.callId,
      version: beforeCallVersion,
      authorityRevision: beforeAuthorityRevision,
      chapterVersion: ready.chapterVersion + 2,
      role: "remote",
      phase: "locked",
      actor: "remote",
      category: null,
      options: [],
      batonVersion: 1,
    });
    expect(locked!.choices.map((choice) => choice.label)).toEqual(
      options.map((option) => option.label),
    );
    expect(currentChapter()).toMatchObject({
      status: "STORY_ACTIVE",
      version: ready.chapterVersion + 2,
    });
    expect(currentCall()).toMatchObject({
      status: "ACTIVE",
      version: beforeCallVersion,
      authorityRevision: beforeAuthorityRevision,
    });

    const state = setupStateRows()[0] as Record<string, unknown>;
    expect(state).toMatchObject({
      phase: "locked",
      actor: "remote",
      batonVersion: 1,
      chapterVersion: ready.chapterVersion + 2,
      lockedFromVersion: ready.chapterVersion,
      lockedAt: Date.now(),
    });
    expect(state.seed).toEqual({
      character: options[0].label,
      setting: options[1].label,
      problem: options[2].label,
      tone: options[3].label,
      visualFormat: options[4].label,
    });
    expect(state.category).toBeUndefined();
    expect(batonRows()).toHaveLength(1);
    expect(batonRows()[0]).toMatchObject({
      callId: ready.callId,
      chapterId: ready.chapterId,
      version: 1,
      status: "OPEN",
      holderRole: "remote",
      holderParticipantId: ready.remoteIdentity,
      chapterVersion: ready.chapterVersion + 2,
      callVersion: beforeCallVersion,
      authorityRevision: beforeAuthorityRevision,
    });

    const events = setupEventRows() as Array<Record<string, unknown>>;
    expect(events).toHaveLength(7);
    expect(events.map((event) => event.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(events.map((event) => event.kind)).toEqual([
      "seed_choice",
      "seed_choice",
      "seed_choice",
      "seed_choice",
      "seed_choice",
      "seed_lock",
      "baton_open",
    ]);
    expect(events.slice(0, 5).map((event) => event.role)).toEqual([
      "child",
      "remote",
      "child",
      "remote",
      "child",
    ]);
    expect(events[5]).toMatchObject({
      chapterVersion: ready.chapterVersion + 1,
      batonVersion: 0,
    });
    expect(events[6]).toMatchObject({
      chapterVersion: ready.chapterVersion + 2,
      batonVersion: 1,
      role: "remote",
    });

    const replay = await invoke(setup.command, fixture.db.caller, lockCommand);
    expect(replay).toEqual(locked);
    expect(batonRows()).toHaveLength(1);
    expect(setupEventRows()).toHaveLength(7);
    expect(currentChapter().version).toBe(ready.chapterVersion + 2);

    expect(await lock("remote")).toBeNull();
    expect(await choose("remote", options[0].id)).toBeNull();
    expect(state.seed).toEqual(expect.objectContaining({ character: options[0].label }));
    expect(batonRows()).toHaveLength(1);
    expect(setupEventRows()).toHaveLength(7);
    expect(fixture.db.tables.turns).toBeUndefined();

    const child = await read("child");
    expect(child).toMatchObject({
      role: "child",
      phase: "locked",
      actor: "remote",
      category: null,
      options: [],
      batonVersion: 1,
      chapterVersion: ready.chapterVersion + 2,
    });
    expect(child!.choices).toEqual(locked!.choices);

    const recording = await invoke(recordingApi.read, fixture.db.caller, readArgs("remote"));
    expect(recording).toMatchObject({
      phase: "recording",
      activeStreams: 4,
      canPublish: true,
      canStop: true,
      boundaryVersion: 1,
    });
  });

  it("denies setup reads after a stream is lost while recording and stop/help remain reachable", async () => {
    const initial = await read("remote");
    await choose("child", initial!.options[0].id);
    const rows = segmentRows();
    const removed = rows.pop()!;
    expect(await read("remote")).toBeNull();
    expect(await choose("remote", "setting-cloud-garden")).toBeNull();
    rows.push(removed);
    expect(await read("remote")).not.toBeNull();

    const recording = await invoke(recordingApi.read, fixture.db.caller, readArgs("remote"));
    expect(recording).toMatchObject({ phase: "recording", activeStreams: 4, canStop: true });
    const help = await invoke(recordingApi.command, fixture.db.recipient, {
      ...commandBase("child"),
      expectedBoundaryVersion: 1,
      requestId: nextRequest(),
      command: "help",
    });
    expect(help).toMatchObject({ phase: "stopping", role: "child", canStop: false });
    expect(currentCall().status).toBe("ENDING");
    expect(await read("remote")).toBeNull();
  });
});

describe("chapter setup live authority rechecks", () => {
  async function expectReadAndCommandDenied() {
    expect(await read("remote")).toBeNull();
    expect(await choose("child", "character-moon-cat")).toBeNull();
  }

  it("denies stale SIDs, a departed peer and an unrenewed replacement connection", async () => {
    expect(await read("remote", { participantSid: "PA_synthetic_setup_stale" })).toBeNull();
    expect(
      await invoke(setup.command, fixture.db.recipient, {
        ...chooseArgs("child", "character-moon-cat"),
        participantSid: "PA_synthetic_setup_stale",
      }),
    ).toBeNull();

    expect(
      await invoke(presence.ingest, fixture.internal, presenceArgs("child", { kind: "left" })),
    ).toBe(true);
    await expectReadAndCommandDenied();

    const replacement = "PA_synthetic_setup_child_replaced";
    // The signed loss moves the call to RECONNECTING and gates a replacement until the
    // separately authorized rejoin renews recording permissions. Whatever the ingest returns,
    // setup must stay unavailable because ACTIVE + renewed four-stream authority is required.
    await invoke(presence.ingest, fixture.internal, {
      ...presenceArgs("child"),
      connectionId: replacement,
    });
    expect(await read("remote")).toBeNull();
    expect(setupStateRows()).toHaveLength(0);
    expect(setupEventRows()).toHaveLength(0);
  });

  it("rechecks the owned credit hold, consent, device, deletion, call state, chapter version and recording authority", async () => {
    expect(await read("remote")).not.toBeNull();
    expect(await choose("child", "character-moon-cat")).not.toBeNull();

    const ledger = fixture.db.tables.chapterCreditLedger.find((row) => row.kind === "RESERVE")!;
    expect(ledger).toBeDefined();
    const reservationCallId = ledger.callId;
    await fixture.db.db.patch(ledger._id, { callId: "callSessions-foreign" });
    await expectReadAndCommandDenied();
    await fixture.db.db.patch(ledger._id, { callId: reservationCallId });
    expect(await read("remote")).not.toBeNull();

    const grant = fixture.db.tables.consentGrants.find((row) => row._id === "verified-grant")!;
    await fixture.db.db.patch(grant._id, { status: "REVOKED" });
    await expectReadAndCommandDenied();
    await fixture.db.db.patch(grant._id, { status: "VERIFIED" });
    expect(await read("remote")).not.toBeNull();

    const device = fixture.db.tables.trustedDevices.find(
      (row) => row.adultUserId === "user-owner" && row.status === "active",
    )!;
    await fixture.db.db.patch(device._id, { status: "revoked" });
    await expectReadAndCommandDenied();
    await fixture.db.db.patch(device._id, { status: "active" });
    expect(await read("remote")).not.toBeNull();

    const deletionId = await fixture.db.db.insert("dataRemovalRequests", {
      requestedByUserId: "user-owner",
      profileId: "profile",
      status: "requested",
      scope: "profile",
      requestedAt: Date.now(),
    });
    await expectReadAndCommandDenied();
    await fixture.db.db.delete(deletionId);
    expect(await read("remote")).not.toBeNull();

    await fixture.db.db.patch(currentCall()._id, { status: "RECONNECTING" });
    await expectReadAndCommandDenied();
    await fixture.db.db.patch(currentCall()._id, { status: "ACTIVE" });
    expect(await read("remote")).not.toBeNull();

    await fixture.db.db.patch(currentChapter()._id, {
      version: currentChapter().version + 1,
    });
    await expectReadAndCommandDenied();
    await fixture.db.db.patch(currentChapter()._id, {
      version: currentChapter().version - 1,
    });
    expect(await read("remote")).not.toBeNull();

    const recording = currentRecording();
    await fixture.db.db.patch(recording._id, { phase: "degraded" });
    await expectReadAndCommandDenied();
    await fixture.db.db.patch(recording._id, { phase: "recording" });
    expect(await read("remote")).not.toBeNull();

    await fixture.db.db.patch(recording._id, {
      activation: { ...recording.activation, status: "failed" },
    });
    await expectReadAndCommandDenied();
    await fixture.db.db.patch(recording._id, {
      activation: { ...recording.activation, status: "confirmed" },
    });
    expect(await read("remote")).not.toBeNull();
    expect(setupStateRows()).toHaveLength(1);
    expect(setupEventRows()).toHaveLength(1);
  });

  it("does not repair or advance state on denial", async () => {
    const initial = await read("remote");
    expect(initial).not.toBeNull();
    const accepted = await choose("child", initial!.options[0].id);
    expect(accepted).not.toBeNull();
    const stateBefore = structuredClone(setupStateRows());
    const eventsBefore = structuredClone(setupEventRows());

    await fixture.db.db.patch(currentCall()._id, { status: "RECONNECTING" });
    expect(await read("remote")).toBeNull();
    expect(await choose("remote", "setting-cloud-garden")).toBeNull();
    expect(setupStateRows()).toEqual(stateBefore);
    expect(setupEventRows()).toEqual(eventsBefore);
  });
});
