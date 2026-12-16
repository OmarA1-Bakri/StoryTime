import { getFunctionName, type FunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "../app/api/internal/lobby-shutdown/route";
import { GRANT_ID, PHONE_SESSION } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  OWNER_ID,
  PROFILE_ID,
  type TestContext,
} from "./fixtures/invitationDb";
import {
  callCommand,
  calls,
  lobby,
  lobbyCommand,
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
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

const provider = vi.hoisted(() => ({
  listRooms: vi.fn<(name: string) => Promise<{ name: string; sid: string }[]>>(),
  deleteRoom: vi.fn<(name: string) => Promise<void>>(),
}));
vi.mock("../app/api/internal/lobby-shutdown/room-service", () => ({
  createLobbyRoomAdmin: () => provider,
}));

type Handler<Args, Output = unknown, Context = TestContext> = {
  _handler: (ctx: Context, args: Args) => Promise<Output>;
  isInternal?: boolean;
};
type Job = { intentId: string };
type Lease = Job & { attempt: number };
type Result = Lease & { roomAbsent: boolean };
type ActionContext = {
  runMutation: (ref: FunctionReference<"mutation">, args: Job | Lease | Result) => Promise<unknown>;
};
type HandoffArgs = ReturnType<typeof verificationArgs>;
type HandoffResult = {
  chapterId: string;
  version: number;
  authorityRevision: number;
  handoff: { handoffId: string; consentGrantVersion: number };
};

const closure = await vi.importActual<{
  claim: Handler<Job, Lease | null>;
  heartbeat: Handler<Lease>;
  settle: Handler<Result>;
  recoverDue: Handler<Record<string, never>>;
  process: Handler<Job, void, ActionContext>;
}>("../../../convex/handoffClosure");
const recording = await vi.importActual<{
  accept: Handler<Omit<HandoffArgs, "callerConfirmed"> & { noticeVersion: string }>;
  confirmHandoff: Handler<HandoffArgs, HandoffResult>;
}>("../../../convex/recordingOps");
const withdrawal = {
  familyId: FAMILY_ID,
  profileId: PROFILE_ID,
  grantId: GRANT_ID,
  expectedVersion: 2,
  requestId: "withdraw-after-handoff",
};
const consent = await vi.importActual<{ withdraw: Handler<typeof withdrawal> }>(
  "../../../convex/consentOps",
);

const origin = "https://storytime.synthetic.example";
const shutdownSecret = "synthetic-lobby-shutdown-secret-0123456789";
const fetchLobby = vi.fn<typeof fetch>();
let fixture: Awaited<ReturnType<typeof setupRecordingTest>>;

beforeEach(async () => {
  fixture = await setupRecordingTest();
  vi.stubEnv("STORYTIME_WEB_ORIGIN", origin);
  vi.stubEnv("STORYTIME_LOBBY_SHUTDOWN_SECRET", shutdownSecret);
  vi.stubEnv("LIVEKIT_URL", "wss://livekit.synthetic.example");
  vi.stubEnv("LIVEKIT_API_KEY", "synthetic-livekit-api-key");
  vi.stubEnv("LIVEKIT_API_SECRET", "synthetic-livekit-api-secret-0123456789");
  provider.listRooms.mockReset();
  provider.deleteRoom.mockReset().mockResolvedValue(undefined);
  fetchLobby.mockReset().mockImplementation((url, options) => POST(new Request(url, options)));
  vi.stubGlobal("fetch", fetchLobby);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function mutate<Args, Output>(handler: Handler<Args, Output>, args: Args) {
  return fixture.invoke(handler, fixture.internal, args);
}

const actionContext: ActionContext = {
  runMutation(ref, args) {
    switch (getFunctionName(ref)) {
      case "handoffClosure:claim":
        return mutate(closure.claim, args);
      case "handoffClosure:heartbeat":
        if ("attempt" in args) return mutate(closure.heartbeat, args);
        break;
      case "handoffClosure:settle":
        if ("roomAbsent" in args) return mutate(closure.settle, args);
        break;
    }
    throw new Error("unexpected internal mutation");
  },
};

const process = (job: Job) => closure.process._handler(actionContext, job);
const intent = () => fixture.db.tables.handoffClosureIntents[0];
const jobs = () =>
  fixture.db.tables.scheduledCallJobs.filter(
    (job) => job.functionName === "handoffClosure:process",
  );

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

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
  const args = verificationArgs(verified, request(203));
  return { claimed, room, commit: () => invoke(recording.confirmHandoff, nearby, args) };
}

async function committedHandoff() {
  const prepared = await prepareHandoff();
  const committed = await prepared.commit();
  return { ...prepared, committed, job: { intentId: intent()._id } };
}

describe("committed handoff lobby closure", () => {
  it("passes the exact new intent through the route and records absence once", async () => {
    const { db } = fixture;
    const { committed, commit, job, room } = await committedHandoff();
    expect(intent()).toMatchObject({
      handoffId: committed.handoff.handoffId,
      callVersion: committed.version,
      authorityRevision: room.authorityRevision + 1,
      originatingRevision: room.authorityRevision,
      roomName: room.roomName,
      roomSid: room.roomSid,
      supervisorIdentity: room.nearbyIdentity,
      attempt: 0,
      status: "PENDING",
    });
    expect(jobs()).toEqual([expect.objectContaining({ timestamp: Date.now(), args: job })]);
    expect(await commit()).toEqual(committed);
    expect(db.tables.handoffClosureIntents).toHaveLength(1);
    expect(jobs()).toHaveLength(1);
    for (const handler of Object.values(closure)) expect(handler.isInternal).toBe(true);

    const before = structuredClone({
      calls: db.tables.callSessions,
      chapters: db.tables.chapters,
      handoffs: db.tables.recordingHandoffs,
    });
    provider.listRooms
      .mockResolvedValueOnce([{ name: room.roomName, sid: room.roomSid }])
      .mockResolvedValueOnce([]);
    await Promise.all([process(job), process(job)]);
    await process(job);

    expect(fetchLobby).toHaveBeenCalledTimes(1);
    const [url, options] = fetchLobby.mock.calls[0];
    expect(String(url)).toBe(`${origin}/api/internal/lobby-shutdown`);
    expect(options?.redirect).toBe("error");
    expect(JSON.parse(String(options?.body))).toEqual({
      ...job,
      environment: "test",
      callId: room.callId,
      authorityRevision: committed.authorityRevision,
      roomName: room.roomName,
      roomSid: room.roomSid,
    });
    expect(provider.listRooms.mock.calls).toEqual([[room.roomName], [room.roomName]]);
    expect(provider.deleteRoom.mock.calls).toEqual([[room.roomName]]);
    expect(intent()).toMatchObject({
      status: "COMPLETED",
      attempt: 1,
      roomAbsentConfirmedAt: Date.now(),
    });
    expect(intent()).not.toHaveProperty("leaseExpiresAt");
    expect(db.tables.callSessions).toEqual(before.calls);
    expect(db.tables.chapters).toEqual(before.chapters);
    expect(db.tables.recordingHandoffs).toEqual(before.handoffs);
    expect(await commit()).toEqual(committed);

    // Completion atomically adds exactly one durable provisioning job and no chapter media.
    expect(db.tables.chapterProvisionIntents).toEqual([
      expect.objectContaining({
        environment: "test",
        closureIntentId: job.intentId,
        callId: room.callId,
        chapterId: committed.chapterId,
        callVersion: committed.version,
        authorityRevision: committed.authorityRevision,
        handoffRevision: room.authorityRevision,
        consentGrantVersion: committed.handoff.consentGrantVersion,
        supervisorIdentity: room.nearbyIdentity,
        operation: "prepare",
        status: "PENDING",
        attempt: 0,
        notBefore: Date.now(),
      }),
    ]);
    expect(db.tables.chapterMedia ?? []).toEqual([]);
    expect(
      db.tables.scheduledCallJobs.filter(
        (scheduled) => scheduled.functionName === "chapterProvision:process",
      ),
    ).toEqual([
      expect.objectContaining({
        timestamp: Date.now(),
        functionName: "chapterProvision:process",
        args: { intentId: db.tables.chapterProvisionIntents[0]._id },
      }),
    ]);
  });

  it("rolls back closure intent and schedule if the handoff transaction fails", async () => {
    const { commit } = await prepareHandoff();
    const before = fixture.db.snapshot();
    fixture.db.failNextAudit();
    await expect(commit()).rejects.toThrow("synthetic audit write failure");
    expect(fixture.db.snapshot()).toEqual(before);
    await commit();
    expect(jobs()).toHaveLength(1);
    expect(fixture.db.tables.handoffClosureIntents).toHaveLength(1);
  });

  it("rolls back closure completion and the provisioning intent atomically, then recovers", async () => {
    const { job, room } = await committedHandoff();
    const insert = fixture.db.db.insert;
    fixture.db.db.insert = async (table, value) => {
      if (table === "chapterProvisionIntents") {
        throw new Error("synthetic provisioning enqueue failure");
      }
      return insert(table, value);
    };
    provider.listRooms
      .mockResolvedValueOnce([{ name: room.roomName, sid: room.roomSid }])
      .mockResolvedValueOnce([]);
    await expect(process(job)).rejects.toThrow("synthetic provisioning enqueue failure");
    fixture.db.db.insert = insert;

    // The provider-confirmed deletion happened, but no closure completion or intent was persisted.
    expect(intent()).toMatchObject({ status: "RUNNING", attempt: 1 });
    expect(intent()).not.toHaveProperty("roomAbsentConfirmedAt");
    expect(fixture.db.tables.chapterProvisionIntents ?? []).toEqual([]);
    expect(provider.deleteRoom).toHaveBeenCalledTimes(1);

    // Recovery re-settles against authoritative absence and enqueues exactly once.
    provider.listRooms.mockResolvedValue([]);
    vi.setSystemTime(Number(intent().leaseExpiresAt));
    await process(job);
    expect(intent()).toMatchObject({ status: "PENDING", attempt: 1 });
    vi.setSystemTime(Number(intent().notBefore));
    await process(job);
    expect(intent()).toMatchObject({ status: "COMPLETED", attempt: 2 });
    expect(fixture.db.tables.chapterProvisionIntents).toHaveLength(1);
    expect(fixture.db.tables.chapterProvisionIntents[0]).toMatchObject({
      status: "PENDING",
      operation: "prepare",
    });
  });

  it.each([
    [
      "stale authority",
      () => Object.assign(fixture.db.tables.callSessions[0], { authorityRevision: 99 }),
    ],
    ["stale room SID", () => Object.assign(intent(), { roomSid: "stale-room-sid" })],
    ["different supervisor", () => Object.assign(intent(), { supervisorIdentity: "stale-nearby" })],
    [
      "uncommitted binding",
      () => Object.assign(fixture.db.tables.recordingHandoffs[0], { callerConfirmed: false }),
    ],
  ])("dead-letters %s before any provider call", async (_description, corrupt) => {
    const { job } = await committedHandoff();
    corrupt();
    await process(job);
    expect(fetchLobby).not.toHaveBeenCalled();
    expect(intent()).toMatchObject({ status: "DEAD_LETTER", attempt: 0 });
    expect(intent()).not.toHaveProperty("roomAbsentConfirmedAt");
    expect(fixture.db.tables.chapterProvisionIntents ?? []).toEqual([]);
  });

  it("backs off on provider SID mismatch and dead-letters after bounded retries", async () => {
    const { job, room } = await committedHandoff();
    provider.listRooms.mockResolvedValue([{ name: room.roomName, sid: "different-provider-sid" }]);
    for (const attempt of [1, 2, 3, 4, 5]) {
      await process(job);
      expect(intent().attempt).toBe(attempt);
      expect(intent()).not.toHaveProperty("roomAbsentConfirmedAt");
      if (attempt < 5) {
        const notBefore = Date.now() + 1_000 * 2 ** (attempt - 1);
        expect(intent()).toMatchObject({ status: "PENDING", notBefore });
        await process(job);
        expect(fetchLobby).toHaveBeenCalledTimes(attempt);
        vi.setSystemTime(notBefore);
      }
    }
    expect(intent().status).toBe("DEAD_LETTER");
    expect(provider.deleteRoom).not.toHaveBeenCalled();
    expect(fixture.db.tables.chapterProvisionIntents ?? []).toEqual([]);
    await process(job);
    expect(fetchLobby).toHaveBeenCalledTimes(5);
  });

  it("retries an unconfirmed deletion and accepts only a later exact absence", async () => {
    const { job, room } = await committedHandoff();
    provider.listRooms
      .mockResolvedValueOnce([{ name: room.roomName, sid: room.roomSid }])
      .mockRejectedValueOnce(new Error("synthetic list failure"))
      .mockResolvedValueOnce([]);
    provider.deleteRoom.mockRejectedValueOnce(new Error("synthetic delete timeout"));
    await process(job);
    expect(intent()).toMatchObject({ status: "PENDING", attempt: 1 });
    expect(intent()).not.toHaveProperty("roomAbsentConfirmedAt");
    vi.setSystemTime(Number(intent().notBefore));
    await process(job);
    expect(intent()).toMatchObject({
      status: "COMPLETED",
      attempt: 2,
      roomAbsentConfirmedAt: Date.now(),
    });
    expect(provider.deleteRoom).toHaveBeenCalledTimes(1);
  });

  it("never persists a late route response that exceeded the transport deadline", async () => {
    const { job } = await committedHandoff();
    const now = Date.now();
    vi.useRealTimers();
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const rooms = deferred<[]>();
    const listing = deferred<void>();
    provider.listRooms.mockImplementationOnce(() => {
      listing.resolve();
      return rooms.promise;
    });
    const processing = process(job);
    await Promise.race([
      listing.promise,
      processing.then(() => {
        throw new Error("route was not reached");
      }),
    ]);
    await vi.advanceTimersByTimeAsync(5_000);
    await processing;
    rooms.resolve([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(intent()).toMatchObject({ status: "PENDING", attempt: 1 });
    expect(intent()).not.toHaveProperty("roomAbsentConfirmedAt");
  });

  it("recovers an abandoned lease and ignores out-of-order results", async () => {
    const { job } = await committedHandoff();
    const first = (await mutate(closure.claim, job))!;
    vi.setSystemTime(Number(intent().leaseExpiresAt));
    await mutate(closure.recoverDue, {});
    expect(intent()).toMatchObject({ status: "PENDING", attempt: 1 });
    vi.setSystemTime(Number(intent().notBefore));
    fixture.db.tables.scheduledCallJobs = [];
    await mutate(closure.recoverDue, {});
    expect(jobs()).toEqual([expect.objectContaining({ timestamp: Date.now(), args: job })]);
    const second = (await mutate(closure.claim, job))!;
    expect(second.attempt).toBe(2);
    expect(await mutate(closure.heartbeat, first)).toBeNull();
    await mutate(closure.settle, { ...first, roomAbsent: true });
    expect(intent()).toMatchObject({ status: "RUNNING", attempt: 2 });
    expect(intent()).not.toHaveProperty("roomAbsentConfirmedAt");
    expect(await mutate(closure.heartbeat, second)).toMatchObject(job);
    await mutate(closure.settle, { ...second, roomAbsent: true });
    expect(intent()).toMatchObject({ status: "COMPLETED", roomAbsentConfirmedAt: Date.now() });
  });

  it.each(["cancellation", "consent loss"])(
    "fences a late route confirmation after %s",
    async (race) => {
      const { claimed, committed, job, room } = await committedHandoff();
      const rooms = deferred<[]>();
      const listing = deferred<void>();
      provider.listRooms.mockImplementationOnce(() => {
        listing.resolve();
        return rooms.promise;
      });
      const processing = process(job);
      await Promise.race([
        listing.promise,
        processing.then(() => {
          throw new Error("route was not reached");
        }),
      ]);
      const { db, invoke } = fixture;
      if (race === "cancellation") {
        await invoke(calls.cancel, db.caller, callCommand({ ...claimed, ...committed }, 207));
      } else {
        await invoke(
          consent.withdraw,
          db.asAdult(OWNER_ID, { storytime_reauthenticated_at: Date.now() }),
          withdrawal,
        );
      }
      rooms.resolve([]);
      await processing;
      expect(intent().status).toBe("DEAD_LETTER");
      expect(intent()).not.toHaveProperty("roomAbsentConfirmedAt");
      expect(db.tables.callShutdownIntents).toEqual([
        expect.objectContaining({
          authorityRevision: committed.authorityRevision + 1,
          lobbyRoom: { roomName: room.roomName, roomSid: room.roomSid },
          stopRecording: false,
          status: "PENDING",
        }),
      ]);
      expect(db.tables.callSessions[0].status).toBe(
        race === "cancellation" ? "CANCELLED" : "ENDING",
      );
      expect(db.tables.chapters[0].status).toBe("CANCELLED");
      expect(db.tables.chapterProvisionIntents ?? []).toEqual([]);
    },
  );
});
