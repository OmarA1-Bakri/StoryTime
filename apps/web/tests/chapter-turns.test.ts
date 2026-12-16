import type {
  ChapterRoomAdmissionRequest,
  ChapterRoomSettlementRequest,
} from "@storytime/validators/src/chapterRoomAdmission";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GRANT_ID, PHONE_SESSION } from "./fixtures/callDb";
import { GUARDIAN_ID, type TestContext } from "./fixtures/invitationDb";
import {
  RECORDING_NOTICE_VERSION,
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

type Handler<Args, Result = unknown> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Result>;
};
type CommandBase = {
  callId: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  requestId: string;
};
type Role = "remote" | "child";
type ReadArgs = { callId: string; participantSid: string };
type TurnCommand = ReadArgs &
  CommandBase & {
    expectedChapterVersion: number;
    expectedBatonVersion: number;
    command: "start" | "cancel" | "submit" | "pass" | "continue" | "pause" | "ending" | "end";
  };
type Scene = {
  version: number;
  art: "garden" | "stars" | "ocean";
  caption: string;
  fallback: boolean;
};
type View = {
  callId: string;
  version: number;
  authorityRevision: number;
  chapterVersion: number;
  role: Role;
  holder: Role;
  batonVersion: number;
  phase: "open" | "capturing" | "processing" | "checkpoint" | "locked";
  serverNow: number;
  checkpointAt: number | null;
  hardEndAt: number;
  expiresAt: number | null;
  scene: Scene | null;
};
type SetupView = Pick<View, "version" | "authorityRevision" | "chapterVersion" | "batonVersion"> & {
  phase: string;
  actor: Role;
  options: { id: string }[];
};
type SetupCommand = CommandBase &
  ReadArgs & {
    expectedChapterVersion: number;
    command: "choose" | "lock";
    optionId?: string;
  };

const turns = await vi.importActual<{
  read: Handler<ReadArgs, View | null>;
  command: Handler<TurnCommand, View | null>;
  claim: Handler<{ jobId: string }>;
  complete: Handler<{ jobId: string; attempt: number }>;
  expire: Handler<{ batonId: string }>;
  hardEnd: Handler<{ recordingId: string }>;
  recoverDue: Handler<Record<string, never>>;
}>("../../../convex/chapterTurns");
const setup = await vi.importActual<{
  read: Handler<ReadArgs, SetupView | null>;
  command: Handler<SetupCommand, SetupView | null>;
}>("../../../convex/chapterSetup");
const recordingOps = await vi.importActual<{
  accept: Handler<CommandBase & { noticeVersion: string }>;
  confirmHandoff: Handler<ReturnType<typeof verificationArgs>, { handoff: { handoffId: string } }>;
}>("../../../convex/recordingOps");
const closure = await vi.importActual<{
  claim: Handler<{ intentId: string }, { intentId: string; attempt: number } | null>;
  settle: Handler<{ intentId: string; attempt: number; roomAbsent: boolean }>;
}>("../../../convex/handoffClosure");
type Lease = { intentId: string; attempt: number };
type Binding = ChapterRoomAdmissionRequest["binding"];
const provision = await vi.importActual<{
  claim: Handler<{ intentId: string }, Lease | null>;
  dispatchPrepare: Handler<Lease, ChapterRoomAdmissionRequest | null>;
  admitPrepare: Handler<ChapterRoomAdmissionRequest, { admitted: boolean }>;
  settlePrepare: Handler<ChapterRoomSettlementRequest, boolean>;
  heartbeat: Handler<Lease>;
  complete: Handler<Lease>;
}>("../../../convex/chapterProvision");
const presence = await vi.importActual<{
  ingest: Handler<Record<string, unknown>, boolean>;
}>("../../../convex/chapterPresence");
const boundary = await vi.importActual<{
  command: Handler<
    CommandBase & ReadArgs & { expectedBoundaryVersion: number; command: "begin" | "acknowledge" }
  >;
}>("../../../convex/chapterBoundary");
const recordingApi = await vi.importActual<{
  read: Handler<ReadArgs>;
  command: Handler<
    CommandBase & ReadArgs & { expectedBoundaryVersion: number; command: "start" | "help" }
  >;
  refresh: Handler<{ recordingId: string }>;
  claimActivationLease: Handler<
    { recordingId: string },
    { attempt: number; requestId: string } | null
  >;
  settleActivationResult: Handler<{
    recordingId: string;
    attempt: number;
    requestId: string;
    outcome: { kind: "confirmed" };
  }>;
}>("../../../convex/chapterRecording");
const lobby = await vi.importActual<{
  verify: Handler<ReturnType<typeof verificationArgs>, Parameters<typeof verificationArgs>[0]>;
}>("../../../convex/adultLobby");

const sids = { remote: "PA_synthetic_turn_remote", child: "PA_synthetic_turn_child" };
const roomSid = "RM_synthetic_turn_room";
let fixture: Awaited<ReturnType<typeof setupRecordingTest>>;
let callId: string;
let recordingId: string;
let binding: Binding;
let nextRequestId: number;

function requestId() {
  return request(nextRequestId++);
}

function readArgs(role: Role): ReadArgs {
  return { callId, participantSid: sids[role] };
}

function context(role: Role) {
  return role === "remote" ? fixture.db.caller : fixture.db.recipient;
}

function rows(name: string) {
  return fixture.db.tables[name] ?? [];
}

function installIndexOrdering() {
  // The in-memory fixture only sorts fields used in filters. Mirror the trailing
  // index fields used by Convex when reading the latest event and microphone.
  const queryTable = fixture.db.db.query;
  fixture.db.db.query = (table) => {
    const query = queryTable(table);
    return {
      ...query,
      withIndex(index, build) {
        const indexed = query.withIndex(index, build);
        const orderField =
          table === "chapterSetupEvents" && index === "by_chapter_sequence"
            ? "sequence"
            : table === "chapterSegments" && index === "by_stream"
              ? "segmentIndex"
              : null;
        if (!orderField) return indexed;
        return {
          ...indexed,
          order(direction) {
            const ordered = indexed.order(direction);
            return {
              ...ordered,
              async first() {
                const sign = direction === "asc" ? 1 : -1;
                const candidates = await ordered.collect();
                return (
                  candidates.sort(
                    (a, b) => sign * (Number(a[orderField]) - Number(b[orderField])),
                  )[0] ?? null
                );
              },
            };
          },
        };
      },
    };
  };
}

function base(): CommandBase {
  const call = rows("callSessions")[0];
  return {
    callId,
    expectedCallVersion: Number(call.version),
    expectedAuthorityRevision: Number(call.authorityRevision),
    requestId: requestId(),
  };
}

function addSegments(role?: Role, segmentIndex = 0) {
  for (const speaker of role ? [role] : (["remote", "child"] as const)) {
    for (const source of ["camera", "microphone"]) {
      const id = `${speaker}_${source}_${segmentIndex}`;
      (fixture.db.tables.chapterSegments ??= []).push({
        _id: `segment_${id}`,
        schemaVersion: 1,
        chapter: { ...binding, roomSid },
        recordingId,
        role: speaker,
        source,
        participantSid: sids[speaker],
        segmentIndex,
        trackSid: `TR_${id}`,
        publishedAt: Date.now(),
        confirmedAt: Date.now(),
        open: true,
        stopRequested: false,
        startDispatched: true,
        observation: {
          egressId: `EG_${id}`,
          phase: "active",
          objectKeyPrefix: "synthetic",
          outputPath: "synthetic",
          file: null,
          objectKey: null,
        },
        attempt: 1,
        failures: 0,
        lateRecoveryUsed: false,
      });
    }
  }
}

async function signal(role: Role, kind: "joined" | "left") {
  return fixture.invoke(presence.ingest, fixture.internal, {
    roomName: binding.chapterRoomName,
    roomSid,
    identity: role === "remote" ? binding.remoteParticipantId : binding.childParticipantId,
    connectionId: sids[role],
    eventId: `EV_turn_${nextRequestId++}`,
    occurredAt: Date.now(),
    kind,
  });
}

async function refresh() {
  await fixture.invoke(recordingApi.refresh, fixture.internal, { recordingId });
}

async function confirmActivation() {
  const lease = await fixture.invoke(recordingApi.claimActivationLease, fixture.internal, {
    recordingId,
  });
  expect(lease).not.toBeNull();
  await fixture.invoke(recordingApi.settleActivationResult, fixture.internal, {
    recordingId,
    ...lease!,
    outcome: { kind: "confirmed" },
  });
}

async function recordedSetup() {
  const joined = await fixture.join(await fixture.claim());
  callId = joined.callId;
  const nearby = fixture.db.asAdult(GUARDIAN_ID, {
    issuer: "https://synthetic.example",
    sid: PHONE_SESSION,
    storytime_reauthenticated_at: Date.now(),
  });
  const verified = await fixture.invoke(lobby.verify, nearby, verificationArgs(joined));
  for (const adult of [fixture.db.caller, nearby]) {
    await fixture.invoke(recordingOps.accept, adult, {
      ...base(),
      noticeVersion: RECORDING_NOTICE_VERSION,
    });
  }
  const committed = await fixture.invoke(
    recordingOps.confirmHandoff,
    nearby,
    verificationArgs(verified, requestId()),
  );
  const intent = rows("handoffClosureIntents").find(
    (row) => row.handoffId === committed.handoff.handoffId,
  )!;
  const closureLease = await fixture.invoke(closure.claim, fixture.internal, {
    intentId: intent._id,
  });
  await fixture.invoke(closure.settle, fixture.internal, { ...closureLease!, roomAbsent: true });
  const work = await fixture.invoke(provision.claim, fixture.internal, {
    intentId: rows("chapterProvisionIntents")[0]._id,
  });
  if (!work) throw new Error("Expected a provision lease");
  const provisionLease = { intentId: work.intentId, attempt: work.attempt };
  const admission = await fixture.invoke(
    provision.dispatchPrepare,
    fixture.internal,
    provisionLease,
  );
  if (!admission) throw new Error("Expected a persisted prepare dispatch");
  binding = admission.binding;
  expect(await fixture.invoke(provision.admitPrepare, fixture.internal, admission)).toEqual({
    admitted: true,
  });
  expect(
    await fixture.invoke(provision.settlePrepare, fixture.internal, { ...admission, roomSid }),
  ).toBe(true);
  expect(await fixture.invoke(provision.heartbeat, fixture.internal, provisionLease)).toMatchObject(
    {
      kind: "verify",
      binding: { ...binding, roomSid },
    },
  );
  expect(await fixture.invoke(provision.complete, fixture.internal, provisionLease)).toMatchObject({
    kind: "completed",
  });
  expect(await signal("remote", "joined")).toBe(true);
  expect(await signal("child", "joined")).toBe(true);

  await fixture.invoke(boundary.command, fixture.db.caller, {
    ...base(),
    ...readArgs("remote"),
    expectedBoundaryVersion: 0,
    command: "begin",
  });
  for (const role of ["remote", "child"] as const) {
    await fixture.invoke(boundary.command, context(role), {
      ...base(),
      ...readArgs(role),
      expectedBoundaryVersion: 1,
      command: "acknowledge",
    });
  }
  expect(
    await fixture.invoke(recordingApi.command, fixture.db.caller, {
      ...base(),
      ...readArgs("remote"),
      expectedBoundaryVersion: 1,
      command: "start",
    }),
  ).toMatchObject({ phase: "starting" });
  recordingId = rows("chapterRecordings")[0]._id;
  await confirmActivation();
  addSegments();
  await refresh();
}

async function lock() {
  expect(await read("remote")).toBeNull();
  for (let i = 0; i < 5; i++) {
    const view = await fixture.invoke(setup.read, fixture.db.caller, readArgs("remote"));
    expect(view).toMatchObject({ phase: "choosing" });
    await fixture.invoke(setup.command, context(view!.actor), {
      ...base(),
      ...readArgs(view!.actor),
      command: "choose",
      optionId: view!.options[0].id,
      expectedChapterVersion: view!.chapterVersion,
    });
  }
  return fixture.invoke(setup.command, fixture.db.caller, {
    ...base(),
    ...readArgs("remote"),
    command: "lock",
    expectedChapterVersion: Number(rows("chapters")[0].version),
  });
}

function read(role: Role, overrides: Partial<ReadArgs> = {}) {
  return fixture.invoke(turns.read, context(role), { ...readArgs(role), ...overrides });
}

async function commandArgs(role: Role, command: TurnCommand["command"]): Promise<TurnCommand> {
  const view = await read(role);
  expect(view).not.toBeNull();
  return {
    ...base(),
    ...readArgs(role),
    command,
    expectedBatonVersion: view!.batonVersion,
    expectedChapterVersion: view!.chapterVersion,
  };
}

function send(role: Role, args: TurnCommand) {
  return fixture.invoke(turns.command, context(role), args);
}

async function act(role: Role, command: TurnCommand["command"]) {
  return send(role, await commandArgs(role, command));
}

function advance(ms: number) {
  vi.setSystemTime(Date.now() + ms);
}

function setChapterTime(offset: number) {
  vi.setSystemTime(Number(rows("chapterRecordings")[0].startedAt) + offset);
  for (const segment of rows("chapterSegments")) segment.confirmedAt = Date.now();
}

function expireBaton() {
  return fixture.invoke(turns.expire, fixture.internal, { batonId: rows("chapterBatons")[0]._id });
}

async function submit(role: Role) {
  expect(await act(role, "start")).toMatchObject({ phase: "capturing" });
  advance(500);
  expect(await act(role, "submit")).toMatchObject({ phase: "processing", expiresAt: null });
  return rows("chapterTurnJobs").at(-1)!._id;
}

function claim(jobId: string) {
  return fixture.invoke(turns.claim, fixture.internal, { jobId });
}

function complete(jobId: string, attempt: number) {
  return fixture.invoke(turns.complete, fixture.internal, { jobId, attempt });
}

beforeEach(async () => {
  nextRequestId = 200;
  sids.child = "PA_synthetic_turn_child";
  fixture = await setupRecordingTest();
  installIndexOrdering();
  await fixture.db.db.patch(GRANT_ID, { expiresAt: Date.now() + 60 * 60_000 });
  for (const ctx of [fixture.internal, fixture.db.caller, fixture.db.recipient]) {
    type Scheduler = { runAt: (at: number, ref: unknown, args: unknown) => Promise<unknown> };
    const scheduler = (
      ctx as unknown as { scheduler: Scheduler & { runAfter?: Scheduler["runAt"] } }
    ).scheduler;
    scheduler.runAfter ??= (delay, ref, args) => scheduler.runAt(Date.now() + delay, ref, args);
  }
  await recordedSetup();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("server-timed story turns", () => {
  it("schedules the hard stop when recording starts and stops a chapter whose setup never locked", async () => {
    const hardEndAt = Number(rows("chapterRecordings")[0].startedAt) + 30 * 60_000;
    expect(rows("scheduledCallJobs")).toContainEqual(
      expect.objectContaining({
        functionName: "chapterTurns:hardEnd",
        timestamp: hardEndAt,
        args: { recordingId },
      }),
    );
    setChapterTime(30 * 60_000 - 1);
    await fixture.invoke(turns.hardEnd, fixture.internal, { recordingId });
    expect(rows("chapterRecordings")[0].phase).toBe("recording");
    advance(1);
    await fixture.invoke(turns.hardEnd, fixture.internal, { recordingId });
    await fixture.invoke(turns.recoverDue, fixture.internal, {});
    expect(rows("chapterBatons")).toHaveLength(0);
    expect(rows("chapterRecordings")[0]).toMatchObject({
      phase: "stopping",
      stopRequestedAt: hardEndAt,
    });
    expect(rows("chapters")[0].status).toBe("FINALIZING");
    expect(rows("chapterShutdownIntents")).toHaveLength(1);
  });

  it("allocates the first turn at setup lock and denies wrong roles, SIDs, versions and production", async () => {
    expect(await lock()).toMatchObject({ phase: "locked", batonVersion: 1 });
    const remote = await read("remote");
    expect(remote).toEqual({
      callId,
      version: rows("callSessions")[0].version,
      authorityRevision: rows("callSessions")[0].authorityRevision,
      chapterVersion: rows("chapters")[0].version,
      role: "remote",
      holder: "remote",
      batonVersion: 1,
      phase: "open",
      serverNow: Date.now(),
      checkpointAt: Number(rows("chapterRecordings")[0].startedAt) + 15 * 60_000,
      hardEndAt: Number(rows("chapterRecordings")[0].startedAt) + 30 * 60_000,
      expiresAt: Number(rows("chapterRecordings")[0].startedAt) + 15 * 60_000,
      scene: null,
    });
    expect(rows("chapterTurns")).toMatchObject([
      { sequence: 1, openedBatonVersion: 1, role: "remote", state: { kind: "open" } },
    ]);
    expect(await read("child")).toEqual({ ...remote, role: "child" });
    expect(await act("child", "start")).toBeNull();
    expect(await act("remote", "submit")).toBeNull();
    expect(await read("remote", { participantSid: sids.child })).toBeNull();
    const start = await commandArgs("remote", "start");
    for (const invalid of [
      { requestId: "not-a-uuid" },
      { expectedCallVersion: 1 },
      { expectedAuthorityRevision: 0 },
      { expectedChapterVersion: 1 },
      { expectedBatonVersion: 2 },
    ])
      expect(await send("remote", { ...start, ...invalid })).toBeNull();
    vi.stubEnv("APP_ENV", "production");
    expect(await read("remote")).toBeNull();
    expect(await send("remote", start)).toBeNull();
    expect(rows("chapterTurnReceipts")).toHaveLength(0);
  });

  it("seals exactly one concurrent submission and publishes ordered scenes for both holders", async () => {
    const locked = await lock();
    const start = await commandArgs("remote", "start");
    const captureAt = Date.now();
    const started = await send("remote", start);
    expect(started).toMatchObject({
      phase: "capturing",
      batonVersion: 2,
      expiresAt: captureAt + 60_000,
    });
    expect(await act("remote", "submit")).toBeNull();
    expect(await act("remote", "pass")).toBeNull();
    advance(1);
    expect(await send("remote", start)).toEqual({ ...started, serverNow: Date.now() });
    advance(1_499);
    const request = await commandArgs("remote", "submit");
    const simultaneous = await Promise.all([
      send("remote", request),
      send("remote", { ...request, requestId: requestId() }),
    ]);
    expect(simultaneous.filter(Boolean)).toHaveLength(1);
    expect(await send("remote", request)).toMatchObject({ phase: "processing", batonVersion: 3 });
    expect(await send("remote", start)).toBeNull();
    expect(rows("chapterTurns")[0].state).toMatchObject({
      kind: "submitted",
      interval: {
        participantSid: sids.remote,
        peerSid: sids.child,
        segmentId: "segment_remote_microphone_0",
        trackSid: "TR_remote_microphone_0",
        startedAt: captureAt,
        endedAt: captureAt + 1_500,
        startOffsetMs: 0,
        endOffsetMs: 1_500,
      },
    });
    expect(rows("chapterTurnJobs")).toHaveLength(1);
    const firstJob = rows("chapterTurnJobs")[0]._id;
    await claim(firstJob);
    await claim(firstJob);
    expect(rows("chapterTurnJobs")[0]).toMatchObject({
      status: "running",
      attempt: 1,
      heartbeatAt: Date.now(),
    });
    await complete(firstJob, 1);
    await complete(firstJob, 1);
    const first = await read("child");
    expect(first).toMatchObject({
      holder: "child",
      phase: "open",
      batonVersion: 4,
      scene: { version: 1, fallback: false },
    });
    expect(await read("remote")).toEqual({ ...first, role: "remote" });
    expect(await send("remote", request)).toBeNull();
    expect(await fixture.invoke(setup.read, fixture.db.caller, readArgs("remote"))).toEqual(locked);

    const secondJob = await submit("child");
    expect(await read("remote")).toMatchObject({ phase: "processing", scene: first!.scene });
    expect(rows("chapterTurns")[1]).toMatchObject({
      role: "child",
      state: { interval: { participantSid: sids.child } },
    });
    await claim(secondJob);
    await complete(secondJob, 1);
    expect(await read("remote")).toMatchObject({
      holder: "remote",
      phase: "open",
      batonVersion: 7,
      scene: { version: 2 },
    });
    expect(rows("chapterTurnScenes")).toHaveLength(2);
    const events = rows("chapterSetupEvents");
    expect(events.map((event) => event.sequence)).toEqual(events.map((_, index) => index + 1));
    expect(events.slice(7).map((event) => event.kind)).toEqual([
      "turn_started",
      "turn_submitted",
      "scene_published",
      "baton_passed",
      "baton_open",
      "turn_started",
      "turn_submitted",
      "scene_published",
      "baton_passed",
      "baton_open",
    ]);
    expect(new Set(events.map((event) => event.idempotencyKey)).size).toBe(events.length);
    expect(events[8]).toMatchObject({ occurredAt: captureAt + 1_500, recordingOffsetMs: 1_500 });
  });

  it("cancels on pass or capture expiry and refuses a stale submit after a restart", async () => {
    await lock();
    expect(await act("remote", "pass")).toMatchObject({
      holder: "child",
      phase: "open",
      batonVersion: 2,
    });
    expect(rows("chapterTurns")[0].state).toMatchObject({ kind: "cancelled" });
    expect(await act("child", "start")).toMatchObject({ phase: "capturing", batonVersion: 3 });
    const stale = await commandArgs("child", "submit");
    expect(await act("child", "cancel")).toMatchObject({
      holder: "child",
      phase: "open",
      batonVersion: 4,
    });
    expect(await act("child", "start")).toMatchObject({ phase: "capturing", batonVersion: 5 });
    expect(await send("child", stale)).toBeNull();
    advance(60_000);
    expect(await act("child", "submit")).toBeNull();
    await fixture.invoke(turns.recoverDue, fixture.internal, {});
    expect(await read("child")).toMatchObject({ holder: "child", phase: "open", batonVersion: 6 });
    expect(rows("chapterTurnJobs")).toHaveLength(0);
    expect(rows("chapterTurns").map((turn) => turn.state)).toMatchObject([
      { kind: "cancelled" },
      { kind: "cancelled" },
      { kind: "cancelled" },
      { kind: "open" },
    ]);
  });

  it("recovers an expired lease and publishes exactly one fallback at the 12-second boundary", async () => {
    await lock();
    const jobId = await submit("remote");
    const submittedAt = Date.now();
    await claim(jobId);
    advance(4_000);
    await complete(jobId, 1);
    expect(rows("chapterTurnScenes")).toHaveLength(0);
    await fixture.invoke(turns.recoverDue, fixture.internal, {});
    expect(rows("chapterTurnJobs")[0]).toMatchObject({
      attempt: 2,
      leaseUntil: submittedAt + 8_000,
    });
    await complete(jobId, 1);
    advance(7_999);
    expect(rows("chapterTurnScenes")).toHaveLength(0);
    advance(1);
    await claim(jobId);
    await complete(jobId, 2);
    await claim(jobId);
    expect(rows("chapterTurnScenes")).toMatchObject([
      { version: 1, fallback: true, publishedAt: submittedAt + 12_000 },
    ]);
    expect(await read("child")).toMatchObject({
      holder: "child",
      phase: "open",
      scene: { fallback: true },
    });
    expect(
      rows("chapterSetupEvents").filter((event) => event.kind === "scene_fallback"),
    ).toHaveLength(1);
  });

  it("rolls back a partial scene publication and recovers it on the next claim", async () => {
    await lock();
    const jobId = await submit("remote");
    await claim(jobId);
    const insert = fixture.db.db.insert;
    fixture.db.db.insert = (table, value) => {
      if (table === "chapterSetupEvents" && value.kind === "scene_published") {
        return Promise.reject(new Error("synthetic ledger interruption"));
      }
      return insert(table, value);
    };
    try {
      await expect(complete(jobId, 1)).rejects.toThrow("synthetic ledger interruption");
    } finally {
      fixture.db.db.insert = insert;
    }
    expect(rows("chapterTurnScenes")).toHaveLength(0);
    expect(rows("chapterTurnJobs")[0]).toMatchObject({ status: "running", attempt: 1 });
    expect(await read("child")).toMatchObject({ phase: "processing", scene: null });
    advance(4_000);
    await claim(jobId);
    await complete(jobId, 2);
    expect(await read("child")).toMatchObject({
      phase: "open",
      holder: "child",
      scene: { version: 1 },
    });
    expect(rows("chapterTurnScenes")).toHaveLength(1);
  });

  it("denies cross-segment capture and refuses publication after deletion or lease authority loss", async () => {
    await lock();
    await act("remote", "start");
    advance(1_000);
    const preparedSubmit = await commandArgs("remote", "submit");
    addSegments("remote", 1);
    expect(await send("remote", preparedSubmit)).toBeNull();
    expect(rows("chapterTurnJobs")).toHaveLength(0);
    await act("remote", "cancel");
    const jobId = await submit("remote");
    await claim(jobId);
    const removal = await fixture.db.db.insert("dataRemovalRequests", {
      requestedByUserId: "user-owner",
      profileId: "profile",
      status: "requested",
      scope: "profile",
      requestedAt: Date.now(),
    });
    expect(await read("remote")).toBeNull();
    await complete(jobId, 1);
    expect(rows("chapterTurnJobs")[0]).toMatchObject({ status: "cancelled" });
    expect(rows("chapterTurnScenes")).toHaveLength(0);
    await fixture.db.db.delete(removal);
    expect(await read("remote")).toMatchObject({ holder: "remote", phase: "locked", scene: null });
    await refresh();
    expect(await read("remote")).toMatchObject({ holder: "remote", phase: "open", scene: null });
  });

  it("cancels a signed disconnect, resumes with fresh SIDs, and preserves stop/help", async () => {
    await lock();
    await act("remote", "start");
    advance(1_000);
    const previous = await commandArgs("remote", "submit");
    expect(await signal("child", "left")).toBe(true);
    expect(await read("remote")).toBeNull();
    await refresh();
    expect(rows("chapterTurns")[0].state).toMatchObject({ kind: "cancelled" });
    expect(rows("chapterTurns")).toHaveLength(1);
    expect(rows("chapterBatons")[0]).toMatchObject({ status: "LOCKED", resumeOnRecovery: true });
    expect(rows("chapterTurnJobs")).toHaveLength(0);

    advance(1_000);
    const oldChildSid = sids.child;
    sids.child = "PA_synthetic_turn_replacement";
    expect(await signal("child", "joined")).toBe(true);
    await refresh();
    await confirmActivation();
    addSegments("child", 1);
    await refresh();
    expect(await read("child", { participantSid: oldChildSid })).toBeNull();
    expect(await read("remote")).toMatchObject({ holder: "remote", phase: "open" });
    expect(await send("remote", previous)).toBeNull();
    const jobId = await submit("remote");
    await claim(jobId);
    expect(
      await fixture.invoke(recordingApi.read, fixture.db.recipient, readArgs("child")),
    ).toMatchObject({ phase: "recording", canStop: true });
    expect(
      await fixture.invoke(recordingApi.command, fixture.db.recipient, {
        ...base(),
        ...readArgs("child"),
        expectedBoundaryVersion: 1,
        command: "help",
      }),
    ).toMatchObject({ phase: "stopping", canStop: false });
    await complete(jobId, 1);
    expect(await read("remote")).toBeNull();
    expect(rows("chapterBatons")[0]).toMatchObject({ status: "LOCKED" });
    expect(rows("chapterTurnJobs")[0]).toMatchObject({ status: "cancelled" });
    expect(rows("chapterTurnScenes")).toHaveLength(0);
  });

  it("clips capture at the checkpoint and cancels it even when submission beats the timer", async () => {
    await lock();
    const deadline = (await read("remote"))!.checkpointAt!;
    setChapterTime(15 * 60_000 - 500);
    expect(await act("remote", "start")).toMatchObject({ phase: "capturing", expiresAt: deadline });
    const submission = await commandArgs("remote", "submit");
    advance(500);
    expect(await send("remote", submission)).toBeNull();
    await expireBaton();
    await expireBaton();
    expect(await read("remote")).toMatchObject({
      phase: "checkpoint",
      checkpointAt: deadline,
      expiresAt: null,
      batonVersion: 3,
    });
    expect(rows("chapterTurns")[0].state).toMatchObject({ kind: "cancelled" });
    expect(rows("chapterTurnJobs")).toHaveLength(0);
    expect(
      rows("chapterSetupEvents").filter((event) => event.kind === "checkpoint_shown"),
    ).toHaveLength(1);
  });

  it("projects delayed checkpoints, applies one CAS choice and restores the child holder through hard end", async () => {
    await lock();
    const jobId = await submit("remote");
    await claim(jobId);
    await complete(jobId, 1);
    const prior = (await read("child"))!.scene;
    const first = (await read("child"))!.checkpointAt!;
    const hardEndAt = (await read("child"))!.hardEndAt;
    const origin = Number(rows("chapterRecordings")[0].startedAt);
    expect(await act("remote", "continue")).toBeNull();
    setChapterTime(15 * 60_000 + 2_000);
    const projected = await read("remote");
    expect(projected).toMatchObject({
      phase: "checkpoint",
      holder: "child",
      checkpointAt: first,
      hardEndAt,
      expiresAt: null,
      scene: prior,
    });
    expect(rows("chapters")[0].status).toBe("STORY_ACTIVE");
    const contender = await commandArgs("remote", "continue");
    for (const command of ["continue", "pause", "ending", "end", "start"] as const)
      expect(await act("child", command)).toBeNull();
    expect(await read("child")).toEqual({ ...projected, role: "child" });
    expect(await read("remote", { participantSid: sids.child })).toBeNull();
    const results = await Promise.all([
      send("remote", contender),
      send("remote", { ...contender, command: "end", requestId: requestId() }),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results[0]).toMatchObject({
      phase: "open",
      holder: "child",
      checkpointAt: origin + 20 * 60_000,
      scene: prior,
    });
    advance(1);
    expect(await send("remote", contender)).toEqual({ ...results[0], serverNow: Date.now() });
    await expireBaton(); // Late delivery of the former 15-minute timer.
    expect(await read("remote")).toMatchObject({ phase: "open", holder: "child" });

    setChapterTime(20 * 60_000);
    await expireBaton();
    expect(await read("child")).toMatchObject({ phase: "checkpoint" });
    expect(await act("remote", "continue")).toMatchObject({
      checkpointAt: origin + 25 * 60_000,
      phase: "open",
      holder: "child",
    });
    setChapterTime(25 * 60_000);
    await expireBaton();
    expect(await act("remote", "continue")).toMatchObject({
      checkpointAt: null,
      hardEndAt,
      phase: "open",
      holder: "child",
      scene: prior,
    });
    setChapterTime(30 * 60_000 - 500);
    expect(await act("child", "start")).toMatchObject({ expiresAt: hardEndAt });
    const lateSubmit = await commandArgs("child", "submit");
    advance(500);
    expect(await send("child", lateSubmit)).toBeNull();
    await expireBaton();
    expect(await read("child")).toMatchObject({ phase: "locked", expiresAt: null, scene: prior });
    expect(rows("chapterRecordings")[0]).toMatchObject({
      phase: "stopping",
      stopRequestedAt: hardEndAt,
    });
    expect(rows("chapters")[0].status).toBe("FINALIZING");
    expect(rows("chapterShutdownIntents")).toHaveLength(1);
    expect(
      rows("chapterSetupEvents").filter((event) => event.kind === "chapter_hard_end"),
    ).toHaveLength(1);
  });

  it("cancels in-flight publication when the worker reaches a checkpoint before the timer", async () => {
    await lock();
    setChapterTime(15 * 60_000 - 1_000);
    const jobId = await submit("remote");
    await claim(jobId);
    setChapterTime(15 * 60_000);
    await complete(jobId, 1);
    await expireBaton();
    await claim(jobId);
    expect(rows("chapterTurnScenes")).toHaveLength(0);
    expect(rows("chapterTurnJobs")).toMatchObject([
      { status: "cancelled", terminalAt: Date.now() },
    ]);
    expect(await read("child")).toMatchObject({ phase: "checkpoint", scene: null });
  });

  it("rejoins directly into the checkpoint with a fresh SID and no authorization from the old one", async () => {
    await lock();
    await act("remote", "pass");
    setChapterTime(15 * 60_000 - 900);
    await act("child", "start");
    const oldSid = sids.child;
    const oldSubmit = await commandArgs("child", "submit");
    await signal("child", "left");
    await refresh();
    setChapterTime(15 * 60_000);
    await expireBaton();
    expect(rows("chapters")[0].status).toBe("CHECKPOINT");
    expect(await read("child")).toBeNull();
    advance(1);
    sids.child = "PA_synthetic_checkpoint_replacement";
    await signal("child", "joined");
    await refresh();
    await confirmActivation();
    addSegments("child", 1);
    await refresh();
    expect(await read("child", { participantSid: oldSid })).toBeNull();
    expect(await send("child", oldSubmit)).toBeNull();
    expect(await read("child")).toMatchObject({ phase: "checkpoint", holder: "child" });
    expect(await act("remote", "continue")).toMatchObject({ phase: "open", holder: "child" });
    expect(rows("chapterTurnJobs")).toHaveLength(0);
  });

  it("opens no usable turn when the next absolute checkpoint also elapsed during the wait", async () => {
    await lock();
    const startedAt = Number(rows("chapterRecordings")[0].startedAt);
    setChapterTime(20 * 60_000 + 2_000);
    expect(await read("remote")).toMatchObject({
      phase: "checkpoint",
      checkpointAt: startedAt + 15 * 60_000,
    });
    const decision = await commandArgs("remote", "continue");
    const immediatelyWaiting = await send("remote", decision);
    expect(immediatelyWaiting).toMatchObject({
      phase: "checkpoint",
      checkpointAt: startedAt + 20 * 60_000,
      expiresAt: null,
    });
    expect(await send("remote", decision)).toEqual(immediatelyWaiting);
    expect(await act("remote", "start")).toBeNull();
    expect(await act("remote", "continue")).toMatchObject({
      phase: "open",
      checkpointAt: startedAt + 25 * 60_000,
    });
  });

  it("gives a projected hard-end lock a newer version than an undelivered checkpoint", async () => {
    await lock();
    setChapterTime(15 * 60_000);
    const waiting = (await read("child"))!;
    expect(waiting.phase).toBe("checkpoint");
    setChapterTime(30 * 60_000);
    const locked = (await read("child"))!;
    expect(locked).toMatchObject({
      phase: "locked",
      checkpointAt: null,
      expiresAt: null,
      batonVersion: waiting.batonVersion + 1,
    });
    expect(rows("chapters")[0].status).toBe("STORY_ACTIVE");
    await fixture.invoke(turns.hardEnd, fixture.internal, { recordingId });
    expect(await read("child")).toMatchObject({
      phase: "locked",
      batonVersion: locked.batonVersion,
    });
  });

  it.each(["pause", "end", "ending"] as const)(
    "commits %s with a locked view, a single stop, and private choice details",
    async (command) => {
      await lock();
      const jobId = await submit("remote");
      await claim(jobId);
      await complete(jobId, 1);
      const prior = (await read("child"))!.scene;
      setChapterTime(15 * 60_000);
      await expireBaton();
      const checkpoint = (await read("remote"))!;
      const decision = await commandArgs("remote", command);
      const result = await send("remote", decision);
      expect(result).toEqual({
        ...checkpoint,
        phase: "locked",
        version: checkpoint.version + 1,
        authorityRevision: checkpoint.authorityRevision + 1,
        chapterVersion: checkpoint.chapterVersion + 2,
        batonVersion: checkpoint.batonVersion + 1,
        checkpointAt: null,
        scene:
          command === "ending" ? expect.objectContaining({ version: 2, fallback: false }) : prior,
      });
      advance(1);
      expect(await send("remote", decision)).toEqual({ ...result, serverNow: Date.now() });
      expect(await read("child")).toEqual({ ...result, role: "child", serverNow: Date.now() });
      expect(await send("remote", { ...decision, requestId: requestId() })).toBeNull();
      expect(await send("remote", { ...decision, command: "continue" })).toBeNull();
      expect(await send("child", { ...decision, participantSid: sids.child })).toBeNull();
      expect(rows("chapterRecordings")[0].phase).toBe("stopping");
      expect(rows("chapters")[0].status).toBe("FINALIZING");
      expect(rows("chapterShutdownIntents")).toHaveLength(1);
      expect(rows("chapterTurnScenes")).toHaveLength(command === "ending" ? 2 : 1);
      if (command === "ending")
        expect(rows("chapterTurnScenes")[1]).toMatchObject({ source: "reviewed_ending" });
      expect(
        rows("chapterSetupEvents").filter((event) =>
          ["chapter_pausing", "chapter_ending"].includes(String(event.kind)),
        ),
      ).toHaveLength(1);
      await fixture.db.db.insert("dataRemovalRequests", {
        requestedByUserId: "user-owner",
        profileId: "profile",
        status: "requested",
        scope: "profile",
        requestedAt: Date.now(),
      });
      expect(await read("child")).toBeNull();
      expect(await send("remote", decision)).toBeNull();
    },
  );

  it("rolls back the ending, receipt and shutdown when ledger persistence is interrupted", async () => {
    await lock();
    setChapterTime(15 * 60_000);
    await expireBaton();
    const choice = await commandArgs("remote", "ending");
    const insert = fixture.db.db.insert;
    fixture.db.db.insert = (table, value) => {
      if (table === "chapterTurnReceipts")
        return Promise.reject(new Error("synthetic receipt interruption"));
      return insert(table, value);
    };
    try {
      await expect(send("remote", choice)).rejects.toThrow("synthetic receipt interruption");
    } finally {
      fixture.db.db.insert = insert;
    }
    expect(rows("chapters")[0].status).toBe("CHECKPOINT");
    expect(rows("chapterRecordings")[0].phase).toBe("recording");
    expect(rows("chapterTurnScenes")).toHaveLength(0);
    expect(rows("chapterShutdownIntents")).toHaveLength(0);
    expect(await send("remote", choice)).toMatchObject({ phase: "locked", scene: { version: 1 } });
    expect(rows("chapterShutdownIntents")).toHaveLength(1);
  });
});
