import { getFunctionName, type FunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TABLET_SESSION } from "./fixtures/callDb";
import {
  GUARDIAN_ID,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  type TestContext,
} from "./fixtures/invitationDb";
import {
  callCommand,
  calls,
  devices,
  lobby,
  lobbyCommand,
  presenceEvent,
  RECORDING_NOTICE_VERSION,
  request,
  setupRecordingTest,
  verificationArgs,
  type LobbyResult,
} from "./fixtures/recordingDb";

vi.mock("./_generated/server", async () => {
  const { internalActionGeneric, internalMutationGeneric, mutationGeneric, queryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalAction: internalActionGeneric,
    internalMutation: internalMutationGeneric,
    mutation: mutationGeneric,
    query: queryGeneric,
  };
});

type Fixture = Awaited<ReturnType<typeof setupRecordingTest>>;
type ExitArgs = {
  callId: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  requestId: string;
};
type ExitOutcome = {
  callId: string;
  status: "CANCELLED";
  version: number;
  authorityRevision: number;
};
type Handler<Args, Result = unknown, Ctx = TestContext> = {
  _handler: (ctx: Ctx, args: Args) => Promise<Result>;
  exportArgs?: () => string;
  isInternal?: boolean;
  isPublic?: boolean;
};
type Job = { intentId: string };
type Lease = Job & { attempt: number };
type ShutdownResult = Lease & { roomAbsent: boolean };
type RecordingResult = {
  callId: string;
  chapterId: string;
  recording: "ACCEPTED" | "REFUSED" | "HANDOFF_CONFIRMED";
  version: number;
  authorityRevision: number;
};
type ActionCtx = {
  runMutation: (
    ref: FunctionReference<"mutation">,
    args: Job | Lease | ShutdownResult,
  ) => Promise<unknown>;
};

const exitModule = await vi.importActual<{ leave: Handler<ExitArgs, ExitOutcome> }>(
  "../../../convex/adultLobbyExit",
);
const recording = await vi.importActual<{
  accept: Handler<ExitArgs & { noticeVersion: string }, RecordingResult>;
  refuse: Handler<ExitArgs & { noticeVersion: string }, RecordingResult>;
  confirmHandoff: Handler<ExitArgs & { callerConfirmed: boolean }, RecordingResult>;
}>("../../../convex/recordingOps");
const shutdown = await vi.importActual<{
  claim: Handler<Job, Lease | null>;
  heartbeat: Handler<Lease>;
  settle: Handler<ShutdownResult>;
  recoverDue: Handler<Record<string, never>>;
  process: Handler<Job, void, ActionCtx>;
}>("../../../convex/callShutdown");

const origin = "https://storytime.synthetic.example";
const syntheticBearer = "synthetic-lobby-exit-unit-fixture-000";
const error = (code: string) => ({ data: { code } });
const confirmed = () => Response.json({ ok: true, roomAbsent: true });
const fetchLobby = vi.fn<typeof fetch>();

let fixture: Fixture;

beforeEach(async () => {
  fixture = await setupRecordingTest();
  vi.stubEnv("STORYTIME_WEB_ORIGIN", origin);
  vi.stubEnv("STORYTIME_LOBBY_SHUTDOWN_SECRET", syntheticBearer);
  fetchLobby.mockReset().mockImplementation(async () => {
    throw new Error("unexpected synthetic provider request");
  });
  vi.stubGlobal("fetch", fetchLobby);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function supervisor(reauthenticatedAt = ISSUED_AT) {
  return fixture.db.asAdult(GUARDIAN_ID, {
    issuer: "https://synthetic.example",
    sid: "sess_Phone",
    storytime_reauthenticated_at: reauthenticatedAt,
  });
}

function leaveArgs(
  call: { callId: string; version: number; authorityRevision: number },
  requestId = request(210),
): ExitArgs {
  return {
    callId: call.callId,
    expectedCallVersion: call.version,
    expectedAuthorityRevision: call.authorityRevision,
    requestId,
  };
}

function leave(ctx: TestContext, args: ExitArgs) {
  return fixture.invoke(exitModule.leave, ctx, args);
}

function noticeArgs(call: LobbyResult, requestId: string) {
  return { ...lobbyCommand(call), requestId, noticeVersion: RECORDING_NOTICE_VERSION };
}

function handoffArgs(call: LobbyResult, requestId = request(302)) {
  return { ...lobbyCommand(call), requestId, callerConfirmed: true as const };
}

async function connectedCall() {
  const accepted = await fixture.claim();
  const room = await fixture.begin(accepted);
  await fixture.invoke(lobby.recordPresence, fixture.internal, presenceEvent(room, "remote"));
  const connected = await fixture.invoke(
    lobby.recordPresence,
    fixture.internal,
    presenceEvent(room, "nearby"),
  );
  return { accepted, room, connected: { ...accepted, ...room, ...connected } };
}

async function verifiedCall() {
  const state = await connectedCall();
  const verified = await fixture.invoke(
    lobby.verify,
    supervisor(),
    verificationArgs(state.connected),
  );
  return { ...state, verified: { ...state.connected, ...verified } };
}

async function acceptBoth(call: LobbyResult) {
  await fixture.invoke(recording.accept, fixture.db.caller, noticeArgs(call, request(300)));
  await fixture.invoke(recording.accept, supervisor(), noticeArgs(call, request(301)));
}

const actionCtx: ActionCtx = {
  runMutation(ref, args) {
    switch (getFunctionName(ref)) {
      case "callShutdown:claim":
        return fixture.invoke(shutdown.claim, fixture.internal, args as Job);
      case "callShutdown:heartbeat":
        if ("attempt" in args) {
          return fixture.invoke(shutdown.heartbeat, fixture.internal, args as Lease);
        }
        break;
      case "callShutdown:settle":
        if ("roomAbsent" in args) {
          return fixture.invoke(shutdown.settle, fixture.internal, args as ShutdownResult);
        }
        break;
    }
    throw new Error("unexpected internal mutation");
  },
};

const processJob = (job: Job) => shutdown.process._handler(actionCtx, job);
const intents = () => fixture.db.tables.callShutdownIntents ?? [];
const call = () => fixture.db.tables.callSessions[0]!;
const jobs = () =>
  fixture.db.tables.scheduledCallJobs.filter((job) => job.functionName === "callShutdown:process");
const exitAudits = () =>
  fixture.db.tables.auditLogs.filter((row) => row.action === "call.lobby.leave");
const leaveReceipts = () => fixture.db.tables.adultLobbyExitReceipts ?? [];

describe("authenticated pre-active lobby exit", () => {
  it("exposes exactly one authenticated mutation with only the versioned call binding", () => {
    expect(Object.keys(exitModule)).toEqual(["leave"]);
    expect(exitModule.leave.isPublic).toBe(true);
    expect(exitModule.leave.isInternal).toBeUndefined();
    expect(Object.keys(JSON.parse(exitModule.leave.exportArgs?.() ?? "{}").value).sort()).toEqual([
      "callId",
      "expectedAuthorityRevision",
      "expectedCallVersion",
      "requestId",
    ]);
  });

  it("lets the caller leave a joining lobby and atomically binds one fenced teardown", async () => {
    const accepted = await fixture.claim();
    const room = await fixture.begin(accepted);
    const result = await leave(fixture.db.caller, leaveArgs(room));

    expect(result).toEqual({
      callId: room.callId,
      status: "CANCELLED",
      version: room.version + 1,
      authorityRevision: room.authorityRevision + 1,
    });
    expect(call()).toMatchObject({
      status: "CANCELLED",
      open: false,
      version: room.version + 1,
      authorityRevision: room.authorityRevision + 1,
    });
    expect(call().adultLobby).toBeUndefined();
    expect(fixture.db.tables.chapters[0]).toMatchObject({ status: "CANCELLED" });
    expect(fixture.db.tables.callNotificationIntents[0]).toMatchObject({
      status: "CLOSED",
      deliveredDeviceIds: [],
    });

    expect(intents()).toHaveLength(1);
    const intent = intents()[0]!;
    expect(intent).toMatchObject({
      callId: room.callId,
      chapterId: call().chapterId,
      terminalExit: {
        status: "CANCELLED",
        version: room.version + 1,
        command: "leave",
        actorAdultId: OWNER_ID,
        actorDeviceId: fixture.callerDeviceId,
      },
      authorityRevision: room.authorityRevision + 1,
      lobbyRoom: { roomName: room.roomName, roomSid: room.roomSid },
      stopRecording: false,
      status: "PENDING",
      attempt: 0,
      notBefore: ISSUED_AT,
    });
    expect(intent).not.toHaveProperty("consentAuthorityLossId");
    expect(jobs()).toEqual([
      expect.objectContaining({ timestamp: ISSUED_AT, args: { intentId: intent._id } }),
    ]);
    expect(leaveReceipts()).toHaveLength(1);
    expect(exitAudits()).toHaveLength(1);
    expect(fixture.db.tables.recordingHandoffs).toHaveLength(0);

    const settled = fixture.db.snapshot();
    expect(await leave(fixture.db.caller, leaveArgs(room))).toEqual(result);
    expect(fixture.db.snapshot()).toEqual(settled);
  });

  it("lets the claimed nearby device leave an adult lobby before verification", async () => {
    const connected = await fixture.join(await fixture.claim());
    expect(connected.status).toBe("ADULT_LOBBY");
    const result = await leave(fixture.db.recipient, leaveArgs(connected));

    expect(result).toMatchObject({ status: "CANCELLED", version: connected.version + 1 });
    expect(intents()[0]).toMatchObject({
      terminalExit: {
        status: "CANCELLED",
        version: connected.version + 1,
        command: "leave",
        actorAdultId: GUARDIAN_ID,
        actorDeviceId: fixture.phoneId,
      },
    });

    const settled = fixture.db.snapshot();
    await expect(
      leave(fixture.db.recipient, { ...leaveArgs(connected), requestId: request(211) }),
    ).rejects.toMatchObject(error("call_lobby_closed"));
    expect(fixture.db.snapshot()).toEqual(settled);
  });

  it("rejects unbound, unrelated and unauthenticated devices without writing", async () => {
    const accepted = await fixture.claim();
    expect(accepted.status).toBe("ACCEPTED");
    const acceptedSnapshot = fixture.db.snapshot();
    await expect(leave(fixture.db.caller, leaveArgs(accepted))).rejects.toMatchObject(
      error("call_lobby_closed"),
    );
    expect(fixture.db.snapshot()).toEqual(acceptedSnapshot);

    const room = await fixture.begin(accepted);
    const other = fixture.db.bind(OTHER_ID, "sess_Other");
    await fixture.invoke(devices.register, other, { environment: "test", platform: "ios" });
    const before = fixture.db.snapshot();
    await expect(
      leave(fixture.db.bind(GUARDIAN_ID, TABLET_SESSION), {
        ...leaveArgs(room),
        requestId: request(212),
      }),
    ).rejects.toMatchObject(error("call_lobby_exit_forbidden"));
    await expect(
      leave(fixture.db.asAdult(null), { ...leaveArgs(room), requestId: request(213) }),
    ).rejects.toMatchObject(error("authentication_required"));
    await expect(
      leave(other, { ...leaveArgs(room), requestId: request(214) }),
    ).rejects.toMatchObject(error("call_lobby_exit_forbidden"));
    expect(fixture.db.snapshot()).toEqual(before);
    expect(intents()).toHaveLength(0);
  });

  it("rejects stale versions, stale authority and a reused request with different evidence", async () => {
    const room = await fixture.begin(await fixture.claim());
    const before = fixture.db.snapshot();
    await expect(
      leave(fixture.db.caller, { ...leaveArgs(room), expectedCallVersion: room.version - 1 }),
    ).rejects.toMatchObject(error("call_version_conflict"));
    await expect(
      leave(fixture.db.caller, {
        ...leaveArgs(room),
        expectedAuthorityRevision: room.authorityRevision + 1,
      }),
    ).rejects.toMatchObject(error("call_authority_changed"));
    expect(fixture.db.snapshot()).toEqual(before);

    const args = { ...leaveArgs(room), requestId: request(215) };
    await leave(fixture.db.caller, args);
    const closed = fixture.db.snapshot();
    await expect(
      leave(fixture.db.caller, { ...args, expectedCallVersion: room.version + 1 }),
    ).rejects.toMatchObject(error("call_request_conflict"));
    await expect(
      leave(fixture.db.recipient, { ...args, requestId: request(216) }),
    ).rejects.toMatchObject(error("call_lobby_closed"));
    expect(fixture.db.snapshot()).toEqual(closed);
  });

  it("serializes duplicate and competing leave requests onto one terminal transition", async () => {
    const room = await fixture.begin(await fixture.claim());
    const args = leaveArgs(room);
    const [first, second] = await Promise.all([
      leave(fixture.db.caller, args),
      leave(fixture.db.caller, args),
    ]);
    expect(second).toEqual(first);
    expect(intents()).toHaveLength(1);
    expect(leaveReceipts()).toHaveLength(1);
    expect(exitAudits()).toHaveLength(1);

    const competing = await fixture.begin(await fixture.claim(request(230)));
    const settled = await Promise.allSettled([
      leave(fixture.db.caller, { ...leaveArgs(competing), requestId: request(231) }),
      leave(fixture.db.recipient, { ...leaveArgs(competing), requestId: request(232) }),
    ]);
    expect(settled.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    const rejected = settled.find((result) => result.status === "rejected");
    expect(rejected).toMatchObject({ reason: error("call_lobby_closed") });
    expect(intents()).toHaveLength(2);
  });

  it("rolls back the close, intent, receipt and schedule when audit persistence fails", async () => {
    const room = await fixture.begin(await fixture.claim());
    const before = fixture.db.snapshot();
    fixture.db.failNextAudit();
    await expect(leave(fixture.db.caller, leaveArgs(room))).rejects.toThrow(
      "synthetic audit write failure",
    );
    expect(fixture.db.snapshot()).toEqual(before);
    expect(intents()).toHaveLength(0);
    expect(leaveReceipts()).toHaveLength(0);
    expect(jobs()).toHaveLength(0);

    await expect(leave(fixture.db.caller, leaveArgs(room))).resolves.toMatchObject({
      status: "CANCELLED",
    });
    expect(intents()).toHaveLength(1);
    expect(exitAudits()).toHaveLength(1);
  });
});

describe("bound pre-active teardown on canonical exits", () => {
  it("pairs a caller cancellation with teardown and never overwrites the terminal status", async () => {
    const { connected } = await connectedCall();
    const cancelled = await fixture.invoke(
      calls.cancel,
      fixture.db.caller,
      callCommand(connected, 220),
    );
    expect(cancelled).toMatchObject({
      status: "CANCELLED",
      version: connected.version + 1,
      authorityRevision: connected.authorityRevision + 1,
    });
    expect(call().adultLobby).toBeUndefined();
    expect(intents()[0]).toMatchObject({
      terminalExit: {
        status: "CANCELLED",
        version: connected.version + 1,
        command: "cancel",
        actorAdultId: OWNER_ID,
        actorDeviceId: fixture.callerDeviceId,
      },
      lobbyRoom: { roomName: connected.roomName, roomSid: connected.roomSid },
    });

    fetchLobby.mockImplementationOnce(async () => confirmed());
    await processJob({ intentId: intents()[0]!._id });
    expect(fetchLobby).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchLobby.mock.calls[0][1]?.body))).toEqual({
      environment: "test",
      intentId: intents()[0]!._id,
      callId: connected.callId,
      authorityRevision: connected.authorityRevision + 1,
      roomName: connected.roomName,
      roomSid: connected.roomSid,
    });
    expect(call()).toMatchObject({
      status: "CANCELLED",
      open: false,
      version: connected.version + 1,
      authorityRevision: connected.authorityRevision + 1,
    });
    expect(intents()[0]).toMatchObject({ status: "COMPLETED", attempt: 1 });
  });

  it("uses the persisted handoff revision when cancellation races a committed handoff", async () => {
    const { verified } = await verifiedCall();
    await acceptBoth(verified);
    const handoff = await fixture.invoke(
      recording.confirmHandoff,
      supervisor(),
      handoffArgs(verified),
    );
    expect(handoff.recording).toBe("HANDOFF_CONFIRMED");
    const handoffCall = { ...verified, ...handoff };

    const before = fixture.db.snapshot();
    await expect(leave(fixture.db.caller, leaveArgs(handoffCall))).rejects.toMatchObject(
      error("call_lobby_closed"),
    );
    await expect(
      fixture.invoke(calls.cancel, fixture.db.caller, callCommand(verified, 221)),
    ).rejects.toMatchObject(error("call_version_conflict"));
    expect(fixture.db.snapshot()).toEqual(before);

    const cancelled = await fixture.invoke(
      calls.cancel,
      fixture.db.caller,
      callCommand(handoffCall, 222),
    );
    expect(cancelled).toMatchObject({ status: "CANCELLED" });
    expect(intents()[0]).toMatchObject({
      terminalExit: { command: "cancel", status: "CANCELLED" },
    });
    expect(intents()[0]!.lobbyRoom).toEqual({
      roomName: verified.roomName,
      roomSid: verified.roomSid,
    });

    fetchLobby.mockImplementationOnce(async () => confirmed());
    await processJob({ intentId: intents()[0]!._id });
    expect(JSON.parse(String(fetchLobby.mock.calls[0][1]?.body))).toMatchObject({
      roomName: verified.roomName,
      roomSid: verified.roomSid,
      authorityRevision: verified.authorityRevision + 2,
    });
    expect(call()).toMatchObject({ status: "CANCELLED", open: false });
    expect(intents()[0]!.status).toBe("COMPLETED");
  });

  it("refuses a handoff after the lobby was cancelled and removes the room once", async () => {
    const { verified } = await verifiedCall();
    await acceptBoth(verified);
    const cancelled = await fixture.invoke(
      calls.cancel,
      fixture.db.caller,
      callCommand(verified, 223),
    );
    expect(cancelled.status).toBe("CANCELLED");

    await expect(
      fixture.invoke(recording.confirmHandoff, supervisor(), handoffArgs(verified)),
    ).rejects.toMatchObject(error("recording_closed"));
    expect(fixture.db.tables.recordingHandoffs).toHaveLength(0);

    fetchLobby.mockImplementationOnce(async () => confirmed());
    const job = { intentId: intents()[0]!._id };
    await Promise.all([processJob(job), processJob(job)]);
    await processJob(job);
    expect(fetchLobby).toHaveBeenCalledTimes(1);
    expect(call().status).toBe("CANCELLED");
    expect(intents()[0]!.status).toBe("COMPLETED");
  });

  it("pairs a recording refusal with teardown and replays its receipt", async () => {
    const { verified } = await verifiedCall();
    const args = noticeArgs(verified, request(224));
    const refused = await fixture.invoke(recording.refuse, supervisor(), args);
    expect(refused).toMatchObject({ recording: "REFUSED" });
    expect(call()).toMatchObject({ status: "CANCELLED", open: false });
    expect(call().adultLobby).toBeUndefined();
    expect(intents()[0]).toMatchObject({
      terminalExit: {
        command: "refuse",
        status: "CANCELLED",
        actorAdultId: GUARDIAN_ID,
        actorDeviceId: fixture.phoneId,
      },
      lobbyRoom: { roomName: verified.roomName, roomSid: verified.roomSid },
    });

    const before = fixture.db.snapshot();
    expect(await fixture.invoke(recording.refuse, supervisor(), args)).toEqual(refused);
    expect(fixture.db.snapshot()).toEqual(before);

    fetchLobby.mockImplementationOnce(async () => confirmed());
    await processJob({ intentId: intents()[0]!._id });
    expect(call().status).toBe("CANCELLED");
    expect(intents()[0]!.status).toBe("COMPLETED");
  });

  it("pairs an internal infrastructure failure with teardown and preserves FAILED", async () => {
    const accepted = await fixture.claim();
    const room = await fixture.begin(accepted);
    const failed = await fixture.invoke(
      calls.fail,
      fixture.internal,
      callCommand({ ...accepted, ...room }, 225),
    );
    expect(failed).toMatchObject({
      status: "FAILED",
      version: room.version + 1,
      authorityRevision: room.authorityRevision + 1,
    });
    expect(call().adultLobby).toBeUndefined();
    expect(intents()[0]).toMatchObject({
      terminalExit: {
        command: "fail",
        status: "FAILED",
        actorAdultId: OWNER_ID,
        actorDeviceId: fixture.callerDeviceId,
      },
      stopRecording: false,
    });

    fetchLobby.mockImplementationOnce(async () => confirmed());
    await processJob({ intentId: intents()[0]!._id });
    expect(call()).toMatchObject({ status: "FAILED", open: false });
    expect(intents()[0]!.status).toBe("COMPLETED");
  });

  it("rolls back the bound cancellation, intent and schedule when audit persistence fails", async () => {
    const { connected } = await connectedCall();
    const before = fixture.db.snapshot();
    fixture.db.failNextAudit();
    await expect(
      fixture.invoke(calls.cancel, fixture.db.caller, callCommand(connected, 233)),
    ).rejects.toThrow("synthetic audit write failure");
    expect(fixture.db.snapshot()).toEqual(before);
    expect(intents()).toHaveLength(0);
    expect(jobs()).toHaveLength(0);
  });

  it("does not invent a teardown intent for a terminal call without a bound lobby", async () => {
    const accepted = await fixture.claim();
    const cancelled = await fixture.invoke(
      calls.cancel,
      fixture.db.caller,
      callCommand(accepted, 226),
    );
    expect(cancelled.status).toBe("CANCELLED");
    expect(intents()).toHaveLength(0);
    expect(jobs()).toHaveLength(0);
  });
});

describe("fenced terminal lobby teardown execution", () => {
  it("retries an unconfirmed provider response and completes only on verified removal", async () => {
    const room = await fixture.begin(await fixture.claim());
    await leave(fixture.db.caller, leaveArgs(room));
    const job = { intentId: intents()[0]!._id };
    const terminal = fixture.db.snapshot().callSessions;

    fetchLobby.mockImplementationOnce(async () => Response.json({ ok: true, roomAbsent: false }));
    await processJob(job);
    expect(fetchLobby).toHaveBeenCalledTimes(1);
    expect(intents()[0]).toMatchObject({
      status: "PENDING",
      attempt: 1,
      notBefore: ISSUED_AT + 1000,
    });
    expect(fixture.db.tables.callSessions).toEqual(terminal);

    vi.setSystemTime(ISSUED_AT + 999);
    await processJob(job);
    expect(fetchLobby).toHaveBeenCalledTimes(1);
    vi.setSystemTime(ISSUED_AT + 1000);
    fetchLobby.mockImplementationOnce(async () => confirmed());
    await processJob(job);
    expect(fetchLobby).toHaveBeenCalledTimes(2);
    expect(intents()[0]).toMatchObject({ status: "COMPLETED", attempt: 2 });
    expect(fixture.db.tables.callSessions).toEqual(terminal);
  });

  it("dead-letters after bounded failures without reopening or ending the terminal call twice", async () => {
    const room = await fixture.begin(await fixture.claim());
    await leave(fixture.db.caller, leaveArgs(room));
    const job = { intentId: intents()[0]!._id };
    const terminal = fixture.db.snapshot().callSessions;
    vi.stubEnv("STORYTIME_LOBBY_SHUTDOWN_SECRET", undefined);

    for (const [index, delay] of [1000, 2000, 4000, 8000].entries()) {
      const now = Date.now();
      await processJob(job);
      expect(intents()[0]).toMatchObject({
        status: "PENDING",
        attempt: index + 1,
        notBefore: now + delay,
      });
      vi.setSystemTime(now + delay);
    }
    await processJob(job);
    await processJob(job);
    expect(fetchLobby).not.toHaveBeenCalled();
    expect(intents()[0]).toMatchObject({ status: "DEAD_LETTER", attempt: 5 });
    expect(fixture.db.tables.callSessions).toEqual(terminal);
  });

  it("still removes the exact room when a later deletion transition advances the chapter", async () => {
    const room = await fixture.begin(await fixture.claim());
    await leave(fixture.db.caller, leaveArgs(room));
    const chapter = fixture.db.tables.chapters[0]!;
    await fixture.db.db.patch(chapter._id, {
      status: "DELETING",
      version: Number(chapter.version) + 1,
    });

    fetchLobby.mockImplementationOnce(async () => confirmed());
    await processJob({ intentId: intents()[0]!._id });
    expect(fetchLobby).toHaveBeenCalledTimes(1);
    expect(intents()[0]!.status).toBe("COMPLETED");
    expect(call()).toMatchObject({ status: "CANCELLED", open: false });
    expect(fixture.db.tables.chapters[0]).toMatchObject({ status: "DELETING" });
  });

  it("dead-letters a stale terminal lobby binding before any provider request", async () => {
    const room = await fixture.begin(await fixture.claim());
    await leave(fixture.db.caller, leaveArgs(room));
    const job = { intentId: intents()[0]!._id };
    const terminal = fixture.db.snapshot().callSessions;

    intents()[0]!.lobbyRoom = { roomName: "other-room", roomSid: room.roomSid };
    await processJob(job);
    expect(fetchLobby).not.toHaveBeenCalled();
    expect(intents()[0]!.status).toBe("DEAD_LETTER");
    expect(fixture.db.tables.callSessions).toEqual(terminal);
  });
});
