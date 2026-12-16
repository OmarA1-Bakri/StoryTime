import { afterEach, expect, it, vi } from "vitest";
import type {
  ChapterRoomAdmissionRequest,
  ChapterRoomSettlementRequest,
} from "../../../packages/validators/src/chapterRoomAdmission";
import { GRANT_ID, PHONE_SESSION, TABLET_SESSION } from "./fixtures/callDb";
import { GUARDIAN_ID, type TestContext } from "./fixtures/invitationDb";
import {
  lobby,
  lobbyCommand,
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

type Handler<Args, Result = unknown> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Result>;
};
type Read = { callId: string; participantSid: string };
type Versions = Omit<ReturnType<typeof lobbyCommand>, "callId">;
type Command = Read & Versions & { requestId: string };
type Lease = { intentId: string; attempt: number };
type TurnView = {
  role: "remote" | "child";
  holder: "remote" | "child";
  phase: string;
  chapterVersion: number;
  batonVersion: number;
};
type SetupView = {
  role: "remote" | "child";
  actor: "remote" | "child";
  phase: "choosing" | "confirming" | "locked";
  chapterVersion: number;
  category: string | null;
  options: { id: string }[];
};

const recordingOps = await vi.importActual<{
  accept: Handler<ReturnType<typeof lobbyCommand> & { requestId: string; noticeVersion: string }>;
  confirmHandoff: Handler<ReturnType<typeof verificationArgs>>;
}>("../../../convex/recordingOps");
const devices = await vi.importActual<{
  markSeen: Handler<{ environment: "test"; expectedVersion: number }>;
}>("../../../convex/devices");
const closure = await vi.importActual<{
  claim: Handler<{ intentId: string }, Lease>;
  settle: Handler<Lease & { roomAbsent: boolean }>;
}>("../../../convex/handoffClosure");
const provision = await vi.importActual<{
  claim: Handler<{ intentId: string }, Lease | null>;
  dispatchPrepare: Handler<Lease, ChapterRoomAdmissionRequest | null>;
  admitPrepare: Handler<ChapterRoomAdmissionRequest, { admitted: boolean }>;
  settlePrepare: Handler<ChapterRoomSettlementRequest, boolean>;
  complete: Handler<Lease, { kind: string }>;
}>("../../../convex/chapterProvision");
const presence = await vi.importActual<{ ingest: Handler<Record<string, unknown>, boolean> }>(
  "../../../convex/chapterPresence",
);
const view = await vi.importActual<{ read: Handler<{ callId: string }> }>(
  "../../../convex/chapterView",
);
const boundary = await vi.importActual<{
  read: Handler<Read>;
  command: Handler<Command & { expectedBoundaryVersion: number; command: "begin" | "acknowledge" }>;
}>("../../../convex/chapterBoundary");
const recording = await vi.importActual<{
  read: Handler<Read>;
  command: Handler<
    Command & { expectedBoundaryVersion: number; command: "start" | "stop" | "help" }
  >;
  claimActivationLease: Handler<{ recordingId: string }, { attempt: number; requestId: string }>;
  settleActivationResult: Handler<{
    recordingId: string;
    attempt: number;
    requestId: string;
    outcome: { kind: "confirmed" };
  }>;
  refresh: Handler<{ recordingId: string }>;
}>("../../../convex/chapterRecording");
const setup = await vi.importActual<{
  read: Handler<Read, SetupView | null>;
  command: Handler<
    Command & { expectedChapterVersion: number; command: "choose" | "lock"; optionId?: string }
  >;
}>("../../../convex/chapterSetup");
const turns = await vi.importActual<{
  read: Handler<Read, TurnView | null>;
  command: Handler<
    Command & {
      expectedChapterVersion: number;
      expectedBatonVersion: number;
      command: "pass" | "start" | "submit";
    },
    TurnView | null
  >;
}>("../../../convex/chapterTurns");

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function readyChapter() {
  const { db, invoke, join, claim, internal, tabletId } = await setupRecordingTest();
  await db.db.patch(GRANT_ID, { expiresAt: Date.now() + 60 * 60_000 });
  const joined = await join(await claim());
  const { callId } = joined;
  const remote = db.caller;
  const child = db.asAdult(GUARDIAN_ID, {
    issuer: "https://synthetic.example",
    sid: PHONE_SESSION,
    storytime_reauthenticated_at: Date.now(),
  });
  const scheduler: typeof child.scheduler & { runAfter?: typeof child.scheduler.runAt } =
    child.scheduler;
  scheduler.runAfter = (delay, reference, args) =>
    scheduler.runAt(Date.now() + delay, reference, args);
  const adult = db.bind(GUARDIAN_ID, TABLET_SESSION);
  let sequence = 200;
  const verified = await invoke(lobby.verify, child, verificationArgs(joined));
  for (const actor of [remote, child]) {
    await invoke(recordingOps.accept, actor, {
      ...lobbyCommand(verified),
      requestId: request(sequence++),
      noticeVersion: RECORDING_NOTICE_VERSION,
    });
  }
  await invoke(recordingOps.confirmHandoff, child, verificationArgs(verified, request(sequence++)));
  const closed = await invoke(closure.claim, internal, {
    intentId: db.tables.handoffClosureIntents[0]._id,
  });
  await invoke(closure.settle, internal, { ...closed, roomAbsent: true });
  const intentId = db.tables.chapterProvisionIntents[0]._id;
  const lease = await invoke(provision.claim, internal, { intentId });
  if (!lease) throw new Error("Expected a chapter provision lease");
  const { attempt } = lease;
  const admission = await invoke(provision.dispatchPrepare, internal, { intentId, attempt });
  if (!admission) throw new Error("Expected a persisted prepare dispatch");
  const room = admission.binding;
  const roomSid = "RM_synthetic_child_lock";
  const sids = { remote: "PA_synthetic_child_lock_remote", child: "PA_synthetic_child_lock_child" };
  expect(await invoke(provision.admitPrepare, internal, admission)).toEqual({ admitted: true });
  expect(await invoke(provision.settlePrepare, internal, { ...admission, roomSid })).toBe(true);
  expect(await invoke(provision.complete, internal, { attempt, intentId })).toMatchObject({
    kind: "completed",
  });
  for (const role of ["remote", "child"] as const) {
    await expect(
      invoke(presence.ingest, internal, {
        roomName: room.chapterRoomName,
        roomSid,
        identity: role === "remote" ? room.remoteParticipantId : room.childParticipantId,
        connectionId: sids[role],
        eventId: `EV_child_lock_${role}`,
        occurredAt: Date.now(),
        kind: "joined",
      }),
    ).resolves.toBe(true);
  }
  const read = (role: keyof typeof sids) => ({ callId, participantSid: sids[role] });
  const command = (role: keyof typeof sids): Command => {
    const call = db.tables.callSessions[0];
    return {
      ...read(role),
      expectedCallVersion: Number(call.version),
      expectedAuthorityRevision: Number(call.authorityRevision),
      requestId: request(sequence++),
    };
  };
  const announce = (actor: TestContext, role: keyof typeof sids, expectedBoundaryVersion: number) =>
    invoke(boundary.command, actor, {
      ...command(role),
      expectedBoundaryVersion,
      command: expectedBoundaryVersion === 0 ? "begin" : "acknowledge",
    });
  const activate = async () => {
    await expect(
      invoke(recording.command, remote, {
        ...command("remote"),
        expectedBoundaryVersion: 1,
        command: "start",
      }),
    ).resolves.toMatchObject({ phase: "starting" });
    const recordingId = db.tables.chapterRecordings[0]._id;
    const lease = await invoke(recording.claimActivationLease, internal, { recordingId });
    await invoke(recording.settleActivationResult, internal, {
      recordingId,
      ...lease,
      outcome: { kind: "confirmed" },
    });
    db.tables.chapterSegments = (["remote", "child"] as const).flatMap((role) =>
      (["camera", "microphone"] as const).map((source) => ({
        _id: `segment_${role}_${source}`,
        schemaVersion: 1,
        chapter: { ...room, roomSid },
        recordingId,
        role,
        source,
        participantSid: sids[role],
        segmentIndex: 0,
        trackSid: `TR_${role}_${source}`,
        publishedAt: Date.now(),
        confirmedAt: Date.now(),
        open: true,
        stopRequested: false,
        startDispatched: true,
        observation: {
          egressId: `EG_${role}_${source}`,
          phase: "active",
          objectKeyPrefix: "synthetic",
          outputPath: "synthetic",
          file: null,
          objectKey: null,
        },
        attempt: 1,
        failures: 0,
        lateRecoveryUsed: false,
      })),
    );
    await invoke(recording.refresh, internal, { recordingId });
  };
  return {
    db,
    invoke,
    callId,
    read,
    command,
    announce,
    activate,
    remote,
    child,
    adult,
    tabletId,
    verified,
  };
}

it.each(["stop", "help"] as const)(
  "limits the locked session to its bound chapter and keeps %s available",
  async (safetyCommand) => {
    const {
      db,
      invoke,
      callId,
      read,
      command,
      announce,
      activate,
      remote,
      child,
      adult,
      tabletId,
      verified,
    } = await readyChapter();
    expect(db.tables.childModeLocks).toEqual([expect.objectContaining({ callId })]);
    await expect(
      invoke(devices.markSeen, child, { environment: "test", expectedVersion: 1 }),
    ).rejects.toMatchObject({ code: "child_mode_locked" });
    await expect(
      invoke(devices.markSeen, adult, { environment: "test", expectedVersion: 1 }),
    ).resolves.toMatchObject({ deviceId: tabletId });
    await expect(
      invoke(recordingOps.accept, child, {
        ...lobbyCommand(verified),
        requestId: request(401),
        noticeVersion: RECORDING_NOTICE_VERSION,
      }),
    ).rejects.toMatchObject({ data: { code: "recording_closed" } });
    await expect(invoke(view.read, child, { callId })).resolves.toMatchObject({
      role: "child",
      stage: "ready",
    });
    await expect(invoke(view.read, adult, { callId })).resolves.toBeNull();

    // The same otherwise-accessible chapter must fail when the lock is bound to a different call.
    const lock = db.tables.childModeLocks[0];
    await db.db.patch(lock._id, { callId: "different-synthetic-call" });
    await expect(invoke(view.read, child, { callId })).resolves.toBeNull();
    await db.db.patch(lock._id, { callId });

    await expect(invoke(boundary.read, child, read("remote"))).resolves.toBeNull();
    await expect(invoke(boundary.read, child, read("child"))).resolves.toMatchObject({
      role: "child",
      phase: "available",
    });
    await expect(announce(child, "child", 0)).resolves.toBeNull();
    await expect(announce(remote, "remote", 0)).resolves.toMatchObject({ phase: "announcing" });
    await expect(announce(remote, "remote", 1)).resolves.toMatchObject({ phase: "announcing" });
    await expect(announce(child, "child", 1)).resolves.toMatchObject({ phase: "acknowledged" });
    await expect(invoke(recording.read, child, read("child"))).resolves.toMatchObject({
      role: "child",
      phase: "off",
      canStart: false,
    });
    await expect(
      invoke(recording.command, child, {
        ...command("child"),
        expectedBoundaryVersion: 1,
        command: "start",
      }),
    ).resolves.toBeNull();
    await activate();

    for (let index = 0; index < 5; index++) {
      const choice = await invoke(setup.read, child, read("child"));
      if (choice?.phase !== "choosing") throw new Error("Expected a chapter setup choice");
      const { actor } = choice;
      await expect(
        invoke(setup.command, actor === "child" ? child : remote, {
          ...command(actor),
          command: "choose",
          optionId: choice.options[0].id,
          expectedChapterVersion: choice.chapterVersion,
        }),
      ).resolves.toMatchObject({
        choices: expect.arrayContaining([
          expect.objectContaining({ category: choice.category, role: actor }),
        ]),
      });
    }
    const setupVersion = Number(db.tables.chapters[0].version);
    await expect(
      invoke(setup.command, child, {
        ...command("child"),
        command: "lock",
        expectedChapterVersion: setupVersion,
      }),
    ).resolves.toBeNull();
    await expect(
      invoke(setup.command, remote, {
        ...command("remote"),
        command: "lock",
        expectedChapterVersion: setupVersion,
      }),
    ).resolves.toMatchObject({ phase: "locked" });

    const act = async (role: "remote" | "child", action: "pass" | "start" | "submit") => {
      const actor = role === "remote" ? remote : child;
      const state = await invoke(turns.read, actor, read(role));
      if (!state) throw new Error("Expected a chapter turn");
      return invoke(turns.command, actor, {
        ...command(role),
        command: action,
        expectedChapterVersion: state.chapterVersion,
        expectedBatonVersion: state.batonVersion,
      });
    };
    await expect(invoke(turns.read, child, read("remote"))).resolves.toBeNull();
    await expect(act("child", "start")).resolves.toBeNull();
    await expect(act("remote", "pass")).resolves.toMatchObject({ holder: "child", phase: "open" });
    await expect(act("child", "start")).resolves.toMatchObject({
      holder: "child",
      phase: "capturing",
    });
    vi.setSystemTime(Date.now() + 500);
    await expect(act("child", "submit")).resolves.toMatchObject({ phase: "processing" });
    expect(db.tables.chapterTurnJobs).toHaveLength(1);

    const stop = { ...command("child"), expectedBoundaryVersion: 1, command: safetyCommand };
    const { chapterVersion, batonVersion } = (await invoke(turns.read, child, read("child")))!;
    await expect(
      invoke(recording.command, child, { ...stop, participantSid: read("remote").participantSid }),
    ).resolves.toBeNull();
    await expect(invoke(recording.command, child, stop)).resolves.toMatchObject({
      role: "child",
      phase: "stopping",
      canPublish: false,
    });
    await expect(invoke(recording.read, child, read("child"))).resolves.toMatchObject({
      role: "child",
      phase: "stopping",
    });
    await expect(invoke(recording.command, child, stop)).resolves.toMatchObject({
      role: "child",
      phase: "stopping",
    });
    await expect(
      invoke(turns.command, child, {
        ...command("child"),
        command: "submit",
        expectedChapterVersion: chapterVersion,
        expectedBatonVersion: batonVersion,
      }),
    ).resolves.toBeNull();
    expect(db.tables.chapterTurnJobs).toHaveLength(1);
  },
);
