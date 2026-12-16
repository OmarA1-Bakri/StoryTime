import type { ChapterRoomAdmissionRequest } from "@storytime/validators/src/chapterRoomAdmission";
import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { POST as chapterRoomRoute } from "../app/api/internal/chapter-room/route";
import { POST as lobbyShutdown } from "../app/api/internal/lobby-shutdown/route";
import { GRANT_ID, PHONE_SESSION, TABLET_SESSION } from "./fixtures/callDb";
import { GUARDIAN_ID, ISSUED_AT, STRANGER_ID, type TestContext } from "./fixtures/invitationDb";
import {
  lobby,
  pendingDeletion,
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
    httpAction: convex.httpActionGeneric,
    internalAction: convex.internalActionGeneric,
    internalMutation: convex.internalMutationGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

/** Synthetic LiveKit SDK doubles for the real provider route used by provisioning. */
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
  exportArgs?: () => string;
  exportReturns?: () => string;
};
type ActionContext = {
  runMutation: (ref: FunctionReference<"mutation">, args: unknown) => Promise<unknown>;
};
type Job = { intentId: string };
type Lease = Job & { attempt: number };
type AccessArgs = {
  callId: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
};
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
type VerifiedBinding = ChapterRoomAdmissionRequest["binding"] & { roomSid: string };
type PrepareWork = Lease & { kind: "prepare" };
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
type BoundaryReadArgs = { callId: string; participantSid: string };
type BoundaryCommand = "begin" | "acknowledge" | "cancel";
type BoundaryCommandArgs = {
  callId: string;
  participantSid: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  expectedBoundaryVersion: number;
  requestId: string;
  command: BoundaryCommand;
};

const boundary = await vi.importActual<{
  read: Handler<BoundaryReadArgs, BoundaryView | null>;
  command: Handler<BoundaryCommandArgs, BoundaryView | null>;
  expire: Handler<{ callId: string }, boolean>;
}>("../../../convex/chapterBoundary");
const presence = await vi.importActual<{ ingest: Handler<PresenceArgs, boolean> }>(
  "../../../convex/chapterPresence",
);
const closure = await vi.importActual<{
  claim: Handler<Job, Lease | null>;
  heartbeat: Handler<Lease, unknown>;
  settle: Handler<Lease & { roomAbsent: boolean }>;
  recoverDue: Handler<Record<string, never>>;
  process: Handler<Job, void, ActionContext>;
}>("../../../convex/handoffClosure");
const provision = await vi.importActual<{
  claim: Handler<Job, Work | null>;
  heartbeat: Handler<Lease, Work | null>;
  dispatchPrepare: Handler<Lease, ChapterRoomAdmissionRequest | null>;
  admitPrepare: Handler<never>;
  settlePrepare: Handler<never>;
  complete: Handler<
    Lease,
    { kind: "completed" | "discard" | "terminal"; binding?: VerifiedBinding }
  >;
  fail: Handler<
    Lease & {
      reason: "invalid" | "conflict" | "unavailable" | "denied";
      code?: string;
    },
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
  accept: Handler<AccessArgs & { requestId: string; noticeVersion: string }>;
  confirmHandoff: Handler<ReturnType<typeof verificationArgs>, HandoffResult>;
}>("../../../convex/recordingOps");

const convexSite = "https://provision.synthetic.convex.site";
const origin = "https://storytime.synthetic.example";
const lobbySecret = "synthetic-lobby-shutdown-secret-0123456789";
const chapterSecret = "synthetic-chapter-room-secret-0123456789";
const providerSecret = "synthetic-livekit-api-secret-0123456789";

const REMOTE_SID = "PA_synthetic_boundary_remote";
const CHILD_SID = "PA_synthetic_boundary_child";
const REPLACEMENT_CHILD_SID = "PA_synthetic_boundary_child_2";
const BOUNDARY_FUNCTION = "chapterBoundary:expire";

let requestSequence = 700;
let eventSequence = 0;

function nextRequest() {
  return request(++requestSequence);
}

function nextEvent(role: "remote" | "child", kind: "joined" | "left") {
  return `EV_boundary_${role}_${kind}_${++eventSequence}`;
}

type ChapterOperation = "prepare" | "verify" | "discard";

function createChapterRoomHarness() {
  chapterSdk.reset();
  const wire: Array<{ operation: ChapterOperation; binding: Record<string, unknown> }> = [];

  function parseWire(
    text: string,
  ): { operation: ChapterOperation; binding: Record<string, unknown> } | null {
    try {
      const body = JSON.parse(text) as { operation?: unknown; binding?: unknown };
      const operation = body.operation;
      if (
        (operation === "prepare" || operation === "verify" || operation === "discard") &&
        typeof body.binding === "object" &&
        body.binding !== null
      ) {
        return {
          operation,
          binding: { ...(body.binding as Record<string, unknown>) },
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  async function route(request: Request): Promise<Response> {
    const call = parseWire(await request.clone().text());
    if (call) wire.push(call);
    return chapterRoomRoute(request);
  }

  async function callback(request: Request) {
    const path = new URL(request.url).pathname;
    const match = http.lookup(path, "POST");
    if (!match) throw new Error(`Missing registered handler ${path}`);
    const action = match[0] as unknown as {
      _handler: (ctx: ActionContext, request: Request) => Promise<Response>;
    };
    return action._handler(provisionActionContext, request);
  }

  return { wire, route, callback };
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

beforeEach(async () => {
  fixture = await setupRecordingTest();
  vi.stubEnv("CONVEX_SITE_URL", convexSite);
  vi.stubEnv("STORYTIME_WEB_ORIGIN", origin);
  vi.stubEnv("STORYTIME_LOBBY_SHUTDOWN_SECRET", lobbySecret);
  vi.stubEnv("STORYTIME_CHAPTER_ROOM_SECRET", chapterSecret);
  vi.stubEnv("LIVEKIT_URL", "wss://livekit.synthetic.example");
  vi.stubEnv("LIVEKIT_API_KEY", "synthetic-livekit-api-key");
  vi.stubEnv("LIVEKIT_API_SECRET", providerSecret);
  lobbyProvider.listRooms.mockReset();
  lobbyProvider.deleteRoom.mockReset().mockResolvedValue(undefined);
  harness = createChapterRoomHarness();
  fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin === convexSite) return harness.callback(request);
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

function readBoundary(context: TestContext, callId: string, participantSid: string) {
  return fixture.invoke(boundary.read, context, { callId, participantSid });
}

function commandBoundary(context: TestContext, args: BoundaryCommandArgs) {
  return fixture.invoke(boundary.command, context, args);
}

function expireBoundary(context: TestContext, callId: string) {
  return fixture.invoke(boundary.expire, context, { callId });
}

async function prepareHandoff() {
  const { db, invoke } = fixture;
  const claimed = await fixture.claim();
  const room = (await fixture.begin(claimed)) as Committed["room"];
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
  await invoke(recording.accept, db.caller, { ...notice, requestId: request(201) });
  await invoke(recording.accept, nearby, { ...notice, requestId: request(202) });
  const handoffArgs = verificationArgs(verified, request(203));
  return {
    claimed,
    room,
    commit: () => invoke(recording.confirmHandoff, nearby, handoffArgs),
  };
}

async function committedHandoff(): Promise<Committed> {
  const prepared = await prepareHandoff();
  const committed = await prepared.commit();
  const closureFor = () =>
    fixture.db.tables.handoffClosureIntents.find(
      (row) => row.handoffId === committed.handoff.handoffId,
    )!;
  const closureIntentId = closureFor()._id;
  return {
    ...prepared,
    committed,
    closureJob: { intentId: closureIntentId },
    provisionJob: () => {
      const row = fixture.db.tables.chapterProvisionIntents.find(
        (candidate) => candidate.closureIntentId === closureIntentId,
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
  expect(
    fixture.db.tables.handoffClosureIntents.find((row) => row._id === context.closureJob.intentId),
  ).toMatchObject({ status: "COMPLETED", attempt: 1 });
}

async function completedProvision(): Promise<Completed> {
  const context = await committedHandoff();
  await completeClosure(context);
  await processProvision(context.provisionJob());
  const row = fixture.db.tables.chapterProvisionIntents.at(-1)!;
  expect(row).toMatchObject({ status: "COMPLETED", operation: "verify", attempt: 1 });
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
  const connectionId = sid ?? (role === "remote" ? REMOTE_SID : CHILD_SID);
  const accepted = await fixture.invoke(
    presence.ingest,
    fixture.internal,
    presenceArgs(completed, role, { connectionId }),
  );
  expect(accepted).toBe(true);
}

async function disconnect(completed: Completed, role: "remote" | "child", sid?: string) {
  const connectionId = sid ?? (role === "remote" ? REMOTE_SID : CHILD_SID);
  const accepted = await fixture.invoke(
    presence.ingest,
    fixture.internal,
    presenceArgs(completed, role, {
      connectionId,
      kind: "left",
      eventId: nextEvent(role, "left"),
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

function args(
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

type View = BoundaryView;

function expectAvailable(view: View | null, completed: Completed, role: "remote" | "child") {
  expect(view).toEqual({
    callId: completed.args.callId,
    version: completed.args.expectedCallVersion,
    authorityRevision: completed.args.expectedAuthorityRevision,
    role,
    phase: "available",
    boundaryVersion: 0,
    acknowledgedByMe: false,
    acknowledgedByPeer: false,
    expiresAt: null,
  } satisfies BoundaryView);
}

function expectAnnouncing(
  view: View | null,
  completed: Completed,
  role: "remote" | "child",
  overrides: {
    boundaryVersion?: number;
    acknowledgedByMe?: boolean;
    acknowledgedByPeer?: boolean;
  } = {},
) {
  expect(view).toMatchObject({
    callId: completed.args.callId,
    version: completed.args.expectedCallVersion,
    authorityRevision: completed.args.expectedAuthorityRevision,
    role,
    phase: "announcing",
    boundaryVersion: overrides.boundaryVersion ?? 1,
    acknowledgedByMe: overrides.acknowledgedByMe ?? false,
    acknowledgedByPeer: overrides.acknowledgedByPeer ?? false,
  });
  expect(view?.expiresAt).toBe(Date.now() + 60_000);
}

function expectAcknowledged(view: View | null, completed: Completed, role: "remote" | "child") {
  expect(view).toMatchObject({
    callId: completed.args.callId,
    version: completed.args.expectedCallVersion,
    authorityRevision: completed.args.expectedAuthorityRevision,
    role,
    phase: "acknowledged",
    boundaryVersion: 1,
    acknowledgedByMe: true,
    acknowledgedByPeer: true,
  });
  expect(view?.expiresAt).toBe(Date.now() + 60_000);
}

function rounds() {
  return (fixture.db.tables.chapterBoundaryRounds ?? []).slice();
}

function receipts() {
  return (fixture.db.tables.chapterBoundaryReceipts ?? []).slice();
}

function boundaryAudit() {
  return (fixture.db.tables.auditLogs ?? []).filter((row) =>
    String(row.action).startsWith("chapter_boundary."),
  );
}

function expiryJobs() {
  return (fixture.db.tables.scheduledCallJobs ?? []).filter(
    (row) => row.functionName === BOUNDARY_FUNCTION,
  );
}

function protectedSnapshot() {
  return structuredClone({
    callSessions: fixture.db.tables.callSessions ?? [],
    chapters: fixture.db.tables.chapters ?? [],
    chapterMedia: fixture.db.tables.chapterMedia ?? [],
    chapterProvisionIntents: fixture.db.tables.chapterProvisionIntents ?? [],
    chapterShutdownIntents: fixture.db.tables.chapterShutdownIntents ?? [],
    recordingHandoffs: fixture.db.tables.recordingHandoffs ?? [],
    handoffClosureIntents: fixture.db.tables.handoffClosureIntents ?? [],
    recordingAcceptances: fixture.db.tables.recordingAcceptances ?? [],
    consentGrants: fixture.db.tables.consentGrants ?? [],
    trustedDevices: fixture.db.tables.trustedDevices ?? [],
    entitlements: fixture.db.tables.entitlements ?? [],
    recordings: fixture.db.tables.recordings ?? [],
    assets: fixture.db.tables.assets ?? [],
    chapterPresence: fixture.db.tables.chapterPresence ?? [],
  });
}

function mutableSnapshot() {
  return structuredClone({
    rounds: rounds(),
    receipts: receipts(),
    audit: boundaryAudit(),
    jobs: expiryJobs(),
  });
}

describe("chapter boundary contract", () => {
  it("exposes exactly one authenticated read and command plus the internal expiry mutation", () => {
    expect(Object.keys(boundary).sort()).toEqual(["command", "expire", "read"]);
    expect(boundary.read.isPublic).toBe(true);
    expect(boundary.read.isInternal).toBeUndefined();
    expect(boundary.command.isPublic).toBe(true);
    expect(boundary.command.isInternal).toBeUndefined();
    expect(boundary.expire.isInternal).toBe(true);
    expect(boundary.expire.isPublic).toBeUndefined();
    expect(Object.keys(JSON.parse(boundary.read.exportArgs?.() ?? "{}").value).sort()).toEqual([
      "callId",
      "participantSid",
    ]);
    expect(Object.keys(JSON.parse(boundary.command.exportArgs?.() ?? "{}").value).sort()).toEqual([
      "callId",
      "command",
      "expectedAuthorityRevision",
      "expectedBoundaryVersion",
      "expectedCallVersion",
      "participantSid",
      "requestId",
    ]);
    expect(Object.keys(JSON.parse(boundary.expire.exportArgs?.() ?? "{}").value).sort()).toEqual([
      "callId",
    ]);
  });
});

describe("chapter boundary eligibility", () => {
  it("returns null without an actual restricted connection", async () => {
    const completed = await completedProvision();
    await expect(
      readBoundary(fixture.db.caller, completed.args.callId, REMOTE_SID),
    ).resolves.toBeNull();
    await expect(
      readBoundary(fixture.db.recipient, completed.args.callId, CHILD_SID),
    ).resolves.toBeNull();
  });

  it("returns null for anonymous, unrelated or non-claimed devices and before connection", async () => {
    const completed = await completedProvision();
    const actors: Array<() => TestContext> = [
      () => fixture.db.asAdult(null),
      () => fixture.db.bind(STRANGER_ID, "sess_Stranger"),
      () => fixture.db.bind(GUARDIAN_ID, TABLET_SESSION),
    ];
    for (const actor of actors) {
      await expect(readBoundary(actor(), completed.args.callId, REMOTE_SID)).resolves.toBeNull();
    }
    await connect(completed, "remote");
    // The connected remote role cannot claim the child's signed connection or an invented SID.
    await expect(
      readBoundary(fixture.db.caller, completed.args.callId, CHILD_SID),
    ).resolves.toBeNull();
    await expect(
      readBoundary(fixture.db.caller, completed.args.callId, "PA_not_a_real_connection"),
    ).resolves.toBeNull();
    await expect(
      readBoundary(fixture.db.caller, completed.args.callId, "not-a-participant-sid"),
    ).resolves.toBeNull();
  });

  it("returns null in production even with complete synthetic evidence", async () => {
    const completed = await connected();
    vi.stubEnv("APP_ENV", "production");
    await expect(
      readBoundary(fixture.db.caller, completed.args.callId, REMOTE_SID),
    ).resolves.toBeNull();
  });

  it("reports waiting for the connected role while the peer is absent", async () => {
    const completed = await completedProvision();
    await connect(completed, "remote");
    await expect(
      readBoundary(fixture.db.caller, completed.args.callId, REMOTE_SID),
    ).resolves.toEqual({
      callId: completed.args.callId,
      version: completed.args.expectedCallVersion,
      authorityRevision: completed.args.expectedAuthorityRevision,
      role: "remote",
      phase: "waiting",
      boundaryVersion: 0,
      acknowledgedByMe: false,
      acknowledgedByPeer: false,
      expiresAt: null,
    });
    await expect(
      readBoundary(fixture.db.recipient, completed.args.callId, CHILD_SID),
    ).resolves.toBeNull();
  });

  it("reports available with boundaryVersion 0 once both signed connections are present", async () => {
    const completed = await connected();
    expectAvailable(
      await readBoundary(fixture.db.caller, completed.args.callId, REMOTE_SID),
      completed,
      "remote",
    );
    expectAvailable(
      await readBoundary(fixture.db.recipient, completed.args.callId, CHILD_SID),
      completed,
      "child",
    );
    expect(rounds()).toHaveLength(0);
    expect(receipts()).toHaveLength(0);
  });

  it("fails closed when a role has more than one signed current connection", async () => {
    const completed = await connected();
    await connect(completed, "child", REPLACEMENT_CHILD_SID);
    await expect(
      readBoundary(fixture.db.caller, completed.args.callId, REMOTE_SID),
    ).resolves.toBeNull();
    await disconnect(completed, "child", CHILD_SID);
    await expect(
      readBoundary(fixture.db.caller, completed.args.callId, REMOTE_SID),
    ).resolves.toMatchObject({ phase: "available" });
  });

  it("fails closed when presence evidence no longer names the current call version", async () => {
    const completed = await connected();
    fixture.db.tables.chapterPresence[0].callVersion = 1;
    await expect(
      readBoundary(fixture.db.caller, completed.args.callId, REMOTE_SID),
    ).resolves.toBeNull();
  });

  it("fails closed when the durable round binding is corrupt", async () => {
    const completed = await connected();
    await commandBoundary(fixture.db.caller, args(completed, "remote"));
    fixture.db.tables.chapterBoundaryRounds[0].noticeVersion = "stale-notice";
    await expect(
      readBoundary(fixture.db.caller, completed.args.callId, REMOTE_SID),
    ).resolves.toBeNull();
    await expect(
      readBoundary(fixture.db.recipient, completed.args.callId, CHILD_SID),
    ).resolves.toBeNull();
  });
});

describe("chapter boundary authority", () => {
  it("returns null when current consent, deletion precedence, device or call authority is lost", async () => {
    const completed = await connected();
    const call = completed.args.callId;

    await fixture.db.db.patch(GRANT_ID, { status: "REVOKED" });
    await expect(readBoundary(fixture.db.caller, call, REMOTE_SID)).resolves.toBeNull();
    await fixture.db.db.patch(GRANT_ID, { status: "VERIFIED" });

    fixture.db.tables.dataRemovalRequests.push(pendingDeletion());
    await expect(readBoundary(fixture.db.caller, call, REMOTE_SID)).resolves.toBeNull();
    fixture.db.tables.dataRemovalRequests.pop();

    await fixture.db.db.patch(fixture.callerDeviceId, { status: "revoked" });
    await expect(readBoundary(fixture.db.caller, call, REMOTE_SID)).resolves.toBeNull();
    await fixture.db.db.patch(fixture.callerDeviceId, { status: "active" });

    await fixture.db.db.patch(call, { status: "CANCELLED", open: false });
    await expect(readBoundary(fixture.db.caller, call, REMOTE_SID)).resolves.toBeNull();
  });

  it("returns null when an acceptance is refused, the notice is stale or the chapter is no longer draft", async () => {
    const completed = await connected();
    const call = completed.args.callId;

    await fixture.db.db.patch(fixture.db.tables.recordingAcceptances[0]._id, {
      status: "REFUSED",
    });
    await expect(readBoundary(fixture.db.caller, call, REMOTE_SID)).resolves.toBeNull();
    await fixture.db.db.patch(fixture.db.tables.recordingAcceptances[0]._id, {
      status: "ACCEPTED",
    });

    vi.stubEnv("STORYTIME_RECORDING_NOTICE_VERSION", "recording-notice-2");
    await expect(readBoundary(fixture.db.caller, call, REMOTE_SID)).resolves.toBeNull();
    vi.stubEnv("STORYTIME_RECORDING_NOTICE_VERSION", RECORDING_NOTICE_VERSION);

    await fixture.db.db.patch(fixture.db.tables.chapters[0]._id, { status: "ACTIVE" });
    await expect(readBoundary(fixture.db.caller, call, REMOTE_SID)).resolves.toBeNull();
  });

  it("denies an acknowledgement when consent is revoked mid-announcement without changing the round", async () => {
    const completed = await connected();
    const begun = await commandBoundary(fixture.db.caller, args(completed, "remote"));
    expect(begun).not.toBeNull();
    const before = mutableSnapshot();
    await fixture.db.db.patch(GRANT_ID, { status: "REVOKED" });

    await expect(
      commandBoundary(
        fixture.db.recipient,
        args(completed, "child", {
          command: "acknowledge",
          expectedBoundaryVersion: 1,
        }),
      ),
    ).resolves.toBeNull();
    await expect(
      readBoundary(fixture.db.recipient, completed.args.callId, CHILD_SID),
    ).resolves.toBeNull();
    expect(mutableSnapshot()).toEqual(before);
  });
});

describe("chapter boundary begin", () => {
  it("lets only the remote role begin, from available, with one durable round", async () => {
    const completed = await connected();

    await expect(
      commandBoundary(fixture.db.recipient, args(completed, "child")),
    ).resolves.toBeNull();
    expect(rounds()).toHaveLength(0);

    const begun = await commandBoundary(fixture.db.caller, args(completed, "remote"));
    expectAnnouncing(begun, completed, "remote");
    expect(rounds()).toHaveLength(1);
    expect(rounds()[0]).toMatchObject({
      schemaVersion: 1,
      environment: "test",
      callId: completed.args.callId,
      chapterId: fixture.db.tables.chapters[0]._id,
      boundaryVersion: 1,
      callVersion: completed.args.expectedCallVersion,
      authorityRevision: completed.args.expectedAuthorityRevision,
      noticeVersion: RECORDING_NOTICE_VERSION,
      phase: "ANNOUNCING",
      announcedByRole: "remote",
      announcedByAdultId: "user-owner",
      announcedByDeviceId: String(fixture.callerDeviceId),
      remoteConnectionId: REMOTE_SID,
      childConnectionId: CHILD_SID,
      expiresAt: Date.now() + 60_000,
    });
    expect(receipts()).toHaveLength(1);
    expect(boundaryAudit().map((row) => row.action)).toEqual(["chapter_boundary.begin"]);
    expect(expiryJobs()).toEqual([
      expect.objectContaining({
        timestamp: Date.now() + 60_000,
        functionName: BOUNDARY_FUNCTION,
        args: { callId: completed.args.callId },
      }),
    ]);
    // Audit is content-free: no room, participant identity, SID or profile material.
    const audit = JSON.stringify(boundaryAudit());
    for (const secret of [
      completed.chapterRoomName,
      completed.roomSid,
      completed.remoteIdentity,
      completed.childIdentity,
      REMOTE_SID,
      CHILD_SID,
    ]) {
      expect(audit).not.toContain(secret);
    }
    // Begin changed nothing in the call, media, provisioning or recording tables.
    expect(fixture.db.tables.callSessions[0]).toMatchObject({
      version: completed.args.expectedCallVersion,
      authorityRevision: completed.args.expectedAuthorityRevision,
    });
    expect(fixture.db.tables.chapters[0]).toMatchObject({ status: "DRAFT", version: 1 });
  });

  it("is idempotent for the exact request ID and refuses a second begin with a new request", async () => {
    const completed = await connected();
    const first = args(completed, "remote");
    const view = await commandBoundary(fixture.db.caller, first);
    expectAnnouncing(view, completed, "remote");
    const roundBefore = structuredClone(rounds()[0]);

    await expect(commandBoundary(fixture.db.caller, first)).resolves.toEqual(view);
    expect(rounds()).toHaveLength(1);
    expect(receipts()).toHaveLength(1);
    expect(rounds()[0]).toEqual(roundBefore);

    await expect(
      commandBoundary(fixture.db.caller, args(completed, "remote", { expectedBoundaryVersion: 1 })),
    ).resolves.toBeNull();
    expect(rounds()).toHaveLength(1);
    expect(receipts()).toHaveLength(1);
  });

  it("refuses a begin from a child, an absent peer, a stale version or a mismatched connection", async () => {
    const completed = await completedProvision();
    await connect(completed, "remote");

    await expect(
      commandBoundary(fixture.db.caller, args(completed, "remote", { expectedBoundaryVersion: 5 })),
    ).resolves.toBeNull();
    await expect(
      commandBoundary(fixture.db.caller, args(completed, "remote", { expectedCallVersion: 1 })),
    ).resolves.toBeNull();
    await expect(
      commandBoundary(
        fixture.db.caller,
        args(completed, "remote", { expectedAuthorityRevision: 1 }),
      ),
    ).resolves.toBeNull();
    await expect(
      commandBoundary(
        fixture.db.caller,
        args(completed, "remote", { participantSid: "PA_someone_else" }),
      ),
    ).resolves.toBeNull();
    await expect(
      commandBoundary(fixture.db.recipient, args(completed, "child")),
    ).resolves.toBeNull();
    expect(rounds()).toHaveLength(0);
    expect(receipts()).toHaveLength(0);
    expect(boundaryAudit()).toHaveLength(0);

    await connect(completed, "child");
    await expect(
      commandBoundary(fixture.db.recipient, args(completed, "child")),
    ).resolves.toBeNull();
    expect(rounds()).toHaveLength(0);
  });
});

describe("chapter boundary acknowledgements", () => {
  it("records child-then-remote acknowledgements on one stable round", async () => {
    const completed = await connected();
    const begun = await commandBoundary(fixture.db.caller, args(completed, "remote"));
    expectAnnouncing(begun, completed, "remote");
    const roundId = rounds()[0]._id;

    const childView = await commandBoundary(
      fixture.db.recipient,
      args(completed, "child", { command: "acknowledge", expectedBoundaryVersion: 1 }),
    );
    expectAnnouncing(childView, completed, "child", {
      acknowledgedByMe: true,
      acknowledgedByPeer: false,
    });
    expect(await readBoundary(fixture.db.caller, completed.args.callId, REMOTE_SID)).toMatchObject({
      phase: "announcing",
      boundaryVersion: 1,
      acknowledgedByMe: false,
      acknowledgedByPeer: true,
    });
    expect(rounds()).toHaveLength(1);
    expect(rounds()[0]).toMatchObject({ _id: roundId, phase: "ANNOUNCING" });

    const remoteView = await commandBoundary(
      fixture.db.caller,
      args(completed, "remote", { command: "acknowledge", expectedBoundaryVersion: 1 }),
    );
    expectAcknowledged(remoteView, completed, "remote");
    expect(rounds()[0]).toMatchObject({
      _id: roundId,
      phase: "ACKNOWLEDGED",
      boundaryVersion: 1,
      remoteAckConnectionId: REMOTE_SID,
      childAckConnectionId: CHILD_SID,
    });
    expect(rounds()[0].acknowledgedAt).toBe(Date.now());
    expect(
      await readBoundary(fixture.db.recipient, completed.args.callId, CHILD_SID),
    ).toMatchObject({
      phase: "acknowledged",
      boundaryVersion: 1,
      acknowledgedByMe: true,
      acknowledgedByPeer: true,
      expiresAt: Date.now() + 60_000,
    });
    // Both acknowledgements never start recording, activate the chapter or change the call.
    expect(fixture.db.tables.recordings ?? []).toHaveLength(0);
    expect(fixture.db.tables.chapters[0]).toMatchObject({ status: "DRAFT", version: 1 });
    expect(fixture.db.tables.callSessions[0]).toMatchObject({
      version: completed.args.expectedCallVersion,
      authorityRevision: completed.args.expectedAuthorityRevision,
    });
  });

  it("records remote-then-child acknowledgements with the same stable boundary version", async () => {
    const completed = await connected();
    await commandBoundary(fixture.db.caller, args(completed, "remote"));
    const remoteView = await commandBoundary(
      fixture.db.caller,
      args(completed, "remote", { command: "acknowledge", expectedBoundaryVersion: 1 }),
    );
    expectAnnouncing(remoteView, completed, "remote", {
      acknowledgedByMe: true,
      acknowledgedByPeer: false,
    });
    const childView = await commandBoundary(
      fixture.db.recipient,
      args(completed, "child", { command: "acknowledge", expectedBoundaryVersion: 1 }),
    );
    expectAcknowledged(childView, completed, "child");
    expect(rounds()).toHaveLength(1);
    expect(rounds()[0]).toMatchObject({ boundaryVersion: 1, phase: "ACKNOWLEDGED" });
  });

  it("treats duplicate acknowledgements as no-ops and refuses a stale version", async () => {
    const completed = await connected();
    await commandBoundary(fixture.db.caller, args(completed, "remote"));
    const childAck = args(completed, "child", {
      command: "acknowledge",
      expectedBoundaryVersion: 1,
    });
    const first = await commandBoundary(fixture.db.recipient, childAck);
    expectAnnouncing(first, completed, "child", { acknowledgedByMe: true });
    const ackedAt = rounds()[0].childAcknowledgedAt;

    await expect(commandBoundary(fixture.db.recipient, childAck)).resolves.toEqual(first);
    await expect(
      commandBoundary(
        fixture.db.recipient,
        args(completed, "child", { command: "acknowledge", expectedBoundaryVersion: 1 }),
      ),
    ).resolves.toEqual(first);
    expect(rounds()[0].childAcknowledgedAt).toBe(ackedAt);

    await expect(
      commandBoundary(
        fixture.db.recipient,
        args(completed, "child", {
          command: "acknowledge",
          expectedBoundaryVersion: 0,
        }),
      ),
    ).resolves.toBeNull();
    const remoteView = await commandBoundary(
      fixture.db.caller,
      args(completed, "remote", { command: "acknowledge", expectedBoundaryVersion: 1 }),
    );
    expectAcknowledged(remoteView, completed, "remote");
    expect(rounds()[0]).toMatchObject({ phase: "ACKNOWLEDGED", boundaryVersion: 1 });
    expect(rounds()[0].childAcknowledgedAt).toBe(ackedAt);
  });

  it("refuses an acknowledgement before a round and from the wrong role connection", async () => {
    const completed = await connected();
    await expect(
      commandBoundary(
        fixture.db.recipient,
        args(completed, "child", { command: "acknowledge", expectedBoundaryVersion: 0 }),
      ),
    ).resolves.toBeNull();
    await commandBoundary(fixture.db.caller, args(completed, "remote"));
    await expect(
      commandBoundary(
        fixture.db.caller,
        args(completed, "remote", {
          command: "acknowledge",
          expectedBoundaryVersion: 1,
          participantSid: CHILD_SID,
        }),
      ),
    ).resolves.toBeNull();
    expect(rounds()[0]).toMatchObject({ phase: "ANNOUNCING" });
  });
});

describe("chapter boundary cancellation and recovery", () => {
  it("lets either role cancel, invalidating both acknowledgements without recording", async () => {
    const completed = await connected();
    await commandBoundary(fixture.db.caller, args(completed, "remote"));
    await commandBoundary(
      fixture.db.recipient,
      args(completed, "child", { command: "acknowledge", expectedBoundaryVersion: 1 }),
    );

    const cancelled = await commandBoundary(
      fixture.db.recipient,
      args(completed, "child", { command: "cancel", expectedBoundaryVersion: 1 }),
    );
    expect(cancelled).toMatchObject({
      phase: "recovering",
      boundaryVersion: 1,
      acknowledgedByMe: false,
      acknowledgedByPeer: false,
      expiresAt: null,
    });
    expect(rounds()[0]).toMatchObject({
      phase: "RECOVERING",
      terminalReason: "cancelled",
      cancelledByRole: "child",
      cancelledByAdultId: "user-guardian",
    });
    for (const [actor, sid] of [
      [fixture.db.caller, REMOTE_SID],
      [fixture.db.recipient, CHILD_SID],
    ] as const) {
      await expect(readBoundary(actor, completed.args.callId, sid)).resolves.toMatchObject({
        phase: "recovering",
        boundaryVersion: 1,
        acknowledgedByMe: false,
        acknowledgedByPeer: false,
        expiresAt: null,
      });
    }
    expect(fixture.db.tables.recordings ?? []).toHaveLength(0);
  });

  it("cancels acknowledged evidence and requires a fresh round with new acknowledgements", async () => {
    const completed = await connected();
    await commandBoundary(fixture.db.caller, args(completed, "remote"));
    await commandBoundary(
      fixture.db.caller,
      args(completed, "remote", { command: "acknowledge", expectedBoundaryVersion: 1 }),
    );
    await commandBoundary(
      fixture.db.recipient,
      args(completed, "child", { command: "acknowledge", expectedBoundaryVersion: 1 }),
    );
    expectAcknowledged(
      await readBoundary(fixture.db.caller, completed.args.callId, REMOTE_SID),
      completed,
      "remote",
    );

    await expect(
      commandBoundary(
        fixture.db.caller,
        args(completed, "remote", { command: "cancel", expectedBoundaryVersion: 1 }),
      ),
    ).resolves.toMatchObject({ phase: "recovering", boundaryVersion: 1 });
    expect(await readBoundary(fixture.db.caller, completed.args.callId, REMOTE_SID)).toMatchObject({
      phase: "recovering",
      acknowledgedByMe: false,
      acknowledgedByPeer: false,
    });

    const second = await commandBoundary(
      fixture.db.caller,
      args(completed, "remote", { expectedBoundaryVersion: 1 }),
    );
    expectAnnouncing(second, completed, "remote", { boundaryVersion: 2 });
    expect(rounds()).toHaveLength(2);
    expect(rounds()[0]).toMatchObject({ boundaryVersion: 1, phase: "RECOVERING" });
    expect(rounds()[1]).toMatchObject({ boundaryVersion: 2, phase: "ANNOUNCING" });
    expect(rounds()[1].remoteAcknowledgedAt).toBeUndefined();
    expect(rounds()[1].childAcknowledgedAt).toBeUndefined();
  });

  it("refuses cancel when no round exists and treats a repeated cancel as the same recovering view", async () => {
    const completed = await connected();
    await expect(
      commandBoundary(
        fixture.db.caller,
        args(completed, "remote", { command: "cancel", expectedBoundaryVersion: 0 }),
      ),
    ).resolves.toBeNull();
    await commandBoundary(fixture.db.caller, args(completed, "remote"));
    const cancel = args(completed, "remote", {
      command: "cancel",
      expectedBoundaryVersion: 1,
    });
    const first = await commandBoundary(fixture.db.caller, cancel);
    expect(first).toMatchObject({ phase: "recovering" });
    await expect(commandBoundary(fixture.db.caller, cancel)).resolves.toEqual(first);
    expect(rounds()).toHaveLength(1);
  });

  it("recovers a replaced connection and starts the next round at the previous maximum plus one", async () => {
    const completed = await connected();
    await commandBoundary(fixture.db.caller, args(completed, "remote"));
    await commandBoundary(
      fixture.db.recipient,
      args(completed, "child", { command: "acknowledge", expectedBoundaryVersion: 1 }),
    );
    await disconnect(completed, "child");
    await connect(completed, "child", REPLACEMENT_CHILD_SID);

    const recovered = await readBoundary(fixture.db.caller, completed.args.callId, REMOTE_SID);
    expect(recovered).toMatchObject({
      phase: "recovering",
      boundaryVersion: 1,
      acknowledgedByMe: false,
      acknowledgedByPeer: false,
      expiresAt: null,
    });
    await expect(
      readBoundary(fixture.db.recipient, completed.args.callId, CHILD_SID),
    ).resolves.toBeNull();

    const next = await commandBoundary(
      fixture.db.caller,
      args(completed, "remote", { expectedBoundaryVersion: 1 }),
    );
    expectAnnouncing(next, completed, "remote", { boundaryVersion: 2 });
    expect(rounds()[0]).toMatchObject({
      boundaryVersion: 1,
      phase: "RECOVERING",
      terminalReason: "connection_replaced",
    });
    expect(rounds()[1]).toMatchObject({
      boundaryVersion: 2,
      phase: "ANNOUNCING",
      childConnectionId: REPLACEMENT_CHILD_SID,
    });

    await expect(
      commandBoundary(
        fixture.db.caller,
        args(completed, "remote", {
          command: "acknowledge",
          expectedBoundaryVersion: 2,
        }),
      ),
    ).resolves.toMatchObject({ phase: "announcing", acknowledgedByMe: true });
    await expect(
      commandBoundary(
        fixture.db.recipient,
        args(completed, "child", {
          command: "acknowledge",
          expectedBoundaryVersion: 2,
          participantSid: REPLACEMENT_CHILD_SID,
        }),
      ),
    ).resolves.toMatchObject({
      phase: "acknowledged",
      boundaryVersion: 2,
      acknowledgedByMe: true,
      acknowledgedByPeer: true,
    });
  });

  it("reports waiting after a peer departs and recovers when it returns on a new connection", async () => {
    const completed = await connected();
    await commandBoundary(fixture.db.caller, args(completed, "remote"));
    await commandBoundary(
      fixture.db.caller,
      args(completed, "remote", { command: "acknowledge", expectedBoundaryVersion: 1 }),
    );
    await commandBoundary(
      fixture.db.recipient,
      args(completed, "child", { command: "acknowledge", expectedBoundaryVersion: 1 }),
    );
    await disconnect(completed, "child");

    await expect(
      readBoundary(fixture.db.caller, completed.args.callId, REMOTE_SID),
    ).resolves.toMatchObject({
      phase: "waiting",
      boundaryVersion: 1,
      acknowledgedByMe: false,
      acknowledgedByPeer: false,
      expiresAt: null,
    });
    await expect(
      readBoundary(fixture.db.recipient, completed.args.callId, CHILD_SID),
    ).resolves.toBeNull();
    await expect(
      commandBoundary(
        fixture.db.caller,
        args(completed, "remote", { command: "cancel", expectedBoundaryVersion: 1 }),
      ),
    ).resolves.toBeNull();

    await connect(completed, "child", REPLACEMENT_CHILD_SID);
    await expect(
      readBoundary(fixture.db.caller, completed.args.callId, REMOTE_SID),
    ).resolves.toMatchObject({ phase: "recovering", boundaryVersion: 1 });
    const next = await commandBoundary(
      fixture.db.caller,
      args(completed, "remote", { expectedBoundaryVersion: 1 }),
    );
    expectAnnouncing(next, completed, "remote", { boundaryVersion: 2 });
    expect(rounds()[0]).toMatchObject({
      phase: "RECOVERING",
      terminalReason: "connection_replaced",
    });
  });
});

describe("chapter boundary expiry", () => {
  it("fails closed at the deadline and the scheduled mutation terminates the round", async () => {
    const completed = await connected();
    const begun = await commandBoundary(fixture.db.caller, args(completed, "remote"));
    const expiresAt = begun!.expiresAt!;
    expect(expiryJobs()[0].timestamp).toBe(expiresAt);

    vi.setSystemTime(expiresAt);
    await expect(
      readBoundary(fixture.db.caller, completed.args.callId, REMOTE_SID),
    ).resolves.toMatchObject({
      phase: "recovering",
      boundaryVersion: 1,
      acknowledgedByMe: false,
      acknowledgedByPeer: false,
      expiresAt: null,
    });
    // A stale acknowledgement is refused and writes nothing.
    const before = mutableSnapshot();
    await expect(
      commandBoundary(
        fixture.db.recipient,
        args(completed, "child", {
          command: "acknowledge",
          expectedBoundaryVersion: 1,
        }),
      ),
    ).resolves.toBeNull();
    expect(mutableSnapshot()).toEqual(before);

    await expect(expireBoundary(fixture.internal, completed.args.callId)).resolves.toBe(true);
    expect(rounds()[0]).toMatchObject({
      phase: "RECOVERING",
      terminalReason: "expired",
    });
    await expect(expireBoundary(fixture.internal, completed.args.callId)).resolves.toBe(false);
    expect(boundaryAudit().map((row) => row.action)).toEqual([
      "chapter_boundary.begin",
      "chapter_boundary.expire",
    ]);

    const next = await commandBoundary(
      fixture.db.caller,
      args(completed, "remote", { expectedBoundaryVersion: 1 }),
    );
    expectAnnouncing(next, completed, "remote", { boundaryVersion: 2 });
    expect(rounds()[0]).toMatchObject({ phase: "RECOVERING", terminalReason: "expired" });
  });

  it("expires acknowledged evidence too", async () => {
    const completed = await connected();
    const begun = await commandBoundary(fixture.db.caller, args(completed, "remote"));
    await commandBoundary(
      fixture.db.caller,
      args(completed, "remote", { command: "acknowledge", expectedBoundaryVersion: 1 }),
    );
    await commandBoundary(
      fixture.db.recipient,
      args(completed, "child", { command: "acknowledge", expectedBoundaryVersion: 1 }),
    );
    expectAcknowledged(
      await readBoundary(fixture.db.recipient, completed.args.callId, CHILD_SID),
      completed,
      "child",
    );
    const acknowledgedAt = rounds()[0].acknowledgedAt;

    vi.setSystemTime(begun!.expiresAt!);
    await expect(
      readBoundary(fixture.db.recipient, completed.args.callId, CHILD_SID),
    ).resolves.toMatchObject({
      phase: "recovering",
      acknowledgedByMe: false,
      acknowledgedByPeer: false,
    });
    await expect(expireBoundary(fixture.internal, completed.args.callId)).resolves.toBe(true);
    expect(rounds()[0]).toMatchObject({
      phase: "RECOVERING",
      terminalReason: "expired",
      acknowledgedAt,
    });
  });

  it("does nothing before the recorded deadline and after a newer round began", async () => {
    const completed = await connected();
    const begun = await commandBoundary(fixture.db.caller, args(completed, "remote"));
    vi.setSystemTime(begun!.expiresAt! - 1);
    await expect(expireBoundary(fixture.internal, completed.args.callId)).resolves.toBe(false);
    expect(rounds()[0]).toMatchObject({ phase: "ANNOUNCING" });

    await commandBoundary(
      fixture.db.caller,
      args(completed, "remote", { command: "cancel", expectedBoundaryVersion: 1 }),
    );
    vi.setSystemTime(begun!.expiresAt!);
    // The old scheduled expiry must not touch a round that is already recovered.
    await expect(expireBoundary(fixture.internal, completed.args.callId)).resolves.toBe(false);
    expect(rounds()[0]).toMatchObject({ phase: "RECOVERING", terminalReason: "cancelled" });
  });
});

describe("chapter boundary concurrency", () => {
  it("serializes two different begin requests into one round and one refusal", async () => {
    const completed = await connected();
    const [first, second] = await Promise.all([
      commandBoundary(fixture.db.caller, args(completed, "remote")),
      commandBoundary(fixture.db.caller, args(completed, "remote")),
    ]);
    const views = [first, second];
    expect(views.filter((view) => view !== null)).toHaveLength(1);
    expect(views.find((view) => view !== null)).toMatchObject({
      phase: "announcing",
      boundaryVersion: 1,
    });
    expect(rounds()).toHaveLength(1);
    expect(receipts()).toHaveLength(1);
  });

  it("returns the same view for duplicate concurrent request IDs", async () => {
    const completed = await connected();
    const begin = args(completed, "remote");
    const [first, second] = await Promise.all([
      commandBoundary(fixture.db.caller, begin),
      commandBoundary(fixture.db.caller, begin),
    ]);
    expect(first).toEqual(second);
    expect(first).toMatchObject({ phase: "announcing", boundaryVersion: 1 });
    expect(rounds()).toHaveLength(1);
    expect(receipts()).toHaveLength(1);
  });

  it("converges concurrent role acknowledgements to acknowledged with one receipt each", async () => {
    const completed = await connected();
    await commandBoundary(fixture.db.caller, args(completed, "remote"));
    const [remoteView, childView] = await Promise.all([
      commandBoundary(
        fixture.db.caller,
        args(completed, "remote", { command: "acknowledge", expectedBoundaryVersion: 1 }),
      ),
      commandBoundary(
        fixture.db.recipient,
        args(completed, "child", { command: "acknowledge", expectedBoundaryVersion: 1 }),
      ),
    ]);
    expect(remoteView).toMatchObject({
      phase: "announcing",
      boundaryVersion: 1,
      acknowledgedByMe: true,
      acknowledgedByPeer: false,
    });
    // The child's acknowledgement is the one that completed the round.
    expect(childView).toMatchObject({ phase: "acknowledged", boundaryVersion: 1 });
    expect(rounds()).toHaveLength(1);
    expect(rounds()[0]).toMatchObject({ phase: "ACKNOWLEDGED", boundaryVersion: 1 });
    expect(receipts()).toHaveLength(3); // begin + both acknowledgements
  });

  it("does not regress acknowledged evidence on a delayed stale acknowledgement", async () => {
    const completed = await connected();
    await commandBoundary(fixture.db.caller, args(completed, "remote"));
    await commandBoundary(
      fixture.db.caller,
      args(completed, "remote", { command: "acknowledge", expectedBoundaryVersion: 1 }),
    );
    await commandBoundary(
      fixture.db.recipient,
      args(completed, "child", { command: "acknowledge", expectedBoundaryVersion: 1 }),
    );
    const before = structuredClone(rounds()[0]);
    await expect(
      commandBoundary(
        fixture.db.recipient,
        args(completed, "child", { command: "acknowledge", expectedBoundaryVersion: 0 }),
      ),
    ).resolves.toBeNull();
    expect(rounds()[0]).toEqual(before);
  });
});

describe("chapter boundary effects", () => {
  it("never changes call, chapter, media, provisioning, consent, device or recording state", async () => {
    const completed = await connected();
    const before = protectedSnapshot();

    const begun = await commandBoundary(fixture.db.caller, args(completed, "remote"));
    expectAnnouncing(begun, completed, "remote");
    await commandBoundary(
      fixture.db.caller,
      args(completed, "remote", { command: "acknowledge", expectedBoundaryVersion: 1 }),
    );
    await commandBoundary(
      fixture.db.recipient,
      args(completed, "child", { command: "acknowledge", expectedBoundaryVersion: 1 }),
    );
    expectAcknowledged(
      await readBoundary(fixture.db.caller, completed.args.callId, REMOTE_SID),
      completed,
      "remote",
    );
    await commandBoundary(
      fixture.db.recipient,
      args(completed, "child", { command: "cancel", expectedBoundaryVersion: 1 }),
    );

    expect(protectedSnapshot()).toEqual(before);
    expect(fixture.db.tables.recordings ?? []).toHaveLength(0);
    expect(fixture.db.tables.assets ?? []).toHaveLength(0);
    expect(fixture.db.tables.chapters[0]).toMatchObject({ status: "DRAFT", version: 1 });
  });

  it("writes nothing for denied commands", async () => {
    const completed = await connected();
    const before = mutableSnapshot();
    const cases: Array<[TestContext, BoundaryCommandArgs]> = [
      [fixture.db.recipient, args(completed, "child")],
      [
        fixture.db.caller,
        args(completed, "remote", { command: "acknowledge", expectedBoundaryVersion: 0 }),
      ],
      [
        fixture.db.caller,
        args(completed, "remote", { command: "cancel", expectedBoundaryVersion: 0 }),
      ],
      [fixture.db.caller, args(completed, "remote", { command: "begin", expectedCallVersion: 1 })],
      [
        fixture.db.caller,
        // Invalid request ID fails the strict validator.
        args(completed, "remote", { requestId: "not-a-request-id" }),
      ],
      [
        fixture.db.caller,
        // Invalid participant SID fails the strict validator.
        args(completed, "remote", { participantSid: "PA_bad sid" }),
      ],
    ];
    for (const [context, command] of cases) {
      await expect(commandBoundary(context, command)).resolves.toBeNull();
    }
    expect(mutableSnapshot()).toEqual(before);
  });
});
