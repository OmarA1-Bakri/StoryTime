import type { ChapterRoomAdmissionRequest } from "@storytime/validators/src/chapterRoomAdmission";
import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { POST as chapterRoomRoute } from "../app/api/internal/chapter-room/route";
import { POST as lobbyShutdown } from "../app/api/internal/lobby-shutdown/route";
import { GRANT_ID, PHONE_SESSION } from "./fixtures/callDb";
import { GUARDIAN_ID, ISSUED_AT, type TestContext } from "./fixtures/invitationDb";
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
const connection = {
  remote: "PA_synthetic_remote",
  child: "PA_synthetic_child",
};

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

function ingest(context: TestContext, args: PresenceArgs) {
  return fixture.invoke(presence.ingest, context, args);
}

const stateRows = () => fixture.db.tables.chapterPresence ?? [];
const eventRows = () => fixture.db.tables.chapterPresenceEvents ?? [];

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
    connectionId: connection.remote,
    eventId: "EV_synthetic_remote_join",
    kind: "joined",
    occurredAt: Date.now(),
    ...overrides,
  };
}

describe("chapter presence ingest contract", () => {
  it("is an internal mutation accepting exactly the seven normalized fields and returning boolean", () => {
    expect(Object.keys(presence)).toEqual(["ingest"]);
    expect(presence.ingest.isInternal).toBe(true);
    expect(presence.ingest.isPublic).toBeUndefined();
    expect(Object.keys(JSON.parse(presence.ingest.exportArgs?.() ?? "{}").value).sort()).toEqual([
      "connectionId",
      "eventId",
      "identity",
      "kind",
      "occurredAt",
      "roomName",
      "roomSid",
    ]);
  });
});

describe("chapter presence persistence", () => {
  it("persists both provider-backed roles for the exact completed room without touching call state", async () => {
    const completed = await completedProvision();
    const callBefore = JSON.stringify(fixture.db.tables.callSessions[0]);
    const chapterBefore = JSON.stringify(fixture.db.tables.chapters[0]);

    expect(await ingest(fixture.internal, presenceArgs(completed))).toBe(true);
    expect(
      await ingest(
        fixture.internal,
        presenceArgs(completed, {
          identity: completed.childIdentity,
          connectionId: connection.child,
          eventId: "EV_synthetic_child_join",
        }),
      ),
    ).toBe(true);

    expect(stateRows()).toHaveLength(2);
    expect(eventRows()).toHaveLength(2);
    const remote = stateRows().find((row) => row.role === "remote");
    expect(remote).toMatchObject({
      schemaVersion: 1,
      environment: "test",
      callId: completed.args.callId,
      chapterId: fixture.db.tables.chapters[0]._id,
      provisionIntentId: completed.provision._id,
      roomName: completed.chapterRoomName,
      roomSid: completed.roomSid,
      callVersion: completed.committed.version,
      authorityRevision: completed.committed.authorityRevision,
      role: "remote",
      identity: completed.remoteIdentity,
      connectionId: connection.remote,
      eventId: "EV_synthetic_remote_join",
      kind: "joined",
      occurredAt: ISSUED_AT,
    });
    expect(stateRows().find((row) => row.role === "child")).toMatchObject({
      role: "child",
      identity: completed.childIdentity,
      connectionId: connection.child,
      kind: "joined",
      occurredAt: ISSUED_AT,
    });
    expect(
      eventRows()
        .map((row) => row.eventId)
        .sort(),
    ).toEqual(["EV_synthetic_child_join", "EV_synthetic_remote_join"]);

    // Presence is evidence only: it never bumps the call version, advances the chapter or records.
    expect(JSON.stringify(fixture.db.tables.callSessions[0])).toBe(callBefore);
    expect(JSON.stringify(fixture.db.tables.chapters[0])).toBe(chapterBefore);
    expect(fixture.db.tables.recordingHandoffs[0].status).toBe("COMMITTED");
    expect(fixture.db.tables.chapterMedia[0].status).toBe("PREPARED");
  });

  it("treats an exact duplicate as idempotent and rejects a conflicting replay", async () => {
    const completed = await completedProvision();
    const event = presenceArgs(completed);
    expect(await ingest(fixture.internal, event)).toBe(true);
    expect(await ingest(fixture.internal, event)).toBe(true);
    expect(eventRows()).toHaveLength(1);
    expect(stateRows()).toHaveLength(1);

    expect(await ingest(fixture.internal, { ...event, kind: "left" })).toBe(false);
    expect(await ingest(fixture.internal, { ...event, occurredAt: ISSUED_AT - 1 })).toBe(false);
    expect(eventRows()).toHaveLength(1);
    expect(stateRows()).toHaveLength(1);

    // The same event ID can never be replayed for the other role or connection.
    expect(
      await ingest(fixture.internal, {
        ...event,
        identity: completed.childIdentity,
        connectionId: connection.child,
      }),
    ).toBe(false);
    expect(eventRows()).toHaveLength(1);
  });

  it("rejects malformed, wrong-environment and supervisor evidence before writing", async () => {
    const completed = await completedProvision();
    const supervisor = String(fixture.db.tables.chapterMedia[0].supervisorIdentity);
    const invalid: PresenceArgs[] = [
      presenceArgs(completed, { roomName: completed.chapterRoomName.slice(0, -1) }),
      presenceArgs(completed, {
        roomName: completed.chapterRoomName.replace("st-chapter-test-", "st-chapter-development-"),
      }),
      presenceArgs(completed, { roomName: "st-chapter-test-not-a-sha" }),
      presenceArgs(completed, { roomSid: "" }),
      presenceArgs(completed, { roomSid: "RM_wrong_chapter" }),
      presenceArgs(completed, { identity: "lobby-nearby-elsewhere" }),
      presenceArgs(completed, { identity: supervisor }),
      presenceArgs(completed, { identity: `${completed.childIdentity}0` }),
      presenceArgs(completed, { connectionId: "" }),
      presenceArgs(completed, { eventId: "" }),
      presenceArgs(completed, { occurredAt: ISSUED_AT - 1000 }),
      presenceArgs(completed, { occurredAt: ISSUED_AT + 1000 }),
      presenceArgs(completed, { occurredAt: ISSUED_AT + 0.5 }),
    ];
    for (const event of invalid) {
      expect(await ingest(fixture.internal, event)).toBe(false);
    }
    expect(stateRows()).toHaveLength(0);
    expect(eventRows()).toHaveLength(0);
  });

  it("rejects evidence before the closure and verified provision complete", async () => {
    const context = await committedHandoff();
    const args = {
      roomName: `st-chapter-test-${"a".repeat(40)}`,
      roomSid: "RM_chapter",
      identity: `chapter-remote-${"b".repeat(40)}`,
      connectionId: connection.remote,
      eventId: "EV_before_ready",
      kind: "joined" as const,
      occurredAt: Date.now(),
    };
    expect(await ingest(fixture.internal, args)).toBe(false);
    await completeClosure(context);
    expect(await ingest(fixture.internal, args)).toBe(false);
    const job = context.provisionJob();
    const lease = await mutate(provision.claim, job);
    expect(lease).not.toBeNull();
    expect(await ingest(fixture.internal, args)).toBe(false);
    await mutate(provision.fail, {
      intentId: job.intentId,
      attempt: lease!.attempt,
      reason: "invalid",
    });
    expect(await ingest(fixture.internal, args)).toBe(false);
    expect(stateRows()).toHaveLength(0);
    expect(eventRows()).toHaveLength(0);
  });

  it("rejects evidence after cancellation, revocation, deletion or a device revoke", async () => {
    const completed = await completedProvision();
    const event = (suffix: string) =>
      presenceArgs(completed, { eventId: `EV_${suffix}`, connectionId: `PA_${suffix}` });

    await fixture.db.db.patch(GRANT_ID, { status: "REVOKED" });
    expect(await ingest(fixture.internal, event("revoked"))).toBe(false);
    await fixture.db.db.patch(GRANT_ID, { status: "VERIFIED" });
    expect(await ingest(fixture.internal, event("restored"))).toBe(true);

    fixture.db.tables.dataRemovalRequests.push(pendingDeletion());
    expect(await ingest(fixture.internal, event("deleting"))).toBe(false);
    fixture.db.tables.dataRemovalRequests.pop();
    expect(await ingest(fixture.internal, event("keeping"))).toBe(true);

    fixture.db.tables.chapters[0].status = "CANCELLED";
    expect(await ingest(fixture.internal, event("cancelled_chapter"))).toBe(false);
    fixture.db.tables.chapters[0].status = "DRAFT";
    expect(await ingest(fixture.internal, event("draft_again"))).toBe(true);

    await fixture.db.db.patch(fixture.phoneId, { status: "revoked" });
    expect(await ingest(fixture.internal, event("device_revoked"))).toBe(false);
    await fixture.db.db.patch(fixture.phoneId, { status: "active" });

    await fixture.db.db.patch(completed.args.callId, { status: "CANCELLED", open: false });
    expect(await ingest(fixture.internal, event("cancelled_call"))).toBe(false);
    expect(eventRows()).toHaveLength(3);
  });

  it("rejects stale call versions and room incarnations", async () => {
    const completed = await completedProvision();
    const event = presenceArgs(completed);
    const call = fixture.db.tables.callSessions[0];
    const media = fixture.db.tables.chapterMedia[0];
    const provisionRow = fixture.db.tables.chapterProvisionIntents.at(-1)!;

    call.version = completed.committed.version + 1;
    expect(await ingest(fixture.internal, event)).toBe(false);
    call.version = completed.committed.version;

    call.authorityRevision = completed.committed.authorityRevision + 1;
    expect(await ingest(fixture.internal, event)).toBe(false);
    call.authorityRevision = completed.committed.authorityRevision;

    media.authorityRevision = completed.committed.authorityRevision;
    expect(await ingest(fixture.internal, event)).toBe(false);
    media.authorityRevision = completed.committed.authorityRevision - 1;

    const sid = provisionRow.roomSid;
    provisionRow.roomSid = "RM_other_verified_room";
    expect(await ingest(fixture.internal, event)).toBe(false);
    provisionRow.roomSid = sid;

    expect(await ingest(fixture.internal, event)).toBe(true);
  });

  it("orders events per connection and never resurrects a departed connection", async () => {
    const completed = await completedProvision();
    // Move the synthetic clock so distinct seconds can carry ordered events.
    vi.setSystemTime(ISSUED_AT + 10_000);
    const base = presenceArgs(completed, { occurredAt: ISSUED_AT + 9_000 });
    expect(await ingest(fixture.internal, base)).toBe(true);

    // An older join for the same connection is ignored.
    expect(
      await ingest(fixture.internal, {
        ...base,
        eventId: "EV_older",
        occurredAt: ISSUED_AT + 8_000,
      }),
    ).toBe(false);

    // A departure wins equal-time evidence for the same connection.
    expect(await ingest(fixture.internal, { ...base, kind: "left", eventId: "EV_left" })).toBe(
      true,
    );
    expect(
      await ingest(fixture.internal, {
        ...base,
        eventId: "EV_equal_time_join",
        occurredAt: ISSUED_AT + 9_000,
      }),
    ).toBe(false);

    // The departed connection can never be joined again, even much later.
    expect(
      await ingest(fixture.internal, {
        ...base,
        eventId: "EV_late_replay_join",
        occurredAt: ISSUED_AT + 9_500,
      }),
    ).toBe(false);

    // A genuine rejoin uses a new LiveKit connection ID and is accepted.
    expect(
      await ingest(fixture.internal, {
        ...base,
        connectionId: "PA_synthetic_remote_rejoin",
        eventId: "EV_rejoin",
        occurredAt: ISSUED_AT + 9_600,
      }),
    ).toBe(true);
    const remoteRows = stateRows().filter((row) => row.role === "remote");
    expect(remoteRows).toHaveLength(2);
    expect(remoteRows.map((row) => row.kind).sort()).toEqual(["joined", "left"]);
    expect(remoteRows.find((row) => row.connectionId === connection.remote)?.kind).toBe("left");
    expect(remoteRows.find((row) => row.connectionId === "PA_synthetic_remote_rejoin")?.kind).toBe(
      "joined",
    );
  });

  it("binds a connection and event to one role", async () => {
    const completed = await completedProvision();
    expect(await ingest(fixture.internal, presenceArgs(completed))).toBe(true);
    expect(
      await ingest(
        fixture.internal,
        presenceArgs(completed, {
          identity: completed.childIdentity,
          eventId: "EV_child_same_connection",
        }),
      ),
    ).toBe(false);
    expect(
      await ingest(
        fixture.internal,
        presenceArgs(completed, {
          identity: completed.childIdentity,
          connectionId: connection.child,
          eventId: "EV_synthetic_remote_join",
        }),
      ),
    ).toBe(false);
    expect(
      await ingest(
        fixture.internal,
        presenceArgs(completed, {
          identity: completed.childIdentity,
          connectionId: connection.child,
          eventId: "EV_child_distinct",
        }),
      ),
    ).toBe(true);
    expect(stateRows()).toHaveLength(2);
    expect(eventRows()).toHaveLength(2);
  });
});
