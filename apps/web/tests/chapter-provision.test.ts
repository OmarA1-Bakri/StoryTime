import {
  chapterRoomOperationRequestSchema,
  type ChapterRoomAdmissionRequest,
  type ChapterRoomOperationRequest,
} from "@storytime/validators/src/chapterRoomAdmission";
import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { POST as chapterRoomRoute } from "../app/api/internal/chapter-room/route";
import { POST as lobbyShutdown } from "../app/api/internal/lobby-shutdown/route";
import { GRANT_ID, PHONE_SESSION } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ASSIGNMENT_ID,
  GUARDIAN_ID,
  GUARDIAN_MEMBERSHIP_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  type Row,
  type TestContext,
} from "./fixtures/invitationDb";
import {
  callCommand,
  calls,
  lobby,
  lobbyCommand,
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
    httpAction: convex.httpActionGeneric,
    internalAction: convex.internalActionGeneric,
    internalMutation: convex.internalMutationGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

/**
 * Synthetic LiveKit SDK doubles shared by the real chapter-room route. The route constructs its
 * provider from process configuration, so these classes are the only network boundary in the test.
 */
const chapterSdk = vi.hoisted(() => {
  type SyntheticRoom = {
    name: string;
    sid: string;
    maxParticipants: number;
    activeRecording: boolean;
    participants: string[];
  };
  const stored = new Map<string, SyntheticRoom>();
  const createOptions: Array<Record<string, unknown>> = [];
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
        createOptions.push({ ...options });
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
      [...stored.values()]
        .filter((room) => names.includes(room.name))
        .map((room) => snapshot(room)),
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
    createOptions.length = 0;
    nextSid = 1;
    for (const method of Object.values(rooms)) method.mockClear();
    egress.listEgress.mockClear();
  }
  return { stored, createOptions, rooms, egress, reset, RoomServiceClient, EgressClient };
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
type Job = { intentId: string };
type Lease = Job & { attempt: number };
type Room = {
  callId: string;
  status: string;
  version: number;
  authorityRevision: number;
  roomName: string;
  roomSid: string;
  remoteIdentity: string;
  nearbyIdentity: string;
};
type HandoffArgs = ReturnType<typeof verificationArgs>;
type HandoffResult = {
  chapterId: string;
  version: number;
  authorityRevision: number;
  handoff: { handoffId: string; committedAt: number; consentGrantVersion: number };
};
type AcceptArgs = {
  callId: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  requestId: string;
  noticeVersion: string;
};
type VerifiedBinding = ChapterRoomAdmissionRequest["binding"] & { roomSid: string };
type PrepareWork = Lease & { kind: "prepare" };
type RoomWork = Lease & { kind: "verify" | "discard"; binding: VerifiedBinding };
type Work = PrepareWork | RoomWork;
type ClosureActionContext = {
  runMutation: (
    ref: FunctionReference<"mutation">,
    args: Record<string, unknown>,
  ) => Promise<unknown>;
};
type ProvisionActionContext = ClosureActionContext;

const closure = await vi.importActual<{
  claim: Handler<Job, Lease | null>;
  heartbeat: Handler<Lease, unknown>;
  settle: Handler<Lease & { roomAbsent: boolean }>;
  recoverDue: Handler<Record<string, never>>;
  process: Handler<Job, void, ClosureActionContext>;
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
    Lease & {
      removed: boolean;
      reason?: "invalid" | "conflict" | "unavailable";
    },
    { kind: "reconciled" | "reprepared" | "retry" | "terminal" }
  >;
  recoverDue: Handler<Record<string, never>>;
  process: Handler<Job, void, ProvisionActionContext>;
  cleanup: Handler<Job, void, ProvisionActionContext>;
  claimRoomCleanup: Handler<Job, RoomWork | null>;
  settleRoomCleanup: Handler<
    Lease & ({ removed: true } | { removed: false; reason: "unavailable" }),
    boolean
  >;
  retryRoomCleanup: Handler<Job & { expectedAttempt: number }, boolean>;
}>("../../../convex/chapterProvision");
vi.mock("./_generated/api", async () => {
  const { anyApi } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internal: anyApi };
});
const { default: http } = await vi.importActual<{ default: HttpRouter }>("../../../convex/http");
const recording = await vi.importActual<{
  accept: Handler<AcceptArgs>;
  confirmHandoff: Handler<HandoffArgs, HandoffResult>;
}>("../../../convex/recordingOps");
const consent = await vi.importActual<{
  withdraw: Handler<{
    familyId: string;
    profileId: string;
    grantId: string;
    expectedVersion: number;
    requestId: string;
  }>;
}>("../../../convex/consentOps");
const terminal = await vi.importActual<{
  readChildModeTerminalEvidence: (ctx: TestContext, lock: Row) => Promise<boolean>;
}>("../../../convex/lib/childModeTermination");

const origin = "https://storytime.synthetic.example";
const convexSite = "https://provision.synthetic.convex.site";
const lobbySecret = "synthetic-lobby-shutdown-secret-0123456789";
const chapterSecret = "synthetic-chapter-room-secret-0123456789";
const providerSecret = "synthetic-livekit-api-secret-0123456789";
const withdrawal = {
  familyId: FAMILY_ID,
  profileId: PROFILE_ID,
  grantId: GRANT_ID,
  expectedVersion: 2,
  requestId: "withdraw-during-chapter-provision",
};
const error = (code: string) => ({ data: { code } });
const audit = (action: string) =>
  (fixture.db.tables.auditLogs ?? []).filter((row) => row.action === action);

function createChapterRoomHarness() {
  chapterSdk.reset();
  const wire: ChapterRoomOperationRequest[] = [];
  const beforeSettlement: Array<() => void | Promise<void>> = [];

  async function route(request: Request): Promise<Response> {
    const parsed = chapterRoomOperationRequestSchema.safeParse(await request.clone().json());
    if (parsed.success) wire.push(parsed.data);
    return chapterRoomRoute(request);
  }

  async function callback(request: Request) {
    const path = new URL(request.url).pathname;
    const match = http.lookup(path, "POST");
    if (!match) throw new Error(`Missing registered handler ${path}`);
    if (path === "/internal/chapter-room/settle") {
      for (const hook of beforeSettlement.splice(0)) await hook();
    }
    const action = match[0] as unknown as {
      _handler: (ctx: ProvisionActionContext, request: Request) => Promise<Response>;
    };
    return action._handler(provisionActionContext, request);
  }

  async function request(body: (typeof wire)[number]) {
    return route(
      new Request(new URL("/api/internal/chapter-room", origin), {
        method: "POST",
        headers: {
          authorization: `Bearer ${chapterSecret}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
    );
  }

  async function prepare(admission: ChapterRoomAdmissionRequest) {
    const response = await request({ operation: "prepare", ...admission });
    expect(response.status).toBe(200);
    return (await response.json()) as { roomSid: string };
  }

  return {
    wire,
    beforeSettlement,
    route,
    callback,
    request,
    prepare,
    operations: () => wire.map((call) => call.operation),
    created: () => chapterSdk.rooms.createRoom.mock.calls.length,
    createOptions: chapterSdk.createOptions,
    liveRoom: (name: string) => chapterSdk.stored.get(name),
    freeSids: () => [...chapterSdk.stored.values()].map((room) => room.sid),
  };
}

type Harness = ReturnType<typeof createChapterRoomHarness>;

let fixture: Awaited<ReturnType<typeof setupRecordingTest>>;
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
  fetchMock = vi
    .fn<typeof fetch>()
    .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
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

const closureActionContext: ClosureActionContext = {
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

const provisionActionContext: ProvisionActionContext = {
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
      case "chapterProvision:claimRoomCleanup":
        return mutate(provision.claimRoomCleanup, args);
      case "chapterProvision:settleRoomCleanup":
        return mutate(provision.settleRoomCleanup, args);
    }
    throw new Error("unexpected provision internal mutation");
  },
};

const processClosure = (job: Job) => closure.process._handler(closureActionContext, job);
const processProvision = (job: Job, actionContext = provisionActionContext) =>
  provision.process._handler(actionContext, job);
const processCleanup = (job: Job) => provision.cleanup._handler(provisionActionContext, job);
const closureRow = () => fixture.db.tables.handoffClosureIntents.at(-1)!;
const provisionRow = () => fixture.db.tables.chapterProvisionIntents.at(-1)!;
const chapterMediaRows = () => fixture.db.tables.chapterMedia ?? [];
const provisionJobs = () =>
  fixture.db.tables.scheduledCallJobs.filter(
    (job) => job.functionName === "chapterProvision:process",
  );
const chapterRoomFetches = () =>
  fetchMock.mock.calls.filter(([input]) => {
    const href =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : (input as Request).url;
    return href.includes("/api/internal/chapter-room");
  });

async function prepareHandoff() {
  const { db, invoke } = fixture;
  const claimed = await fixture.claim();
  const room = await fixture.begin(claimed);
  await mutate(lobby.recordPresence, presenceEvent(room, "remote"));
  const joined = await mutate(lobby.recordPresence, presenceEvent(room, "nearby"));
  const nearby = db.asAdult(GUARDIAN_ID, {
    issuer: "https://synthetic.example",
    sid: PHONE_SESSION,
    storytime_reauthenticated_at: Date.now(),
  });
  const verified = await invoke(lobby.verify, nearby, verificationArgs(joined));
  const notice = { ...lobbyCommand(verified), noticeVersion: RECORDING_NOTICE_VERSION };
  await invoke(recording.accept, db.caller, { ...notice, requestId: request(201) });
  await invoke(recording.accept, nearby, { ...notice, requestId: request(202) });
  const handoffArgs = verificationArgs(verified, request(203));
  return {
    claimed,
    room: room as Room,
    commit: () => invoke(recording.confirmHandoff, nearby, handoffArgs),
  };
}

async function committedHandoff() {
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
    closureJob: { intentId: closureIntentId } as Job,
    provisionJob: () =>
      ({
        intentId: fixture.db.tables.chapterProvisionIntents.find(
          (row) => row.closureIntentId === closureIntentId,
        )!._id,
      }) as Job,
  };
}

type Committed = Awaited<ReturnType<typeof committedHandoff>>;

async function completeClosure(context: Committed) {
  lobbyProvider.listRooms
    .mockResolvedValueOnce([{ name: context.room.roomName, sid: context.room.roomSid }])
    .mockResolvedValueOnce([]);
  await processClosure(context.closureJob);
  expect(closureRow()).toMatchObject({ status: "COMPLETED", attempt: 1 });
  expect(provisionRow()).toMatchObject({ status: "PENDING", operation: "prepare" });
}

async function dispatchPrepare(job: Job) {
  const lease = await mutate(provision.claim, job);
  if (!lease || lease.kind !== "prepare") throw new Error("Expected a prepare lease");
  const admission = await mutate(provision.dispatchPrepare, { ...job, attempt: lease.attempt });
  if (!admission) throw new Error("Expected a persisted prepare dispatch");
  return admission;
}

async function exhaustCancelledDiscard() {
  const context = await committedHandoff();
  await completeClosure(context);
  harness.beforeSettlement.push(async () => {
    await fixture.invoke(calls.cancel, fixture.db.caller, {
      ...callCommand({ ...context.claimed, ...context.committed }, 207),
    });
  });
  const job = context.provisionJob();
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    chapterSdk.rooms.deleteRoom.mockRejectedValueOnce(new Error("synthetic discard unavailable"));
    vi.setSystemTime(Number(provisionRow().notBefore));
    await processProvision(job);
    expect(provisionRow()).toMatchObject({ attempt, fenceReason: "authority_lost" });
    expect(provisionRow()).not.toHaveProperty("reconciledAt");
  }
  expect(provisionRow()).toMatchObject({
    status: "DEAD_LETTER",
    operation: "discard",
    attempt: 5,
    fenceReason: "authority_lost",
    terminalReason: "attempts_exhausted",
    cleanup: { status: "PENDING", attempt: 0, attemptLimit: 3 },
    cleanupDueAt: Date.now() + 60_000,
  });
  const [roomSid] = harness.freeSids();
  expect(roomSid).toBe(provisionRow().roomSid);
  expect(harness.operations()).toEqual(["prepare", ...Array(5).fill("discard")]);
  return { job, roomSid };
}

async function reconcileVanishedRoom(context: Committed) {
  await completeClosure(context);
  const job = context.provisionJob();
  let roomSid: string | undefined;
  harness.beforeSettlement.push(() => {
    const [room] = chapterSdk.stored.values();
    roomSid = room.sid;
    chapterSdk.stored.delete(room.name);
  });

  await processProvision(job);

  expect(roomSid).toEqual(expect.any(String));
  expect(harness.operations()).toEqual(["prepare", "verify", "discard"]);
  const { authorityRevision, ...prepared } = harness.wire[0].binding;
  const binding = { ...prepared, roomSid };
  expect(harness.wire[2].binding).toEqual({ ...binding, authorityRevision });
  expect(provisionRow()).toMatchObject({
    ...binding,
    handoffRevision: authorityRevision,
    status: "PENDING",
    operation: "discard",
    attempt: 1,
    reconciledAt: Date.now(),
  });
  expect(provisionRow()).not.toHaveProperty("fenceReason");
  expect(harness.freeSids()).toEqual([]);
  return { job, roomSid, chapterRoomName: prepared.chapterRoomName, reconciledAt: Date.now() };
}

async function recoverFencedRoom(job: Job) {
  if (provisionRow().status === "RUNNING") {
    vi.setSystemTime(Number(provisionRow().leaseExpiresAt));
    await mutate(provision.recoverDue, {});
    vi.setSystemTime(Number(provisionRow().notBefore));
    await processProvision(job);
  } else {
    vi.setSystemTime(Number(provisionRow().cleanupDueAt));
    await processCleanup(job);
  }
}

async function cancelHandoff(context: Committed) {
  await fixture.invoke(calls.cancel, fixture.db.caller, {
    ...callCommand({ ...context.claimed, ...context.committed }, 207),
  });
}

function canReturnToAdult() {
  return terminal.readChildModeTerminalEvidence(
    fixture.internal,
    fixture.db.tables.childModeLocks[0],
  );
}

describe("chapter room provisioning after closure", () => {
  it("is internal-only and exposes only leased orchestration primitives", () => {
    expect(Object.keys(provision).sort()).toEqual([
      "admitPrepare",
      "claim",
      "claimRoomCleanup",
      "cleanup",
      "complete",
      "dispatchPrepare",
      "fail",
      "heartbeat",
      "process",
      "recoverDue",
      "retryRoomCleanup",
      "settleDiscard",
      "settlePrepare",
      "settleRoomCleanup",
    ]);
    for (const handler of Object.values(provision)) {
      expect(handler.isInternal).toBe(true);
      expect(handler.isPublic).toBeUndefined();
    }
  });

  it("atomically enqueues exactly one durable job when the closure confirms absence", async () => {
    const context = await committedHandoff();
    const { db } = fixture;
    expect(db.tables.chapterProvisionIntents ?? []).toEqual([]);
    expect(chapterMediaRows()).toEqual([]);

    await completeClosure(context);

    expect(db.tables.chapterProvisionIntents).toHaveLength(1);
    expect(provisionRow()).toMatchObject({
      environment: "test",
      closureIntentId: context.closureJob.intentId,
      callId: context.room.callId,
      callVersion: context.committed.version,
      authorityRevision: context.committed.authorityRevision,
      handoffRevision: context.room.authorityRevision,
      consentGrantVersion: context.committed.handoff.consentGrantVersion,
      supervisorIdentity: context.room.nearbyIdentity,
      operation: "prepare",
      status: "PENDING",
      attempt: 0,
      notBefore: Date.now(),
    });
    expect(provisionRow()).not.toHaveProperty("roomSid");
    expect(provisionJobs()).toEqual([
      expect.objectContaining({ timestamp: Date.now(), args: { intentId: provisionRow()._id } }),
    ]);
    // The closure boundary writes no chapter media, provider room, grant or activation.
    expect(chapterMediaRows()).toEqual([]);
    expect(chapterRoomFetches()).toEqual([]);
    expect(db.tables.chapters[0]).toMatchObject({ status: "DRAFT", version: 1 });
    expect(db.tables.recordingHandoffs[0].status).toBe("COMMITTED");
    expect(db.tables.recordingAcceptances).toHaveLength(2);
    expect(JSON.stringify(db.tables)).not.toContain(chapterSecret);
    expect(JSON.stringify(db.tables)).not.toContain(lobbySecret);

    // A replayed settle references the same single intent and never double-schedules.
    const scheduled = provisionJobs().length;
    await processClosure(context.closureJob);
    expect(provisionJobs()).toHaveLength(scheduled);
    expect(db.tables.chapterProvisionIntents).toHaveLength(1);
  });

  it("prepares exactly one empty unrecorded room and preserves the draft chapter", async () => {
    const context = await committedHandoff();
    await completeClosure(context);
    const beforeCall = structuredClone(fixture.db.tables.callSessions);
    const beforeHandoff = structuredClone(fixture.db.tables.recordingHandoffs);

    await processProvision(context.provisionJob());

    expect(provisionRow()).toMatchObject({
      status: "COMPLETED",
      operation: "verify",
      completedAt: Date.now(),
      callVersion: context.committed.version,
      authorityRevision: context.committed.authorityRevision,
      handoffRevision: context.room.authorityRevision,
    });
    expect(provisionRow()).not.toHaveProperty("leaseExpiresAt");
    const binding = {
      environment: "test",
      callId: context.room.callId,
      chapterId: fixture.db.tables.chapters[0]._id,
      // The provider binding carries the committed handoff revision, not the newer call revision.
      authorityRevision: context.room.authorityRevision,
      chapterRoomName: provisionRow().chapterRoomName,
      remoteParticipantId: provisionRow().remoteParticipantId,
      childParticipantId: provisionRow().childParticipantId,
      supervisorParticipantId: context.room.nearbyIdentity,
      roomSid: provisionRow().roomSid,
    };
    expect(binding.authorityRevision).toBe(context.committed.authorityRevision - 1);
    expect(binding.chapterRoomName).toMatch(/^st-chapter-test-[0-9a-f]{40}$/);
    expect(binding.remoteParticipantId).toMatch(/^chapter-remote-[0-9a-f]{40}$/);
    expect(binding.childParticipantId).toMatch(/^chapter-child-[0-9a-f]{40}$/);
    expect(
      new Set([
        binding.remoteParticipantId,
        binding.childParticipantId,
        binding.supervisorParticipantId,
      ]).size,
    ).toBe(3);

    expect(harness.operations()).toEqual(["prepare", "verify"]);
    const [prepareCall, verifyCall] = harness.wire;
    expect(prepareCall.binding).toEqual({
      environment: "test",
      callId: binding.callId,
      chapterId: binding.chapterId,
      authorityRevision: binding.authorityRevision,
      chapterRoomName: binding.chapterRoomName,
      remoteParticipantId: binding.remoteParticipantId,
      childParticipantId: binding.childParticipantId,
      supervisorParticipantId: binding.supervisorParticipantId,
    });
    expect(prepareCall).toMatchObject({
      operation: "prepare",
      intentId: context.provisionJob().intentId,
      attempt: 1,
      roomGeneration: provisionRow().roomGeneration,
    });
    expect(prepareCall.binding).not.toHaveProperty("roomSid");
    expect(verifyCall.binding).toEqual({ ...prepareCall.binding, roomSid: binding.roomSid });
    for (const [, init] of chapterRoomFetches()) {
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${chapterSecret}`);
      expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
      expect(init?.redirect).toBe("error");
    }

    expect(harness.created()).toBe(1);
    expect(harness.createOptions).toEqual([
      {
        name: binding.chapterRoomName,
        emptyTimeout: 120,
        departureTimeout: 20,
        maxParticipants: 2,
      },
    ]);
    expect(harness.liveRoom(String(binding.chapterRoomName))).toMatchObject({
      sid: binding.roomSid,
      maxParticipants: 2,
      activeRecording: false,
      participants: [],
    });
    expect(chapterSdk.egress.listEgress).toHaveBeenCalled();
    expect(fixture.db.tables.chapterMedia).toEqual([
      expect.objectContaining({
        chapterRoomName: binding.chapterRoomName,
        remoteParticipantId: binding.remoteParticipantId,
        childParticipantId: binding.childParticipantId,
        supervisorIdentity: binding.supervisorParticipantId,
        status: "PREPARED",
        version: 1,
      }),
    ]);
    expect(audit("chapter.room.prepared")).toEqual([
      expect.objectContaining({
        targetType: "chapter_room_provision",
        targetId: provisionRow()._id,
        metadata: {
          callVersion: context.committed.version,
          authorityRevision: context.room.authorityRevision,
          consentGrantVersion: context.committed.handoff.consentGrantVersion,
        },
      }),
    ]);
    // No token, grant, recording, activation or media participant is produced.
    expect(fixture.db.tables.callSessions).toEqual(beforeCall);
    expect(fixture.db.tables.recordingHandoffs).toEqual(beforeHandoff);
    expect(fixture.db.tables.chapters[0]).toMatchObject({ status: "DRAFT", version: 1 });
    expect(provisionRow()).not.toHaveProperty("token");
    expect(provisionRow()).not.toHaveProperty("egressId");
    expect(chapterSdk.egress.listEgress).toHaveBeenCalled();
    for (const room of chapterSdk.stored.values()) expect(room.participants).toEqual([]);

    // Replays are idempotent: no second room, fetch, audit or state transition.
    const completed = structuredClone(provisionRow());
    await processProvision(context.provisionJob());
    expect(provisionRow()).toEqual(completed);
    expect(harness.operations()).toEqual(["prepare", "verify"]);
    expect(harness.created()).toBe(1);
    expect(audit("chapter.room.prepared")).toHaveLength(1);
  });

  it("fences a cancelled call before any provider or media call", async () => {
    const context = await committedHandoff();
    await completeClosure(context);
    await fixture.invoke(calls.cancel, fixture.db.caller, {
      ...callCommand({ ...context.claimed, ...context.committed }, 207),
    });

    await processProvision(context.provisionJob());

    expect(provisionRow()).toMatchObject({
      status: "DEAD_LETTER",
      fenceReason: "authority_invalid",
    });
    expect(provisionRow()).not.toHaveProperty("roomSid");
    expect(chapterRoomFetches()).toEqual([]);
    expect(harness.created()).toBe(0);
    expect(chapterMediaRows()).toEqual([]);
    expect(fixture.db.tables.chapters[0]).toMatchObject({ status: "CANCELLED" });
    expect(fixture.db.tables.callShutdownIntents).toEqual([
      expect.objectContaining({ status: "PENDING", stopRecording: false }),
    ]);
  });

  it("dead-letters a revocation detected before the provider call", async () => {
    const context = await committedHandoff();
    await completeClosure(context);
    await fixture.invoke(
      consent.withdraw,
      fixture.db.asAdult(OWNER_ID, { storytime_reauthenticated_at: Date.now() }),
      withdrawal,
    );

    await processProvision(context.provisionJob());

    // The retained closure no longer names the exact current call authority, so no lease reaches
    // the media or provider boundary.
    expect(provisionRow()).toMatchObject({
      status: "DEAD_LETTER",
      fenceReason: "authority_invalid",
    });
    expect(chapterRoomFetches()).toEqual([]);
    expect(chapterMediaRows()).toEqual([]);
    expect(fixture.db.tables.chapters[0]).toMatchObject({ status: "CANCELLED" });
  });

  const races: Array<[string, (context: Committed) => Promise<void>]> = [
    [
      "consent revocation",
      async () => {
        await fixture.invoke(
          consent.withdraw,
          fixture.db.asAdult(OWNER_ID, { storytime_reauthenticated_at: Date.now() }),
          withdrawal,
        );
      },
    ],
    [
      "pending deletion",
      async () => {
        fixture.db.tables.dataRemovalRequests.push(pendingDeletion());
      },
    ],
    [
      "call cancellation",
      async (context) => {
        await fixture.invoke(calls.cancel, fixture.db.caller, {
          ...callCommand({ ...context.claimed, ...context.committed }, 207),
        });
      },
    ],
  ];

  it.each(races)(
    "reconciles the exact empty room after %s arrives while the provider is preparing",
    async (_label, race) => {
      const context = await committedHandoff();
      await completeClosure(context);
      harness.beforeSettlement.push(() => race(context));

      await processProvision(context.provisionJob());

      expect(provisionRow()).toMatchObject({
        status: "DEAD_LETTER",
        operation: "discard",
        roomSid: expect.any(String),
        reconciledAt: Date.now(),
      });
      expect(provisionRow().fenceReason).toBe("authority_lost");
      expect(harness.operations()).toEqual(["prepare", "discard"]);
      expect(harness.freeSids()).toEqual([]);
      // The preparation record retains its authority binding; nothing became a grant or recording.
      expect(chapterMediaRows()).toHaveLength(1);
      expect(chapterMediaRows()[0]).toMatchObject({ status: "PREPARED", version: 1 });
      expect(fixture.db.tables.recordingHandoffs[0].status).toBe("COMMITTED");
      expect(audit("chapter.room.prepared")).toEqual([]);
      expect(fixture.db.tables.chapters[0].status).not.toBe("ACTIVE");
    },
  );

  it("never deletes a different provider room that took over the canonical name", async () => {
    const context = await committedHandoff();
    await completeClosure(context);
    harness.beforeSettlement.push(() => {
      const [room] = [...chapterSdk.stored.values()];
      chapterSdk.stored.set(room.name, { ...room, sid: "RM_replacement_room_sid" });
    });

    await processProvision(context.provisionJob());

    // Verification's conflict requires reconciliation with the exact original SID. The route
    // refuses because the name now maps to another SID, so the replacement room survives.
    expect(provisionRow()).toMatchObject({ status: "PENDING", operation: "discard" });
    expect(harness.operations()).toEqual(["prepare", "verify", "discard"]);
    expect(chapterSdk.rooms.deleteRoom).not.toHaveBeenCalled();
    expect(harness.freeSids()).toEqual(["RM_replacement_room_sid"]);

    for (let attempt = 1; attempt <= 4; attempt += 1) {
      vi.setSystemTime(Number(provisionRow().notBefore));
      await processProvision(context.provisionJob());
    }
    expect(provisionRow()).toMatchObject({
      status: "DEAD_LETTER",
      terminalReason: "attempts_exhausted",
      roomSid: expect.any(String),
    });
    expect(provisionRow()).not.toHaveProperty("reconciledAt");
    expect(harness.freeSids()).toEqual(["RM_replacement_room_sid"]);
    expect(chapterSdk.rooms.deleteRoom).not.toHaveBeenCalled();

    vi.setSystemTime(Number(provisionRow().cleanupDueAt));
    await processCleanup(context.provisionJob());
    expect(provisionRow()).toMatchObject({
      cleanup: { status: "FAILED", attempt: 1, failure: "conflict" },
    });
    expect(provisionRow()).not.toHaveProperty("reconciledAt");
    expect(harness.freeSids()).toEqual(["RM_replacement_room_sid"]);
    expect(chapterSdk.rooms.deleteRoom).not.toHaveBeenCalled();
    expect(harness.created()).toBe(1);
  });

  it("recovers a cancelled exact room after five failures without replaying provisioning", async () => {
    const { job, roomSid } = await exhaustCancelledDiscard();
    await processProvision(job);
    await processCleanup(job);
    expect(chapterSdk.rooms.deleteRoom).toHaveBeenCalledTimes(5);
    vi.setSystemTime(Number(provisionRow().cleanupDueAt));
    const scheduledCleanup = () =>
      fixture.db.tables.scheduledCallJobs.filter(
        (entry) => entry.functionName === "chapterProvision:cleanup",
      );
    const scheduledBeforeCron = scheduledCleanup().length;
    await mutate(provision.recoverDue, {});
    expect(scheduledCleanup()).toHaveLength(scheduledBeforeCron + 1);
    expect(scheduledCleanup().at(-1)).toMatchObject({ timestamp: Date.now(), args: job });
    await processCleanup(job);
    await processCleanup(job);
    expect(chapterSdk.rooms.deleteRoom).toHaveBeenCalledTimes(6);
    expect(harness.freeSids()).toEqual([]);
    expect(harness.wire.at(-1)).toMatchObject({ operation: "discard", binding: { roomSid } });
    expect(harness.created()).toBe(1);
    expect(audit("chapter.room.prepared")).toEqual([]);
    expect(provisionRow()).toMatchObject({
      status: "DEAD_LETTER",
      attempt: 5,
      fenceReason: "authority_lost",
      terminalReason: "attempts_exhausted",
      cleanup: { status: "RECONCILED", attempt: 1 },
      reconciledAt: Date.now(),
    });
    expect(provisionRow()).not.toHaveProperty("cleanupDueAt");
    expect(await mutate(provision.retryRoomCleanup, { ...job, expectedAttempt: 1 })).toBe(false);
  });

  it("recovers an abandoned cleanup lease and ignores duplicate and stale results", async () => {
    const { job } = await exhaustCancelledDiscard();
    vi.setSystemTime(Number(provisionRow().cleanupDueAt));
    const first = (await mutate(provision.claimRoomCleanup, job))!;
    expect(first.attempt).toBe(1);
    expect(await mutate(provision.claimRoomCleanup, job)).toBeNull();
    expect(
      (await harness.request({ operation: "discard", binding: first.binding as VerifiedBinding }))
        .status,
    ).toBe(200);
    // The worker crashed after the provider confirmed removal and before settlement.
    vi.setSystemTime(Number(provisionRow().cleanupDueAt));
    await mutate(provision.recoverDue, {});
    await processCleanup(job);
    expect(provisionRow()).not.toHaveProperty("reconciledAt");
    expect(provisionRow()).toMatchObject({
      cleanup: { status: "PENDING", attempt: 1, failure: "lease_expired" },
      cleanupDueAt: Date.now() + 120_000,
    });
    expect(await mutate(provision.settleRoomCleanup, { ...job, attempt: 1, removed: true })).toBe(
      false,
    );
    vi.setSystemTime(Number(provisionRow().cleanupDueAt));
    await processCleanup(job);
    expect(provisionRow()).toMatchObject({
      cleanup: { status: "RECONCILED", attempt: 2 },
      reconciledAt: Date.now(),
    });
    expect(chapterSdk.rooms.deleteRoom).toHaveBeenCalledTimes(6);
    expect(await mutate(provision.settleRoomCleanup, { ...job, attempt: 2, removed: true })).toBe(
      false,
    );
  });

  it("bounds permanent failures and permits one explicit versioned safe retry", async () => {
    const { job, roomSid } = await exhaustCancelledDiscard();
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      chapterSdk.rooms.deleteRoom.mockRejectedValueOnce(new Error("synthetic discard unavailable"));
      vi.setSystemTime(Number(provisionRow().cleanupDueAt));
      await processCleanup(job);
      expect(provisionRow()).toMatchObject({ cleanup: { attempt, failure: "unavailable" } });
      if (attempt < 3) {
        expect(provisionRow().cleanupDueAt).toBe(Date.now() + 60_000 * 2 ** attempt);
      }
    }
    expect(provisionRow()).toMatchObject({
      status: "DEAD_LETTER",
      attempt: 5,
      cleanup: { status: "FAILED", attempt: 3 },
      fenceReason: "authority_lost",
      terminalReason: "attempts_exhausted",
    });
    expect(provisionRow()).not.toHaveProperty("cleanupDueAt");
    expect(provisionRow()).not.toHaveProperty("reconciledAt");
    expect(harness.freeSids()).toEqual([roomSid]);
    await mutate(provision.recoverDue, {});
    await processCleanup(job);
    expect(chapterSdk.rooms.deleteRoom).toHaveBeenCalledTimes(8);
    expect(await mutate(provision.retryRoomCleanup, { ...job, expectedAttempt: 2 })).toBe(false);
    expect(await mutate(provision.retryRoomCleanup, { ...job, expectedAttempt: 3 })).toBe(true);
    expect(await mutate(provision.retryRoomCleanup, { ...job, expectedAttempt: 3 })).toBe(false);
    vi.setSystemTime(Number(provisionRow().cleanupDueAt));
    await processCleanup(job);
    expect(provisionRow()).toMatchObject({
      cleanup: { status: "RECONCILED", attempt: 4, attemptLimit: 4 },
      reconciledAt: Date.now(),
    });
    expect(harness.freeSids()).toEqual([]);
    expect(harness.created()).toBe(1);
  });

  it.each(["active", "superseded", "occupied", "recording"] as const)(
    "leaves an exact %s room untouched during cleanup",
    async (state) => {
      const { job, roomSid } = await exhaustCancelledDiscard();
      const room = harness.liveRoom(String(provisionRow().chapterRoomName))!;
      switch (state) {
        case "active":
          fixture.db.tables.chapters[0].status = "STORY_ACTIVE";
          break;
        case "superseded":
          fixture.db.tables.chapterProvisionIntents.unshift({
            ...provisionRow(),
            _id: "replacement",
          });
          break;
        case "occupied":
          room.participants.push(String(provisionRow().childParticipantId));
          break;
        case "recording":
          room.activeRecording = true;
          break;
      }
      vi.setSystemTime(Number(provisionRow().cleanupDueAt));
      await processCleanup(job);
      expect(provisionRow()).toMatchObject({
        cleanup: {
          status: "FAILED",
          failure: state === "active" || state === "superseded" ? "binding_unsafe" : "conflict",
        },
      });
      expect(provisionRow()).not.toHaveProperty("reconciledAt");
      expect(chapterSdk.rooms.deleteRoom).toHaveBeenCalledTimes(5);
      expect(harness.freeSids()).toEqual([roomSid]);
    },
  );

  it("allows one explicit cleanup of an older exhausted binding without inventing its fence", async () => {
    const { job } = await exhaustCancelledDiscard();
    await fixture.db.db.patch(job.intentId, {
      cleanup: undefined,
      cleanupDueAt: undefined,
      terminalReason: undefined,
      fenceReason: "attempts_exhausted",
    });
    expect(await mutate(provision.retryRoomCleanup, { ...job, expectedAttempt: 0 })).toBe(true);
    vi.setSystemTime(Number(provisionRow().cleanupDueAt));
    await processCleanup(job);
    expect(provisionRow()).toMatchObject({
      fenceReason: "attempts_exhausted",
      cleanup: { status: "RECONCILED", attempt: 1 },
      reconciledAt: Date.now(),
    });
    expect(harness.freeSids()).toEqual([]);
  });

  it("bounds an unavailable provider and dead-letters without inventing a deletion", async () => {
    const context = await committedHandoff();
    await completeClosure(context);
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname === "/api/internal/lobby-shutdown") return lobbyShutdown(request);
      if (url.pathname === "/api/internal/chapter-room") {
        return new Response(JSON.stringify({ ok: false }), { status: 503 });
      }
      throw new Error(`unexpected fetch path ${url.pathname}`);
    });

    for (const attempt of [1, 2, 3, 4, 5]) {
      await processProvision(context.provisionJob());
      expect(provisionRow().attempt).toBe(attempt);
      if (attempt < 5) {
        expect(provisionRow()).toMatchObject({
          status: "PENDING",
          notBefore: Date.now() + 1_000 * 2 ** (attempt - 1),
        });
        expect(provisionRow()).not.toHaveProperty("roomSid");
        vi.setSystemTime(Number(provisionRow().notBefore));
      }
    }
    expect(provisionRow()).toMatchObject({
      status: "DEAD_LETTER",
      terminalReason: "attempts_exhausted",
    });
    expect(provisionRow()).not.toHaveProperty("roomSid");
    expect(harness.created()).toBe(0);
    await processProvision(context.provisionJob());
    expect(provisionRow().attempt).toBe(5);
  });

  it("recovers a crash after settlement by verifying the persisted exact SID once", async () => {
    const context = await committedHandoff();
    await completeClosure(context);
    const admission = await dispatchPrepare(context.provisionJob());
    const created = await harness.prepare(admission);
    expect(provisionRow()).toMatchObject({
      status: "RUNNING",
      operation: "verify",
      roomSid: created.roomSid,
      attempt: 1,
    });

    // Crash: the verify/complete mutations never ran. Recovery waits for lease expiry.
    vi.setSystemTime(Number(provisionRow().leaseExpiresAt));
    await mutate(provision.recoverDue, {});
    expect(provisionRow()).toMatchObject({ status: "PENDING", operation: "verify", attempt: 1 });
    vi.setSystemTime(Number(provisionRow().notBefore));

    await processProvision(context.provisionJob());

    expect(provisionRow()).toMatchObject({
      status: "COMPLETED",
      operation: "verify",
      roomSid: created.roomSid,
      attempt: 2,
    });
    expect(harness.created()).toBe(1);
    expect(harness.wire.map((call) => call.operation)).toEqual(["prepare", "verify"]);
    expect(harness.liveRoom(admission.binding.chapterRoomName)?.sid).toBe(created.roomSid);
    expect(audit("chapter.room.prepared")).toHaveLength(1);
  });

  it("does not redispatch after the provider creates a room without returning an exact SID", async () => {
    const context = await committedHandoff();
    await completeClosure(context);
    const job = context.provisionJob();
    const createRoom = chapterSdk.rooms.createRoom.getMockImplementation()!;
    chapterSdk.rooms.createRoom.mockImplementationOnce(async (...args) => {
      await createRoom(...args);
      throw new Error("synthetic provider response lost");
    });

    await processProvision(job);
    expect(provisionRow()).toMatchObject({
      status: "DEAD_LETTER",
      operation: "prepare",
      attempt: 1,
      fenceReason: "prepare_outcome_uncertain",
    });
    expect(provisionRow()).not.toHaveProperty("roomSid");
    expect(harness.freeSids()).toHaveLength(1);
    await cancelHandoff(context);
    vi.setSystemTime(Date.now() + 60_000);
    await mutate(provision.recoverDue, {});
    await processProvision(job);
    await processCleanup(job);

    expect(harness.operations()).toEqual(["prepare"]);
    expect(harness.created()).toBe(1);
    expect(harness.freeSids()).toHaveLength(1);
    expect(await canReturnToAdult()).toBe(false);
  });

  it("confirms a vanished empty room before preparing a distinct room generation", async () => {
    const context = await committedHandoff();
    const { job, roomSid, chapterRoomName } = await reconcileVanishedRoom(context);

    vi.setSystemTime(Number(provisionRow().notBefore));
    await processProvision(job, {
      async runMutation(ref, args) {
        const result = await provisionActionContext.runMutation(ref, args);
        if (getFunctionName(ref) === "chapterProvision:claim") {
          expect(result).toMatchObject({ kind: "prepare", attempt: 2 });
          expect(provisionRow()).toMatchObject({
            status: "RUNNING",
            operation: "prepare",
            attempt: 2,
          });
          for (const field of [
            "reconciledAt",
            "roomSid",
            "chapterRoomName",
            "remoteParticipantId",
            "childParticipantId",
            "supervisorParticipantId",
          ]) {
            expect(provisionRow()).not.toHaveProperty(field);
          }
          expect(harness.created()).toBe(1);
          const claimed = structuredClone(provisionRow());
          expect(
            await mutate(provision.settleDiscard, { ...job, attempt: 1, removed: true }),
          ).toEqual({
            kind: "retry",
          });
          expect(provisionRow()).toEqual(claimed);
        }
        return result;
      },
    });

    expect(provisionRow()).toMatchObject({ status: "COMPLETED", attempt: 2 });
    expect(provisionRow().chapterRoomName).not.toBe(chapterRoomName);
    const first = harness.wire[0];
    const second = harness.wire[3];
    expect(first.operation).toBe("prepare");
    expect(second).toMatchObject({
      operation: "prepare",
      attempt: 2,
      intentId: job.intentId,
      binding: { chapterRoomName: provisionRow().chapterRoomName },
    });
    if (first.operation !== "prepare" || second.operation !== "prepare") {
      throw new Error("Expected two prepare requests");
    }
    expect(second.roomGeneration).not.toBe(first.roomGeneration);
    expect(provisionRow().roomSid).not.toBe(roomSid);
    expect(provisionRow()).not.toHaveProperty("reconciledAt");
    expect(harness.created()).toBe(2);
    expect(harness.operations()).toEqual(["prepare", "verify", "discard", "prepare", "verify"]);
    expect(harness.freeSids()).toEqual([provisionRow().roomSid]);
    expect(chapterMediaRows()).toHaveLength(1);
    expect(chapterMediaRows()[0]).toMatchObject({ status: "PREPARED" });
    expect(fixture.db.tables.chapters[0]).toMatchObject({ status: "DRAFT", version: 1 });
  });

  it("uses confirmed exact discard evidence when cancellation wins before the next claim", async () => {
    const context = await committedHandoff();
    const { job, roomSid, chapterRoomName, reconciledAt } = await reconcileVanishedRoom(context);

    vi.setSystemTime(reconciledAt + 1);
    await cancelHandoff(context);
    expect(await mutate(provision.claim, job)).toBeNull();

    expect(provisionRow()).toMatchObject({
      status: "DEAD_LETTER",
      operation: "discard",
      attempt: 1,
      roomSid,
      chapterRoomName,
      reconciledAt,
    });
    expect(await canReturnToAdult()).toBe(true);
    expect(harness.operations()).toEqual(["prepare", "verify", "discard"]);
    expect(harness.created()).toBe(1);
    expect(harness.freeSids()).toEqual([]);
  });

  it("keeps adult return locked after cancellation until the newly dispatched room is discarded", async () => {
    const context = await committedHandoff();
    const { job, roomSid, chapterRoomName, reconciledAt } = await reconcileVanishedRoom(context);
    let signalProviderCreated!: () => void;
    const providerCreated = new Promise<void>((resolve) => {
      signalProviderCreated = resolve;
    });
    let deliverResponse!: () => void;
    const providerResponse = new Promise<void>((resolve) => {
      deliverResponse = resolve;
    });
    harness.beforeSettlement.push(() => {
      signalProviderCreated();
      return providerResponse;
    });
    vi.setSystemTime(reconciledAt + 1);
    const processing = processProvision(job);
    let newSid: string | undefined;

    try {
      await Promise.race([providerCreated, processing]);
      expect(harness.operations()).toEqual(["prepare", "verify", "discard", "prepare"]);
      [newSid] = harness.freeSids();
      expect(newSid).toEqual(expect.any(String));
      expect(newSid).not.toBe(roomSid);
      expect(provisionRow()).toMatchObject({ status: "RUNNING", operation: "prepare", attempt: 2 });
      await cancelHandoff(context);
      expect(await mutate(provision.settleDiscard, { ...job, attempt: 1, removed: true })).toEqual({
        kind: "retry",
      });
      expect(provisionRow()).not.toHaveProperty("reconciledAt");
      expect(await canReturnToAdult()).toBe(false);
      expect(harness.freeSids()).toEqual([newSid]);
    } finally {
      deliverResponse();
      await processing;
    }

    expect(provisionRow()).toMatchObject({
      status: "DEAD_LETTER",
      operation: "discard",
      attempt: 2,
      chapterRoomName: harness.wire[3].binding.chapterRoomName,
      roomSid: newSid,
      reconciledAt: Date.now(),
    });
    expect(harness.operations()).toEqual(["prepare", "verify", "discard", "prepare", "discard"]);
    const nextName = harness.wire[3].binding.chapterRoomName;
    expect(nextName).not.toBe(chapterRoomName);
    expect(harness.wire.at(-1)?.binding).toMatchObject({
      chapterRoomName: nextName,
      roomSid: newSid,
    });
    expect(harness.freeSids()).toEqual([]);
    expect(await canReturnToAdult()).toBe(true);
  });

  it("ignores duplicate and late leases without duplicating provider work", async () => {
    const context = await committedHandoff();
    await completeClosure(context);
    const job = context.provisionJob();

    const first = (await mutate(provision.claim, job)) as Lease;
    // A concurrent worker cannot claim the live lease.
    expect(await mutate(provision.claim, job)).toBeNull();
    vi.setSystemTime(Number(provisionRow().leaseExpiresAt));
    await mutate(provision.recoverDue, {});
    vi.setSystemTime(Number(provisionRow().notBefore));
    const second = (await mutate(provision.claim, job)) as Lease;
    expect(second.attempt).toBe(2);

    expect(await mutate(provision.heartbeat, first)).toBeNull();
    expect(await mutate(provision.complete, first)).toMatchObject({ kind: "terminal" });
    expect(await mutate(provision.settleDiscard, { ...first, removed: true })).toMatchObject({
      kind: "retry",
    });
    expect(provisionRow()).toMatchObject({ status: "RUNNING", attempt: 2 });
    expect(harness.created()).toBe(0);

    // Abandon the second worker too; recovery must still produce exactly one room.
    vi.setSystemTime(Number(provisionRow().leaseExpiresAt));
    await mutate(provision.recoverDue, {});
    vi.setSystemTime(Number(provisionRow().notBefore));
    await processProvision(job);
    expect(provisionRow()).toMatchObject({ status: "COMPLETED", attempt: 3 });
    expect(harness.created()).toBe(1);
  });

  it("rejects malformed or unexpected provider responses without persisting a SID", async () => {
    const context = await committedHandoff();
    await completeClosure(context);
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname === "/api/internal/lobby-shutdown") return lobbyShutdown(request);
      if (url.pathname !== "/api/internal/chapter-room") {
        throw new Error(`unexpected fetch path ${url.pathname}`);
      }
      // A success status with the wrong name, extra key or wrong operation is not a confirmation.
      return new Response(
        JSON.stringify({
          operation: "prepare",
          chapterRoomName: "st-chapter-test-" + "0".repeat(40),
          roomSid: "RM_unexpected_sid",
          extra: true,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    for (const attempt of [1, 2, 3, 4, 5]) {
      await processProvision(context.provisionJob());
      expect(provisionRow().attempt).toBe(attempt);
      if (attempt < 5) vi.setSystemTime(Number(provisionRow().notBefore));
    }
    expect(provisionRow()).toMatchObject({
      status: "DEAD_LETTER",
      terminalReason: "attempts_exhausted",
    });
    expect(provisionRow()).not.toHaveProperty("roomSid");
    expect(harness.created()).toBe(0);
  });

  it("never calls the route with a missing, shared or insecure service secret", async () => {
    const context = await committedHandoff();
    await completeClosure(context);

    for (const env of [
      { STORYTIME_CHAPTER_ROOM_SECRET: undefined },
      { STORYTIME_CHAPTER_ROOM_SECRET: lobbySecret },
      { STORYTIME_CHAPTER_ROOM_SECRET: "too-short" },
      { STORYTIME_WEB_ORIGIN: "http://storytime.synthetic.example" },
    ]) {
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) vi.stubEnv(key, "");
        else vi.stubEnv(key, value);
      }
      const before = chapterRoomFetches().length;
      await processProvision(context.provisionJob());
      expect(chapterRoomFetches()).toHaveLength(before);
      expect(harness.created()).toBe(0);
      // Restore the valid configuration and clear the retry backoff for the next case.
      vi.stubEnv("STORYTIME_WEB_ORIGIN", origin);
      vi.stubEnv("STORYTIME_CHAPTER_ROOM_SECRET", chapterSecret);
      vi.setSystemTime(Number(provisionRow().notBefore));
    }

    vi.stubEnv("STORYTIME_WEB_ORIGIN", origin);
    vi.stubEnv("STORYTIME_CHAPTER_ROOM_SECRET", chapterSecret);
    vi.setSystemTime(Number(provisionRow().notBefore));
    await processProvision(context.provisionJob());
    expect(provisionRow()).toMatchObject({ status: "COMPLETED" });
    expect(harness.operations()).toEqual(["prepare", "verify"]);
  });

  it("bounds the route call and never persists a late response past the deadline", async () => {
    const context = await committedHandoff();
    await completeClosure(context);
    const now = Date.now();
    vi.useRealTimers();
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const pending = new Promise<Response>(() => undefined);
    let fetchStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      fetchStarted = resolve;
    });
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const href =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(href);
      if (url.pathname === "/api/internal/chapter-room") {
        fetchStarted();
        return pending;
      }
      throw new Error(`unexpected fetch path ${url.pathname}`);
    });

    const processing = processProvision(context.provisionJob());
    await started;
    await vi.advanceTimersByTimeAsync(5_000);
    await processing;

    expect(provisionRow()).toMatchObject({
      status: "PENDING",
      attempt: 1,
      notBefore: now + 6_000,
    });
    expect(provisionRow()).not.toHaveProperty("roomSid");
    expect(harness.created()).toBe(0);
  });

  it("persists the exact SID for cleanup when post-provider authority is revoked", async () => {
    const context = await committedHandoff();
    await completeClosure(context);
    const admission = await dispatchPrepare(context.provisionJob());
    harness.beforeSettlement.push(async () => {
      await fixture.invoke(
        consent.withdraw,
        fixture.db.asAdult(OWNER_ID, { storytime_reauthenticated_at: Date.now() }),
        withdrawal,
      );
    });
    const created = await harness.prepare(admission);
    expect(provisionRow()).toMatchObject({
      operation: "discard",
      roomSid: created.roomSid,
      attempt: 1,
    });

    await recoverFencedRoom(context.provisionJob());
    expect(provisionRow()).toMatchObject({
      status: "DEAD_LETTER",
      reconciledAt: Date.now(),
    });
    expect(harness.freeSids()).toEqual([]);
    expect(chapterMediaRows()).toHaveLength(1);
    expect(audit("chapter.room.prepared")).toEqual([]);
  });

  it("reconciles the exact room after the call and chapter are purged following a fence", async () => {
    const context = await committedHandoff();
    await completeClosure(context);
    const admission = await dispatchPrepare(context.provisionJob());
    harness.beforeSettlement.push(async () => {
      await fixture.invoke(
        consent.withdraw,
        fixture.db.asAdult(OWNER_ID, { storytime_reauthenticated_at: Date.now() }),
        withdrawal,
      );
    });
    const created = await harness.prepare(admission);
    expect(chapterSdk.stored.size).toBe(1);
    expect(provisionRow()).toMatchObject({ operation: "discard", roomSid: created.roomSid });

    // The completed closure and the exact intent binding survive erasure.
    await fixture.db.db.delete(context.room.callId);
    await fixture.db.db.delete(context.committed.chapterId);
    expect(fixture.db.tables.callSessions).toHaveLength(0);
    expect(fixture.db.tables.chapters).toHaveLength(0);

    await recoverFencedRoom(context.provisionJob());

    expect(provisionRow()).toMatchObject({
      status: "DEAD_LETTER",
      operation: "discard",
      roomSid: created.roomSid,
      reconciledAt: Date.now(),
    });
    expect(chapterSdk.stored.size).toBe(0);
    expect(harness.operations().at(-1)).toBe("discard");
    expect(audit("chapter.room.prepared")).toEqual([]);
  });

  it("does not accept a stale call command version as a current binding", async () => {
    const context = await committedHandoff();
    await completeClosure(context);

    // A stale call command version is distinct from a stale handoff authority revision.
    fixture.db.tables.callSessions[0].version = context.committed.version + 1;
    await processProvision(context.provisionJob());
    expect(provisionRow()).toMatchObject({
      status: "DEAD_LETTER",
      fenceReason: "authority_invalid",
    });
    expect(harness.created()).toBe(0);
    expect(fixture.db.tables.chapters[0]).toMatchObject({ status: "DRAFT", version: 1 });
    expect(fixture.db.tables.callSessions[0]).toMatchObject({
      status: "HANDOFF_CONFIRMED",
      open: true,
      authorityRevision: context.committed.authorityRevision,
    });
  });

  it("does not accept a stale handoff revision as a current binding", async () => {
    const context = await committedHandoff();
    await completeClosure(context);

    fixture.db.tables.recordingHandoffs[0].authorityRevision = context.room.authorityRevision + 5;
    await processProvision(context.provisionJob());
    expect(provisionRow()).toMatchObject({
      status: "DEAD_LETTER",
      fenceReason: "authority_invalid",
    });
    expect(harness.created()).toBe(0);
    expect(fixture.db.tables.recordingHandoffs[0]).toMatchObject({
      status: "COMMITTED",
      consentGrantVersion: context.committed.handoff.consentGrantVersion,
    });
    expect(fixture.db.tables.chapters[0]).toMatchObject({ status: "DRAFT", version: 1 });
  });

  it("keeps the prior chapter media and closure bindings meaningful", async () => {
    const context = await committedHandoff();
    await completeClosure(context);
    const admission = await dispatchPrepare(context.provisionJob());
    const created = await harness.prepare(admission);
    const mediaBeforeReplay = structuredClone(chapterMediaRows());

    expect(chapterMediaRows()).toHaveLength(1);
    expect(chapterMediaRows()[0]).toMatchObject({
      environment: "test",
      callId: context.room.callId,
      chapterId: fixture.db.tables.chapters[0]._id,
      handoffId: context.committed.handoff.handoffId,
      closureIntentId: context.closureJob.intentId,
      status: "PREPARED",
      version: 1,
    });
    expect(closureRow()).toMatchObject({
      status: "COMPLETED",
      roomAbsentConfirmedAt: expect.any(Number),
    });
    const settlement = { ...admission, roomSid: created.roomSid };
    const replay = await harness.callback(
      new Request(new URL("/internal/chapter-room/settle", convexSite), {
        method: "POST",
        headers: {
          authorization: `Bearer ${chapterSecret}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(settlement),
      }),
    );
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ settled: true });
    expect(chapterMediaRows()).toEqual(mediaBeforeReplay);
    expect(harness.created()).toBe(1);
  });
});
