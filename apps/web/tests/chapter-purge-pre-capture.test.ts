import type {
  chapterPurgeClaimSchema,
  ChapterPurgeOutcome,
} from "@storytime/validators/src/chapterPurge";
import type {
  ChapterRoomAdmissionRequest,
  ChapterRoomSettlementRequest,
} from "@storytime/validators/src/chapterRoomAdmission";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PHONE_SESSION } from "./fixtures/callDb";
import { GUARDIAN_ID, ISSUED_AT, OWNER_ID, type TestContext } from "./fixtures/invitationDb";
import {
  lobby,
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

type Handler<Args, Result = unknown> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Result>;
};
type Job = { intentId: string };
type Lease = Job & { attempt: number };
type Verify = ReturnType<typeof verificationArgs>;
type Deletion = { deletionId: string };
type ChapterPurgeClaim = ReturnType<typeof chapterPurgeClaimSchema.parse>;
type Fence = { fence: ChapterPurgeClaim["fence"] };

const handoffs = await vi.importActual<{
  accept: Handler<Omit<Verify, "callerConfirmed"> & { noticeVersion: string }>;
  confirmHandoff: Handler<Verify, { callId: string }>;
}>("../../../convex/recordingOps");
const closure = await vi.importActual<{
  claim: Handler<Job, Lease | null>;
  settle: Handler<Lease & { roomAbsent: boolean }>;
}>("../../../convex/handoffClosure");
const childMode = await vi.importActual<{
  stop: Handler<{ callId: string }, { ok: true }>;
  state: Handler<Record<string, never>, { state: string; canReturn?: boolean }>;
}>("../../../convex/childMode");
const provision = await vi.importActual<{
  claim: Handler<Job, (Lease & { kind: string }) | null>;
  dispatchPrepare: Handler<Lease, ChapterRoomAdmissionRequest | null>;
  admitPrepare: Handler<ChapterRoomAdmissionRequest, { admitted: boolean }>;
  settlePrepare: Handler<ChapterRoomSettlementRequest, boolean>;
  fail: Handler<Lease & { reason: "conflict" }, { kind: string }>;
  settleDiscard: Handler<Lease & { removed: boolean }, { kind: string }>;
}>("../../../convex/chapterProvision");
const purge = await vi.importActual<{
  reconcile: Handler<Deletion, string | null>;
  claim: Handler<Deletion, ChapterPurgeClaim | null>;
  authorize: Handler<Fence & { versionId: string | null }, boolean>;
  commit: Handler<Fence & { outcome: ChapterPurgeOutcome }, string>;
}>("../../../convex/chapterPurge");

const sid = "RM_synthetic_pre_capture_purge";
const version = "7f4d83a0-24ec-4d74-b228-30fc5dd6130d";
let fixture: Awaited<ReturnType<typeof setupRecordingTest>>;
let nearby: TestContext;

const rows = (name: string) => fixture.db.tables[name] ?? [];
const row = (name: string) => rows(name)[0];
const patch = (name: string, fields: Record<string, unknown>) =>
  fixture.db.db.patch(row(name)._id, fields);
const invoke = <Args, Result>(handler: Handler<Args, Result>, args: Args) =>
  fixture.invoke(handler, fixture.internal, args);
const job = () => ({ intentId: row("chapterProvisionIntents")._id });
const childState = () => fixture.invoke(childMode.state, nearby, {});

beforeEach(async () => {
  fixture = await setupRecordingTest();
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Synthetic purge has no network")));
  nearby = fixture.db.asAdult(GUARDIAN_ID, {
    issuer: "https://synthetic.example",
    sid: PHONE_SESSION,
    storytime_reauthenticated_at: ISSUED_AT,
  });
  const joined = await fixture.join(await fixture.claim());
  const verified = await fixture.invoke(lobby.verify, nearby, verificationArgs(joined));
  const command = verificationArgs({ ...joined, ...verified }, request(391));
  const notice = {
    callId: command.callId,
    expectedCallVersion: command.expectedCallVersion,
    expectedAuthorityRevision: command.expectedAuthorityRevision,
    noticeVersion: RECORDING_NOTICE_VERSION,
  };
  await fixture.invoke(handoffs.accept, fixture.db.caller, { ...notice, requestId: request(392) });
  await fixture.invoke(handoffs.accept, nearby, { ...notice, requestId: request(393) });
  await fixture.invoke(handoffs.confirmHandoff, nearby, command);
  const lease = await invoke(closure.claim, { intentId: row("handoffClosureIntents")._id });
  if (!lease) throw new Error("Missing synthetic lobby closure lease");
  await invoke(closure.settle, { ...lease, roomAbsent: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function dispatch() {
  const lease = await invoke(provision.claim, job());
  if (!lease || lease.kind !== "prepare") throw new Error("Missing synthetic prepare lease");
  const admission = await invoke(provision.dispatchPrepare, {
    intentId: lease.intentId,
    attempt: lease.attempt,
  });
  if (!admission) throw new Error("Missing synthetic prepare admission");
  return { admission, lease: { intentId: lease.intentId, attempt: lease.attempt } };
}

async function stop() {
  await expect(
    fixture.invoke(childMode.stop, nearby, { callId: row("callSessions")._id }),
  ).resolves.toEqual({ ok: true });
}

async function quarantine(): Promise<Deletion> {
  const call = row("callSessions");
  const chapter = row("chapters");
  // This suite enters at the persisted quarantine boundary to exercise the registered purge.
  await patch("chapters", { status: "DELETING", version: Number(chapter.version) + 1 });
  const deletionId = await fixture.db.db.insert("chapterDeletionRequests", {
    schemaVersion: 1,
    environment: call.environment,
    familyId: call.familyId,
    profileId: call.profileId,
    chapterId: chapter._id,
    callId: call._id,
    requestedByUserId: OWNER_ID,
    requestId: request(394),
    status: "quarantined",
    version: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  return { deletionId };
}

async function reconcile(deletion: Deletion) {
  for (let pass = 0; pass < 70; pass++) {
    const status = await invoke(purge.reconcile, deletion);
    if (status === "completed") return status;
  }
  return row("chapterDeletionRequests").status;
}

async function expectCompleted(deletion: Deletion) {
  expect(await reconcile(deletion)).toBe("completed");
  expect(await invoke(purge.reconcile, deletion)).toBe("completed");
  expect(row("chapterDeletionRequests")).toMatchObject({ status: "completed" });
  expect(row("chapters")).toMatchObject({ status: "DELETED" });
  for (const table of [
    "chapterPurgeProgress",
    "callSessions",
    "callCommandReceipts",
    "callCreateReceipts",
    "callNotificationIntents",
    "callShutdownIntents",
    "recordingAcceptances",
    "recordingCommandReceipts",
    "recordingHandoffs",
    "chapterProvisionIntents",
    "handoffClosureIntents",
    "chapterMedia",
    "chapterRecordings",
    "chapterShutdownIntents",
    "chapterCompositionWrites",
  ]) {
    expect(rows(table), table).toHaveLength(0);
  }
  expect(
    rows("auditLogs").filter((entry) => entry.action === "chapter.deletion.completed"),
  ).toHaveLength(1);
  expect(row("childModeLocks").terminalAt).toBe(Date.now());
  expect(row("childModeLocks").releasedAt).toBeUndefined();
  expect(await childState()).toMatchObject({ state: "child", canReturn: true });
}

async function expectPartial(deletion: Deletion) {
  expect(await reconcile(deletion)).toBe("partial");
  expect(row("chapters")).toMatchObject({ status: "DELETING" });
  expect(row("childModeLocks").terminalAt).toBeUndefined();
  expect(row("childModeLocks").releasedAt).toBeUndefined();
  expect(rows("auditLogs")).not.toContainEqual(
    expect.objectContaining({ action: "chapter.deletion.completed" }),
  );
}

describe("pre-capture chapter purge", () => {
  it("completes a never-admitted fence and rejects late provider writes", async () => {
    const { admission } = await dispatch();
    await stop();
    await stop();
    expect(row("chapterProvisionIntents")).toMatchObject({
      status: "DEAD_LETTER",
      prepareAdmission: { state: "FENCED" },
    });
    await expectCompleted(await quarantine());
    expect(await invoke(provision.admitPrepare, admission)).toEqual({ admitted: false });
    expect(await invoke(provision.settlePrepare, { ...admission, roomSid: sid })).toBe(false);
    expect(rows("chapterProvisionIntents")).toHaveLength(0);
    expect(rows("chapterMedia")).toHaveLength(0);
  });

  it("completes a stopped generation that never leased provider work", async () => {
    await stop();
    expect(row("chapterProvisionIntents")).toMatchObject({ status: "DEAD_LETTER", attempt: 0 });
    await expectCompleted(await quarantine());
  });

  it("erases an independent object while admission is unknown, then completes after exact discard", async () => {
    const { admission } = await dispatch();
    expect(await invoke(provision.admitPrepare, admission)).toEqual({ admitted: true });
    await stop();
    const deletion = await quarantine();
    await fixture.db.db.insert("chapterCompositionWrites", {
      chapterId: row("chapters")._id,
      environment: "test",
      objectKey: "replays/test/namespace/pre-capture-stage.mp4",
      objectVersion: version,
      sha256: "de".repeat(32),
      sizeBytes: 144,
      state: "OPEN",
    });
    for (let pass = 0; pass < 12 && row("chapterPurgeProgress")?.step !== "wait"; pass++) {
      await invoke(purge.reconcile, deletion);
    }
    expect(await childState()).toMatchObject({ state: "child", canReturn: false });
    const claim = await invoke(purge.claim, deletion);
    if (!claim) throw new Error("Missing independent synthetic purge target");
    expect(claim.target).toMatchObject({ kind: "object", versionId: version });
    const authorized = { fence: claim.fence, versionId: version };
    expect(await invoke(purge.authorize, authorized)).toBe(true);
    const receipt = { fence: claim.fence, outcome: "deleted" as const };
    expect(await invoke(purge.commit, receipt)).toBe("committed");
    expect(await invoke(purge.commit, receipt)).toBe("duplicate");
    await expectPartial(deletion);
    expect(row("chapterProvisionIntents")).toMatchObject({
      prepareAdmission: { state: "ADMITTED" },
    });

    expect(await invoke(provision.settlePrepare, { ...admission, roomSid: sid })).toBe(true);
    const discard = await invoke(provision.claim, job());
    if (!discard || discard.kind !== "discard") throw new Error("Missing exact discard lease");
    expect(
      await invoke(provision.settleDiscard, {
        intentId: discard.intentId,
        attempt: discard.attempt,
        removed: true,
      }),
    ).toEqual({ kind: "reconciled" });
    await expectCompleted(deletion);
    expect(row("chapterPurgeTargets")).toMatchObject({ state: "done", result: "deleted" });
    expect(row("chapterPurgeTargets").object).toBeUndefined();
    expect(await invoke(purge.commit, receipt)).toBe("duplicate");
  });

  it("requires closure of the discarded predecessor as well as the fenced successor", async () => {
    const first = await dispatch();
    expect(await invoke(provision.admitPrepare, first.admission)).toEqual({ admitted: true });
    expect(await invoke(provision.settlePrepare, { ...first.admission, roomSid: sid })).toBe(true);
    expect(await invoke(provision.fail, { ...first.lease, reason: "conflict" })).toMatchObject({
      kind: "discard",
      binding: { roomSid: sid },
    });
    expect(await invoke(provision.settleDiscard, { ...first.lease, removed: true })).toEqual({
      kind: "reprepared",
    });
    const successor = await dispatch();
    expect(successor.admission.roomGeneration).not.toBe(first.admission.roomGeneration);
    await stop();
    const deletion = await quarantine();
    const history = row("chapterProvisionIntents").retiredRoomGenerations;
    expect(history).toContainEqual({
      roomGeneration: first.admission.roomGeneration,
      reason: "DISCARDED",
    });

    await patch("chapterProvisionIntents", { retiredRoomGenerations: [] });
    await expectPartial(deletion);
    await patch("chapterProvisionIntents", { retiredRoomGenerations: history });
    await expectCompleted(deletion);
    expect(await invoke(provision.settlePrepare, { ...first.admission, roomSid: sid })).toBe(false);
    expect(await invoke(provision.admitPrepare, successor.admission)).toEqual({ admitted: false });
  });

  it("keeps legacy leased outcomes partial even after the lease expires", async () => {
    const { lease } = await dispatch();
    await patch("chapterProvisionIntents", {
      roomGeneration: undefined,
      retiredRoomGenerations: undefined,
      prepareAdmission: undefined,
    });
    await stop();
    vi.setSystemTime(Date.now() + 86_400_000);
    const deletion = await quarantine();
    await expectPartial(deletion);
    expect(row("chapterProvisionIntents")).toMatchObject({ attempt: lease.attempt });
    expect(await childState()).toMatchObject({ state: "child", canReturn: false });
  });

  it("keeps a completed lobby closure partial if its atomic provision evidence is missing", async () => {
    await stop();
    await fixture.db.db.delete(row("chapterProvisionIntents")._id);
    await expectPartial(await quarantine());
    expect(rows("handoffClosureIntents")).toHaveLength(1);
  });

  it("keeps a stopped handoff partial when the entire room history is missing", async () => {
    await stop();
    for (const table of ["handoffClosureIntents", "chapterProvisionIntents", "recordingHandoffs"]) {
      await fixture.db.db.delete(row(table)._id);
    }
    await patch("callShutdownIntents", { status: "COMPLETED" });
    await expectPartial(await quarantine());
    expect(await childState()).toMatchObject({ state: "child", canReturn: false });
  });

  it.each([
    ["an absent lobby receipt", "handoffClosureIntents", { roomAbsentConfirmedAt: undefined }],
    ["an unrelated lobby receipt", "handoffClosureIntents", { handoffId: "other-handoff" }],
    ["a mismatched prepared generation", "chapterMedia", { roomGeneration: "other-generation" }],
    [
      "a second unresolved lobby SID",
      "callShutdownIntents",
      { lobbyRoom: { roomName: "other-room", roomSid: "other-room-sid" } },
    ],
  ] as const)("keeps deletion partial with %s", async (_name, table, fields) => {
    await dispatch();
    await stop();
    await patch(table, fields);
    await expectPartial(await quarantine());
    expect(rows("chapterProvisionIntents")).toHaveLength(1);
  });
});
