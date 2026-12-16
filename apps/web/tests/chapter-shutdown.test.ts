import { getFunctionName, type FunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { GRANT_ID, PHONE_SESSION } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  family,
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
    internalAction: convex.internalActionGeneric,
    internalMutation: convex.internalMutationGeneric,
    internalQuery: convex.internalQueryGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

type Handler<Args, Output = unknown, Context = TestContext> = {
  _handler: (ctx: Context, args: Args) => Promise<Output>;
  isInternal?: boolean;
  isPublic?: boolean;
};
type Job = { intentId: string };
type Lease = Job & { attempt: number };
type ActionCtx = {
  runMutation: (
    ref: FunctionReference<"mutation">,
    args: Record<string, unknown>,
  ) => Promise<unknown>;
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
  noticeVersion: string;
};
type Shutdown = {
  claim: Handler<Job, Lease | null>;
  heartbeat: Handler<Lease, { binding: Record<string, unknown> } | null>;
  settle: Handler<
    Lease &
      ({ roomAbsent: true } | { roomAbsent: false; reason: "invalid" | "conflict" | "unavailable" })
  >;
  retry: Handler<Job & { expectedAttempt: number }, boolean>;
  recoverDue: Handler<Record<string, never>>;
  enqueueDeviceLoss: Handler<{ deviceId: string }>;
  process: Handler<Job, void, ActionCtx>;
};

const closure = await vi.importActual<{
  claim: Handler<Job, Lease | null>;
  heartbeat: Handler<Lease, unknown>;
  settle: Handler<Lease & { roomAbsent: boolean }>;
}>("../../../convex/handoffClosure");
const media = await vi.importActual<{ prepare: Handler<PrepareArgs, PreparedView> }>(
  "../../../convex/chapterMedia",
);
const shutdown = await vi.importActual<Shutdown>("../../../convex/chapterShutdown");
type GrantScope = { familyId: string; ownerUserId: string; environment: "test" };
type GrantResult = { grantId: string; version: number };
const betaGrants = await vi.importActual<{
  issue: Handler<
    GrantScope & {
      expiresAt: number;
      operationId: string;
      credits: number;
      storageLimitBytes: number;
    },
    GrantResult | null
  >;
  revoke: Handler<
    GrantScope & { grantId: string; expectedVersion: number; operationId: string },
    GrantResult | null
  >;
}>("../../../convex/betaGrants");
const credits = await vi.importActual<{
  reserveRecordedChapter: Handler<{ callId: string }, boolean>;
}>("../../../convex/chapterCredits");
const recording = await vi.importActual<{
  accept: Handler<AcceptArgs & { requestId: string }>;
  confirmHandoff: Handler<ReturnType<typeof verificationArgs>, HandoffResult>;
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
const devices = await vi.importActual<{
  revoke: Handler<
    { environment: "test"; deviceId: string; expectedVersion: number },
    { status: string; version: number }
  >;
}>("../../../convex/devices");
const viewModule = await vi.importActual<{ read: Handler<{ callId: string }, View | null> }>(
  "../../../convex/chapterView",
);
const presence = await vi.importActual<{ ingest: Handler<PresenceArgs, boolean> }>(
  "../../../convex/chapterPresence",
);

const origin = "https://storytime.synthetic.example";
const lobbySecret = "synthetic-lobby-shutdown-secret-0123456789";
const chapterSecret = "synthetic-chapter-room-secret-0123456789";
const roomSid = "RM_synthetic_chapter_shutdown_01";
const withdrawal = {
  familyId: FAMILY_ID,
  profileId: PROFILE_ID,
  grantId: GRANT_ID,
  expectedVersion: 2,
  requestId: "withdraw-chapter-shutdown",
};

let fixture: Awaited<ReturnType<typeof setupRecordingTest>>;
let fetchShutdown: Mock<typeof fetch>;

/** The shared fixture predates `runAfter`; mirror it onto the same recorded job table. */
function installScheduler(context: TestContext) {
  const scheduler = (
    context as unknown as {
      scheduler?: {
        runAt: (
          timestamp: number,
          ref: FunctionReference<"mutation">,
          args: unknown,
        ) => Promise<unknown>;
        runAfter?: (
          delay: number,
          ref: FunctionReference<"mutation" | "action">,
          args: unknown,
        ) => Promise<unknown>;
      };
    }
  ).scheduler;
  if (scheduler && !scheduler.runAfter) {
    scheduler.runAfter = (delay, ref, args) =>
      scheduler.runAt(Date.now() + delay, ref as FunctionReference<"mutation">, args);
  }
  return context;
}

beforeEach(async () => {
  fixture = await setupRecordingTest();
  installScheduler(fixture.internal);
  installScheduler(fixture.db.caller);
  installScheduler(fixture.db.recipient);
  vi.stubEnv("STORYTIME_WEB_ORIGIN", origin);
  vi.stubEnv("STORYTIME_LOBBY_SHUTDOWN_SECRET", lobbySecret);
  vi.stubEnv("STORYTIME_CHAPTER_ROOM_SECRET", chapterSecret);
  fetchShutdown = vi.fn<typeof fetch>().mockImplementation(async () => {
    throw new Error("unexpected synthetic provider request");
  });
  vi.stubGlobal("fetch", fetchShutdown);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function mutate<Args, Output>(handler: Handler<Args, Output>, args: Args) {
  return fixture.invoke(handler, fixture.internal, args);
}

const betaExpiry = ISSUED_AT + 1_000;
const grantScope = { familyId: FAMILY_ID, ownerUserId: OWNER_ID, environment: "test" } as const;

async function issueBetaGrant(scope: GrantScope = grantScope) {
  const grant = await mutate(betaGrants.issue, {
    ...scope,
    operationId: "issue-shutdown-beta-grant",
    expiresAt: betaExpiry,
    credits: 1,
    storageLimitBytes: 1_024,
  });
  if (!grant) throw new Error("synthetic beta grant missing");
  return grant;
}

async function revokeBetaGrant(grant: GrantResult) {
  await expect(
    mutate(betaGrants.revoke, {
      ...grantScope,
      grantId: grant.grantId,
      expectedVersion: grant.version,
      operationId: "revoke-shutdown-beta-grant",
    }),
  ).resolves.toMatchObject({ status: "revoked" });
}

async function reserveBetaCredit(callId: string, grantId: string) {
  await expect(mutate(credits.reserveRecordedChapter, { callId })).resolves.toBe(true);
  expect(fixture.db.tables.chapterCreditLedger).toEqual([
    expect.objectContaining({ kind: "RESERVE", callId, grantId }),
  ]);
  expect(fixture.db.tables.betaGrants).toEqual([
    expect.objectContaining({ _id: grantId, remainingAdventureCredits: 1, reserved: 1 }),
  ]);
}

function expectRoomKept() {
  expect(fixture.db.tables.callSessions[0]).toMatchObject({
    status: "HANDOFF_CONFIRMED",
    open: true,
  });
  expect(intents()).toEqual([]);
  expect(shutdownJobs()).toEqual([]);
}

function expectRecoveryShutdown() {
  expect(fixture.db.tables.callSessions[0]).toMatchObject({ status: "CANCELLED", open: false });
  expect(intents()).toHaveLength(1);
  expect(intent()).toMatchObject({
    authorityLoss: { reason: "recovery" },
    status: "PENDING",
    attempt: 0,
  });
  expect(shutdownJobs()).toHaveLength(1);
}

const actionCtx: ActionCtx = {
  runMutation(ref, args) {
    switch (getFunctionName(ref)) {
      case "chapterShutdown:claim":
        return mutate(shutdown.claim, args as Job);
      case "chapterShutdown:heartbeat":
        if ("attempt" in args) return mutate(shutdown.heartbeat, args as Lease);
        break;
      case "chapterShutdown:settle":
        if ("roomAbsent" in args) {
          return mutate(
            shutdown.settle,
            args as Lease &
              (
                | { roomAbsent: true }
                | { roomAbsent: false; reason: "invalid" | "conflict" | "unavailable" }
              ),
          );
        }
        break;
    }
    throw new Error("unexpected chapter shutdown internal mutation");
  },
};

const processJob = (job: Job) => shutdown.process._handler(actionCtx, job);
const intents = () => fixture.db.tables.chapterShutdownIntents ?? [];
const intent = () => intents()[0];
const shutdownJobs = () =>
  fixture.db.tables.scheduledCallJobs.filter(
    (job) => job.functionName === "chapterShutdown:process",
  );
const deviceLossJobs = () =>
  fixture.db.tables.scheduledCallJobs.filter(
    (job) => job.functionName === "chapterShutdown:enqueueDeviceLoss",
  );

async function completedProvision() {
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
  expect(closureRow).toMatchObject({ status: "COMPLETED", attempt: 1 });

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
    completedAt: Date.now(),
    attempt: 1,
    leaseExpiresAt: undefined,
    heartbeatAt: undefined,
    notBefore: Date.now(),
    updatedAt: Date.now(),
  });
  const binding = {
    environment: view.environment,
    callId: view.callId,
    chapterId: view.chapterId,
    authorityRevision: view.authorityRevision,
    chapterRoomName: view.chapterRoomName,
    remoteParticipantId: view.remoteParticipantId,
    childParticipantId: view.childParticipantId,
    supervisorParticipantId: view.supervisorParticipantId,
    roomSid,
  };
  return {
    claimed,
    room,
    nearby,
    committed,
    closureJob,
    provisionId: provision._id,
    view,
    binding,
    remoteIdentity: view.remoteParticipantId,
    childIdentity: view.childParticipantId,
  };
}

function readView(context: TestContext, callId: string) {
  return fixture.invoke(viewModule.read, context, { callId });
}

function confirmed() {
  const current = intent();
  return Response.json({
    operation: "shutdown",
    chapterRoomName: current.chapterRoomName,
    roomSid: current.roomSid,
    roomAbsent: true,
  });
}

async function cancelCompleted(completed: Awaited<ReturnType<typeof completedProvision>>) {
  return fixture.invoke(
    calls.cancel,
    fixture.db.caller,
    callCommand({ ...completed.room, ...completed.committed }, 300),
  );
}

/**
 * Builds the exact fully active recording state the recording owner persists: ACTIVE call,
 * SETUP_IN_PROGRESS chapter, one confirmed recording bound to the verified room and four open
 * single-track streams. It deliberately bypasses the start command so this suite can isolate the
 * device-loss transition.
 */
async function activeRecording(completed: Awaited<ReturnType<typeof completedProvision>>) {
  const now = Date.now();
  const call = fixture.db.tables.callSessions[0];
  const chapter = fixture.db.tables.chapters[0];
  const remoteSid = "PA_synthetic_shutdown_remote";
  const childSid = "PA_synthetic_shutdown_child";
  await fixture.db.db.patch(call._id, {
    status: "ACTIVE",
    version: Number(call.version) + 1,
    authorityRevision: Number(call.authorityRevision),
    updatedAt: now,
  });
  await fixture.db.db.patch(chapter._id, {
    status: "SETUP_IN_PROGRESS",
    version: Number(chapter.version) + 1,
    updatedAt: now,
  });
  const recordingId = await fixture.db.db.insert("chapterRecordings", {
    schemaVersion: 1,
    callId: completed.room.callId,
    chapterId: completed.view.chapterId,
    boundaryVersion: 1,
    phase: "recording",
    remoteParticipantSid: remoteSid,
    childParticipantSid: childSid,
    binding: completed.binding,
    startedAt: now,
    startCallVersion: Number(call.version) + 1,
    startAuthorityRevision: Number(call.authorityRevision),
    version: 1,
    activation: {
      requestId: "00000000-0000-4000-8000-00000000c101",
      status: "confirmed",
      attempt: 1,
      dueAt: now,
      confirmedAt: now,
      remoteParticipantSid: remoteSid,
      childParticipantSid: childSid,
    },
  });
  let index = 0;
  for (const role of ["remote", "child"] as const) {
    for (const source of ["camera", "microphone"] as const) {
      index += 1;
      await fixture.db.db.insert("chapterSegments", {
        schemaVersion: 1,
        recordingId,
        chapter: completed.binding,
        role,
        source,
        participantSid: role === "remote" ? remoteSid : childSid,
        trackSid: `TR_synthetic_shutdown_${index}`,
        segmentIndex: 0,
        publishedAt: now,
        stopRequested: false,
        open: true,
        startDispatched: true,
        observation: {
          egressId: `EG_synthetic_shutdown_${index}`,
          phase: "active",
          objectKeyPrefix: `chapter-egress/v1/test/${role}-${source}/synthetic`,
          outputPath: "synthetic",
          objectKey: null,
          file: null,
        },
        confirmedAt: now,
        attempt: 1,
        failures: 0,
        lateRecoveryUsed: false,
      });
    }
  }
  return { recordingId, remoteSid, childSid };
}

describe("durable exact chapter room shutdown", () => {
  it("is internal-only, cron-recovered and bound to one persisted provision", () => {
    expect(Object.keys(shutdown).sort()).toEqual([
      "claim",
      "enqueueDeviceLoss",
      "heartbeat",
      "process",
      "recoverDue",
      "retry",
      "settle",
    ]);
    for (const handler of Object.values(shutdown)) expect(handler.isInternal).toBe(true);
  });

  it("closes a completed room on cancellation, blocks both roles and confirms absence once", async () => {
    const completed = await completedProvision();
    for (const [actor, role] of [
      [fixture.db.caller, "remote"],
      [fixture.db.recipient, "child"],
    ] as const) {
      await expect(readView(actor, completed.room.callId)).resolves.toMatchObject({
        role,
        stage: "ready",
      });
    }
    const beforeCall = structuredClone(fixture.db.tables.callSessions[0]);
    const cancelled = await cancelCompleted(completed);

    expect(cancelled).toMatchObject({
      status: "CANCELLED",
      version: completed.committed.version + 1,
      authorityRevision: completed.committed.authorityRevision + 1,
    });
    expect(fixture.db.tables.callSessions[0]).toMatchObject({
      status: "CANCELLED",
      open: false,
      version: completed.committed.version + 1,
      authorityRevision: completed.committed.authorityRevision + 1,
    });
    expect(fixture.db.tables.chapters[0]).toMatchObject({ status: "CANCELLED", version: 2 });
    expect(intent()).toMatchObject({
      environment: "test",
      provisionIntentId: completed.provisionId,
      callId: completed.room.callId,
      chapterId: completed.view.chapterId,
      chapterRoomName: completed.binding.chapterRoomName,
      roomSid,
      handoffRevision: completed.binding.authorityRevision,
      provisionedCallVersion: completed.committed.version,
      provisionedAuthorityRevision: completed.committed.authorityRevision,
      authorityLoss: {
        reason: "cancel",
        callVersion: completed.committed.version + 1,
        authorityRevision: completed.committed.authorityRevision + 1,
        actorAdultId: OWNER_ID,
      },
      recordingMayExist: false,
      status: "PENDING",
      attempt: 0,
    });
    expect(intent()).not.toHaveProperty("roomAbsentConfirmedAt");
    expect(shutdownJobs()).toEqual([
      expect.objectContaining({ timestamp: ISSUED_AT, args: { intentId: intent()._id } }),
    ]);
    expect(
      fixture.db.tables.auditLogs.filter((row) => row.action === "chapter.room.shutdown_queued"),
    ).toHaveLength(1);
    for (const actor of [fixture.db.caller, fixture.db.recipient]) {
      await expect(readView(actor, completed.room.callId)).resolves.toBeNull();
    }
    expect(beforeCall).toMatchObject({ status: "HANDOFF_CONFIRMED", open: true });
    // A replayed terminal command returns its receipt without a second intent.
    await fixture.invoke(
      calls.cancel,
      fixture.db.caller,
      callCommand({ ...completed.room, ...completed.committed }, 300),
    );
    expect(intents()).toHaveLength(1);

    fetchShutdown.mockImplementationOnce(async () => confirmed());
    await processJob({ intentId: intent()._id });
    const [url, requestInit] = fetchShutdown.mock.calls[0];
    expect(String(url)).toBe(`${origin}/api/internal/chapter-shutdown`);
    expect(requestInit).toMatchObject({
      method: "POST",
      redirect: "error",
      headers: {
        authorization: `Bearer ${chapterSecret}`,
        "content-type": "application/json",
      },
    });
    expect(JSON.parse(String(requestInit?.body))).toEqual({
      operation: "shutdown",
      binding: completed.binding,
    });
    expect(intent()).toMatchObject({
      status: "COMPLETED",
      attempt: 1,
      roomAbsentConfirmedAt: ISSUED_AT,
      completedAt: ISSUED_AT,
    });
    expect(intent()).not.toHaveProperty("leaseExpiresAt");
    expect(intent()).not.toHaveProperty("terminalReason");
    expect(
      fixture.db.tables.auditLogs.filter((row) => row.action === "chapter.room.shutdown_confirmed"),
    ).toEqual([
      expect.objectContaining({
        targetType: "chapter_room_shutdown",
        targetId: intent()._id,
        metadata: {
          roomSid,
          recordingMayExist: false,
          roomAbsentConfirmedAt: ISSUED_AT,
        },
      }),
    ]);
    // The room confirmation is not a call, chapter, grant or recording transition.
    expect(fixture.db.tables.callSessions[0]).toMatchObject({
      status: "CANCELLED",
      open: false,
      version: cancelled.version,
    });
    expect(fixture.db.tables.chapters[0]).toMatchObject({ status: "CANCELLED", version: 2 });

    // Replaying a completed intent is inert: no second provider request or state write.
    const committed = structuredClone(intent());
    await processJob({ intentId: intent()._id });
    expect(fetchShutdown).toHaveBeenCalledTimes(1);
    expect(intent()).toEqual(committed);
  });

  it("closes a completed room once on internal failure", async () => {
    const completed = await completedProvision();
    await fixture.invoke(
      calls.fail,
      fixture.internal,
      callCommand({ ...completed.room, ...completed.committed }, 301),
    );
    expect(fixture.db.tables.callSessions[0]).toMatchObject({
      status: "FAILED",
      open: false,
    });
    expect(intent()).toMatchObject({
      authorityLoss: { reason: "fail" },
      status: "PENDING",
    });
    fetchShutdown.mockImplementationOnce(async () => confirmed());
    await processJob({ intentId: intent()._id });
    expect(intent()).toMatchObject({ status: "COMPLETED", roomAbsentConfirmedAt: ISSUED_AT });
    expect(fixture.db.tables.callSessions[0]).toMatchObject({ status: "FAILED", open: false });
  });

  it("keeps consent loss, lobby cleanup and chapter-room teardown as separate evidence", async () => {
    const completed = await completedProvision();
    const recent = fixture.db.asAdult(OWNER_ID, {
      storytime_reauthenticated_at: Date.now(),
    });
    await fixture.invoke(consent.withdraw, recent, withdrawal);
    await fixture.invoke(consent.withdraw, recent, withdrawal);
    expect(intents()).toHaveLength(1);

    expect(fixture.db.tables.callSessions[0]).toMatchObject({
      status: "ENDING",
      open: true,
      version: completed.committed.version + 1,
      authorityRevision: completed.committed.authorityRevision + 1,
    });
    expect(fixture.db.tables.chapters[0]).toMatchObject({ status: "CANCELLED" });
    expect(fixture.db.tables.callShutdownIntents).toEqual([
      expect.objectContaining({ status: "PENDING", stopRecording: false }),
    ]);
    expect(intent()).toMatchObject({
      authorityLoss: {
        reason: "consent",
        callVersion: completed.committed.version + 1,
        authorityRevision: completed.committed.authorityRevision + 1,
        consentAuthorityLossId: fixture.db.tables.consentAuthorityLosses[0]._id,
      },
      status: "PENDING",
      recordingMayExist: false,
    });
    fetchShutdown.mockImplementationOnce(async () => confirmed());
    const callBefore = structuredClone(fixture.db.tables.callSessions[0]);
    const chapterBefore = structuredClone(fixture.db.tables.chapters[0]);
    await processJob({ intentId: intent()._id });
    expect(intent()).toMatchObject({ status: "COMPLETED", roomAbsentConfirmedAt: ISSUED_AT });
    expect(fixture.db.tables.callSessions[0]).toEqual(callBefore);
    expect(fixture.db.tables.chapters[0]).toEqual(chapterBefore);
    expect(fixture.db.tables.callShutdownIntents[0]).toMatchObject({ status: "PENDING" });
  });

  it("blocks both present roles on bound-device revocation without touching unrelated calls", async () => {
    const completed = await completedProvision();
    const now = Date.now();
    await mutate(presence.ingest, {
      roomName: completed.view.chapterRoomName,
      roomSid,
      identity: completed.remoteIdentity,
      connectionId: "remote-device-loss",
      eventId: "remote-device-loss-join",
      kind: "joined",
      occurredAt: now,
    });
    await mutate(presence.ingest, {
      roomName: completed.view.chapterRoomName,
      roomSid,
      identity: completed.childIdentity,
      connectionId: "child-device-loss",
      eventId: "child-device-loss-join",
      kind: "joined",
      occurredAt: now,
    });
    await expect(readView(fixture.db.caller, completed.room.callId)).resolves.toMatchObject({
      stage: "ready",
      remotePresent: true,
      childPresent: true,
    });
    await expect(readView(fixture.db.recipient, completed.room.callId)).resolves.toMatchObject({
      stage: "ready",
      remotePresent: true,
      childPresent: true,
    });

    const unrelated = {
      ...structuredClone(fixture.db.tables.callSessions[0]),
      _id: "unrelated-device-call",
      callerDeviceId: "unrelated-caller-device",
      recipientDeviceId: "unrelated-recipient-device",
      chapterId: "unrelated-chapter",
    };
    fixture.db.tables.callSessions.push(unrelated);
    const callerDevice = fixture.db.tables.trustedDevices.find(
      (row) => row._id === fixture.callerDeviceId,
    )!;
    const callerVersion = Number(callerDevice.version);
    const presenceBefore = structuredClone(fixture.db.tables.chapterPresence);

    const revoked = await fixture.invoke(devices.revoke, fixture.db.caller, {
      environment: "test",
      deviceId: fixture.callerDeviceId,
      expectedVersion: callerVersion,
    });
    expect(revoked).toMatchObject({ status: "revoked" });
    expect(deviceLossJobs()).toEqual([
      expect.objectContaining({
        args: { deviceId: fixture.callerDeviceId },
      }),
    ]);
    expect(intents()).toEqual([]);
    // The revocation transaction itself already blocks both roles: every chapter read re-resolves
    // the trusted device. The scheduled mutation below owns the durable room teardown.
    for (const actor of [fixture.db.caller, fixture.db.recipient]) {
      await expect(readView(actor, completed.room.callId)).resolves.toBeNull();
    }
    await fixture.invoke(devices.revoke, fixture.db.caller, {
      environment: "test",
      deviceId: fixture.callerDeviceId,
      expectedVersion: callerVersion,
    });
    expect(deviceLossJobs()).toHaveLength(1);

    await mutate(shutdown.enqueueDeviceLoss, { deviceId: fixture.callerDeviceId });
    expect(fixture.db.tables.callSessions[0]).toMatchObject({
      status: "CANCELLED",
      open: false,
      version: completed.committed.version + 1,
      authorityRevision: completed.committed.authorityRevision + 1,
    });
    // Room teardown is not a chapter close: the never-started chapter stays DRAFT.
    expect(fixture.db.tables.chapters[0]).toMatchObject({ status: "DRAFT", version: 1 });
    expect(intent()).toMatchObject({
      authorityLoss: {
        reason: "device",
        revokedDeviceId: fixture.callerDeviceId,
      },
      status: "PENDING",
    });
    // Existing lobby cleanup remains owned by the existing call-shutdown intent.
    expect(fixture.db.tables.callShutdownIntents).toEqual([
      expect.objectContaining({
        status: "PENDING",
        stopRecording: false,
        terminalExit: expect.objectContaining({ status: "CANCELLED", command: "leave" }),
      }),
    ]);
    expect(fixture.db.tables.chapterPresence).toEqual(presenceBefore);
    for (const actor of [fixture.db.caller, fixture.db.recipient]) {
      await expect(readView(actor, completed.room.callId)).resolves.toBeNull();
    }
    expect(
      fixture.db.tables.callSessions.find((row) => row._id === "unrelated-device-call"),
    ).toEqual(unrelated);

    fetchShutdown.mockImplementationOnce(async () => confirmed());
    await processJob({ intentId: intent()._id });
    expect(intent()).toMatchObject({ status: "COMPLETED", roomAbsentConfirmedAt: ISSUED_AT });
  });

  it("keeps an unreserved room with unambiguous legacy eligibility", async () => {
    await completedProvision();

    await mutate(shutdown.recoverDue, {});

    expectRoomKept();
  });

  it.each(["expires", "is revoked"])(
    "keeps an unreserved room on beta alone until its grant %s",
    async (loss) => {
      await completedProvision();
      const legacyRows = fixture.db.tables.entitlements;
      fixture.db.tables.entitlements = [];
      const grant = await issueBetaGrant();
      vi.setSystemTime(betaExpiry - 1);
      await mutate(shutdown.recoverDue, {});
      expectRoomKept();

      // The owner's historical plan cannot substitute for the household's ended beta grant.
      fixture.db.tables.entitlements = legacyRows;
      if (loss === "expires") vi.setSystemTime(betaExpiry);
      else await revokeBetaGrant(grant);
      await mutate(shutdown.recoverDue, {});
      expectRecoveryShutdown();
    },
  );

  it("cannot borrow a beta grant or fall back to a legacy plan across the owner's families", async () => {
    await completedProvision();
    const otherFamilyId = "other-shutdown-family";
    fixture.db.tables.families.push({ ...family(), _id: otherFamilyId });
    await issueBetaGrant({ ...grantScope, familyId: otherFamilyId });

    await mutate(shutdown.recoverDue, {});

    expectRecoveryShutdown();
  });

  it.each(["expires", "is revoked"])(
    "keeps the exact call's last credit held when its beta grant %s",
    async (loss) => {
      const completed = await completedProvision();
      fixture.db.tables.entitlements = [];
      const grant = await issueBetaGrant();
      await reserveBetaCredit(completed.room.callId, grant.grantId);
      await mutate(shutdown.recoverDue, {});
      expectRoomKept();
      if (loss === "expires") vi.setSystemTime(betaExpiry);
      else await revokeBetaGrant(grant);
      const ledger = structuredClone(fixture.db.tables.chapterCreditLedger);
      const grants = structuredClone(fixture.db.tables.betaGrants);

      await mutate(shutdown.recoverDue, {});

      expectRoomKept();
      expect(fixture.db.tables.chapterCreditLedger).toEqual(ledger);
      expect(fixture.db.tables.betaGrants).toEqual(grants);
    },
  );

  it.each([
    ["call", { callId: "different-shutdown-call" }],
    ["chapter", { chapterId: "different-shutdown-chapter" }],
    ["family", { familyId: "different-shutdown-family" }],
    ["profile", { profileId: "different-shutdown-profile" }],
    ["owner", { ownerUserId: "different-shutdown-owner" }],
    ["environment", { environment: "development" }],
  ])("does not accept a hold bound to a different %s", async (_scope, mismatch) => {
    const completed = await completedProvision();
    const grant = await issueBetaGrant();
    await reserveBetaCredit(completed.room.callId, grant.grantId);
    await fixture.db.db.patch(fixture.db.tables.chapterCreditLedger[0]._id, mismatch);

    await mutate(shutdown.recoverDue, {});

    expectRecoveryShutdown();
  });

  it.each(["consent", "profile deletion", "chapter deletion", "environment"])(
    "recovers teardown after %s authority loss even with an exact beta hold",
    async (loss) => {
      const completed = await completedProvision();
      const grant = await issueBetaGrant();
      await reserveBetaCredit(completed.room.callId, grant.grantId);
      if (loss === "consent") {
        await fixture.db.db.patch(GRANT_ID, { expiresAt: ISSUED_AT });
      } else if (loss === "profile deletion") {
        fixture.db.tables.dataRemovalRequests.push(pendingDeletion());
      } else if (loss === "chapter deletion") {
        fixture.db.tables.chapterDeletionRequests = [
          { _id: "pending-chapter-deletion", chapterId: completed.view.chapterId },
        ];
      } else {
        vi.stubEnv("APP_ENV", "development");
      }

      await mutate(shutdown.recoverDue, {});

      expectRecoveryShutdown();
    },
  );

  it("repairs a missed device-loss enqueue from cron by blocking the still-open call", async () => {
    const completed = await completedProvision();
    await fixture.db.db.patch(fixture.callerDeviceId, { status: "revoked" });
    expect(intents()).toEqual([]);

    await mutate(shutdown.recoverDue, {});
    expect(fixture.db.tables.callSessions[0]).toMatchObject({
      status: "CANCELLED",
      open: false,
      version: completed.committed.version + 1,
      authorityRevision: completed.committed.authorityRevision + 1,
    });
    expect(intent()).toMatchObject({
      authorityLoss: { reason: "recovery" },
      status: "PENDING",
      attempt: 0,
    });
    expect(shutdownJobs()).toHaveLength(1);
    await expect(readView(fixture.db.recipient, completed.room.callId)).resolves.toBeNull();
  });

  it("retains the original authority loss through transient failure, wrong SID and guarded recovery", async () => {
    const completed = await completedProvision();
    await cancelCompleted(completed);
    const loss = structuredClone(intent().authorityLoss);

    fetchShutdown.mockImplementationOnce(async () =>
      Response.json({ ok: false, error: "unavailable" }, { status: 503 }),
    );
    await processJob({ intentId: intent()._id });
    expect(intent()).toMatchObject({
      status: "PENDING",
      attempt: 1,
      lastFailure: "unavailable",
      authorityLoss: loss,
    });
    expect(intent()).not.toHaveProperty("roomAbsentConfirmedAt");
    expect(intent().notBefore).toBe(ISSUED_AT + 1_000);

    vi.setSystemTime(ISSUED_AT + 1_000);
    fetchShutdown.mockImplementationOnce(async () =>
      Response.json({
        operation: "shutdown",
        chapterRoomName: intent().chapterRoomName,
        roomSid: "RM_wrong_sid",
        roomAbsent: true,
      }),
    );
    await processJob({ intentId: intent()._id });
    expect(intent()).toMatchObject({
      status: "DEAD_LETTER",
      attempt: 2,
      terminalReason: "provider_conflict",
      authorityLoss: loss,
    });
    expect(intent()).not.toHaveProperty("roomAbsentConfirmedAt");

    expect(await mutate(shutdown.retry, { intentId: intent()._id, expectedAttempt: 3 })).toBe(
      false,
    );
    expect(await mutate(shutdown.retry, { intentId: intent()._id, expectedAttempt: 2 })).toBe(true);
    expect(intent()).toMatchObject({
      status: "PENDING",
      attempt: 0,
      recoveryCount: 1,
      authorityLoss: loss,
    });
    expect(intent()).not.toHaveProperty("terminalReason");
    expect(intent()).not.toHaveProperty("roomAbsentConfirmedAt");

    fetchShutdown.mockImplementationOnce(async () => confirmed());
    await processJob({ intentId: intent()._id });
    expect(intent()).toMatchObject({
      status: "COMPLETED",
      attempt: 1,
      roomAbsentConfirmedAt: ISSUED_AT + 1_000,
      authorityLoss: loss,
    });
  });

  it("fences stale leases and ignores a late result after another attempt starts", async () => {
    const completed = await completedProvision();
    await cancelCompleted(completed);
    const job = { intentId: intent()._id };
    const first = await mutate(shutdown.claim, job);
    if (!first) throw new Error("missing first lease");
    expect(first).toEqual({ ...job, attempt: 1 });
    const firstExpiry = Number(intent().leaseExpiresAt);
    await mutate(shutdown.heartbeat, first);
    expect(intent().leaseExpiresAt).toBe(firstExpiry);
    expect(await mutate(shutdown.heartbeat, first)).toMatchObject({
      binding: {
        chapterRoomName: completed.binding.chapterRoomName,
        roomSid,
        handoffRevision: completed.binding.authorityRevision,
      },
    });

    vi.setSystemTime(firstExpiry);
    await mutate(shutdown.recoverDue, {});
    expect(intent()).toMatchObject({
      status: "PENDING",
      attempt: 1,
      notBefore: firstExpiry + 1_000,
    });
    vi.setSystemTime(firstExpiry + 1_000);
    const second = await mutate(shutdown.claim, job);
    if (!second) throw new Error("missing second lease");
    expect(second).toEqual({ ...job, attempt: 2 });

    const before = fixture.db.snapshot();
    await mutate(shutdown.heartbeat, first);
    await mutate(shutdown.settle, { ...first, roomAbsent: true });
    expect(fixture.db.snapshot()).toEqual(before);
    expect(intent()).toMatchObject({ status: "RUNNING", attempt: 2 });

    await mutate(shutdown.settle, { ...second, roomAbsent: true });
    expect(intent()).toMatchObject({
      status: "COMPLETED",
      attempt: 2,
      roomAbsentConfirmedAt: firstExpiry + 1_000,
    });
  });

  it.each([
    ["invalid JSON", () => new Response("{")],
    [
      "extra fields",
      () =>
        Response.json({
          operation: "shutdown",
          chapterRoomName: intent().chapterRoomName,
          roomSid: intent().roomSid,
          roomAbsent: true,
          extra: true,
        }),
    ],
    [
      "unconfirmed absence",
      () =>
        Response.json({
          operation: "shutdown",
          chapterRoomName: intent().chapterRoomName,
          roomSid: intent().roomSid,
          roomAbsent: false,
        }),
    ],
    [
      "non-200 success",
      () =>
        Response.json(
          {
            operation: "shutdown",
            chapterRoomName: intent().chapterRoomName,
            roomSid: intent().roomSid,
            roomAbsent: true,
          },
          { status: 202 },
        ),
    ],
    ["redirect", () => Response.redirect("https://other.synthetic.example")],
    [
      "oversized",
      () =>
        new Response(
          " ".repeat(3_000) +
            JSON.stringify({
              operation: "shutdown",
              chapterRoomName: intent().chapterRoomName,
              roomSid: intent().roomSid,
              roomAbsent: true,
            }),
        ),
    ],
  ])("retries a %s response without claiming absence", async (_case, response) => {
    const completed = await completedProvision();
    await cancelCompleted(completed);
    fetchShutdown.mockImplementationOnce(async () => response());
    await processJob({ intentId: intent()._id });
    expect(intent()).toMatchObject({ status: "PENDING", attempt: 1 });
    expect(intent()).not.toHaveProperty("roomAbsentConfirmedAt");
  });

  it("bounds a stalled request as uncertain and never records absence", async () => {
    const completed = await completedProvision();
    await cancelCompleted(completed);
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(ISSUED_AT);
    const entered = new Promise<void>((resolve) => {
      fetchShutdown.mockImplementationOnce(() => {
        resolve();
        return new Promise<Response>(() => {});
      });
    });
    const action = processJob({ intentId: intent()._id });
    await entered;
    await vi.advanceTimersByTimeAsync(4_999);
    expect(intent().status).toBe("RUNNING");
    await vi.advanceTimersByTimeAsync(1);
    await action;
    expect(fetchShutdown.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(intent()).toMatchObject({
      status: "PENDING",
      attempt: 1,
      notBefore: ISSUED_AT + 6_000,
      lastFailure: "unavailable",
    });
    expect(intent()).not.toHaveProperty("roomAbsentConfirmedAt");
  });

  it("never uses an unconfigured or shared credential boundary", async () => {
    const completed = await completedProvision();
    await cancelCompleted(completed);
    vi.stubEnv("STORYTIME_CHAPTER_ROOM_SECRET", lobbySecret);
    await processJob({ intentId: intent()._id });
    expect(fetchShutdown).not.toHaveBeenCalled();
    expect(intent()).toMatchObject({ status: "PENDING", attempt: 1 });

    vi.stubEnv("STORYTIME_CHAPTER_ROOM_SECRET", chapterSecret);
    vi.stubEnv("STORYTIME_WEB_ORIGIN", "https://storytime.synthetic.example@untrusted.invalid");
    vi.setSystemTime(Number(intent().notBefore));
    await processJob({ intentId: intent()._id });
    expect(fetchShutdown).not.toHaveBeenCalled();
    expect(intent()).toMatchObject({ status: "PENDING", attempt: 2 });
  });

  it("stops a fully active recording immediately on bound-device revocation without a webhook or grace wait", async () => {
    const completed = await completedProvision();
    const { recordingId, remoteSid, childSid } = await activeRecording(completed);
    const before = structuredClone(fixture.db.tables.callSessions[0]);
    const chapterBefore = structuredClone(fixture.db.tables.chapters[0]);
    const device = fixture.db.tables.trustedDevices.find(
      (row) => row._id === fixture.callerDeviceId,
    )!;

    await fixture.invoke(devices.revoke, fixture.db.caller, {
      environment: "test",
      deviceId: fixture.callerDeviceId,
      expectedVersion: Number(device.version),
    });
    expect(deviceLossJobs()).toEqual([
      expect.objectContaining({ args: { deviceId: fixture.callerDeviceId } }),
    ]);
    // The revocation itself has not waited for presence, egress or a webhook: the active recording
    // is still untouched until the durable compensation executes.
    expect(fixture.db.tables.callSessions[0]).toMatchObject({
      status: "ACTIVE",
      version: before.version,
    });
    expect(fixture.db.tables.chapterRecordings[0]).toMatchObject({ phase: "recording" });

    await mutate(shutdown.enqueueDeviceLoss, { deviceId: fixture.callerDeviceId });

    expect(fixture.db.tables.callSessions[0]).toMatchObject({
      status: "ENDING",
      open: true,
      version: Number(before.version) + 1,
      authorityRevision: Number(before.authorityRevision) + 1,
    });
    expect(fixture.db.tables.callSessions[0]).not.toHaveProperty("reconnect");
    expect(fixture.db.tables.chapters[0]).toMatchObject({
      status: "FINALIZING",
      version: Number(chapterBefore.version) + 1,
    });
    expect(
      fixture.db.tables.chapterRecordings.find((row) => row._id === recordingId),
    ).toMatchObject({
      phase: "stopping",
      remoteParticipantSid: remoteSid,
      childParticipantSid: childSid,
      revocation: { status: "pending" },
    });
    expect(
      (fixture.db.tables.chapterSegments ?? []).filter((row) => row.recordingId === recordingId),
    ).toEqual([
      expect.objectContaining({ stopRequested: true }),
      expect.objectContaining({ stopRequested: true }),
      expect.objectContaining({ stopRequested: true }),
      expect.objectContaining({ stopRequested: true }),
    ]);
    expect(intent()).toMatchObject({
      authorityLoss: {
        reason: "device",
        revokedDeviceId: fixture.callerDeviceId,
        actorAdultId: OWNER_ID,
        callVersion: Number(before.version) + 1,
        authorityRevision: Number(before.authorityRevision) + 1,
      },
      recordingMayExist: true,
      status: "PENDING",
    });
    expect(shutdownJobs()).toHaveLength(1);
    expect(fetchShutdown).not.toHaveBeenCalled();

    // A duplicate scheduled delivery is inert: one stop transition and one teardown intent.
    await mutate(shutdown.enqueueDeviceLoss, { deviceId: fixture.callerDeviceId });
    expect(intents()).toHaveLength(1);
    expect(fixture.db.tables.callSessions[0]).toMatchObject({
      status: "ENDING",
      version: Number(before.version) + 1,
    });
  });
});
