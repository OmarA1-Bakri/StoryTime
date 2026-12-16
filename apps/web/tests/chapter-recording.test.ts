import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { POST as chapterRoomRoute } from "../app/api/internal/chapter-room/route";
import { POST as lobbyShutdown } from "../app/api/internal/lobby-shutdown/route";
import type { ChapterRoomBinding } from "../app/api/livekit/chapter/provider";
import { PHONE_SESSION } from "./fixtures/callDb";
import {
  GUARDIAN_ID,
  SECOND_PROFILE_ID,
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
    httpAction: convex.httpActionGeneric,
    action: convex.actionGeneric,
    internalAction: convex.internalActionGeneric,
    internalMutation: convex.internalMutationGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

/** Synthetic LiveKit SDK doubles for the real provider routes used by provisioning. */
const chapterSdk = vi.hoisted(() => {
  type SyntheticRoom = {
    name: string;
    sid: string;
    maxParticipants: number;
    activeRecording: boolean;
    participants: string[];
  };
  const stored = new Map<string, SyntheticRoom>();
  let nextSid = 1;
  const snapshot = (room: SyntheticRoom) => ({
    name: room.name,
    sid: room.sid,
    maxParticipants: room.maxParticipants,
    activeRecording: room.activeRecording,
    numParticipants: room.participants.length,
  });
  const rooms = {
    createRoom: vi.fn(
      async (options: {
        name: string;
        emptyTimeout: number;
        departureTimeout: number;
        maxParticipants: number;
      }) => {
        const existing = stored.get(options.name);
        if (existing) return snapshot(existing);
        const room: SyntheticRoom = {
          name: options.name,
          sid: `RM_synthetic_chapter_${nextSid++}`,
          maxParticipants: options.maxParticipants,
          activeRecording: false,
          participants: [],
        };
        stored.set(room.name, room);
        return snapshot(room);
      },
    ),
    listRooms: vi.fn(async (names: string[]) =>
      [...stored.values()].filter((room) => names.includes(room.name)).map(snapshot),
    ),
    deleteRoom: vi.fn(async (name: string) => {
      if (!stored.delete(name)) throw new Error("synthetic room missing");
    }),
    listParticipants: vi.fn(async (name: string) =>
      (stored.get(name)?.participants ?? []).map((identity) => ({ identity })),
    ),
  };
  const egress = { listEgress: vi.fn(async () => [] as unknown[]) };
  class RoomServiceClient {
    createRoom = rooms.createRoom;
    listRooms = rooms.listRooms;
    deleteRoom = rooms.deleteRoom;
    listParticipants = rooms.listParticipants;
  }
  class EgressClient {
    listEgress = egress.listEgress;
  }
  function reset() {
    stored.clear();
    nextSid = 1;
    for (const method of Object.values(rooms)) method.mockClear();
    egress.listEgress.mockClear();
  }
  return { stored, rooms, egress, reset, RoomServiceClient, EgressClient };
});
vi.mock("livekit-server-sdk", () => ({
  RoomServiceClient: chapterSdk.RoomServiceClient,
  EgressClient: chapterSdk.EgressClient,
}));

const lobbyProvider = vi.hoisted(() => ({
  listRooms: vi.fn<(name: string) => Promise<{ name: string; sid: string }[]>>(),
  deleteRoom: vi.fn<(name: string) => Promise<void>>(),
}));
vi.mock("../app/api/internal/lobby-shutdown/room-service", () => ({
  createLobbyRoomAdmin: () => lobbyProvider,
}));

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
type HandoffResult = {
  callId: string;
  chapterId: string;
  recording: "HANDOFF_CONFIRMED";
  version: number;
  authorityRevision: number;
  noticeVersion: string;
  acceptances: { remote: string; nearby: string };
  handoff: { handoffId: string; committedAt: number; consentGrantVersion: number };
};
type PrepareArgs = {
  callId: string;
  handoffId: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
};
type AccessArgs = {
  callId: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
};
type VerifiedBinding = ChapterRoomBinding & { roomSid: string };
type PrepareWork = Lease & PrepareArgs & { kind: "prepare" };
type RoomWork = Lease & { kind: "verify" | "discard"; binding: VerifiedBinding };
type Work = PrepareWork | RoomWork;
type PresenceArgs = {
  roomName: string;
  roomSid: string;
  identity: string;
  connectionId: string;
  eventId: string;
  kind: "joined" | "left";
  occurredAt: number;
};
type BoundaryPhase = "waiting" | "available" | "announcing" | "acknowledged" | "recovering";
type BoundaryView = {
  callId: string;
  version: number;
  authorityRevision: number;
  role: "remote" | "child";
  phase: BoundaryPhase;
  boundaryVersion: number;
  acknowledgedByMe: boolean;
  acknowledgedByPeer: boolean;
  expiresAt: number | null;
};
type BoundaryCommandArgs = {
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
type Command = {
  callId: string;
  participantSid: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  expectedBoundaryVersion: number;
  requestId: string;
  command: "start" | "stop" | "help";
};
type RecordingLease = {
  recordingId: string;
  attempt: number;
  requestId: string;
  binding: Record<string, unknown>;
  remoteParticipantSid: string;
  childParticipantSid: string;
};
type Outcome =
  { kind: "confirmed" } | { kind: "failed"; reason: "invalid" | "conflict" | "unavailable" };
type Settle = {
  recordingId: string;
  attempt: number;
  requestId: string;
  outcome: Outcome;
};
type ProviderLease = {
  recordingId: string;
  attempt: number;
  requestId: string;
  binding: VerifiedBinding;
  remoteParticipantSid: string;
  childParticipantSid: string;
};

const boundary = await vi.importActual<{
  read: Handler<{ callId: string; participantSid: string }, BoundaryView | null>;
  command: Handler<BoundaryCommandArgs, BoundaryView | null>;
}>("../../../convex/chapterBoundary");
const presence = await vi.importActual<{ ingest: Handler<PresenceArgs, boolean> }>(
  "../../../convex/chapterPresence",
);
const closure = await vi.importActual<{
  claim: Handler<Job, Lease | null>;
  heartbeat: Handler<Lease, unknown>;
  settle: Handler<Lease & { roomAbsent: boolean }>;
  process: Handler<Job, void, ActionContext>;
}>("../../../convex/handoffClosure");
const provision = await vi.importActual<{
  claim: Handler<Job, Work | null>;
  heartbeat: Handler<Lease, Work | null>;
  dispatchPrepare: Handler<Lease>;
  admitPrepare: Handler<never>;
  settlePrepare: Handler<never>;
  complete: Handler<
    Lease,
    { kind: "completed" | "discard" | "terminal"; binding?: VerifiedBinding }
  >;
  fail: Handler<
    Lease & { reason: "invalid" | "conflict" | "unavailable" | "denied"; code?: string },
    { kind: "retry" | "discard" | "terminal"; binding?: VerifiedBinding }
  >;
  settleDiscard: Handler<
    Lease & { removed: boolean; reason?: "invalid" | "conflict" | "unavailable" },
    { kind: "reconciled" | "reprepared" | "retry" | "terminal" }
  >;
  process: Handler<Job, void, ActionContext>;
}>("../../../convex/chapterProvision");
vi.mock("./_generated/api", async () => {
  const { anyApi } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internal: anyApi };
});
const { default: http } = await vi.importActual<{ default: HttpRouter }>("../../../convex/http");
const recording = await vi.importActual<{
  accept: Handler<
    AccessArgs & { requestId: string; noticeVersion: string },
    { acceptanceId: string }
  >;
  confirmHandoff: Handler<ReturnType<typeof verificationArgs>, HandoffResult>;
}>("../../../convex/recordingOps");
const recordingApi = await vi.importActual<{
  read: Handler<{ callId: string; participantSid: string }, View | null>;
  command: Handler<Command, View | null>;
  refresh: Handler<{ recordingId: string }, null, TestContext>;
  expire: Handler<{ recordingId: string }, null, TestContext>;
  claimActivationLease: Handler<{ recordingId: string }, RecordingLease | null>;
  settleActivationResult: Handler<Settle, null>;
  claimRevocationLease: Handler<{ recordingId: string }, RecordingLease | null>;
  settleRevocationResult: Handler<Settle, null>;
  recoverDue: Handler<Record<string, never>, number>;
}>("../../../convex/chapterRecording");
const chapterView = await vi.importActual<{
  read: Handler<
    { callId: string },
    {
      callId: string;
      version: number;
      authorityRevision: number;
      role: "remote" | "child";
      stage: "preparing" | "ready" | "failed";
      remotePresent: boolean;
      childPresent: boolean;
    } | null
  >;
}>("../../../convex/chapterView");
const recordingLib = await vi.importActual<{
  requestRecordingActivation: (lease: ProviderLease) => Promise<Outcome>;
  requestRecordingRevocation: (lease: ProviderLease) => Promise<Outcome>;
}>("../../../convex/lib/chapterRecording");
const callsModule = await vi.importActual<{
  create: Handler<{
    familyId: string;
    profileId: string;
    recipientAdultId: string;
    requestId: string;
  }>;
}>("../../../convex/calls");

const origin = "https://storytime.synthetic.example";
const convexSite = "https://recording.synthetic.convex.site";
const lobbySecret = "synthetic-lobby-shutdown-secret-0123456789";
const chapterSecret = "synthetic-chapter-room-secret-0123456789";
const providerSecret = "synthetic-livekit-api-secret-0123456789";
const mediaSecret = "synthetic-chapter-media-secret-0123456789";

const REMOTE_SID = "PA_synthetic_recording_remote";
const CHILD_SID = "PA_synthetic_recording_child";

let requestSequence = 900;
let eventSequence = 0;

function nextRequest() {
  return request(++requestSequence);
}

function nextEvent(role: "remote" | "child", kind: "joined" | "left") {
  return `EV_recording_${role}_${kind}_${++eventSequence}`;
}

type ChapterOperation = "prepare" | "verify" | "discard";

function createChapterRoomHarness() {
  chapterSdk.reset();
  const wire: Array<{ operation: ChapterOperation; binding: Record<string, unknown> }> = [];
  async function route(request: Request): Promise<Response> {
    try {
      const body = JSON.parse(await request.clone().text()) as {
        operation?: unknown;
        binding?: unknown;
      };
      if (
        (body.operation === "prepare" ||
          body.operation === "verify" ||
          body.operation === "discard") &&
        typeof body.binding === "object" &&
        body.binding !== null
      ) {
        wire.push({
          operation: body.operation,
          binding: { ...(body.binding as Record<string, unknown>) },
        });
      }
    } catch {
      // The route itself produces the exact error response for malformed input.
    }
    return chapterRoomRoute(request);
  }
  return { wire, route };
}

type Harness = ReturnType<typeof createChapterRoomHarness>;
type Fixture = Awaited<ReturnType<typeof setupRecordingTest>>;
type Committed = {
  claimed: Awaited<ReturnType<Fixture["claim"]>>;
  room: Awaited<ReturnType<Fixture["begin"]>> & {
    roomName: string;
    roomSid: string;
    remoteIdentity: string;
    nearbyIdentity: string;
  };
  committed: HandoffResult;
  closureJob: Job;
  provisionJob: () => Job;
};
type Completed = Committed & {
  provision: Record<string, unknown>;
  args: AccessArgs;
  chapterRoomName: string;
  roomSid: string;
  remoteIdentity: string;
  childIdentity: string;
};

let fixture: Fixture;
let harness: Harness;
let fetchMock: Mock<typeof fetch>;

type TestScheduler = {
  runAt: (timestamp: number, ref: FunctionReference<"mutation">, args: unknown) => Promise<unknown>;
  runAfter?: (
    delay: number,
    ref: FunctionReference<"mutation" | "action">,
    args: unknown,
  ) => Promise<unknown>;
};

/** The shared fixture predates `runAfter`; mirror it onto the same recorded job table. */
function installScheduler(ctx: TestContext) {
  const scheduler = (ctx as unknown as { scheduler?: TestScheduler }).scheduler;
  if (scheduler && !scheduler.runAfter) {
    scheduler.runAfter = (delay, ref, args) =>
      scheduler.runAt(Date.now() + delay, ref as FunctionReference<"mutation">, args);
  }
  return ctx;
}

function guardianContext() {
  return installScheduler(fixture.db.bind(GUARDIAN_ID, PHONE_SESSION));
}

beforeEach(async () => {
  fixture = await setupRecordingTest();
  installScheduler(fixture.internal);
  installScheduler(fixture.db.caller);
  installScheduler(fixture.db.recipient);
  vi.stubEnv("STORYTIME_WEB_ORIGIN", origin);
  vi.stubEnv("CONVEX_SITE_URL", convexSite);
  vi.stubEnv("STORYTIME_LOBBY_SHUTDOWN_SECRET", lobbySecret);
  vi.stubEnv("STORYTIME_CHAPTER_ROOM_SECRET", chapterSecret);
  vi.stubEnv("STORYTIME_CHAPTER_MEDIA_SECRET", mediaSecret);
  vi.stubEnv("LIVEKIT_URL", "wss://livekit.synthetic.example");
  vi.stubEnv("LIVEKIT_API_KEY", "synthetic-livekit-api-key");
  vi.stubEnv("LIVEKIT_API_SECRET", providerSecret);
  lobbyProvider.listRooms.mockReset();
  lobbyProvider.deleteRoom.mockReset().mockResolvedValue(undefined);
  harness = createChapterRoomHarness();
  fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin === convexSite) {
      const match = http.lookup(url.pathname, "POST");
      if (!match) throw new Error(`Missing registered handler ${url.pathname}`);
      const action = match[0] as unknown as {
        _handler: (ctx: ActionContext, request: Request) => Promise<Response>;
      };
      return action._handler(provisionActionContext, request);
    }
    if (url.origin !== origin) throw new Error(`unexpected fetch origin ${url.origin}`);
    if (url.pathname === "/api/internal/lobby-shutdown") return lobbyShutdown(request);
    if (url.pathname === "/api/internal/chapter-room") return harness.route(request);
    throw new Error(`unexpected fetch path ${url.pathname}`);
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function mutate<Args, Output>(handler: Handler<Args, Output>, args: unknown) {
  return fixture.invoke(handler, fixture.internal, args as Args);
}

const closureActionContext: ActionContext = {
  runMutation(ref, args) {
    switch (getFunctionName(ref)) {
      case "handoffClosure:claim":
        return mutate(closure.claim, args);
      case "handoffClosure:heartbeat":
        return mutate(closure.heartbeat, args);
      case "handoffClosure:settle":
        return mutate(closure.settle, args);
    }
    throw new Error("unexpected closure internal mutation");
  },
};

const provisionActionContext: ActionContext = {
  runMutation(ref, args) {
    switch (getFunctionName(ref)) {
      case "chapterProvision:claim":
        return mutate(provision.claim, args);
      case "chapterProvision:heartbeat":
        return mutate(provision.heartbeat, args);
      case "chapterProvision:dispatchPrepare":
        return mutate(provision.dispatchPrepare, args);
      case "chapterProvision:admitPrepare":
        return mutate(provision.admitPrepare, args);
      case "chapterProvision:settlePrepare":
        return mutate(provision.settlePrepare, args);
      case "chapterProvision:complete":
        return mutate(provision.complete, args);
      case "chapterProvision:fail":
        return mutate(provision.fail, args);
      case "chapterProvision:settleDiscard":
        return mutate(provision.settleDiscard, args);
    }
    throw new Error("unexpected provision internal mutation");
  },
};

const processClosure = (job: Job) => closure.process._handler(closureActionContext, job);
const processProvision = (job: Job) => provision.process._handler(provisionActionContext, job);

async function prepareHandoff() {
  const claimed = await fixture.claim();
  const room = (await fixture.begin(claimed)) as Committed["room"];
  await mutate(lobby.recordPresence, presenceEvent(room, "remote"));
  const joined = await mutate(lobby.recordPresence, presenceEvent(room, "nearby"));
  const nearby = fixture.db.asAdult(GUARDIAN_ID, {
    issuer: "https://synthetic.example",
    sid: PHONE_SESSION,
    storytime_reauthenticated_at: Date.now(),
  });
  const verified = await fixture.invoke(lobby.verify, nearby, verificationArgs(joined));
  const notice = {
    callId: verified.callId,
    expectedCallVersion: verified.version,
    expectedAuthorityRevision: verified.authorityRevision,
    noticeVersion: RECORDING_NOTICE_VERSION,
  };
  await fixture.invoke(recording.accept, fixture.db.caller, { ...notice, requestId: request(201) });
  await fixture.invoke(recording.accept, nearby, { ...notice, requestId: request(202) });
  return {
    claimed,
    room,
    commit: () =>
      fixture.invoke(recording.confirmHandoff, nearby, verificationArgs(verified, request(203))),
  };
}

async function committedHandoff(): Promise<Committed> {
  const prepared = await prepareHandoff();
  const committed = await prepared.commit();
  const closureRow = fixture.db.tables.handoffClosureIntents.find(
    (row) => row.handoffId === committed.handoff.handoffId,
  )!;
  return {
    ...prepared,
    committed,
    closureJob: { intentId: closureRow._id },
    provisionJob: () => {
      const row = fixture.db.tables.chapterProvisionIntents.find(
        (candidate) => candidate.closureIntentId === closureRow._id,
      );
      if (!row) throw new Error("synthetic provision intent missing");
      return { intentId: row._id };
    },
  };
}

async function completeClosure(context: Committed) {
  lobbyProvider.listRooms
    .mockResolvedValueOnce([{ name: context.room.roomName, sid: context.room.roomSid }])
    .mockResolvedValueOnce([]);
  await processClosure(context.closureJob);
}

async function completedProvision(): Promise<Completed> {
  const context = await committedHandoff();
  await completeClosure(context);
  await processProvision(context.provisionJob());
  const row = fixture.db.tables.chapterProvisionIntents.at(-1)!;
  harness.wire.length = 0;
  fetchMock.mockClear();
  return {
    ...context,
    provision: row,
    args: {
      callId: context.room.callId,
      expectedCallVersion: context.committed.version,
      expectedAuthorityRevision: context.committed.authorityRevision,
    },
    chapterRoomName: String(row.chapterRoomName),
    roomSid: String(row.roomSid),
    remoteIdentity: String(row.remoteParticipantId),
    childIdentity: String(row.childParticipantId),
  };
}

function presenceArgs(
  completed: Completed,
  role: "remote" | "child",
  overrides: Partial<PresenceArgs> = {},
): PresenceArgs {
  return {
    roomName: completed.chapterRoomName,
    roomSid: completed.roomSid,
    identity: role === "remote" ? completed.remoteIdentity : completed.childIdentity,
    connectionId: role === "remote" ? REMOTE_SID : CHILD_SID,
    eventId: nextEvent(role, "joined"),
    kind: "joined",
    occurredAt: Date.now(),
    ...overrides,
  };
}

async function connect(completed: Completed, role: "remote" | "child", sid?: string) {
  const accepted = await fixture.invoke(
    presence.ingest,
    fixture.internal,
    presenceArgs(completed, role, {
      connectionId: sid ?? (role === "remote" ? REMOTE_SID : CHILD_SID),
    }),
  );
  expect(accepted).toBe(true);
}

async function connected(): Promise<Completed> {
  const completed = await completedProvision();
  await connect(completed, "remote");
  await connect(completed, "child");
  return completed;
}

function connectivity(completed: Completed, role: "remote" | "child") {
  return {
    callId: completed.args.callId,
    participantSid: role === "remote" ? REMOTE_SID : CHILD_SID,
  };
}

function boundaryArgs(
  completed: Completed,
  role: "remote" | "child",
  overrides: Partial<BoundaryCommandArgs> = {},
): BoundaryCommandArgs {
  return {
    ...connectivity(completed, role),
    expectedCallVersion: completed.args.expectedCallVersion,
    expectedAuthorityRevision: completed.args.expectedAuthorityRevision,
    expectedBoundaryVersion: 0,
    requestId: nextRequest(),
    command: "begin",
    ...overrides,
  };
}

async function acknowledgedBoundary(completed: Completed) {
  const begin = await fixture.invoke(
    boundary.command,
    fixture.db.caller,
    boundaryArgs(completed, "remote"),
  );
  expect(begin).toMatchObject({ phase: "announcing", boundaryVersion: 1 });
  const remoteAck = await fixture.invoke(
    boundary.command,
    fixture.db.caller,
    boundaryArgs(completed, "remote", { expectedBoundaryVersion: 1, command: "acknowledge" }),
  );
  expect(remoteAck).toMatchObject({ phase: "announcing", acknowledgedByMe: true });
  const childAck = await fixture.invoke(
    boundary.command,
    guardianContext(),
    boundaryArgs(completed, "child", { expectedBoundaryVersion: 1, command: "acknowledge" }),
  );
  expect(childAck).toMatchObject({
    phase: "acknowledged",
    acknowledgedByMe: true,
    acknowledgedByPeer: true,
  });
}

type CallRow = {
  _id: string;
  status: string;
  version: number;
  authorityRevision: number;
  open: boolean;
};
type ChapterRow = { _id: string; status: string; version: number };
type RecordingRow = {
  _id: string;
  phase: string;
  boundaryVersion: number;
  remoteParticipantSid: string;
  childParticipantSid: string;
  binding: Record<string, unknown>;
  activation: {
    status: string;
    attempt: number;
    requestId: string;
    lastFailure?: string;
    leaseUntil?: number;
  };
  revocation?: { status: string; attempt: number; requestId: string; dueAt: number };
};

function currentCall(): CallRow {
  return fixture.db.tables.callSessions[0] as unknown as CallRow;
}

function currentChapter(): ChapterRow {
  return fixture.db.tables.chapters[0] as unknown as ChapterRow;
}

function currentRecording(): RecordingRow {
  return (fixture.db.tables.chapterRecordings?.[0] ?? {}) as RecordingRow;
}

function recordingRows() {
  return fixture.db.tables.chapterRecordings ?? [];
}

function segmentRows() {
  return fixture.db.tables.chapterSegments ?? [];
}

function receiptRows() {
  return fixture.db.tables.chapterRecordingReceipts ?? [];
}

function commandArgs(
  completed: Completed,
  role: "remote" | "child",
  overrides: Partial<Command> = {},
): Command {
  const call = currentCall();
  return {
    ...connectivity(completed, role),
    expectedCallVersion: call.version,
    expectedAuthorityRevision: call.authorityRevision,
    expectedBoundaryVersion: Number(recordingRows()[0]?.boundaryVersion ?? 1),
    requestId: nextRequest(),
    command: "start",
    ...overrides,
  };
}

async function start(completed: Completed, overrides: Partial<Command> = {}) {
  const args = commandArgs(completed, "remote", overrides);
  const view = await fixture.invoke(recordingApi.command, fixture.db.caller, args);
  return { args, view };
}

let segmentSequence = 0;

function addSegment(
  role: "remote" | "child",
  source: "camera" | "microphone",
  phase: "requested" | "active" | "stopping" | "stopped" | "failed" = "active",
  participantSid = role === "remote" ? REMOTE_SID : CHILD_SID,
) {
  const recording = currentRecording();
  const segmentId = `synthetic-segment-${++segmentSequence}`;
  fixture.db.tables.chapterSegments = segmentRows();
  fixture.db.tables.chapterSegments.push({
    _id: segmentId,
    _creationTime: Date.now(),
    recordingId: recording._id,
    chapter: recording.binding,
    role,
    source,
    participantSid,
    trackSid: `TR_synthetic_${segmentSequence}`,
    segmentIndex: 0,
    publishedAt: Date.now(),
    stopRequested: false,
    open: true,
    startDispatched: true,
    observation: {
      egressId: `EG_synthetic_${segmentSequence}`,
      phase,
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

async function confirmActivation() {
  const recordingId = currentRecording()._id;
  const lease = await mutate(recordingApi.claimActivationLease, { recordingId });
  expect(lease).not.toBeNull();
  expect(lease).toMatchObject({
    recordingId,
    attempt: 1,
    remoteParticipantSid: REMOTE_SID,
    childParticipantSid: CHILD_SID,
  });
  await mutate(recordingApi.settleActivationResult, {
    recordingId,
    attempt: lease!.attempt,
    requestId: lease!.requestId,
    outcome: { kind: "confirmed" },
  });
  return lease!;
}

async function refresh() {
  await mutate(recordingApi.refresh, { recordingId: currentRecording()._id });
}

describe("authorized chapter recording start", () => {
  it("is off with canStart only for the remote adult after both current acknowledgements", async () => {
    const completed = await connected();
    await acknowledgedBoundary(completed);

    const remote = await fixture.invoke(
      recordingApi.read,
      fixture.db.caller,
      connectivity(completed, "remote"),
    );
    expect(remote).toEqual({
      callId: completed.args.callId,
      version: completed.args.expectedCallVersion,
      authorityRevision: completed.args.expectedAuthorityRevision,
      boundaryVersion: 1,
      role: "remote",
      phase: "off",
      canPublish: false,
      canStart: true,
      canStop: false,
      activeStreams: 0,
    });
    const child = await fixture.invoke(
      recordingApi.read,
      guardianContext(),
      connectivity(completed, "child"),
    );
    expect(child).toMatchObject({ role: "child", phase: "off", canStart: false });
  });

  it("starts only after both acknowledgements with current versions, then replays the request", async () => {
    const completed = await connected();
    const beforeAck = await start(completed);
    expect(beforeAck.view).toBeNull();
    // A denied start performs no partial credit hold.
    expect(fixture.db.tables.chapterCreditLedger ?? []).toHaveLength(0);
    expect(fixture.db.tables.chapterCreditAccounts ?? []).toHaveLength(0);
    expect(
      (fixture.db.tables.entitlements[0] as Record<string, unknown>).remainingAdventureCredits,
    ).toBe(1);

    await acknowledgedBoundary(completed);
    const { args, view } = await start(completed);
    expect(view).toEqual({
      callId: completed.args.callId,
      version: completed.args.expectedCallVersion + 1,
      authorityRevision: completed.args.expectedAuthorityRevision,
      boundaryVersion: 1,
      role: "remote",
      phase: "starting",
      canPublish: false,
      canStart: false,
      canStop: true,
      activeStreams: 0,
    });
    expect(currentCall()).toMatchObject({
      status: "ACTIVE",
      open: true,
      version: completed.args.expectedCallVersion + 1,
      authorityRevision: completed.args.expectedAuthorityRevision,
    });
    expect(currentChapter()).toMatchObject({ status: "RECORDING_STARTING" });
    expect(currentRecording()).toMatchObject({
      phase: "starting",
      boundaryVersion: 1,
      remoteParticipantSid: REMOTE_SID,
      childParticipantSid: CHILD_SID,
      activation: { status: "pending", attempt: 0 },
    });
    // The final credit is held exactly once in the same mutation; the granted pool is not spent
    // until the retained chapter is consumed by its owner.
    const ledger = fixture.db.tables.chapterCreditLedger ?? [];
    expect(ledger).toEqual([
      expect.objectContaining({
        kind: "RESERVE",
        callId: completed.args.callId,
        chapterId: currentChapter()._id,
        quantity: 1,
      }),
    ]);
    expect(fixture.db.tables.chapterCreditAccounts ?? []).toEqual([
      expect.objectContaining({ ownerUserId: "user-owner", reserved: 1, consumed: 0 }),
    ]);
    expect(
      (fixture.db.tables.entitlements[0] as Record<string, unknown>).remainingAdventureCredits,
    ).toBe(1);

    const replay = await fixture.invoke(recordingApi.command, fixture.db.caller, args);
    expect(replay).toEqual(view);
    expect(recordingRows()).toHaveLength(1);
    expect(receiptRows()).toHaveLength(1);
    expect(fixture.db.tables.chapterCreditLedger ?? []).toHaveLength(1);

    const stale = await fixture.invoke(recordingApi.command, fixture.db.caller, {
      ...args,
      requestId: nextRequest(),
    });
    expect(stale).toBeNull();
    expect(fixture.db.tables.chapterCreditLedger ?? []).toHaveLength(1);
  });

  it("holds the final credit for this recorded call only and never spends it twice", async () => {
    const completed = await connected();
    await acknowledgedBoundary(completed);
    await start(completed);
    const entitlement = fixture.db.tables.entitlements[0];
    expect(entitlement).toMatchObject({ remainingAdventureCredits: 1 });

    // The hold is net of admission but the granted pool is not spent at start. Even with the pool
    // now at zero, this exact call still resolves current authority through its own open hold.
    await fixture.db.db.patch(entitlement._id, { remainingAdventureCredits: 0 });
    await refresh();
    expect(currentRecording().phase).toBe("starting");
    expect(currentCall().status).toBe("ACTIVE");
    expect(
      await fixture.invoke(recordingApi.read, fixture.db.caller, connectivity(completed, "remote")),
    ).toMatchObject({ phase: "starting", canPublish: false });

    // A different call cannot spend the same final credit.
    await expect(
      fixture.invoke(callsModule.create, fixture.db.caller, {
        familyId: "family",
        profileId: SECOND_PROFILE_ID,
        recipientAdultId: GUARDIAN_ID,
        requestId: nextRequest(),
      }),
    ).rejects.toMatchObject({ data: { code: "call_entitlement_unavailable" } });
    expect(fixture.db.tables.chapterCreditLedger ?? []).toHaveLength(1);
    expect(currentRecording().phase).toBe("starting");
  });

  it("denies child start, stale boundary versions, unknown SIDs and unauthorized adults", async () => {
    const completed = await connected();
    await acknowledgedBoundary(completed);

    const childStart = await fixture.invoke(
      recordingApi.command,
      guardianContext(),
      commandArgs(completed, "child"),
    );
    expect(childStart).toBeNull();

    const stale = await fixture.invoke(
      recordingApi.command,
      fixture.db.caller,
      commandArgs(completed, "remote", { expectedBoundaryVersion: 0 }),
    );
    expect(stale).toBeNull();

    const wrongSid = await fixture.invoke(
      recordingApi.command,
      fixture.db.caller,
      commandArgs(completed, "remote", { participantSid: "PA_synthetic_someone_else" }),
    );
    expect(wrongSid).toBeNull();

    const stranger = await fixture.invoke(
      recordingApi.command,
      fixture.db.asAdult(STRANGER_ID),
      commandArgs(completed, "remote"),
    );
    expect(stranger).toBeNull();
    expect(recordingRows()).toHaveLength(0);
    expect(currentCall().status).toBe("HANDOFF_CONFIRMED");
  });

  it("never advances setup before all four streams are provider-confirmed", async () => {
    const completed = await connected();
    await acknowledgedBoundary(completed);
    await start(completed);
    await confirmActivation();

    addSegment("remote", "camera");
    addSegment("remote", "microphone");
    addSegment("child", "camera");
    await refresh();
    expect(recordingRows()[0].phase).toBe("starting");
    expect(currentChapter().status).toBe("RECORDING_STARTING");
    expect(
      await fixture.invoke(recordingApi.read, fixture.db.caller, connectivity(completed, "remote")),
    ).toMatchObject({ phase: "starting", activeStreams: 3, canPublish: true });

    addSegment("child", "microphone");
    await refresh();
    expect(recordingRows()[0].phase).toBe("recording");
    expect(currentChapter().status).toBe("SETUP_IN_PROGRESS");
    const view = await fixture.invoke(
      recordingApi.read,
      fixture.db.caller,
      connectivity(completed, "remote"),
    );
    expect(view).toMatchObject({
      phase: "recording",
      activeStreams: 4,
      canPublish: true,
      canStop: true,
      canStart: false,
    });
  });

  it("recovers an activation lease interrupted between claim and settlement", async () => {
    const completed = await connected();
    await acknowledgedBoundary(completed);
    await start(completed);
    const recordingId = currentRecording()._id;
    const first = await mutate(recordingApi.claimActivationLease, { recordingId });
    expect(first?.attempt).toBe(1);
    expect(currentRecording().activation.status).toBe("running");

    vi.setSystemTime(Date.now() + 31_000);
    const recovered = await mutate(recordingApi.recoverDue, {});
    expect(recovered).toBeGreaterThan(0);
    expect(currentRecording().activation).toMatchObject({ status: "pending", attempt: 1 });

    const second = await mutate(recordingApi.claimActivationLease, { recordingId });
    expect(second?.attempt).toBe(2);
  });

  it("degrades on a replacement connection, then re-authorizes and recovers under the original identity", async () => {
    const completed = await connected();
    await acknowledgedBoundary(completed);
    await start(completed);
    await confirmActivation();
    addAllFourStreams();
    await refresh();
    expect(currentRecording().phase).toBe("recording");

    const replacementSid = "PA_synthetic_recording_child_reconnected";
    const joined = await fixture.invoke(
      presence.ingest,
      fixture.internal,
      presenceArgs(completed, "child", {
        connectionId: replacementSid,
        eventId: nextEvent("child", "joined"),
      }),
    );
    expect(joined).toBe(true);
    await refresh();
    // A replacement join is ambiguous until the old connection's signed departure arrives. It
    // blocks new tracks and shows degraded; it must not stop the recording immediately.
    expect(currentRecording().phase).toBe("degraded");

    const left = await fixture.invoke(
      presence.ingest,
      fixture.internal,
      presenceArgs(completed, "child", {
        connectionId: CHILD_SID,
        kind: "left",
        eventId: nextEvent("child", "left"),
      }),
    );
    expect(left).toBe(true);
    await refresh();
    expect(currentRecording().childParticipantSid).toBe(replacementSid);
    expect(currentRecording().activation.status).toBe("pending");

    const lease = await mutate(recordingApi.claimActivationLease, {
      recordingId: currentRecording()._id,
    });
    expect(lease?.childParticipantSid).toBe(replacementSid);
    await mutate(recordingApi.settleActivationResult, {
      recordingId: currentRecording()._id,
      attempt: lease!.attempt,
      requestId: lease!.requestId,
      outcome: { kind: "confirmed" },
    });

    // A replacement connection starts with new track SIDs. Stopped old segments are not reused.
    fixture.db.tables.chapterSegments = [];
    for (const role of ["remote", "child"] as const) {
      for (const source of ["camera", "microphone"] as const) {
        addSegment(role, source, "active", role === "child" ? replacementSid : REMOTE_SID);
      }
    }
    await refresh();
    expect(currentRecording().phase).toBe("recording");
    expect(currentChapter().status).toBe("SETUP_IN_PROGRESS");
    expect(
      await fixture.invoke(recordingApi.read, guardianContext(), {
        callId: completed.args.callId,
        participantSid: replacementSid,
      }),
    ).toMatchObject({ role: "child", phase: "recording", activeStreams: 4, canPublish: true });
  });

  it("exposes a visible degraded state and compensation when activation keeps failing", async () => {
    const completed = await connected();
    await acknowledgedBoundary(completed);
    await start(completed);
    const recordingId = currentRecording()._id;

    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const lease = await mutate(recordingApi.claimActivationLease, { recordingId });
      expect(lease).not.toBeNull();
      expect(lease!.attempt).toBe(attempt);
      await mutate(recordingApi.settleActivationResult, {
        recordingId,
        attempt,
        requestId: lease!.requestId,
        outcome: { kind: "failed", reason: "unavailable" },
      });
      if (attempt < 4) {
        expect(currentRecording().activation.status).toBe("pending");
        vi.setSystemTime(Date.now() + 20_000);
      }
    }

    expect(recordingRows()[0]).toMatchObject({
      phase: "degraded",
      activation: { status: "failed", attempt: 4, lastFailure: "unavailable" },
      revocation: { status: "pending" },
    });
    expect(currentChapter().status).toBe("RECORDING_STARTING");
    const view = await fixture.invoke(
      recordingApi.read,
      fixture.db.caller,
      connectivity(completed, "remote"),
    );
    expect(view).toMatchObject({ phase: "degraded", canPublish: false, canStart: false });
  });
});

describe("authorized chapter recording stop and revocation", () => {
  it("stops once, blocks new work, stops segments and schedules exact room cleanup", async () => {
    const completed = await connected();
    await acknowledgedBoundary(completed);
    await start(completed);
    await confirmActivation();
    addAllFourStreams();
    await refresh();
    expect(currentChapter().status).toBe("SETUP_IN_PROGRESS");

    const child = guardianContext();
    const stopArgs = commandArgs(completed, "child", {
      command: "stop",
      expectedCallVersion: currentCall().version,
      expectedAuthorityRevision: currentCall().authorityRevision,
      expectedBoundaryVersion: 1,
    });
    const view = await fixture.invoke(recordingApi.command, child, stopArgs);
    expect(view).toMatchObject({
      role: "child",
      phase: "stopping",
      canPublish: false,
      canStart: false,
      canStop: false,
      boundaryVersion: 1,
    });
    expect(currentCall().status).toBe("ENDING");
    expect(currentChapter().status).toBe("FINALIZING");
    expect(recordingRows()[0]).toMatchObject({
      phase: "stopping",
      revocation: { status: "pending" },
    });
    expect(segmentRows().every((row) => row.stopRequested === true)).toBe(true);
    const shutdown = fixture.db.tables.chapterShutdownIntents ?? [];
    expect(shutdown).toHaveLength(1);
    expect(shutdown[0]).toMatchObject({ authorityLoss: { reason: "stop" } });

    const replay = await fixture.invoke(recordingApi.command, child, stopArgs);
    expect(replay).toEqual(view);
    expect(fixture.db.tables.chapterShutdownIntents).toHaveLength(1);

    await mutate(recordingApi.refresh, { recordingId: currentRecording()._id });
    expect(recordingRows()[0]).toMatchObject({ phase: "stopping" });
  });

  it("keeps the stopped projection readable to its original device after the call ends", async () => {
    const completed = await connected();
    await acknowledgedBoundary(completed);
    await start(completed);
    await confirmActivation();
    addAllFourStreams();
    await refresh();
    await fixture.invoke(
      recordingApi.command,
      guardianContext(),
      commandArgs(completed, "child", {
        command: "stop",
        expectedCallVersion: currentCall().version,
        expectedAuthorityRevision: currentCall().authorityRevision,
      }),
    );

    await fixture.db.db.patch(currentCall()._id, {
      status: "ENDED",
      open: false,
      updatedAt: Date.now(),
    });
    await fixture.db.db.patch(currentRecording()._id, {
      phase: "stopped",
      stoppedAt: Date.now(),
    });

    const view = await fixture.invoke(recordingApi.read, guardianContext(), {
      callId: completed.args.callId,
      participantSid: CHILD_SID,
    });
    expect(view).toMatchObject({
      role: "child",
      phase: "stopped",
      canPublish: false,
      canStart: false,
      canStop: false,
      boundaryVersion: 1,
    });
    expect(
      await fixture.invoke(recordingApi.read, guardianContext(), {
        callId: completed.args.callId,
        participantSid: "PA_synthetic_unknown",
      }),
    ).toBeNull();
  });

  it("stops and compensates when another authority-loss path already blocked the call", async () => {
    const completed = await connected();
    await acknowledgedBoundary(completed);
    await start(completed);
    await confirmActivation();
    addAllFourStreams();
    await refresh();

    // Mirrors the consent-authority-loss transaction: call ENDING, chapter FINALIZING, lobby
    // binding cleared and a room-shutdown intent already enqueued.
    await fixture.db.db.patch(currentCall()._id, {
      status: "ENDING",
      authorityRevision: currentCall().authorityRevision + 1,
      version: currentCall().version + 1,
      adultLobby: undefined,
      updatedAt: Date.now(),
    });
    await fixture.db.db.patch(currentChapter()._id, {
      status: "FINALIZING",
      version: currentChapter().version + 1,
      updatedAt: Date.now(),
    });

    await refresh();
    expect(currentRecording().phase).toBe("stopping");
    expect(currentRecording().revocation?.status).toBe("pending");
    expect(segmentRows().every((row) => row.stopRequested === true)).toBe(true);
    expect(currentChapter().status).toBe("FINALIZING");
  });

  it("revokes permissions only after an in-flight activation can no longer grant them", async () => {
    const completed = await connected();
    await acknowledgedBoundary(completed);
    await start(completed);
    const activation = await mutate(recordingApi.claimActivationLease, {
      recordingId: currentRecording()._id,
    });
    expect(activation).not.toBeNull();

    const stop = await fixture.invoke(
      recordingApi.command,
      fixture.db.caller,
      commandArgs(completed, "remote", {
        command: "help",
        expectedCallVersion: currentCall().version,
        expectedAuthorityRevision: currentCall().authorityRevision,
      }),
    );
    expect(stop).toMatchObject({ phase: "stopping" });
    expect(recordingRows()[0].revocation).toMatchObject({ status: "pending" });

    // The late permission result is still settled truthfully, then compensation is scheduled.
    await mutate(recordingApi.settleActivationResult, {
      recordingId: currentRecording()._id,
      attempt: activation!.attempt,
      requestId: activation!.requestId,
      outcome: { kind: "confirmed" },
    });
    expect(currentRecording().activation.status).toBe("confirmed");

    const early = await mutate(recordingApi.claimRevocationLease, {
      recordingId: currentRecording()._id,
    });
    expect(early).toBeNull();
    vi.setSystemTime(Date.now() + 31_000);
    const lease = await mutate(recordingApi.claimRevocationLease, {
      recordingId: currentRecording()._id,
    });
    expect(lease).toMatchObject({
      remoteParticipantSid: REMOTE_SID,
      childParticipantSid: CHILD_SID,
    });
    await mutate(recordingApi.settleRevocationResult, {
      recordingId: currentRecording()._id,
      attempt: lease!.attempt,
      requestId: lease!.requestId,
      outcome: { kind: "confirmed" },
    });
    expect(currentRecording().revocation?.status).toBe("confirmed");
    expect(currentChapter().status).toBe("FINALIZING");
  });

  it("degrades and then stops on a peer departure without claiming setup success", async () => {
    const completed = await connected();
    await acknowledgedBoundary(completed);
    await start(completed);
    await confirmActivation();
    addAllFourStreams();
    await refresh();
    expect(currentChapter().status).toBe("SETUP_IN_PROGRESS");

    const left = await fixture.invoke(
      presence.ingest,
      fixture.internal,
      presenceArgs(completed, "child", {
        connectionId: CHILD_SID,
        kind: "left",
        eventId: nextEvent("child", "left"),
      }),
    );
    expect(left).toBe(true);
    await refresh();
    expect(recordingRows()[0].phase).toBe("degraded");

    vi.setSystemTime(Date.now() + 61_000);
    await mutate(recordingApi.expire, { recordingId: currentRecording()._id });
    expect(recordingRows()[0].phase).toBe("stopping");
    expect(currentCall().status).toBe("ENDING");
    expect(currentChapter().status).toBe("FINALIZING");
    expect(fixture.db.tables.chapterShutdownIntents?.[0]).toMatchObject({
      authorityLoss: { reason: "recovery" },
    });
  });
});

describe("chapter-media provider responses", () => {
  const digest = "a".repeat(40);
  const lease: ProviderLease = {
    recordingId: "chapterRecordings-provider",
    attempt: 1,
    requestId: request(990),
    binding: {
      environment: "test",
      callId: "callSessions-1",
      chapterId: "chapters-1",
      authorityRevision: 2,
      chapterRoomName: `st-chapter-test-${digest}`,
      roomSid: "RM_synthetic_provider_room",
      remoteParticipantId: `chapter-remote-${digest}`,
      childParticipantId: `chapter-child-${digest}`,
      supervisorParticipantId: "nearby-user-guardian-trustedDevices-3",
    },
    remoteParticipantSid: REMOTE_SID,
    childParticipantSid: CHILD_SID,
  };

  function activationResponse(overrides: Record<string, unknown> = {}) {
    return Response.json(
      {
        operation: "activate",
        result: {
          chapterRoomName: lease.binding.chapterRoomName,
          roomSid: lease.binding.roomSid,
          participants: [
            {
              role: "remote",
              sid: lease.remoteParticipantSid,
              changed: true,
              canPublish: true,
              canSubscribe: true,
              canPublishSources: ["camera", "microphone"],
            },
            {
              role: "child",
              sid: lease.childParticipantSid,
              changed: true,
              canPublish: true,
              canSubscribe: true,
              canPublishSources: ["camera", "microphone"],
            },
          ],
          ...overrides,
        },
      },
      { status: 200 },
    );
  }

  it("accepts only the exact activated room, SIDs and camera/microphone capability", async () => {
    const wire: Array<{ url: string; body: unknown; authorization: string | null }> = [];
    fetchMock.mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      wire.push({
        url: request.url,
        body: JSON.parse(await request.clone().text()) as unknown,
        authorization: request.headers.get("authorization"),
      });
      return activationResponse();
    });

    await expect(recordingLib.requestRecordingActivation(lease)).resolves.toEqual({
      kind: "confirmed",
    });
    expect(wire).toHaveLength(1);
    expect(wire[0].url).toBe(`${origin}/api/internal/chapter-media`);
    expect(wire[0].authorization).toBe(`Bearer ${mediaSecret}`);
    expect(wire[0].body).toEqual({
      operation: "activate",
      input: {
        binding: lease.binding,
        remoteParticipantSid: REMOTE_SID,
        childParticipantSid: CHILD_SID,
      },
    });

    fetchMock.mockImplementation(async () =>
      activationResponse({
        participants: [
          {
            role: "remote",
            sid: "PA_synthetic_wrong",
            changed: true,
            canPublish: true,
            canSubscribe: true,
            canPublishSources: ["camera", "microphone"],
          },
          {
            role: "child",
            sid: lease.childParticipantSid,
            changed: true,
            canPublish: true,
            canSubscribe: true,
            canPublishSources: ["camera", "microphone"],
          },
        ],
      }),
    );
    await expect(recordingLib.requestRecordingActivation(lease)).resolves.toEqual({
      kind: "failed",
      reason: "conflict",
    });
  });

  it("treats timeout, malformed and 5xx responses as uncertain, never confirmed", async () => {
    fetchMock.mockRejectedValueOnce(new Error("synthetic network loss"));
    await expect(recordingLib.requestRecordingActivation(lease)).resolves.toEqual({
      kind: "failed",
      reason: "unavailable",
    });
    fetchMock.mockResolvedValueOnce(new Response("not json", { status: 200 }));
    await expect(recordingLib.requestRecordingActivation(lease)).resolves.toEqual({
      kind: "failed",
      reason: "unavailable",
    });
    fetchMock.mockResolvedValueOnce(Response.json({ ok: false }, { status: 503 }));
    await expect(recordingLib.requestRecordingActivation(lease)).resolves.toEqual({
      kind: "failed",
      reason: "unavailable",
    });
  });

  it("accepts only the exact revoked room and both role SIDs", async () => {
    fetchMock.mockImplementation(async () =>
      Response.json(
        {
          operation: "revoke",
          result: {
            chapterRoomName: lease.binding.chapterRoomName,
            roomSid: lease.binding.roomSid,
            roomState: "active",
            participants: [
              {
                role: "remote",
                sid: lease.remoteParticipantSid,
                present: true,
                sidMatched: true,
                changed: true,
              },
              {
                role: "child",
                sid: lease.childParticipantSid,
                present: true,
                sidMatched: true,
                changed: true,
              },
            ],
          },
        },
        { status: 200 },
      ),
    );
    await expect(recordingLib.requestRecordingRevocation(lease)).resolves.toEqual({
      kind: "confirmed",
    });
  });
});

describe("authorized chapter view through ACTIVE", () => {
  it("keeps the authenticated chapter view available during recording", async () => {
    const completed = await connected();
    await acknowledgedBoundary(completed);
    await start(completed);
    await confirmActivation();
    addAllFourStreams();
    await refresh();

    const view = await fixture.invoke(chapterView.read, fixture.db.caller, {
      callId: completed.args.callId,
    });
    expect(view).toMatchObject({
      callId: completed.args.callId,
      role: "remote",
      stage: "ready",
      remotePresent: true,
      childPresent: true,
    });
  });
});
