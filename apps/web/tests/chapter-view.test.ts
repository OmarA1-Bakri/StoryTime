import type {
  ChapterRoomAdmissionRequest,
  ChapterRoomSettlementRequest,
} from "@storytime/validators/src/chapterRoomAdmission";
import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { POST as chapterRoomRoute } from "../app/api/internal/chapter-room/route";
import { POST as lobbyShutdown } from "../app/api/internal/lobby-shutdown/route";
import type { ChapterRoomBinding } from "../app/api/livekit/chapter/provider";
import { GRANT_ID, PHONE_SESSION, TABLET_SESSION } from "./fixtures/callDb";
import { GUARDIAN_ID, STRANGER_ID, type TestContext } from "./fixtures/invitationDb";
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

/**
 * Synthetic LiveKit SDK doubles for the real chapter-room route. The route is the only network
 * boundary between the real provisioning job and provider verification, so the whole pre-entry
 * lifecycle can be driven without a live provider.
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
type View = {
  callId: string;
  version: number;
  authorityRevision: number;
  role: "remote" | "child";
  stage: "preparing" | "ready" | "failed";
  remotePresent: boolean;
  childPresent: boolean;
};

const viewModule = await vi.importActual<{ read: Handler<{ callId: string }, View | null> }>(
  "../../../convex/chapterView",
);
const presence = await vi.importActual<{ ingest: Handler<PresenceArgs, boolean> }>(
  "../../../convex/chapterPresence",
);
const access = await vi.importActual<{ probe: Handler<AccessArgs, AccessCheck> }>(
  "../../../convex/chapterAccess",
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
  admitPrepare: Handler<ChapterRoomAdmissionRequest, { admitted: boolean }>;
  settlePrepare: Handler<ChapterRoomSettlementRequest, boolean>;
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

const convexSite = "https://view.synthetic.convex.site";
const origin = "https://storytime.synthetic.example";
const lobbySecret = "synthetic-lobby-shutdown-secret-0123456789";
const chapterSecret = "synthetic-chapter-room-secret-0123456789";
const providerSecret = "synthetic-livekit-api-secret-0123456789";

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
    if (url.origin === convexSite && request.method === "POST") {
      const match = http.lookup(url.pathname, "POST");
      if (!match) throw new Error("Missing registered chapter room callback");
      const action = match[0] as unknown as Handler<Request, Response, ActionContext>;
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

function readView(context: TestContext, callId: string) {
  return fixture.invoke(viewModule.read, context, { callId });
}

function ingest(context: TestContext, args: PresenceArgs) {
  return fixture.invoke(presence.ingest, context, args);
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

function presenceArgs(completed: Completed, overrides: Partial<PresenceArgs> = {}): PresenceArgs {
  return {
    roomName: completed.chapterRoomName,
    roomSid: completed.roomSid,
    identity: completed.remoteIdentity,
    connectionId: "PA_synthetic_remote",
    eventId: "EV_synthetic_remote_join",
    kind: "joined",
    occurredAt: Date.now(),
    ...overrides,
  };
}

describe("chapter view contract", () => {
  it("exposes exactly one authenticated query with only the call binding", () => {
    expect(Object.keys(viewModule)).toEqual(["read"]);
    expect(viewModule.read.isPublic).toBe(true);
    expect(viewModule.read.isInternal).toBeUndefined();
    expect(Object.keys(JSON.parse(viewModule.read.exportArgs?.() ?? "{}").value)).toEqual([
      "callId",
    ]);
  });
});

describe("chapter view eligibility", () => {
  it("returns null for anonymous, unrelated or non-claimed devices", async () => {
    const completed = await completedProvision();
    const actorCases: Array<() => TestContext> = [
      () => fixture.db.asAdult(null),
      () => fixture.db.bind(STRANGER_ID, "sess_Stranger"),
      () => fixture.db.bind(GUARDIAN_ID, TABLET_SESSION),
    ];
    for (const actor of actorCases) {
      await expect(readView(actor(), completed.args.callId)).resolves.toBeNull();
    }
    await fixture.db.db.patch(fixture.callerDeviceId, { status: "revoked" });
    await expect(readView(fixture.db.caller, completed.args.callId)).resolves.toBeNull();
  });

  it("returns null before the committed handoff exists", async () => {
    const accepted = await fixture.claim();
    const room = await fixture.begin(accepted);
    await expect(readView(fixture.db.caller, room.callId)).resolves.toBeNull();
  });

  it("returns null when production, a deleted profile, revoked consent or a closed call removes authority", async () => {
    const completed = await completedProvision();
    vi.stubEnv("APP_ENV", "production");
    await expect(readView(fixture.db.caller, completed.args.callId)).resolves.toBeNull();
    vi.stubEnv("APP_ENV", "test");

    fixture.db.tables.dataRemovalRequests.push(pendingDeletion());
    await expect(readView(fixture.db.caller, completed.args.callId)).resolves.toBeNull();
    fixture.db.tables.dataRemovalRequests.pop();

    await fixture.db.db.patch(GRANT_ID, { status: "REVOKED" });
    await expect(readView(fixture.db.caller, completed.args.callId)).resolves.toBeNull();
    await fixture.db.db.patch(GRANT_ID, { status: "VERIFIED" });

    await fixture.db.db.patch(completed.args.callId, { status: "CANCELLED", open: false });
    await expect(readView(fixture.db.caller, completed.args.callId)).resolves.toBeNull();
  });

  it("reports preparing for both roles while the adult lobby closure is pending", async () => {
    const context = await committedHandoff();
    for (const [actor, role] of [
      [fixture.db.caller, "remote"],
      [fixture.db.recipient, "child"],
    ] as const) {
      await expect(readView(actor, context.room.callId)).resolves.toEqual({
        callId: context.room.callId,
        version: context.committed.version,
        authorityRevision: context.committed.authorityRevision,
        role,
        stage: "preparing",
        remotePresent: false,
        childPresent: false,
      });
    }
  });

  it("reports preparing for both roles while chapter provisioning is pending", async () => {
    const context = await committedHandoff();
    await completeClosure(context);
    expect(fixture.db.tables.chapterProvisionIntents.at(-1)).toMatchObject({
      status: "PENDING",
      operation: "prepare",
    });
    for (const [actor, role] of [
      [fixture.db.caller, "remote"],
      [fixture.db.recipient, "child"],
    ] as const) {
      const view = await readView(actor, context.room.callId);
      expect(view).toMatchObject({
        role,
        stage: "preparing",
        version: context.committed.version,
        authorityRevision: context.committed.authorityRevision,
      });
      expect(Object.keys(view!).sort()).toEqual([
        "authorityRevision",
        "callId",
        "childPresent",
        "remotePresent",
        "role",
        "stage",
        "version",
      ]);
    }
  });

  it("reports ready with the exact current versions for both roles and an exact minimal shape", async () => {
    const completed = await completedProvision();
    for (const [actor, role, identity] of [
      [fixture.db.caller, "remote", completed.remoteIdentity],
      [fixture.db.recipient, "child", completed.childIdentity],
    ] as const) {
      const view = await readView(actor, completed.args.callId);
      expect(view).toEqual({
        callId: completed.args.callId,
        version: completed.committed.version,
        authorityRevision: completed.committed.authorityRevision,
        role,
        stage: "ready",
        remotePresent: false,
        childPresent: false,
      });
      const serialized = JSON.stringify(view);
      for (const secret of [
        completed.chapterRoomName,
        completed.roomSid,
        completed.remoteIdentity,
        identity,
        String(fixture.db.tables.callSessions[0].familyId),
        String(fixture.db.tables.callSessions[0].profileId),
      ]) {
        expect(serialized).not.toContain(secret);
      }
      // The same participant passes the real restricted-entry authorization the token route uses.
      await expect(
        fixture.invoke(access.probe, actor, {
          callId: completed.args.callId,
          expectedCallVersion: completed.committed.version,
          expectedAuthorityRevision: completed.committed.authorityRevision,
        }),
      ).resolves.toMatchObject({
        role,
        identity,
        chapterRoomName: completed.chapterRoomName,
        roomSid: completed.roomSid,
      });
    }
  });

  it("keeps ready tied to the completed room binding and reports terminal provisioning failure", async () => {
    const context = await committedHandoff();
    await completeClosure(context);
    const job = context.provisionJob();
    const lease = await mutate(provision.claim, job);
    expect(lease).not.toBeNull();
    await mutate(provision.fail, {
      intentId: job.intentId,
      attempt: lease!.attempt,
      reason: "invalid",
    });
    expect(fixture.db.tables.chapterProvisionIntents.at(-1)).toMatchObject({
      status: "DEAD_LETTER",
    });
    for (const actor of [fixture.db.caller, fixture.db.recipient]) {
      await expect(readView(actor, context.room.callId)).resolves.toMatchObject({
        stage: "failed",
        remotePresent: false,
        childPresent: false,
      });
    }
  });

  it("reports failed when the exact lobby closure dead-letters", async () => {
    const context = await committedHandoff();
    fixture.db.tables.handoffClosureIntents[0].status = "DEAD_LETTER";
    for (const actor of [fixture.db.caller, fixture.db.recipient]) {
      await expect(readView(actor, context.room.callId)).resolves.toMatchObject({
        stage: "failed",
        remotePresent: false,
        childPresent: false,
      });
    }
  });

  it("fails closed when the completed provision no longer matches the prepared media", async () => {
    const completed = await completedProvision();
    fixture.db.tables.chapterMedia[0].callVersion = 1;
    await expect(readView(fixture.db.caller, completed.args.callId)).resolves.toMatchObject({
      stage: "failed",
      remotePresent: false,
      childPresent: false,
    });
  });

  it("reports provider-backed presence only, never the call version as presence", async () => {
    const completed = await completedProvision();
    const callBefore = JSON.stringify(fixture.db.tables.callSessions[0]);
    expect(await ingest(fixture.internal, presenceArgs(completed))).toBe(true);
    let view = await readView(fixture.db.caller, completed.args.callId);
    expect(view).toMatchObject({
      stage: "ready",
      remotePresent: true,
      childPresent: false,
      version: completed.committed.version,
      authorityRevision: completed.committed.authorityRevision,
    });
    // Ingest is evidence only: it never bumps the call version or advances the chapter.
    expect(JSON.stringify(fixture.db.tables.callSessions[0])).toBe(callBefore);
    expect(fixture.db.tables.chapters[0]).toMatchObject({ status: "DRAFT", version: 1 });

    expect(
      await ingest(
        fixture.internal,
        presenceArgs(completed, {
          identity: completed.childIdentity,
          connectionId: "PA_synthetic_child",
          eventId: "EV_synthetic_child_join",
        }),
      ),
    ).toBe(true);
    view = await readView(fixture.db.recipient, completed.args.callId);
    expect(view).toMatchObject({ remotePresent: true, childPresent: true });

    expect(
      await ingest(
        fixture.internal,
        presenceArgs(completed, {
          kind: "left",
          connectionId: "PA_synthetic_remote",
          eventId: "EV_synthetic_remote_left",
        }),
      ),
    ).toBe(true);
    view = await readView(fixture.db.caller, completed.args.callId);
    expect(view).toMatchObject({ remotePresent: false, childPresent: true });

    // A same-second join for the departed connection never resurrects it.
    expect(
      await ingest(
        fixture.internal,
        presenceArgs(completed, {
          connectionId: "PA_synthetic_remote",
          eventId: "EV_synthetic_remote_replay",
        }),
      ),
    ).toBe(false);
    view = await readView(fixture.db.caller, completed.args.callId);
    expect(view).toMatchObject({ remotePresent: false, childPresent: true });
  });

  it("ignores provider evidence from another room, role or call version", async () => {
    const completed = await completedProvision();
    expect(
      await ingest(fixture.internal, presenceArgs(completed, { roomSid: "RM_other_chapter" })),
    ).toBe(false);
    expect(
      await ingest(
        fixture.internal,
        presenceArgs(completed, {
          roomName: completed.chapterRoomName.replace(
            "st-chapter-test-",
            "st-chapter-development-",
          ),
        }),
      ),
    ).toBe(false);
    expect(
      await ingest(
        fixture.internal,
        presenceArgs(completed, {
          identity: String(fixture.db.tables.chapterMedia[0].supervisorIdentity),
        }),
      ),
    ).toBe(false);
    await expect(readView(fixture.db.caller, completed.args.callId)).resolves.toMatchObject({
      stage: "ready",
      remotePresent: false,
      childPresent: false,
    });

    await fixture.db.db.insert("chapterPresence", {
      ...fixture.db.tables.chapterMedia[0],
      schemaVersion: 1,
      environment: "test",
      callId: completed.args.callId,
      chapterId: String(fixture.db.tables.callSessions[0].chapterId),
      provisionIntentId: String(completed.provision._id),
      roomName: completed.chapterRoomName,
      roomSid: completed.roomSid,
      callVersion: 1,
      authorityRevision: completed.committed.authorityRevision,
      role: "remote",
      identity: completed.remoteIdentity,
      connectionId: "PA_forged",
      eventId: "EV_forged",
      kind: "joined",
      occurredAt: Date.now(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    await expect(readView(fixture.db.caller, completed.args.callId)).resolves.toBeNull();
  });
});
