import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChapterRoomAdmissionRequest,
  ChapterRoomSettlementRequest,
} from "../../../packages/validators/src/chapterRoomAdmission";
import { PHONE_SESSION } from "./fixtures/callDb";
import { GUARDIAN_ID, type TestContext } from "./fixtures/invitationDb";
import {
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

type Handler<Args, Result> = { _handler: (ctx: TestContext, args: Args) => Promise<Result> };
type Job = { intentId: string };
type Lease = Job & { attempt: number };
type Notice = ReturnType<typeof lobbyCommand> & { noticeVersion: string; requestId: string };
type Handoff = {
  callId: string;
  version: number;
  authorityRevision: number;
  handoff: { handoffId: string };
};
type PrepareArgs = {
  callId: string;
  handoffId: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
};
type Prepared = {
  callId: string;
  chapterRoomName: string;
  childParticipantId: string;
  remoteParticipantId: string;
};
type Mutation<Args, Result = unknown> = (ctx: TestContext, args: Args) => Promise<Result>;

const closure = await vi.importActual<{
  claim: Handler<Job, Lease | null>;
  settle: Handler<Lease & { roomAbsent: boolean }, unknown>;
}>("../../../convex/handoffClosure");
const recording = await vi.importActual<{
  accept: Handler<Notice, unknown>;
  confirmHandoff: Handler<ReturnType<typeof verificationArgs>, Handoff>;
}>("../../../convex/recordingOps");
const { prepareChapterMedia } = await vi.importActual<{
  prepareChapterMedia: Mutation<PrepareArgs, Prepared>;
}>("../../../convex/lib/chapterMedia");
const {
  admitChapterRoomPrepare,
  claimProvision,
  completeProvision,
  dispatchChapterRoomPrepare,
  failProvision,
  settleChapterRoomPrepare,
  settleProvisionDiscard,
} = await vi.importActual<{
  admitChapterRoomPrepare: Mutation<ChapterRoomAdmissionRequest>;
  claimProvision: Mutation<Job, (Lease & { kind: string }) | null>;
  completeProvision: Mutation<Lease>;
  dispatchChapterRoomPrepare: Mutation<Lease, ChapterRoomAdmissionRequest | null>;
  failProvision: Mutation<Lease & { reason: "conflict" | "unavailable" }>;
  settleChapterRoomPrepare: Mutation<ChapterRoomSettlementRequest>;
  settleProvisionDiscard: Mutation<Lease & { removed: boolean }>;
}>("../../../convex/lib/chapterProvision");

let fixture: Awaited<ReturnType<typeof setupRecordingTest>>;
beforeEach(async () => {
  fixture = await setupRecordingTest();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function mutate<Args, Result>(handler: Mutation<Args, Result>, args: Args) {
  return fixture.db.runMutation(() => handler(fixture.internal, args));
}

const intent = () => fixture.db.tables.chapterProvisionIntents[0];
const media = () => fixture.db.tables.chapterMedia ?? [];
const preparationAudits = () =>
  fixture.db.tables.auditLogs.filter((row) => row.action === "chapter.media.prepared");

async function setupHandoff() {
  const { db, invoke, internal } = fixture;
  const call = await fixture.claim();
  const room = await fixture.begin(call);
  await invoke(lobby.recordPresence, internal, presenceEvent(room, "remote"));
  const joined = await invoke(lobby.recordPresence, internal, presenceEvent(room, "nearby"));
  const nearby = db.asAdult(GUARDIAN_ID, {
    issuer: "https://synthetic.example",
    sid: PHONE_SESSION,
    storytime_reauthenticated_at: Date.now(),
  });
  const verified = await invoke(lobby.verify, nearby, verificationArgs(joined));
  const notice = { ...lobbyCommand(verified), noticeVersion: RECORDING_NOTICE_VERSION };
  await invoke(recording.accept, db.caller, { ...notice, requestId: request(201) });
  await invoke(recording.accept, nearby, { ...notice, requestId: request(202) });
  const handoff = await invoke(
    recording.confirmHandoff,
    nearby,
    verificationArgs(verified, request(203)),
  );
  const closureLease = await invoke(closure.claim, internal, {
    intentId: db.tables.handoffClosureIntents[0]._id,
  });
  if (!closureLease) throw new Error("Expected a lobby closure lease");
  await invoke(closure.settle, internal, { ...closureLease, roomAbsent: true });
  return {
    args: {
      callId: handoff.callId,
      handoffId: handoff.handoff.handoffId,
      expectedCallVersion: handoff.version,
      expectedAuthorityRevision: handoff.authorityRevision,
    },
    job: { intentId: intent()._id },
  };
}

type Context = Awaited<ReturnType<typeof setupHandoff>>;

async function claim({ job }: Context) {
  const work = await mutate(claimProvision, job);
  if (work?.kind !== "prepare") throw new Error("Expected a chapter room prepare lease");
  return { intentId: job.intentId, attempt: work.attempt };
}

async function admit(lease: Awaited<ReturnType<typeof claim>>) {
  const command = await mutate(dispatchChapterRoomPrepare, lease);
  if (!command) throw new Error("Expected a chapter room admission command");
  const exact = { ...command, intentId: lease.intentId };
  await expect(mutate(admitChapterRoomPrepare, exact)).resolves.toEqual({ admitted: true });
  return exact;
}

describe("chapter room media generations", () => {
  it("rotates after verified discard and leaves stale callbacks and duplicate preparations without writes", async () => {
    const context = await setupHandoff();
    const firstLease = await claim(context);
    const first = await mutate(prepareChapterMedia, context.args);
    const firstCommand = await admit(firstLease);
    const firstResult = { ...firstCommand, roomSid: "RM_synthetic_first" };
    await expect(mutate(settleChapterRoomPrepare, firstResult)).resolves.toBe(true);
    await expect(
      mutate(failProvision, { ...firstLease, reason: "conflict" }),
    ).resolves.toMatchObject({
      kind: "discard",
      binding: { chapterRoomName: first.chapterRoomName, roomSid: firstResult.roomSid },
    });
    await expect(mutate(settleProvisionDiscard, { ...firstLease, removed: true })).resolves.toEqual(
      {
        kind: "reprepared",
      },
    );

    const secondLease = await claim(context);
    const second = await mutate(prepareChapterMedia, context.args);
    expect(second.chapterRoomName).not.toBe(first.chapterRoomName);
    expect(second.chapterRoomName).toMatch(/^st-chapter-test-[0-9a-f]{40}$/);
    expect(second.childParticipantId).toBe(first.childParticipantId);
    expect(second.remoteParticipantId).toBe(first.remoteParticipantId);
    expect(media()).toEqual([
      expect.objectContaining({
        roomGeneration: `${context.job.intentId}-${secondLease.attempt}`,
        chapterRoomName: second.chapterRoomName,
      }),
    ]);
    const snapshot = structuredClone({
      intent: intent(),
      media: media(),
      audits: preparationAudits(),
    });
    await expect(mutate(admitChapterRoomPrepare, firstCommand)).resolves.toEqual({
      admitted: false,
    });
    await expect(
      mutate(settleChapterRoomPrepare, { ...firstResult, roomSid: "RM_synthetic_wrong" }),
    ).resolves.toBe(false);
    await expect(mutate(settleChapterRoomPrepare, firstResult)).resolves.toBe(true);
    await expect(mutate(prepareChapterMedia, context.args)).resolves.toEqual(second);
    expect({ intent: intent(), media: media(), audits: preparationAudits() }).toEqual(snapshot);

    const secondCommand = await admit(secondLease);
    await expect(
      mutate(settleChapterRoomPrepare, { ...secondCommand, roomSid: "RM_synthetic_second" }),
    ).resolves.toBe(true);
    await expect(mutate(completeProvision, secondLease)).resolves.toMatchObject({
      kind: "completed",
      binding: { chapterRoomName: second.chapterRoomName },
    });
    await expect(mutate(prepareChapterMedia, context.args)).resolves.toEqual(second);
  });

  it("rotates after fencing a prepare that did not reach provider admission", async () => {
    const context = await setupHandoff();
    const firstLease = await claim(context);
    const first = await mutate(prepareChapterMedia, context.args);
    const firstCommand = await mutate(dispatchChapterRoomPrepare, firstLease);
    if (!firstCommand) throw new Error("Expected a prepared dispatch");
    await mutate(failProvision, { ...firstLease, reason: "unavailable" });
    vi.setSystemTime(Number(intent().notBefore));
    await claim(context);
    await expect(
      mutate(admitChapterRoomPrepare, { ...firstCommand, intentId: firstLease.intentId }),
    ).resolves.toEqual({ admitted: false });
    const retirement = intent().retiredRoomGenerations;
    intent().retiredRoomGenerations = [];
    await expect(mutate(prepareChapterMedia, context.args)).rejects.toMatchObject({
      data: { code: "chapter_media_binding_stale" },
    });
    expect(media()).toEqual([expect.objectContaining({ chapterRoomName: first.chapterRoomName })]);
    intent().retiredRoomGenerations = retirement;
    const next = await mutate(prepareChapterMedia, context.args);
    expect(next.chapterRoomName).not.toBe(first.chapterRoomName);
    expect(media()).toHaveLength(1);
  });

  it("reads the legacy binding and retires its name at the first fenced claim", async () => {
    const context = await setupHandoff();
    const legacy = await mutate(prepareChapterMedia, context.args);
    expect(media()[0].roomGeneration).toBeUndefined();
    await expect(mutate(prepareChapterMedia, context.args)).resolves.toEqual(legacy);
    const lease = await claim(context);
    const prepared = await mutate(prepareChapterMedia, context.args);
    expect(prepared.chapterRoomName).not.toBe(legacy.chapterRoomName);
    expect(media()).toEqual([
      expect.objectContaining({
        roomGeneration: `${context.job.intentId}-${lease.attempt}`,
        chapterRoomName: prepared.chapterRoomName,
      }),
    ]);
  });

  it("keeps an unknown admitted outcome bound to its original generation", async () => {
    const context = await setupHandoff();
    const lease = await claim(context);
    await mutate(prepareChapterMedia, context.args);
    await admit(lease);
    const original = structuredClone(media());
    vi.setSystemTime(Number(intent().leaseExpiresAt));
    await expect(mutate(claimProvision, context.job)).resolves.toBeNull();
    await expect(mutate(claimProvision, context.job)).resolves.toBeNull();
    expect(media()).toEqual(original);
    expect(preparationAudits()).toHaveLength(1);
  });

  it("rejects a mismatched provisioning authority and refuses to rotate recorded media", async () => {
    const context = await setupHandoff();
    await claim(context);
    const original = await mutate(prepareChapterMedia, context.args);
    const saved = structuredClone(intent());
    intent().authorityRevision = context.args.expectedAuthorityRevision + 1;
    await expect(mutate(prepareChapterMedia, context.args)).rejects.toMatchObject({
      data: { code: "chapter_media_binding_stale" },
    });
    Object.assign(intent(), saved);
    await mutate(failProvision, {
      intentId: context.job.intentId,
      attempt: Number(saved.attempt),
      reason: "unavailable",
    });
    vi.setSystemTime(Number(intent().notBefore));
    await claim(context);
    fixture.db.tables.chapterRecordings = [
      { _id: "recording-existing", callId: original.callId, phase: "recording" },
    ];
    await expect(mutate(prepareChapterMedia, context.args)).rejects.toMatchObject({
      data: { code: "chapter_media_binding_stale" },
    });
    expect(media()).toEqual([
      expect.objectContaining({ chapterRoomName: original.chapterRoomName }),
    ]);
    expect(preparationAudits()).toHaveLength(1);
  });
});
