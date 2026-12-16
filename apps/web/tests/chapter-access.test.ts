import type { ChapterRoomAdmissionRequest } from "@storytime/validators/src/chapterRoomAdmission";
import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { POST as chapterRoomRoute } from "../app/api/internal/chapter-room/route";
import { POST as lobbyShutdown } from "../app/api/internal/lobby-shutdown/route";
import type { ChapterRoomBinding } from "../app/api/livekit/chapter/provider";
import { GRANT_ID, PHONE_SESSION, TABLET_SESSION } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  OWNER_ID,
  PROFILE_ID,
  STRANGER_ID,
  type TestContext,
} from "./fixtures/invitationDb";
import {
  calls,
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

/**
 * Synthetic LiveKit SDK doubles shared by the real chapter-room route. The route is the only
 * network boundary between the real chapter-access action and the provider verification; this
 * suite exercises that exact path without a live provider.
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
    createOptions.length = 0;
    nextSid = 1;
    for (const method of Object.values(rooms)) method.mockClear();
    egress.listEgress.mockClear();
  }
  return { stored, rooms, egress, createOptions, reset, RoomServiceClient, EgressClient };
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
type ConfirmArgs = AccessArgs & { verifiedRoomName: string; verifiedRoomSid: string };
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
  environment: "development" | "test";
  callId: string;
  chapterId: string;
  chapterRoomName: string;
  roomSid: string;
  remoteParticipantId: string;
  childParticipantId: string;
  supervisorParticipantId: string;
  handoffRevision: number;
  callVersion: number;
  callAuthorityRevision: number;
  role: "remote" | "child";
  identity: string;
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
type PrepareArgs = {
  callId: string;
  handoffId: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
};
type PreparedView = {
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
};
type VerifiedBinding = ChapterRoomBinding & { roomSid: string };
type PrepareWork = Lease & { kind: "prepare" };
type RoomWork = Lease & { kind: "verify" | "discard"; binding: VerifiedBinding };
type Work = PrepareWork | RoomWork;
type HandoffArgs = ReturnType<typeof verificationArgs>;
type AcceptArgs = {
  callId: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  requestId: string;
  noticeVersion: string;
};
type WithdrawArgs = {
  familyId: string;
  profileId: string;
  grantId: string;
  expectedVersion: number;
  requestId: string;
};

const access = await vi.importActual<{
  authorize: Handler<AccessArgs, AccessResult, ActionContext>;
  probe: Handler<AccessArgs, AccessCheck>;
  confirm: Handler<ConfirmArgs, AccessCheck>;
}>("../../../convex/chapterAccess");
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
const convexSite = "https://access.synthetic.convex.site";
const media = await vi.importActual<{ prepare: Handler<PrepareArgs, PreparedView> }>(
  "../../../convex/chapterMedia",
);
const recording = await vi.importActual<{
  accept: Handler<AcceptArgs>;
  confirmHandoff: Handler<HandoffArgs, HandoffResult>;
}>("../../../convex/recordingOps");
const consent = await vi.importActual<{ withdraw: Handler<WithdrawArgs> }>(
  "../../../convex/consentOps",
);
const devices = await vi.importActual<{
  register: Handler<{ environment: "test"; platform: "ios" }, { deviceId: string }>;
}>("../../../convex/devices");

const origin = "https://storytime.synthetic.example";
const lobbySecret = "synthetic-lobby-shutdown-secret-0123456789";
const chapterSecret = "synthetic-chapter-room-secret-0123456789";
const providerSecret = "synthetic-livekit-api-secret-0123456789";
const withdrawal: WithdrawArgs = {
  familyId: FAMILY_ID,
  profileId: PROFILE_ID,
  grantId: GRANT_ID,
  expectedVersion: 2,
  requestId: "withdraw-during-chapter-verification",
};
const denial = (code: string) => ({ data: { code } });

type ChapterOperation = "prepare" | "verify" | "discard";
type WireCall = { operation: ChapterOperation; binding: Record<string, unknown> };

/**
 * Drives the real `POST /api/internal/chapter-room` route over the synthetic LiveKit SDK. The
 * wrapper records the exact wire request and lets a test change Convex state after the provider
 * verification response but before the second fresh check.
 */
function createChapterRoomHarness() {
  chapterSdk.reset();
  const wire: WireCall[] = [];

  function parseWire(text: string): WireCall | null {
    try {
      const body = JSON.parse(text) as { operation?: unknown; binding?: unknown };
      if (
        (body.operation === "prepare" ||
          body.operation === "verify" ||
          body.operation === "discard") &&
        typeof body.binding === "object" &&
        body.binding !== null
      ) {
        return {
          operation: body.operation,
          binding: { ...(body.binding as Record<string, unknown>) },
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  async function route(request: Request): Promise<Response> {
    const wireCall = parseWire(await request.clone().text());
    if (wireCall) wire.push(wireCall);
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

let fixture: Fixture;
let harness: Harness;
let fetchMock: Mock<typeof fetch>;
let afterChapterVerify: Array<() => void | Promise<void>>;
let confirmCalls: number;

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
  afterChapterVerify = [];
  confirmCalls = 0;
  fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin === convexSite && request.method === "POST") {
      const match = http.lookup(url.pathname, "POST");
      if (!match) throw new Error(`Missing registered handler ${url.pathname}`);
      const action = match[0] as unknown as Handler<Request, Response, ActionContext>;
      return action._handler(provisionActionContext, request);
    }
    if (url.origin !== origin) throw new Error(`unexpected fetch origin ${url.origin}`);
    if (url.pathname === "/api/internal/lobby-shutdown") return lobbyShutdown(request);
    if (url.pathname === "/api/internal/chapter-room") {
      const before = harness.wire.length;
      const response = await harness.route(request);
      const call = harness.wire[before];
      if (call?.operation === "verify" && response.status === 200) {
        for (const hook of afterChapterVerify.splice(0)) await hook();
      }
      return response;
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
const closureRow = () => fixture.db.tables.handoffClosureIntents.at(-1)!;
const provisionRow = () => fixture.db.tables.chapterProvisionIntents.at(-1)!;
const mediaRows = () => fixture.db.tables.chapterMedia ?? [];

/** Attempted writes are observable even when the synthetic transaction rolls them back. */
function attemptedWrites() {
  const { insert, patch, replace, delete: removed } = fixture.db.db.calls;
  return {
    insert: insert.length,
    patch: patch.length,
    replace: replace.length,
    delete: removed.length,
  };
}

function actionContext(context: TestContext): ActionContext {
  return {
    runMutation(ref, args) {
      switch (getFunctionName(ref)) {
        case "chapterAccess:probe":
          return fixture.invoke(access.probe, context, args as AccessArgs);
        case "chapterAccess:confirm":
          confirmCalls += 1;
          return fixture.invoke(access.confirm, context, args as ConfirmArgs);
      }
      throw new Error(`unexpected chapter-access mutation ${getFunctionName(ref)}`);
    },
  };
}

function authorize(context: TestContext, args: AccessArgs): Promise<AccessResult> {
  return access.authorize._handler(actionContext(context), args);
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
  expect(closureRow()).toMatchObject({ status: "COMPLETED", attempt: 1 });
  expect(provisionRow()).toMatchObject({ status: "PENDING", operation: "prepare" });
}

type Completed = Committed & {
  provision: Record<string, unknown>;
  args: AccessArgs;
  chapterRoomName: string;
  roomSid: string;
  remoteIdentity: string;
  childIdentity: string;
};

async function completedProvision(): Promise<Completed> {
  const context = await committedHandoff();
  await completeClosure(context);
  await processProvision(context.provisionJob());
  const row = provisionRow();
  expect(row).toMatchObject({ status: "COMPLETED", operation: "verify", attempt: 1 });
  expect(row.roomSid).toEqual(expect.any(String));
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

function chapterCallWire() {
  return harness.wire.filter((call) => call.operation !== "prepare");
}

describe("chapter access action contract", () => {
  it("is public, accepts only the call binding and keeps both checks internal", () => {
    expect(Object.keys(access).sort()).toEqual(["authorize", "confirm", "probe"]);
    expect(access.authorize.isPublic).toBe(true);
    expect(access.authorize.isInternal).toBeUndefined();
    for (const handler of [access.probe, access.confirm]) {
      expect(handler.isInternal).toBe(true);
      expect(handler.isPublic).toBeUndefined();
    }
    const actionArgs = JSON.parse(access.authorize.exportArgs!()) as {
      value: Record<string, unknown>;
    };
    expect(Object.keys(actionArgs.value).sort()).toEqual([
      "callId",
      "expectedAuthorityRevision",
      "expectedCallVersion",
    ]);
    const confirmArgs = JSON.parse(access.confirm.exportArgs!()) as {
      value: Record<string, unknown>;
    };
    expect(Object.keys(confirmArgs.value).sort()).toEqual([
      "callId",
      "expectedAuthorityRevision",
      "expectedCallVersion",
      "verifiedRoomName",
      "verifiedRoomSid",
    ]);
  });

  it("authorizes both original participants with the current revision and exact persisted room", async () => {
    const completed = await completedProvision();
    const before = fixture.db.snapshot();
    const writes = attemptedWrites();
    const handoffRevision = Number(fixture.db.tables.recordingHandoffs[0].authorityRevision);

    const caller = await authorize(fixture.db.caller, completed.args);
    expect(caller).toEqual({
      callId: completed.args.callId,
      version: completed.committed.version,
      authorityRevision: completed.committed.authorityRevision,
      role: "remote",
      roomName: completed.chapterRoomName,
      roomSid: completed.roomSid,
      identity: completed.remoteIdentity,
    });
    expect(Object.keys(caller).sort()).toEqual([
      "authorityRevision",
      "callId",
      "identity",
      "role",
      "roomName",
      "roomSid",
      "version",
    ]);
    expect(caller.authorityRevision).toBe(handoffRevision + 1);
    expect(caller.identity).not.toBe(completed.room.remoteIdentity);
    expect(caller.identity).not.toBe(completed.room.nearbyIdentity);

    for (const marker of [
      chapterSecret,
      providerSecret,
      "token",
      "serverUrl",
      "expiresAt",
      completed.childIdentity,
    ]) {
      expect(JSON.stringify(caller)).not.toContain(marker);
    }

    expect(harness.wire).toEqual([
      {
        operation: "verify",
        binding: {
          environment: "test",
          callId: completed.args.callId,
          chapterId: completed.committed.chapterId,
          // The provider binding carries the committed handoff revision, one below the call's.
          authorityRevision: caller.authorityRevision - 1,
          chapterRoomName: completed.chapterRoomName,
          remoteParticipantId: completed.remoteIdentity,
          childParticipantId: completed.childIdentity,
          supervisorParticipantId: completed.room.nearbyIdentity,
          roomSid: completed.roomSid,
        },
      },
    ]);
    expect(confirmCalls).toBe(1);
    expect(fixture.db.snapshot()).toEqual(before);

    harness.wire.length = 0;
    confirmCalls = 0;
    const nearby = await authorize(fixture.db.recipient, completed.args);
    expect(nearby).toEqual({
      callId: completed.args.callId,
      version: completed.committed.version,
      authorityRevision: completed.committed.authorityRevision,
      role: "child",
      roomName: completed.chapterRoomName,
      roomSid: completed.roomSid,
      identity: completed.childIdentity,
    });
    expect(nearby.identity).not.toBe(caller.identity);
    expect(nearby.identity).not.toBe(completed.room.nearbyIdentity);
    expect(harness.wire.map((call) => call.operation)).toEqual(["verify"]);
    expect(confirmCalls).toBe(1);
    expect(fixture.db.snapshot()).toEqual(before);
    expect(fixture.db.tables.chapters[0]).toMatchObject({ status: "DRAFT", version: 1 });
    expect(fixture.db.tables.callSessions[0]).toMatchObject({
      status: "HANDOFF_CONFIRMED",
      open: true,
      version: completed.committed.version,
      authorityRevision: completed.committed.authorityRevision,
    });
    expect(fixture.db.tables.recordingHandoffs[0].status).toBe("COMMITTED");
    expect(attemptedWrites()).toEqual(writes);
    expect(auditActions()).not.toContain("chapter.access.authorized");
  });

  const staleCases: Array<[string, (args: AccessArgs) => AccessArgs, string]> = [
    [
      "a previous call version",
      (args) => ({ ...args, expectedCallVersion: args.expectedCallVersion - 1 }),
      "chapter_access_version_conflict",
    ],
    [
      "a future call version",
      (args) => ({ ...args, expectedCallVersion: args.expectedCallVersion + 1 }),
      "chapter_access_version_conflict",
    ],
    [
      "the original handoff revision",
      (args) => ({ ...args, expectedAuthorityRevision: args.expectedAuthorityRevision - 1 }),
      "chapter_access_authority_changed",
    ],
    [
      "an unknown future revision",
      (args) => ({ ...args, expectedAuthorityRevision: args.expectedAuthorityRevision + 1 }),
      "chapter_access_authority_changed",
    ],
  ];

  it.each(staleCases)("denies %s before any provider work", async (_label, override, code) => {
    const completed = await completedProvision();
    const before = fixture.db.snapshot();
    const writes = attemptedWrites();
    await expect(authorize(fixture.db.caller, override(completed.args))).rejects.toMatchObject(
      denial(code),
    );
    expect(harness.wire).toEqual([]);
    expect(confirmCalls).toBe(0);
    expect(fixture.db.snapshot()).toEqual(before);
    expect(attemptedWrites()).toEqual(writes);
  });

  it.each([
    ["a zero version", { expectedCallVersion: 0 }],
    ["a fractional version", { expectedCallVersion: 1.5 }],
    ["an unsafe version", { expectedCallVersion: Number.MAX_SAFE_INTEGER + 1 }],
    ["a zero revision", { expectedAuthorityRevision: 0 }],
    ["a fractional revision", { expectedAuthorityRevision: 1.5 }],
  ])("rejects %s without reading authority or the provider", async (_label, override) => {
    const completed = await completedProvision();
    const before = fixture.db.snapshot();
    await expect(
      authorize(fixture.db.caller, { ...completed.args, ...override }),
    ).rejects.toMatchObject(denial("chapter_access_version_invalid"));
    expect(harness.wire).toEqual([]);
    expect(confirmCalls).toBe(0);
    expect(fixture.db.snapshot()).toEqual(before);
  });

  it.each([
    ["an anonymous session", async (): Promise<TestContext> => fixture.db.asAdult(null)],
    [
      "an unrelated registered adult",
      async (): Promise<TestContext> => {
        const stranger = fixture.db.bind(STRANGER_ID, "sess_Stranger");
        await fixture.invoke(devices.register, stranger, {
          environment: "test",
          platform: "ios",
        });
        return stranger;
      },
    ],
    [
      "another active device of the claimed nearby adult",
      async (): Promise<TestContext> => fixture.db.bind(GUARDIAN_ID, TABLET_SESSION),
    ],
    [
      "the caller's device after it was revoked",
      async (): Promise<TestContext> => {
        await fixture.db.db.patch(fixture.callerDeviceId, { status: "revoked" });
        return fixture.db.caller;
      },
    ],
  ])("denies %s before provider work", async (_label, context) => {
    const completed = await completedProvision();
    const actor = await context();
    const before = fixture.db.snapshot();
    await expect(authorize(actor, completed.args)).rejects.toMatchObject(
      denial("chapter_access_denied"),
    );
    expect(harness.wire).toEqual([]);
    expect(confirmCalls).toBe(0);
    expect(fixture.db.snapshot()).toEqual(before);
  });
});

describe("chapter access persisted evidence", () => {
  it("requires exactly one already-persisted PREPARED media binding and never repairs it", async () => {
    const completed = await completedProvision();
    expect(mediaRows()).toHaveLength(1);
    const row = mediaRows()[0];
    await fixture.db.db.delete(row._id);
    const before = fixture.db.snapshot();
    const writes = attemptedWrites();
    await expect(authorize(fixture.db.caller, completed.args)).rejects.toMatchObject(
      denial("chapter_access_denied"),
    );
    expect(mediaRows()).toHaveLength(0);
    expect(harness.wire).toEqual([]);
    expect(fixture.db.snapshot()).toEqual(before);
    expect(attemptedWrites()).toEqual(writes);
  });

  it.each([
    [
      "a stale prepared call version",
      () => {
        mediaRows()[0].callVersion = 1;
      },
      "chapter_access_denied",
    ],
    [
      "a media revision equal to the call revision",
      () => {
        mediaRows()[0].authorityRevision = fixture.db.tables.callSessions[0].authorityRevision;
      },
      "chapter_access_denied",
    ],
    [
      "a forged remote identity",
      () => {
        mediaRows()[0].remoteParticipantId = "remote-forged";
      },
      "chapter_access_denied",
    ],
    [
      "a duplicated prepared binding",
      () => {
        fixture.db.tables.chapterMedia.push({ ...mediaRows()[0], _id: "chapterMedia-duplicate" });
      },
      "chapter_access_denied",
    ],
    [
      "a pending provision intent",
      () => {
        Object.assign(provisionRow(), { status: "PENDING", roomSid: undefined });
      },
      "chapter_access_provision_pending",
    ],
    [
      "a dead-lettered provision intent",
      () => {
        Object.assign(provisionRow(), {
          status: "DEAD_LETTER",
          fenceReason: "authority_invalid",
        });
      },
      "chapter_access_denied",
    ],
    [
      "a duplicated completed provision",
      () => {
        fixture.db.tables.chapterProvisionIntents.push({
          ...provisionRow(),
          _id: "chapterProvisionIntents-duplicate",
        });
      },
      "chapter_access_denied",
    ],
    [
      "a provision bound to a different handoff",
      () => {
        provisionRow().handoffId = "different-handoff";
      },
      "chapter_access_denied",
    ],
  ])("fails closed on %s without provider work", async (_label, corrupt, code) => {
    const completed = await completedProvision();
    corrupt();
    const before = fixture.db.snapshot();
    await expect(authorize(fixture.db.caller, completed.args)).rejects.toMatchObject(denial(code));
    expect(harness.wire).toEqual([]);
    expect(confirmCalls).toBe(0);
    expect(fixture.db.snapshot()).toEqual(before);
  });

  it("reports an uncompleted provision distinctly before any provider work", async () => {
    const context = await committedHandoff();
    await completeClosure(context);
    const job = context.provisionJob();
    const lease = await mutate(provision.claim, job);
    expect(lease).not.toBeNull();
    await mutate(provision.heartbeat, lease);
    await mutate(media.prepare, {
      callId: context.room.callId,
      handoffId: context.committed.handoff.handoffId,
      expectedCallVersion: context.committed.version,
      expectedAuthorityRevision: context.committed.authorityRevision,
    });
    expect(mediaRows()).toHaveLength(1);
    expect(provisionRow()).toMatchObject({ status: "RUNNING", operation: "prepare" });
    harness.wire.length = 0;
    fetchMock.mockClear();
    const before = fixture.db.snapshot();
    await expect(
      authorize(fixture.db.caller, {
        callId: context.room.callId,
        expectedCallVersion: context.committed.version,
        expectedAuthorityRevision: context.committed.authorityRevision,
      }),
    ).rejects.toMatchObject(denial("chapter_access_provision_pending"));
    expect(harness.wire).toEqual([]);
    expect(confirmCalls).toBe(0);
    expect(fixture.db.snapshot()).toEqual(before);
  });

  it.each([
    [
      "a missing closure departure confirmation",
      () => {
        delete closureRow().roomAbsentConfirmedAt;
      },
      "chapter_access_denied",
    ],
    [
      "a closure naming another room",
      () => {
        closureRow().roomSid = "different-lobby-sid";
      },
      "chapter_access_denied",
    ],
    [
      "an unconfirmed handoff",
      () => {
        fixture.db.tables.recordingHandoffs[0].callerConfirmed = false;
      },
      "chapter_access_denied",
    ],
    [
      "a rotated handoff verification version",
      () => {
        fixture.db.tables.recordingHandoffs[0].lobbyVerificationVersion = 99;
      },
      "chapter_access_denied",
    ],
    [
      "a removed adult-lobby binding",
      () => {
        fixture.db.tables.callSessions[0].adultLobby = undefined;
      },
      "chapter_access_denied",
    ],
    [
      "a missing approval",
      () => {
        fixture.db.tables.recordingAcceptances.pop();
      },
      "chapter_media_acceptance_required",
    ],
  ])("requires the matching closure, handoff and approvals: %s", async (_label, corrupt, code) => {
    const completed = await completedProvision();
    corrupt();
    const before = fixture.db.snapshot();
    await expect(authorize(fixture.db.caller, completed.args)).rejects.toMatchObject(denial(code));
    expect(harness.wire).toEqual([]);
    expect(confirmCalls).toBe(0);
    expect(fixture.db.snapshot()).toEqual(before);
  });

  it.each([
    [
      "revoked consent",
      async () => {
        await fixture.db.db.patch(GRANT_ID, { status: "REVOKED" });
      },
      "chapter_media_consent_unavailable",
    ],
    [
      "a revoked recipient device",
      async () => {
        await fixture.db.db.patch(fixture.phoneId, { status: "revoked" });
      },
      "chapter_media_device_unavailable",
    ],
    [
      "an inactive entitlement",
      async () => {
        fixture.db.tables.entitlements[0].active = false;
      },
      "chapter_media_entitlement_unavailable",
    ],
    [
      "a pending deletion",
      async () => {
        fixture.db.tables.dataRemovalRequests.push(pendingDeletion());
      },
      "chapter_media_deletion_pending",
    ],
    [
      "a rotated recording notice",
      async () => {
        vi.stubEnv("STORYTIME_RECORDING_NOTICE_VERSION", "rotated-recording-notice");
      },
      "chapter_media_notice_stale",
    ],
  ])("rechecks %s before any provider access", async (_label, corrupt, code) => {
    const completed = await completedProvision();
    await corrupt();
    const before = fixture.db.snapshot();
    await expect(authorize(fixture.db.caller, completed.args)).rejects.toMatchObject(denial(code));
    expect(harness.wire).toEqual([]);
    expect(confirmCalls).toBe(0);
    expect(fixture.db.snapshot()).toEqual(before);
  });
});

describe("chapter access provider verification", () => {
  it.each([
    [
      "an absent room",
      () => {
        chapterSdk.stored.delete(String(provisionRow().chapterRoomName));
      },
    ],
    [
      "a replaced provider SID",
      () => {
        const name = String(provisionRow().chapterRoomName);
        chapterSdk.stored.set(name, {
          ...chapterSdk.stored.get(name)!,
          sid: "RM_replacement_chapter",
        });
      },
    ],
    [
      "an unexpected participant",
      () => {
        chapterSdk.stored
          .get(String(provisionRow().chapterRoomName))!
          .participants.push("chapter-child-unexpected");
      },
    ],
    [
      "an automatically recording room",
      () => {
        chapterSdk.stored.get(String(provisionRow().chapterRoomName))!.activeRecording = true;
      },
    ],
  ])("fails closed on %s without returning access", async (_label, corrupt) => {
    const completed = await completedProvision();
    corrupt();
    const before = fixture.db.snapshot();
    await expect(authorize(fixture.db.caller, completed.args)).rejects.toMatchObject(
      denial("chapter_access_verification_conflict"),
    );
    expect(harness.wire.map((call) => call.operation)).toEqual(["verify"]);
    expect(confirmCalls).toBe(0);
    expect(fixture.db.snapshot()).toEqual(before);
  });

  it("fails closed when the provider route is unavailable", async () => {
    const completed = await completedProvision();
    fetchMock.mockImplementation(
      async () => new Response(JSON.stringify({ ok: false }), { status: 503 }),
    );
    const before = fixture.db.snapshot();
    await expect(authorize(fixture.db.caller, completed.args)).rejects.toMatchObject(
      denial("chapter_access_unavailable"),
    );
    expect(confirmCalls).toBe(0);
    expect(fixture.db.snapshot()).toEqual(before);
  });

  it.each([
    ["a production environment", () => vi.stubEnv("APP_ENV", "production")],
    ["a preview environment", () => vi.stubEnv("APP_ENV", "preview")],
    ["a missing environment", () => vi.stubEnv("APP_ENV", "")],
    ["a missing service secret", () => vi.stubEnv("STORYTIME_CHAPTER_ROOM_SECRET", "")],
    ["a weak service secret", () => vi.stubEnv("STORYTIME_CHAPTER_ROOM_SECRET", "short")],
    ["an insecure web origin", () => vi.stubEnv("STORYTIME_WEB_ORIGIN", "http://storytime.test")],
  ])("fails closed with %s before any provider request", async (_label, stub) => {
    const completed = await completedProvision();
    stub();
    const before = fixture.db.snapshot();
    await expect(authorize(fixture.db.caller, completed.args)).rejects.toMatchObject(
      denial("chapter_access_unavailable"),
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(harness.wire).toEqual([]);
    expect(confirmCalls).toBe(0);
    expect(fixture.db.snapshot()).toEqual(before);
  });

  it("compares the two fresh checks and denies a persisted change after provider confirmation", async () => {
    const completed = await completedProvision();
    afterChapterVerify.push(() => {
      provisionRow().roomSid = "RM_changed_between_checks";
    });
    await expect(authorize(fixture.db.caller, completed.args)).rejects.toMatchObject(
      denial("chapter_access_verification_conflict"),
    );
    expect(harness.wire.map((call) => call.operation)).toEqual(["verify"]);
    expect(confirmCalls).toBe(1);
  });

  it.each([
    [
      "cancellation",
      async () => {
        const call = fixture.db.tables.callSessions[0];
        await fixture.invoke(calls.cancel, fixture.db.caller, {
          callId: String(call._id),
          expectedVersion: Number(call.version),
          requestId: request(207),
        });
      },
      "chapter_access_denied",
    ],
    [
      "deletion",
      async () => {
        fixture.db.tables.dataRemovalRequests.push(pendingDeletion());
      },
      "chapter_media_deletion_pending",
    ],
    [
      "consent revocation",
      async () => {
        await fixture.invoke(
          consent.withdraw,
          fixture.db.asAdult(OWNER_ID, { storytime_reauthenticated_at: Date.now() }),
          withdrawal,
        );
      },
      // The real withdrawal cascades to the open call/chapter, so current-authority loss is
      // observed before a consent-specific code would be reachable.
      "chapter_access_denied",
    ],
    [
      "device revocation",
      async () => {
        await fixture.db.db.patch(fixture.phoneId, { status: "revoked" });
      },
      "chapter_media_device_unavailable",
    ],
  ])("denies %s that arrives during provider verification", async (_label, race, code) => {
    const completed = await completedProvision();
    afterChapterVerify.push(race);
    await expect(authorize(fixture.db.caller, completed.args)).rejects.toMatchObject(denial(code));
    expect(harness.wire.map((call) => call.operation)).toEqual(["verify"]);
    expect(confirmCalls).toBe(1);
    expect(mediaRows()).toHaveLength(1);
    expect(fixture.db.tables.chapters[0].status).not.toBe("ACTIVE");
  });
});

function auditActions(): string[] {
  return (fixture.db.tables.auditLogs ?? []).map((row) => String(row.action));
}
