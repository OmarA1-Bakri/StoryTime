import { createHash } from "node:crypto";
import { chapterIllustrationKey } from "../../../packages/validators/src/chapterIllustration";
import {
  chapterTurnStages,
  type ChapterTurnLease,
  type ChapterTurnUsage,
} from "../../../packages/validators/src/chapterTurnProcessing";
import { afterEach, expect, it, vi } from "vitest";
import type {
  ChapterRoomAdmissionRequest,
  ChapterRoomSettlementRequest,
} from "../../../packages/validators/src/chapterRoomAdmission";
import { GRANT_ID, PHONE_SESSION, TABLET_SESSION } from "./fixtures/callDb";
import { GUARDIAN_ID, GUARDIAN_MEMBERSHIP_ID, type TestContext } from "./fixtures/invitationDb";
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
  scene: { version: number; art: string; caption: string; fallback: boolean } | null;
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
type Fence = { jobId: string; workerId: string; leaseToken: string };
type Image = {
  key: string;
  sha256: string;
  byteLength: number;
  width: number;
  height: number;
  contentType: "image/webp";
  version: string;
};
type Accept = { accepted: boolean };

const turns = await vi.importActual<{
  read: Handler<Read, TurnView | null>;
  claimWorker: Handler<Omit<Fence, "leaseToken">, { job: ChapterTurnLease | null }>;
  reserveIllustration: Handler<Fence & { image: Omit<Image, "version"> }, Accept>;
  confirmIllustration: Handler<Fence & { image: Image }, Accept>;
  finishWorker: Handler<Fence & { output: unknown }, Accept>;
  failWorker: Handler<Fence & { code: "blocked"; usage: [] }, Accept>;
  command: Handler<
    Command & {
      expectedChapterVersion: number;
      expectedBatonVersion: number;
      command: "start" | "submit" | "end";
    },
    TurnView | null
  >;
}>("../../../convex/chapterTurns");

const { resolveActiveChapterIllustration } = await vi.importActual<{
  resolveActiveChapterIllustration: (
    ctx: TestContext,
    args: Read & { sceneVersion: number },
  ) => Promise<Image | null>;
}>("../../../convex/lib/chapterTurns");

const approvedCaption = "The stars are gone, but one little sparkle is waiting by the path.";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function readyChapter() {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("CHAPTER_TURN_PROCESSING", "synthetic");
  vi.stubEnv("STORYTIME_SYNTHETIC_PROCESSOR_RETENTION", undefined);
  const { db, invoke, join, claim, internal, phoneId } = await setupRecordingTest();
  await db.db.patch(GRANT_ID, {
    expiresAt: Date.now() + 60 * 60_000,
    scopes: ["child_session", "chapter_capture", "submitted_turn_processing"],
  });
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

  await announce(remote, "remote", 0);
  await announce(remote, "remote", 1);
  await announce(child, "child", 1);
  await activate();

  const context = (role: keyof typeof sids) => (role === "remote" ? remote : child);
  for (let index = 0; index < 5; index++) {
    const choice = await invoke(setup.read, remote, read("remote"));
    if (choice?.phase !== "choosing") throw new Error("Expected a chapter setup choice");
    await invoke(setup.command, context(choice.actor), {
      ...command(choice.actor),
      command: "choose",
      optionId: choice.options[0].id,
      expectedChapterVersion: choice.chapterVersion,
    });
  }
  await expect(
    invoke(setup.command, remote, {
      ...command("remote"),
      command: "lock",
      expectedChapterVersion: Number(db.tables.chapters[0].version),
    }),
  ).resolves.toMatchObject({ phase: "locked" });

  async function act(role: keyof typeof sids, action: "start" | "submit" | "end") {
    const actor = context(role);
    const state = await invoke(turns.read, actor, read(role));
    if (!state) throw new Error("Expected a chapter turn");
    return invoke(turns.command, actor, {
      ...command(role),
      command: action,
      expectedChapterVersion: state.chapterVersion,
      expectedBatonVersion: state.batonVersion,
    });
  }

  async function publish(
    role: keyof typeof sids,
    kind: "private" | "catalogue" | "fallback" = "private",
  ) {
    await expect(act(role, "start")).resolves.toMatchObject({ phase: "capturing" });
    vi.setSystemTime(Date.now() + 500);
    await expect(act(role, "submit")).resolves.toMatchObject({ phase: "processing" });
    const job = db.tables.chapterTurnJobs.at(-1)!;
    mirrorIllustrationIndex(job);
    const { job: lease } = await invoke(turns.claimWorker, internal, {
      jobId: job._id,
      workerId: "synthetic-worker",
    });
    if (!lease) throw new Error("Expected a synthetic turn lease");
    const { workerId, leaseToken } = lease;
    const fence = { jobId: job._id, workerId, leaseToken };
    if (kind === "fallback") {
      await expect(
        invoke(turns.failWorker, internal, {
          ...fence,
          code: "blocked",
          usage: [],
        }),
      ).resolves.toEqual({ accepted: true });
      return null;
    }

    const source = lease.seal.track;
    const image = {
      key: chapterIllustrationKey(
        hash(JSON.stringify([source.environment, source.chapterId, lease.seal.turnId])),
      ),
      sha256: hash("synthetic illustration"),
      byteLength: 42,
      width: 16,
      height: 12,
      contentType: "image/webp" as const,
    };
    const pin = { sha256: image.sha256, version: "synthetic-version" };
    if (kind === "private") {
      await expect(
        invoke(turns.reserveIllustration, internal, { ...fence, image }),
      ).resolves.toEqual({ accepted: true });
      await expect(
        invoke(turns.confirmIllustration, internal, {
          ...fence,
          image: { ...image, version: pin.version },
        }),
      ).resolves.toEqual({ accepted: true });
    }
    await expect(
      invoke(turns.finishWorker, internal, {
        ...fence,
        output: {
          kind: "approved",
          storyBeat: "A synthetic story beat",
          caption: approvedCaption,
          nextTurnPrompt: "What waits on the path?",
          image: { art: "stars", ...(kind === "private" ? { illustration: pin } : {}) },
          usage: chapterTurnStages.map((stage, index): ChapterTurnUsage => ({
            stage,
            status: "succeeded",
            provider: "fixture",
            model: "synthetic-model",
            units: index === 0 ? 500 : 1,
            unit: index === 0 ? "audio_ms" : "request",
            costMicros: 0,
          })),
        },
      }),
    ).resolves.toEqual({ accepted: true });
    return { ...image, version: pin.version };
  }

  const resolve = (role: keyof typeof sids, sceneVersion: number) =>
    resolveActiveChapterIllustration(context(role), { ...read(role), sceneVersion });
  return {
    db,
    invoke,
    callId,
    read,
    resolve,
    publish,
    act,
    remote,
    child,
    adult,
    phoneId,
    publicTurn: (role: keyof typeof sids) => invoke(turns.read, context(role), read(role)),
  };
}

const hash = (input: string) => createHash("sha256").update(input).digest("hex");

function mirrorIllustrationIndex(row: Record<string, unknown>) {
  // The in-memory fixture matches index fields by their literal names.
  Object.defineProperty(row, "illustration.key", {
    configurable: true,
    get: () => (row.illustration as { key?: string } | undefined)?.key,
  });
}

it("resolves only the current version for both live participants across baton changes", async () => {
  const chapter = await readyChapter();
  expect(await chapter.resolve("remote", 1)).toBeNull();
  const first = await chapter.publish("remote");
  const snapshot = chapter.db.snapshot();
  expect(await chapter.resolve("remote", 1)).toEqual(first);
  expect(await chapter.resolve("child", 1)).toEqual(first);
  expect(chapter.db.snapshot()).toEqual(snapshot);
  const view = await chapter.publicTurn("child");
  expect(view?.scene).toEqual({
    version: 1,
    art: "stars",
    caption: approvedCaption,
    fallback: false,
  });
  expect(view?.holder).toBe("child");

  const second = await chapter.publish("child");
  expect(second?.key).not.toBe(first?.key);
  expect(await chapter.resolve("remote", 1)).toBeNull();
  expect(await chapter.resolve("child", 1)).toBeNull();
  expect(await chapter.resolve("remote", 2)).toEqual(second);
  expect(await chapter.resolve("child", 2)).toEqual(second);
  expect(await chapter.resolve("remote", 3)).toBeNull();
});

it("denies mismatched participants, sibling devices, anonymous context and another call", async () => {
  const { db, adult, remote, child, read, publish } = await readyChapter();
  await publish("remote");
  const args = { ...read("child"), sceneVersion: 1 };
  await db.db.insert("callSessions", { ...db.tables.callSessions[0], _id: "sibling-call" });
  for (const context of [adult, remote, db.asAdult(null)]) {
    expect(await resolveActiveChapterIllustration(context, args)).toBeNull();
  }
  expect(
    await resolveActiveChapterIllustration(child, {
      ...args,
      participantSid: read("remote").participantSid,
    }),
  ).toBeNull();
  expect(
    await resolveActiveChapterIllustration(child, { ...args, callId: "sibling-call" }),
  ).toBeNull();
});

it.each([
  "withdrawal",
  "processing scope loss",
  "revoked device",
  "revoked membership",
  "lost handoff",
  "stopped recording",
  "quarantine",
  "hard end",
  "production",
  "sample mode",
] as const)("denies further reads after %s", async (reason) => {
  const { db, resolve, publish, phoneId } = await readyChapter();
  const image = await publish("remote");
  expect(await resolve("remote", 1)).toEqual(image);
  expect(await resolve("child", 1)).toEqual(image);
  const chapter = db.tables.chapters[0];
  switch (reason) {
    case "withdrawal":
      await db.db.patch(GRANT_ID, { status: "REVOKED" });
      break;
    case "processing scope loss":
      await db.db.patch(GRANT_ID, { scopes: ["child_session", "chapter_capture"] });
      break;
    case "revoked device":
      await db.db.patch(phoneId, { status: "revoked" });
      break;
    case "revoked membership":
      await db.db.patch(GUARDIAN_MEMBERSHIP_ID, { status: "revoked" });
      break;
    case "lost handoff":
      await db.db.delete(db.tables.recordingHandoffs[0]._id);
      break;
    case "stopped recording":
      await db.db.patch(db.tables.chapterRecordings[0]._id, { phase: "stopped" });
      break;
    case "quarantine":
      await db.db.insert("chapterDeletionRequests", {
        chapterId: chapter._id,
        status: "quarantined",
      });
      break;
    case "hard end":
      vi.setSystemTime(Number(db.tables.chapterRecordings[0].startedAt) + 30 * 60_000);
      break;
    case "production":
      vi.stubEnv("NODE_ENV", "production");
      break;
    case "sample mode":
      vi.stubEnv("CHAPTER_TURN_PROCESSING", "sample");
      break;
  }
  expect(await resolve("remote", 1)).toBeNull();
  expect(await resolve("child", 1)).toBeNull();
});

it("denies the private descriptor after ending even while the catalogue view is readable", async () => {
  const { act, db, publicTurn, publish, resolve } = await readyChapter();
  await publish("remote");
  vi.setSystemTime(Number(db.tables.chapterRecordings[0].startedAt) + 15 * 60_000);
  for (const segment of db.tables.chapterSegments) segment.confirmedAt = Date.now();
  await expect(act("remote", "end")).resolves.toMatchObject({ phase: "locked" });
  expect(await publicTurn("remote")).toMatchObject({ phase: "locked", scene: { version: 1 } });
  expect(await resolve("remote", 1)).toBeNull();
  expect(await resolve("child", 1)).toBeNull();
});

it.each(["catalogue", "fallback"] as const)(
  "keeps the %s scene in the public view without a descriptor",
  async (kind) => {
    const { publicTurn, publish, resolve } = await readyChapter();
    await publish("remote", kind);
    expect(await publicTurn("remote")).toMatchObject({
      scene: { version: 1, fallback: kind === "fallback" },
    });
    expect(await resolve("remote", 1)).toBeNull();
    expect(await resolve("child", 1)).toBeNull();
  },
);

it.each([
  "foreign job",
  "foreign turn",
  "wrong recording",
  "pending job",
  "missing confirmation",
  "wrong key",
  "duplicate owner",
  "ambiguous scene",
  "oversized image",
  "caption digest",
  "version digest",
  "checksum digest",
  "wrong settlement attempt",
  "failed settlement",
] as const)("denies a published pointer with %s", async (defect) => {
  const { db, publish, resolve } = await readyChapter();
  const image = await publish("remote");
  if (!image) throw new Error("Expected a private image");
  expect(await resolve("remote", 1)).toEqual(image);
  const [scene] = db.tables.chapterTurnScenes;
  const [job] = db.tables.chapterTurnJobs;
  const turnId = String(scene.turnId);
  switch (defect) {
    case "foreign job":
      await db.db.patch(job._id, { chapterId: "sibling-chapter" });
      break;
    case "foreign turn":
      await db.db.patch(turnId, { callId: "sibling-call" });
      break;
    case "wrong recording":
      await db.db.patch(turnId, { recordingId: "old-recording" });
      break;
    case "pending job":
      await db.db.patch(job._id, { status: "pending" });
      break;
    case "missing confirmation":
      await db.db.patch(job._id, { illustration: { ...image, version: null } });
      break;
    case "wrong key":
      await db.db.patch(job._id, {
        illustration: { ...image, key: chapterIllustrationKey("f".repeat(64)) },
      });
      break;
    case "duplicate owner": {
      const id = await db.db.insert("chapterTurnJobs", {
        chapterId: "sibling-chapter",
        illustration: image,
      });
      mirrorIllustrationIndex((await db.db.get(id))!);
      break;
    }
    case "ambiguous scene": {
      const { _id, ...row } = scene;
      await db.db.insert("chapterTurnScenes", row);
      break;
    }
    case "oversized image":
      await db.db.patch(job._id, { illustration: { ...image, byteLength: 4 * 1024 * 1024 + 1 } });
      break;
    case "caption digest":
      await db.db.patch(scene._id, { caption: "A different synthetic caption." });
      break;
    case "version digest":
      await db.db.patch(job._id, { illustration: { ...image, version: "other-version" } });
      break;
    case "checksum digest":
      await db.db.patch(job._id, { illustration: { ...image, sha256: "f".repeat(64) } });
      break;
    case "wrong settlement attempt":
      await db.db.patch(job._id, { attempt: Number(job.attempt) + 1 });
      break;
    case "failed settlement":
      await db.db.patch(job._id, {
        settlements: (job.settlements as Array<Record<string, unknown>>).map((receipt) => ({
          ...receipt,
          outcome: "blocked",
        })),
      });
      break;
  }
  expect(await resolve("remote", 1)).toBeNull();
});
