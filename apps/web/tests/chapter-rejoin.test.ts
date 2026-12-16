import { getFunctionName, type FunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { betaContext, loadBetaHandlers } from "./fixtures/betaGrants";
import { GRANT_ID, PHONE_SESSION, TABLET_SESSION } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  STRANGER_ID,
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
    action: convex.actionGeneric,
    internalAction: convex.internalActionGeneric,
    internalMutation: convex.internalMutationGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

type Handler<Args, Output = unknown, Context = TestContext> = {
  _handler: (ctx: Context, args: Args) => Promise<Output>;
  isInternal?: boolean;
  isPublic?: boolean;
};
type ActionContext = {
  runMutation: (ref: FunctionReference<"mutation">, args: unknown) => Promise<unknown>;
};
type Job = { intentId: string };
type Lease = Job & { attempt: number };
type PresenceArgs = {
  roomName: string;
  roomSid: string;
  identity: string;
  connectionId: string;
  eventId: string;
  kind: "joined" | "left";
  occurredAt: number;
};
type AccessArgs = {
  callId: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
};
type AccessResult = {
  callId: string;
  version: number;
  authorityRevision: number;
  role: "remote" | "child";
  roomName: string;
  roomSid: string;
  identity: string;
};
type AccessCheck = {
  mode: "waiting" | "recorded" | "rejoin";
  callId: string;
  callVersion: number;
  callAuthorityRevision: number;
  role: "remote" | "child";
  identity: string;
  chapterRoomName: string;
  roomSid: string;
  rejoin: {
    deadlineAt: number;
    role: "remote" | "child";
    lostParticipantSid: string;
    peerSid: string | null;
    egressIds: string[];
  } | null;
};
type ConfirmArgs = AccessArgs & { verifiedRoomName: string; verifiedRoomSid: string };
type Command = {
  callId: string;
  participantSid: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  expectedBoundaryVersion: number;
  requestId: string;
  command: "start" | "stop" | "help";
};
type BoundaryCommand = {
  callId: string;
  participantSid: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  expectedBoundaryVersion: number;
  requestId: string;
  command: "begin" | "acknowledge" | "cancel";
};
type View = {
  callId: string;
  version: number;
  authorityRevision: number;
  boundaryVersion: number;
  role: "remote" | "child";
  phase: "off" | "starting" | "recording" | "degraded" | "recovering" | "stopping" | "stopped";
  canPublish: boolean;
  canStart: boolean;
  canStop: boolean;
  activeStreams: number;
};
type ActivationLease = {
  recordingId: string;
  attempt: number;
  requestId: string;
  binding: Record<string, unknown>;
  remoteParticipantSid: string;
  childParticipantSid: string;
};

const access = await vi.importActual<{
  authorize: Handler<AccessArgs, AccessResult, ActionContext>;
  probe: Handler<AccessArgs, AccessCheck>;
  confirm: Handler<ConfirmArgs, AccessCheck>;
}>("../../../convex/chapterAccess");
const boundary = await vi.importActual<{
  command: Handler<BoundaryCommand, unknown>;
}>("../../../convex/chapterBoundary");
const presence = await vi.importActual<{ ingest: Handler<PresenceArgs, boolean> }>(
  "../../../convex/chapterPresence",
);
const closure = await vi.importActual<{
  claim: Handler<Job, Lease | null>;
  heartbeat: Handler<Lease, unknown>;
  settle: Handler<Lease & { roomAbsent: boolean }>;
}>("../../../convex/handoffClosure");
const media = await vi.importActual<{
  prepare: Handler<
    {
      callId: string;
      handoffId: string;
      expectedCallVersion: number;
      expectedAuthorityRevision: number;
    },
    {
      environment: "development" | "test";
      callId: string;
      chapterId: string;
      chapterRoomName: string;
      remoteParticipantId: string;
      childParticipantId: string;
      supervisorParticipantId: string;
      callVersion: number;
      authorityRevision: number;
      consentGrantVersion: number;
      preparedAt: number;
      status: "PREPARED";
      version: 1;
    }
  >;
}>("../../../convex/chapterMedia");
const recording = await vi.importActual<{
  accept: Handler<
    AccessArgs & { requestId: string; noticeVersion: string },
    { acceptanceId: string }
  >;
  confirmHandoff: Handler<
    ReturnType<typeof verificationArgs>,
    {
      chapterId: string;
      version: number;
      authorityRevision: number;
      handoff: { handoffId: string; committedAt: number; consentGrantVersion: number };
    }
  >;
}>("../../../convex/recordingOps");
const recordingApi = await vi.importActual<{
  read: Handler<{ callId: string; participantSid: string }, View | null>;
  command: Handler<Command, View | null>;
  refresh: Handler<{ recordingId: string }, null>;
  expire: Handler<{ recordingId: string }, null>;
  claimActivationLease: Handler<{ recordingId: string }, ActivationLease | null>;
  settleActivationResult: Handler<
    {
      recordingId: string;
      attempt: number;
      requestId: string;
      outcome: { kind: "confirmed" } | { kind: "failed"; reason: string };
    },
    null
  >;
  recoverDue: Handler<Record<string, never>, number>;
}>("../../../convex/chapterRecording");

const origin = "https://storytime.synthetic.example";
const lobbySecret = "synthetic-lobby-shutdown-secret-0123456789";
const chapterSecret = "synthetic-chapter-room-secret-0123456789";
const mediaSecret = "synthetic-chapter-media-secret-0123456789";
const roomSid = "RM_synthetic_rejoin_room_01";
const REMOTE_SID = "PA_synthetic_rejoin_remote";
const CHILD_SID = "PA_synthetic_rejoin_child";
const NEW_CHILD_SID = "PA_synthetic_rejoin_child_reconnected";
const REJOIN_WINDOW_MS = 60_000;

let requestSequence = 2_000;
let eventSequence = 0;
let segmentSequence = 0;
let timeline = ISSUED_AT;

function nextRequest() {
  return request(++requestSequence);
}
function nextEvent(role: "remote" | "child", kind: "joined" | "left") {
  return `EV_rejoin_${role}_${kind}_${++eventSequence}`;
}
function now() {
  return ISSUED_AT + timeline;
}
function advance(ms: number) {
  timeline += ms;
  vi.setSystemTime(now());
}

type Fixture = Awaited<ReturnType<typeof setupRecordingTest>>;
let fixture: Fixture;
let fetchMock: Mock<typeof fetch>;
let wire: Array<{ url: string; authorization: string | null; body: Record<string, unknown> }>;
let rejoinResponder: (body: Record<string, unknown>) => Response | Promise<Response>;

function mutate<Args, Output>(handler: Handler<Args, Output>, args: Args) {
  return fixture.invoke(handler, fixture.internal, args);
}

function actionContext(context: TestContext): ActionContext {
  return {
    runMutation(ref, args) {
      switch (getFunctionName(ref)) {
        case "chapterAccess:probe":
          return fixture.invoke(access.probe, context, args as AccessArgs);
        case "chapterAccess:confirm":
          return fixture.invoke(access.confirm, context, args as ConfirmArgs);
      }
      throw new Error(`unexpected chapter-access mutation ${getFunctionName(ref)}`);
    },
  };
}

function authorize(context: TestContext, args: AccessArgs) {
  return access.authorize._handler(actionContext(context), args);
}

type TestScheduler = {
  runAt: (timestamp: number, ref: FunctionReference<"mutation">, args: unknown) => Promise<unknown>;
  runAfter?: (
    delay: number,
    ref: FunctionReference<"mutation" | "action">,
    args: unknown,
  ) => Promise<unknown>;
};

/** The shared fixture predates `runAfter`; mirror it onto the same recorded job table. */
function installScheduler(context: TestContext) {
  const scheduler = (context as unknown as { scheduler?: TestScheduler }).scheduler;
  if (scheduler && !scheduler.runAfter) {
    scheduler.runAfter = (delay, ref, args) =>
      scheduler.runAt(Date.now() + delay, ref as FunctionReference<"mutation">, args);
  }
  return context;
}

beforeEach(async () => {
  timeline = 0;
  eventSequence = 0;
  segmentSequence = 0;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  fixture = await setupRecordingTest();
  installScheduler(fixture.internal);
  installScheduler(fixture.db.caller);
  installScheduler(fixture.db.recipient);
  vi.stubEnv("STORYTIME_WEB_ORIGIN", origin);
  vi.stubEnv("STORYTIME_LOBBY_SHUTDOWN_SECRET", lobbySecret);
  vi.stubEnv("STORYTIME_CHAPTER_ROOM_SECRET", chapterSecret);
  vi.stubEnv("STORYTIME_CHAPTER_MEDIA_SECRET", mediaSecret);
  wire = [];
  rejoinResponder = (body) => {
    const binding = body.binding as Record<string, unknown>;
    return Response.json({
      operation: "rejoin",
      chapterRoomName: binding.chapterRoomName,
      roomSid: binding.roomSid,
    });
  };
  fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    wire.push({
      url: request.url,
      authorization: request.headers.get("authorization"),
      body: JSON.parse(await request.clone().text()) as Record<string, unknown>,
    });
    const url = new URL(request.url);
    if (url.origin !== origin) throw new Error(`unexpected fetch origin ${url.origin}`);
    if (url.pathname === "/api/internal/chapter-rejoin") {
      return rejoinResponder(wire.at(-1)!.body);
    }
    if (url.pathname === "/api/internal/chapter-room") {
      const binding = wire.at(-1)!.body.binding as Record<string, unknown>;
      return Response.json({
        operation: "verify",
        chapterRoomName: binding.chapterRoomName,
        roomSid: binding.roomSid,
      });
    }
    throw new Error(`unexpected fetch path ${url.pathname}`);
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

type Completed = {
  callId: string;
  chapterId: string;
  chapterRoomName: string;
  remoteIdentity: string;
  childIdentity: string;
  supervisorIdentity: string;
  committed: {
    chapterId: string;
    version: number;
    authorityRevision: number;
    handoff: { handoffId: string; committedAt: number; consentGrantVersion: number };
  };
};

/**
 * Builds the exact persisted chapter chain without the chapter-room provider route: the provider
 * room was already verified by its own suite, and this suite exercises only the Convex recovery
 * authorization and lifecycle. Every row is the same shape the route-backed flow persists.
 */
async function completedProvision(): Promise<Completed> {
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
    storytime_reauthenticated_at: now(),
  });
  const verified = await invoke(lobby.verify, nearby, verificationArgs(joined));
  const notice = {
    callId: verified.callId,
    expectedCallVersion: verified.version,
    expectedAuthorityRevision: verified.authorityRevision,
    noticeVersion: RECORDING_NOTICE_VERSION,
  };
  await invoke(recording.accept, db.caller, { ...notice, requestId: request(201) });
  await invoke(recording.accept, nearby, { ...notice, requestId: request(202) });
  const committed = await invoke(
    recording.confirmHandoff,
    nearby,
    verificationArgs(verified, request(203)),
  );
  const closureRow = db.tables.handoffClosureIntents.find(
    (row) => row.handoffId === committed.handoff.handoffId,
  )!;
  const closureJob = { intentId: closureRow._id };
  const lease = await mutate(closure.claim, closureJob);
  if (!lease) throw new Error("synthetic closure lease missing");
  await mutate(closure.heartbeat, lease);
  await mutate(closure.settle, { ...lease, roomAbsent: true });

  const provision = db.tables.chapterProvisionIntents.find(
    (row) => row.closureIntentId === closureRow._id,
  )!;
  const view = await mutate(media.prepare, {
    callId: room.callId,
    handoffId: committed.handoff.handoffId,
    expectedCallVersion: committed.version,
    expectedAuthorityRevision: committed.authorityRevision,
  });
  await db.db.patch(provision._id, {
    status: "COMPLETED",
    operation: "verify",
    chapterRoomName: view.chapterRoomName,
    remoteParticipantId: view.remoteParticipantId,
    childParticipantId: view.childParticipantId,
    supervisorParticipantId: view.supervisorParticipantId,
    roomSid,
    completedAt: now(),
    attempt: 1,
    leaseExpiresAt: undefined,
    heartbeatAt: undefined,
    notBefore: now(),
    updatedAt: now(),
  });
  return {
    callId: room.callId,
    chapterId: committed.chapterId,
    chapterRoomName: view.chapterRoomName,
    remoteIdentity: view.remoteParticipantId,
    childIdentity: view.childParticipantId,
    supervisorIdentity: view.supervisorParticipantId,
    committed,
  };
}

function presenceArgs(
  completed: Completed,
  role: "remote" | "child",
  overrides: Partial<PresenceArgs> = {},
): PresenceArgs {
  return {
    roomName: completed.chapterRoomName,
    roomSid,
    identity: role === "remote" ? completed.remoteIdentity : completed.childIdentity,
    connectionId: role === "remote" ? REMOTE_SID : CHILD_SID,
    eventId: nextEvent(role, "joined"),
    kind: "joined",
    occurredAt: now(),
    ...overrides,
  };
}

async function connect(completed: Completed, role: "remote" | "child", sid?: string) {
  const accepted = await mutate(
    presence.ingest,
    presenceArgs(completed, role, {
      connectionId: sid ?? (role === "remote" ? REMOTE_SID : CHILD_SID),
    }),
  );
  expect(accepted).toBe(true);
}

function connectivity(completed: Completed, role: "remote" | "child", sid?: string) {
  return {
    callId: completed.callId,
    participantSid: sid ?? (role === "remote" ? REMOTE_SID : CHILD_SID),
  };
}

function currentCall() {
  return fixture.db.tables.callSessions[0] as Record<string, unknown>;
}
function currentChapter() {
  return fixture.db.tables.chapters[0] as Record<string, unknown>;
}
function currentRecording(): Record<string, unknown> {
  return ((fixture.db.tables.chapterRecordings ?? [])[0] ?? {}) as Record<string, unknown>;
}
function segments() {
  return fixture.db.tables.chapterSegments ?? [];
}

function commandArgs(
  completed: Completed,
  role: "remote" | "child",
  overrides: Partial<Command> = {},
): Command {
  return {
    ...connectivity(completed, role),
    expectedCallVersion: Number(currentCall().version),
    expectedAuthorityRevision: Number(currentCall().authorityRevision),
    expectedBoundaryVersion: Number(currentRecording()?.boundaryVersion ?? 1),
    requestId: nextRequest(),
    command: "start",
    ...overrides,
  };
}

function boundaryArgs(
  completed: Completed,
  role: "remote" | "child",
  overrides: Partial<BoundaryCommand> = {},
): BoundaryCommand {
  return {
    ...connectivity(completed, role),
    expectedCallVersion: Number(currentCall().version),
    expectedAuthorityRevision: Number(currentCall().authorityRevision),
    expectedBoundaryVersion: 0,
    requestId: nextRequest(),
    command: "begin",
    ...overrides,
  };
}

function addSegment(
  role: "remote" | "child",
  source: "camera" | "microphone",
  participantSid = role === "remote" ? REMOTE_SID : CHILD_SID,
) {
  const recordingId = String(currentRecording()._id);
  segmentSequence += 1;
  fixture.db.tables.chapterSegments = segments();
  fixture.db.tables.chapterSegments.push({
    _id: `synthetic-rejoin-segment-${segmentSequence}`,
    _creationTime: now(),
    recordingId,
    chapter: currentRecording().binding,
    role,
    source,
    participantSid,
    trackSid: `TR_synthetic_rejoin_${segmentSequence}`,
    segmentIndex: 0,
    publishedAt: now(),
    stopRequested: false,
    open: true,
    startDispatched: true,
    observation: {
      egressId: `EG_synthetic_rejoin_${segmentSequence}`,
      phase: "active",
      objectKeyPrefix: `chapter-egress/v1/test/${role}-${source}/synthetic`,
      outputPath: "synthetic",
      objectKey: null,
      file: null,
    },
    confirmedAt: now(),
    attempt: 1,
    failures: 0,
    lateRecoveryUsed: false,
  });
}

function addAllFourStreams(
  participantSid: (role: "remote" | "child") => string = (role) =>
    role === "remote" ? REMOTE_SID : CHILD_SID,
) {
  for (const role of ["remote", "child"] as const) {
    for (const source of ["camera", "microphone"] as const) {
      addSegment(role, source, participantSid(role));
    }
  }
}

async function acknowledgeBoundary(completed: Completed) {
  const begin = await fixture.invoke(
    boundary.command,
    fixture.db.caller,
    boundaryArgs(completed, "remote"),
  );
  expect(begin).toMatchObject({ boundaryVersion: 1 });
  await fixture.invoke(
    boundary.command,
    fixture.db.caller,
    boundaryArgs(completed, "remote", { expectedBoundaryVersion: 1, command: "acknowledge" }),
  );
  await fixture.invoke(
    boundary.command,
    fixture.db.asAdult(GUARDIAN_ID, { issuer: "https://synthetic.example", sid: PHONE_SESSION }),
    boundaryArgs(completed, "child", { expectedBoundaryVersion: 1, command: "acknowledge" }),
  );
}

async function startRecording(completed: Completed) {
  const { view } = await start(completed);
  expect(view).toMatchObject({ phase: "starting" });
}

async function start(completed: Completed) {
  const args = commandArgs(completed, "remote");
  const view = await fixture.invoke(recordingApi.command, fixture.db.caller, args);
  return { args, view };
}

async function confirmActivation() {
  const lease = await mutate(recordingApi.claimActivationLease, {
    recordingId: String(currentRecording()._id),
  });
  expect(lease).not.toBeNull();
  await mutate(recordingApi.settleActivationResult, {
    recordingId: String(currentRecording()._id),
    attempt: lease!.attempt,
    requestId: lease!.requestId,
    outcome: { kind: "confirmed" },
  });
}

async function refresh() {
  await mutate(recordingApi.refresh, { recordingId: String(currentRecording()._id) });
}

async function fullyActive(): Promise<Completed> {
  const completed = await completedProvision();
  await connect(completed, "remote");
  await connect(completed, "child");
  await acknowledgeBoundary(completed);
  await startRecording(completed);
  await confirmActivation();
  addAllFourStreams();
  await refresh();
  expect(currentRecording().phase).toBe("recording");
  expect(currentChapter().status).toBe("SETUP_IN_PROGRESS");
  return completed;
}

function accessArgs(completed: Completed): AccessArgs {
  return {
    callId: completed.callId,
    expectedCallVersion: Number(currentCall().version),
    expectedAuthorityRevision: Number(currentCall().authorityRevision),
  };
}

async function loseChild(completed: Completed) {
  const lostAt = now();
  const left = await mutate(
    presence.ingest,
    presenceArgs(completed, "child", {
      connectionId: CHILD_SID,
      kind: "left",
      eventId: nextEvent("child", "left"),
      occurredAt: lostAt,
    }),
  );
  expect(left).toBe(true);
  expect(currentCall()).toMatchObject({
    status: "RECONNECTING",
    open: true,
    reconnect: {
      startedAt: lostAt,
      deadlineAt: lostAt + REJOIN_WINDOW_MS,
      role: "child",
      lostParticipantSid: CHILD_SID,
      lostConnectionId: CHILD_SID,
    },
  });
  return lostAt;
}

function requestProfileDeletion() {
  return fixture.db.db.insert("dataRemovalRequests", {
    requestedByUserId: OWNER_ID,
    profileId: PROFILE_ID,
    status: "requested",
    scope: "profile",
    requestedAt: now(),
  });
}

function savedRejoinState() {
  const tables = fixture.db.tables;
  return structuredClone({
    call: currentCall(),
    chapter: currentChapter(),
    recording: currentRecording(),
    ledger: tables.chapterCreditLedger,
    shutdown: tables.chapterShutdownIntents ?? [],
  });
}

describe("fixed signed-loss reconnect window", () => {
  it("opens one persisted 60s window and never extends or reopens it", async () => {
    const completed = await fullyActive();
    const versionBefore = Number(currentCall().version);
    const authorityBefore = Number(currentCall().authorityRevision);
    const lostAt = await loseChild(completed);

    expect(currentCall().version).toBe(versionBefore + 1);
    expect(currentCall().authorityRevision).toBe(authorityBefore);
    expect(recordingApi.read).toBeDefined();
    expect(
      (fixture.db.tables.scheduledCallJobs as Array<Record<string, unknown>>).filter(
        (job) =>
          job.functionName === "chapterRecording:expire" &&
          (job.args as Record<string, unknown>).recordingId === String(currentRecording()._id),
      ),
    ).toEqual([expect.objectContaining({ timestamp: lostAt + REJOIN_WINDOW_MS })]);

    // A duplicate late left for the same lost connection is inert and the deadline does not slide.
    await mutate(
      presence.ingest,
      presenceArgs(completed, "child", {
        connectionId: CHILD_SID,
        kind: "left",
        eventId: nextEvent("child", "left"),
        occurredAt: lostAt + 5_000,
      }),
    );
    advance(5_000);
    // The other role leaving later must not restart or extend the first window.
    await mutate(
      presence.ingest,
      presenceArgs(completed, "remote", {
        connectionId: REMOTE_SID,
        kind: "left",
        eventId: nextEvent("remote", "left"),
        occurredAt: now(),
      }),
    );
    expect(currentCall()).toMatchObject({
      status: "RECONNECTING",
      version: versionBefore + 1,
      reconnect: { startedAt: lostAt, deadlineAt: lostAt + REJOIN_WINDOW_MS, role: "child" },
    });
    // A join for the departed connection incarnation is stale evidence and cannot resurrect it.
    expect(
      await mutate(
        presence.ingest,
        presenceArgs(completed, "child", {
          connectionId: CHILD_SID,
          kind: "joined",
          eventId: nextEvent("child", "joined"),
          occurredAt: now(),
        }),
      ),
    ).toBe(false);
  });

  it("still exposes the recording status/stop path to the remaining adult throughout the window", async () => {
    const completed = await fullyActive();
    await loseChild(completed);
    await refresh();
    const view = await fixture.invoke(recordingApi.read, fixture.db.caller, {
      callId: completed.callId,
      participantSid: REMOTE_SID,
    });
    expect(view).toMatchObject({
      role: "remote",
      canPublish: true,
      canStart: false,
      canStop: true,
      phase: "degraded",
    });
    // The lost child session itself has no readable or stoppable projection.
    expect(
      await fixture.invoke(
        recordingApi.read,
        fixture.db.asAdult(GUARDIAN_ID, {
          issuer: "https://synthetic.example",
          sid: PHONE_SESSION,
        }),
        { callId: completed.callId, participantSid: CHILD_SID },
      ),
    ).toBeNull();
  });
});

describe("authenticated exact rejoin", () => {
  it("rejects every identity that is not the lost bound device", async () => {
    const completed = await fullyActive();
    await loseChild(completed);

    // The still-connected remote peer is not the lost role.
    await expect(authorize(fixture.db.caller, accessArgs(completed))).rejects.toMatchObject({
      data: { code: "chapter_access_denied" },
    });
    // A second trusted device of the same adult is not the bound call device.
    await expect(
      authorize(
        fixture.db.asAdult(GUARDIAN_ID, {
          issuer: "https://synthetic.example",
          sid: TABLET_SESSION,
        }),
        accessArgs(completed),
      ),
    ).rejects.toMatchObject({ data: { code: "chapter_access_denied" } });
    // An unrelated authenticated adult can never rejoin.
    await expect(
      authorize(fixture.db.asAdult(STRANGER_ID), accessArgs(completed)),
    ).rejects.toMatchObject({ data: { code: "chapter_access_denied" } });
    expect(wire).toHaveLength(0);
  });

  it("authorizes the lost child device through the exact persisted room and peer evidence", async () => {
    const completed = await fullyActive();
    const lostAt = await loseChild(completed);
    const args = accessArgs(completed);
    const child = fixture.db.asAdult(GUARDIAN_ID, {
      issuer: "https://synthetic.example",
      sid: PHONE_SESSION,
    });

    const result = await authorize(child, args);
    expect(result).toEqual({
      callId: completed.callId,
      version: Number(currentCall().version),
      authorityRevision: Number(currentCall().authorityRevision),
      role: "child",
      roomName: currentRecording().binding
        ? (currentRecording().binding as Record<string, unknown>).chapterRoomName
        : undefined,
      roomSid,
      identity: completed.childIdentity,
    });
    expect(result.version).toBe(args.expectedCallVersion);
    expect(wire).toHaveLength(1);
    expect(wire[0]).toMatchObject({
      url: `${origin}/api/internal/chapter-rejoin`,
      authorization: `Bearer ${chapterSecret}`,
      body: {
        operation: "rejoin",
        role: "child",
        peerSid: REMOTE_SID,
        egressIds: [
          "EG_synthetic_rejoin_1",
          "EG_synthetic_rejoin_2",
          "EG_synthetic_rejoin_3",
          "EG_synthetic_rejoin_4",
        ],
        binding: {
          environment: "test",
          callId: completed.callId,
          chapterId: completed.chapterId,
          authorityRevision: Number(
            (fixture.db.tables.recordingHandoffs[0] as Record<string, unknown>).authorityRevision,
          ),
          chapterRoomName: (currentRecording().binding as Record<string, unknown>).chapterRoomName,
          roomSid,
          remoteParticipantId: completed.remoteIdentity,
          childParticipantId: completed.childIdentity,
          supervisorParticipantId: completed.supervisorIdentity,
        },
      },
    });
    for (const marker of [
      chapterSecret,
      mediaSecret,
      "token",
      "serverUrl",
      CHILD_SID,
      REMOTE_SID,
      lostAt,
    ]) {
      expect(JSON.stringify(result)).not.toContain(String(marker));
    }
    // The provider read does not itself restore ACTIVE; the call still waits for signed presence.
    expect(currentCall().status).toBe("RECONNECTING");
    expect(currentRecording().phase).toBe("recording");
  });

  it("fails closed on conflict, mismatch, malformed and redirected room reads", async () => {
    const completed = await fullyActive();
    await loseChild(completed);
    const child = fixture.db.asAdult(GUARDIAN_ID, {
      issuer: "https://synthetic.example",
      sid: PHONE_SESSION,
    });
    const args = accessArgs(completed);
    const before = fixture.db.snapshot();

    const cases: Array<[string, () => Response | Promise<Response>, string]> = [
      [
        "conflict",
        () => Response.json({ ok: false }, { status: 409 }),
        "chapter_access_verification_conflict",
      ],
      [
        "wrong room sid",
        () =>
          Response.json({
            operation: "rejoin",
            chapterRoomName: (currentRecording().binding as Record<string, unknown>)
              .chapterRoomName,
            roomSid: "RM_synthetic_wrong",
          }),
        "chapter_access_verification_conflict",
      ],
      [
        "extra field",
        () =>
          Response.json({
            operation: "rejoin",
            chapterRoomName: (currentRecording().binding as Record<string, unknown>)
              .chapterRoomName,
            roomSid,
            activeEgressIds: [],
          }),
        "chapter_access_unavailable",
      ],
      [
        "server failure",
        () => Response.json({ ok: false }, { status: 503 }),
        "chapter_access_unavailable",
      ],
      [
        "redirect",
        () => {
          const response = Response.redirect("https://other.synthetic.example");
          return response;
        },
        "chapter_access_unavailable",
      ],
    ];
    for (const [name, responder, code] of cases) {
      rejoinResponder = responder;
      await expect(authorize(child, args), name).rejects.toMatchObject({ data: { code } });
    }
    expect(currentCall()).toMatchObject({
      status: "RECONNECTING",
      version: before.callSessions[0].version,
    });
    expect(currentRecording().phase).toBe("recording");
    expect(fixture.db.tables.chapterShutdownIntents ?? []).toHaveLength(0);
  });

  it.each([
    {
      change: "legacy plan deactivation",
      apply: () => fixture.db.db.patch(fixture.db.tables.entitlements[0]._id, { active: false }),
    },
    {
      change: "consent revocation",
      apply: () =>
        fixture.db.db.patch(GRANT_ID, {
          status: "REVOKED",
          revokedAt: now(),
          updatedAt: now(),
        }),
    },
    { change: "pending profile deletion", apply: requestProfileDeletion },
  ])("denies rejoin after $change during the provider read", async ({ apply }) => {
    const completed = await fullyActive();
    await loseChild(completed);
    const before = savedRejoinState();
    const respond = rejoinResponder;
    rejoinResponder = async (body) => {
      await apply();
      return respond(body);
    };

    await expect(authorize(fixture.db.recipient, accessArgs(completed))).rejects.toMatchObject({
      data: { code: "chapter_access_denied" },
    });
    expect(wire).toMatchObject([
      {
        url: `${origin}/api/internal/chapter-rejoin`,
        body: { operation: "rejoin", role: "child", peerSid: REMOTE_SID },
      },
    ]);
    expect(savedRejoinState()).toEqual(before);
  });

  it("denies an already pending profile deletion before contacting the provider", async () => {
    const completed = await fullyActive();
    await loseChild(completed);
    await requestProfileDeletion();
    const before = savedRejoinState();

    await expect(authorize(fixture.db.recipient, accessArgs(completed))).rejects.toMatchObject({
      data: { code: "chapter_access_denied" },
    });
    expect(wire).toHaveLength(0);
    expect(savedRejoinState()).toEqual(before);
  });

  it.each(["expiry", "revocation"] as const)(
    "authorizes exact beta rejoin with its open hold after grant %s during the provider read",
    async (change) => {
      const beta = await loadBetaHandlers();
      const { db } = fixture.db;
      const scope = { familyId: FAMILY_ID, ownerUserId: OWNER_ID, environment: "test" };
      const expiresAt = now() + 1_000;
      const grant = await fixture.db.runMutation(() =>
        beta.issue._handler(betaContext(db), {
          ...scope,
          operationId: "rejoin-grant-issue",
          expiresAt,
          credits: 1,
          storageLimitBytes: 1_000_000,
        }),
      );
      expect(grant).toMatchObject({ status: "active", version: 1 });
      const grantId = grant!.grantId;
      const completed = await fullyActive();
      const lostAt = await loseChild(completed);
      const args = accessArgs(completed);
      const before = savedRejoinState();
      expect(before.ledger).toMatchObject([
        { kind: "RESERVE", grantId, callId: completed.callId, chapterId: completed.chapterId },
      ]);

      const respond = rejoinResponder;
      rejoinResponder = async (body) => {
        if (change === "expiry") {
          advance(expiresAt - now());
        } else {
          await fixture.db.runMutation(() =>
            beta.revoke._handler(betaContext(db), {
              ...scope,
              grantId,
              operationId: "rejoin-grant-revoke",
              expectedVersion: 1,
            }),
          );
        }
        return respond(body);
      };

      await expect(authorize(fixture.db.recipient, args)).resolves.toEqual({
        callId: completed.callId,
        version: args.expectedCallVersion,
        authorityRevision: args.expectedAuthorityRevision,
        role: "child",
        roomName: completed.chapterRoomName,
        roomSid,
        identity: completed.childIdentity,
      });
      expect(wire).toMatchObject([
        {
          url: `${origin}/api/internal/chapter-rejoin`,
          body: { operation: "rejoin", role: "child", peerSid: REMOTE_SID },
        },
      ]);
      expect(now()).toBeLessThan(lostAt + REJOIN_WINDOW_MS);
      if (change === "expiry") expect(now()).toBe(expiresAt);
      expect(fixture.db.tables.betaGrants).toMatchObject([
        { _id: grantId, status: change === "revocation" ? "revoked" : "active", reserved: 1 },
      ]);
      expect(savedRejoinState()).toEqual(before);
    },
  );

  it("refuses a returning identity that is already present", async () => {
    const completed = await fullyActive();
    await loseChild(completed);
    await mutate(
      presence.ingest,
      presenceArgs(completed, "child", {
        connectionId: NEW_CHILD_SID,
        eventId: nextEvent("child", "joined"),
        occurredAt: now(),
      }),
    );
    await expect(
      authorize(
        fixture.db.asAdult(GUARDIAN_ID, {
          issuer: "https://synthetic.example",
          sid: PHONE_SESSION,
        }),
        accessArgs(completed),
      ),
    ).rejects.toMatchObject({ data: { code: "chapter_access_denied" } });
    expect(wire).toHaveLength(0);
  });
});

describe("presence and permission gated restoration", () => {
  it("returns ACTIVE only after new signed presence and renewed permissions", async () => {
    const completed = await fullyActive();
    await loseChild(completed);
    const child = fixture.db.asAdult(GUARDIAN_ID, {
      issuer: "https://synthetic.example",
      sid: PHONE_SESSION,
    });
    await authorize(child, accessArgs(completed));
    const reconnectVersion = Number(currentCall().version);

    // The signed replacement connection exists, but the old track SID still owns the recording.
    await mutate(
      presence.ingest,
      presenceArgs(completed, "child", {
        connectionId: NEW_CHILD_SID,
        eventId: nextEvent("child", "joined"),
        occurredAt: now(),
      }),
    );
    await refresh();
    expect(currentCall()).toMatchObject({ status: "RECONNECTING", version: reconnectVersion });
    expect(currentRecording()).toMatchObject({
      phase: "degraded",
      childParticipantSid: NEW_CHILD_SID,
      activation: { status: "pending" },
    });
    expect(currentRecording().childParticipantSid).not.toBe(CHILD_SID);

    // Permissions for the new SID are not yet confirmed: still RECONNECTING and canPublish false.
    expect(
      await fixture.invoke(recordingApi.read, child, {
        callId: completed.callId,
        participantSid: NEW_CHILD_SID,
      }),
    ).toMatchObject({ phase: "degraded", canPublish: false, canStop: true });

    await confirmActivation();
    expect(currentCall().status).toBe("RECONNECTING");
    // The replacement SID has exactly one activation lease; a duplicate cannot re-activate it.
    expect(
      await mutate(recordingApi.claimActivationLease, {
        recordingId: String(currentRecording()._id),
      }),
    ).toBeNull();
    fixture.db.tables.chapterSegments = [];
    addAllFourStreams((role) => (role === "remote" ? REMOTE_SID : NEW_CHILD_SID));
    await refresh();

    expect(currentCall()).toMatchObject({
      status: "ACTIVE",
      version: reconnectVersion + 1,
      authorityRevision: completed.committed.authorityRevision,
    });
    expect(currentCall()).not.toHaveProperty("reconnect");
    expect(currentRecording()).toMatchObject({
      phase: "recording",
      childParticipantSid: NEW_CHILD_SID,
      activation: { status: "confirmed" },
    });
    expect(currentChapter()).toMatchObject({ status: "SETUP_IN_PROGRESS" });
    expect(
      fixture.db.tables.auditLogs.filter((row) => row.action === "chapter.reconnect.restored"),
    ).toHaveLength(1);

    // The restored call remains readable through chapterAccess with the same exact room binding.
    wire.length = 0;
    const result = await authorize(child, accessArgs(completed));
    expect(result).toMatchObject({ role: "child", roomSid, identity: completed.childIdentity });
    expect(wire[0]).toMatchObject({ url: `${origin}/api/internal/chapter-room` });
  });

  it("stops exactly at the persisted deadline when presence or permissions never recover", async () => {
    const completed = await fullyActive();
    await loseChild(completed);
    await refresh();
    const recordingId = String(currentRecording()._id);

    advance(REJOIN_WINDOW_MS - 1);
    await mutate(recordingApi.expire, { recordingId });
    expect(currentCall()).toMatchObject({ status: "RECONNECTING" });
    expect(currentRecording().phase).toBe("degraded");

    advance(1);
    await mutate(recordingApi.expire, { recordingId });
    expect(currentRecording()).toMatchObject({
      phase: "stopping",
      revocation: { status: "pending" },
    });
    expect(currentCall()).toMatchObject({
      status: "ENDING",
      version: Number(currentCall().version),
      authorityRevision: Number(currentCall().authorityRevision),
    });
    expect(currentChapter().status).toBe("FINALIZING");
    expect(segments().every((row) => row.stopRequested === true)).toBe(true);
    expect(fixture.db.tables.chapterShutdownIntents?.[0]).toMatchObject({
      authorityLoss: { reason: "recovery", callVersion: Number(currentCall().version) },
      status: "PENDING",
    });
    expect(
      fixture.db.tables.scheduledCallJobs.filter(
        (job) => job.functionName === "chapterRecording:revoke",
      ),
    ).not.toHaveLength(0);
    expect(now()).toBe(ISSUED_AT + REJOIN_WINDOW_MS);
  });

  it("recovers a lost scheduled expiry from the bounded permission recovery scan", async () => {
    const completed = await fullyActive();
    await loseChild(completed);
    advance(REJOIN_WINDOW_MS);
    expect(await mutate(recordingApi.recoverDue, {})).toBeGreaterThan(0);
    expect(currentRecording().phase).toBe("stopping");
    expect(currentCall().status).toBe("ENDING");
  });

  it("compensates an interrupted device-loss invocation from the bounded permission recovery scan", async () => {
    const completed = await fullyActive();
    expect(currentRecording().phase).toBe("recording");
    await fixture.db.db.patch(fixture.callerDeviceId, { status: "revoked" });
    expect(await mutate(recordingApi.recoverDue, {})).toBeGreaterThan(0);
    expect(currentRecording()).toMatchObject({
      phase: "stopping",
      revocation: { status: "pending" },
    });
    expect(currentCall().status).toBe("ENDING");
    expect(fixture.db.tables.chapterShutdownIntents?.[0]).toMatchObject({
      authorityLoss: {
        reason: "device",
        revokedDeviceId: fixture.callerDeviceId,
      },
    });
    expect(segments().every((row) => row.stopRequested === true)).toBe(true);
  });
});
