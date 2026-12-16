import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCallFixture, PHONE_SESSION } from "./fixtures/callDb";
import {
  FAMILY_ID,
  ISSUED_AT,
  OTHER_ID,
  PROFILE_ID,
  GUARDIAN_ID,
  SECOND_PROFILE_ID,
  type Row,
  type TestContext,
} from "./fixtures/invitationDb";
import {
  lobby,
  lobbyCommand,
  RECORDING_NOTICE_VERSION,
  request as commandId,
  setupRecordingTest,
  verificationArgs,
  type CallResult,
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

type Admission = "pending" | "completed" | "blocked" | "conflict";
const { admitProfileChapter } = await vi.importActual<{
  admitProfileChapter: (
    ctx: TestContext,
    job: Row,
    chapter: Row,
    now: number,
  ) => Promise<Admission>;
}>("../../../convex/lib/profileChapterAdmission");
const purge = await vi.importActual<{
  listReadyPurges: (ctx: TestContext) => Promise<string[]>;
  reconcilePurge: (ctx: TestContext, id: string, now: number) => Promise<string | null>;
}>("../../../convex/lib/chapterPurge");
const { quarantineChapter } = await vi.importActual<{
  quarantineChapter: (
    ctx: TestContext,
    args: { chapterId: string; requestId: string; recentAuthProof: string },
    timestamp: number,
  ) => Promise<unknown>;
}>("../../../convex/lib/chapterDeletion");
type Handler<Args, Result = unknown> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Result>;
};
type Lease = { intentId: string; attempt: number };
type ShutdownEffects = {
  claim: Handler<Pick<Lease, "intentId">, Lease | null>;
  settle: Handler<Lease & { roomAbsent: boolean }>;
};
const handoffClosure = await vi.importActual<ShutdownEffects>("../../../convex/handoffClosure");
const chapterShutdown = await vi.importActual<ShutdownEffects>("../../../convex/chapterShutdown");
const callShutdown = await vi.importActual<ShutdownEffects>("../../../convex/callShutdown");
const recordingOps = await vi.importActual<{
  accept: Handler<ReturnType<typeof lobbyCommand> & { noticeVersion: string; requestId: string }>;
  confirmHandoff: Handler<
    ReturnType<typeof verificationArgs>,
    CallResult & { handoff: { handoffId: string } }
  >;
}>("../../../convex/recordingOps");
const chapterMedia = await vi.importActual<{
  prepare: Handler<
    {
      callId: string;
      handoffId: string;
      expectedCallVersion: number;
      expectedAuthorityRevision: number;
    },
    Record<string, unknown>
  >;
}>("../../../convex/chapterMedia");
const finalization = await vi.importActual<{
  reconcile: Handler<{ recordingId: string }, string>;
}>("../../../convex/chapterFinalization");
const { shutdownProfileCalls } = await vi.importActual<{
  shutdownProfileCalls: (ctx: TestContext, job: Row, now: number) => Promise<void>;
}>("../../../convex/lib/profileCallShutdown");

const now = ISSUED_AT + 100;
let fixture: ReturnType<typeof createCallFixture>;
let job: Row;
let chapter: Row;
let call: Row;
let removalId: string;

beforeEach(async () => {
  vi.stubEnv("APP_ENV", "test");
  fixture = createCallFixture();
  const { db } = fixture;
  await db.patch(PROFILE_ID, { status: "archived", updatedAt: ISSUED_AT });
  removalId = await db.insert("dataRemovalRequests", {
    scope: "profile",
    profileId: PROFILE_ID,
    requestedByUserId: OTHER_ID,
    status: "requested",
    requestedAt: ISSUED_AT,
  });
  await db.insert("profileDeletionJobs", {
    schemaVersion: 1,
    environment: "test",
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    requestedByUserId: OTHER_ID,
    deviceId: "guardian-device",
    requestId: "profile-removal",
    removalRequestId: removalId,
    status: "running",
    version: 2,
    attempt: 1,
    notBefore: now + 100,
    heartbeatAt: now,
    leaseExpiresAt: now + 100,
    createdAt: ISSUED_AT,
    updatedAt: now,
  });
  await db.insert("chapters", {
    schemaVersion: 1,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    status: "CANCELLED",
    version: 2,
    createdAt: ISSUED_AT - 10,
    updatedAt: ISSUED_AT,
  });
  chapter = fixture.tables.chapters[0];
  await db.insert("callSessions", {
    schemaVersion: 1,
    environment: "test",
    chapterId: chapter._id,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    callerAdultId: "caller",
    recipientAdultId: "recipient",
    status: "CANCELLED",
    open: false,
    version: 2,
    authorityRevision: 2,
    createdAt: ISSUED_AT - 10,
    updatedAt: ISSUED_AT,
  });
  call = fixture.tables.callSessions[0];
  job = fixture.tables.profileDeletionJobs[0];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function admit(savedJob = job, savedChapter = chapter, timestamp = now) {
  return fixture.runMutation(() =>
    admitProfileChapter(fixture.caller, savedJob, savedChapter, timestamp),
  );
}

async function deny(expected: "blocked" | "conflict", savedJob = job, savedChapter = chapter) {
  const before = fixture.snapshot();
  await expect(admit(savedJob, savedChapter)).resolves.toBe(expected);
  expect(fixture.snapshot()).toEqual(before);
}

describe("admission of a quarantined profile's chapters", () => {
  it("rejects stale leases, stale chapter snapshots, and production", async () => {
    await deny("conflict", { ...job, version: 1 });
    await deny("conflict", { ...job, leaseExpiresAt: now + 200 });
    await deny("conflict", job, { ...chapter, version: 1 });
    await expect(admit(job, chapter, Number(job.leaseExpiresAt))).resolves.toBe("conflict");
    vi.stubEnv("APP_ENV", "production");
    await deny("conflict");
  });

  it("rejects mismatched or duplicate authoritative records without touching siblings", async () => {
    const { db } = fixture;
    await deny("conflict", job, { ...chapter, profileId: SECOND_PROFILE_ID });
    await db.patch(removalId, { profileId: SECOND_PROFILE_ID });
    await deny("conflict");
    await db.patch(removalId, { profileId: PROFILE_ID });
    fixture.tables.callSessions.push({ ...call, _id: "duplicate-call" });
    await deny("conflict");
  });

  it("waits for room receipts and rejects an unbound draft", async () => {
    const { db } = fixture;
    await db.patch(call._id, { open: true, status: "ENDING" });
    await deny("blocked");
    await db.patch(call._id, { open: false, status: "CANCELLED" });
    await db.patch(chapter._id, { status: "DRAFT", updatedAt: ISSUED_AT - 10 });
    await deny("conflict");
    await db.patch(chapter._id, { status: "CANCELLED", updatedAt: ISSUED_AT });
    await db.insert("callShutdownIntents", {
      callId: call._id,
      chapterId: chapter._id,
      status: "PENDING",
      profileDeletionJobId: job._id,
      lobbyRoom: { roomName: `st-lobby-test-${call._id}-1`, roomSid: "RM_synthetic" },
      stopRecording: false,
      authorityRevision: call.authorityRevision,
      createdAt: ISSUED_AT,
    });
    await deny("blocked");
  });

  it("rejects false completion with a live call or a missing chapter tombstone", async () => {
    await expect(admit()).resolves.toBe("pending");
    const [request] = fixture.tables.chapterDeletionRequests;
    await fixture.db.patch(request._id, { status: "completed" });
    await deny("conflict");
    await fixture.db.patch(chapter._id, { status: "DELETED" });
    await deny("conflict");
    await fixture.db.delete(call._id);
    await fixture.db.patch(chapter._id, { status: "DELETING" });
    await deny("conflict");
  });

  it("reuses an independently quarantined chapter and rejects a duplicate request key", async () => {
    const { db } = fixture;
    await db.patch(chapter._id, { status: "DELETING", updatedAt: now });
    const prior = {
      schemaVersion: 1,
      chapterId: chapter._id,
      callId: call._id,
      environment: "test",
      familyId: FAMILY_ID,
      profileId: PROFILE_ID,
      requestedByUserId: GUARDIAN_ID,
      requestId: "existing-public-command",
      version: 1,
      status: "quarantined",
      createdAt: now,
      updatedAt: now,
    };
    await db.insert("chapterDeletionRequests", prior);
    const before = fixture.snapshot();
    await expect(admit()).resolves.toBe("pending");
    expect(fixture.snapshot()).toEqual(before);
    await db.insert("chapterDeletionRequests", { ...prior, chapterId: "sibling-chapter" });
    await deny("conflict");
  });

  it("only admits a cancelled DRAFT after exact profile-bound lobby shutdown", async () => {
    const { db } = fixture;
    await db.patch(chapter._id, { status: "DRAFT", updatedAt: ISSUED_AT - 10 });
    await deny("conflict");
    await db.insert("callShutdownIntents", {
      callId: call._id,
      chapterId: chapter._id,
      status: "COMPLETED",
      attempt: 1,
      profileDeletionJobId: job._id,
      lobbyRoom: { roomName: `st-lobby-test-${call._id}-1`, roomSid: "RM_synthetic" },
      stopRecording: false,
      authorityRevision: call.authorityRevision,
      createdAt: ISSUED_AT,
      updatedAt: now,
    });
    await expect(admit()).resolves.toBe("pending");
    expect(chapter.status).toBe("DELETING");
  });

  it("rolls back quarantine and rethrows when the audit write fails", async () => {
    const { db } = fixture;
    const before = fixture.snapshot();
    const realInsert = db.insert.bind(db);
    const spy = vi.spyOn(db, "insert").mockImplementation((table, fields) => {
      if (table === "auditLogs") throw new Error("synthetic audit failure");
      return realInsert(table, fields);
    });
    try {
      await expect(admit()).rejects.toThrow("synthetic audit failure");
      expect(fixture.snapshot()).toEqual(before);
    } finally {
      spy.mockRestore();
    }
  });

  it("admits a cancelled preactive chapter once and observes the purge's own completion", async () => {
    const sibling = { ...chapter, _id: "sibling-chapter", profileId: SECOND_PROFILE_ID };
    fixture.tables.chapters.push(sibling);
    expect(await purge.listReadyPurges(fixture.caller)).toEqual([]);
    await expect(admit()).resolves.toBe("pending");
    const [request] = fixture.tables.chapterDeletionRequests;
    expect(request).toMatchObject({
      chapterId: chapter._id,
      callId: call._id,
      requestedByUserId: OTHER_ID,
      status: "quarantined",
    });
    expect(request.requestId).toMatch(/^profile_chapter_/);
    await expect(
      quarantineChapter(
        fixture.caller,
        { chapterId: chapter._id, requestId: String(request.requestId), recentAuthProof: "" },
        now,
      ),
    ).rejects.toMatchObject({ data: { code: "chapter_deletion_request_invalid" } });
    expect(await purge.listReadyPurges(fixture.caller)).toEqual([request._id]);
    const beforeRetry = fixture.snapshot();
    await expect(admit()).resolves.toBe("pending");
    expect(fixture.snapshot()).toEqual(beforeRetry);
    expect(await fixture.db.get(sibling._id)).toEqual(sibling);
    expect(
      fixture.tables.auditLogs.filter((row) => row.action === "chapter.deletion.quarantined"),
    ).toHaveLength(1);

    let result;
    for (let pass = 0; pass < 32 && result !== "completed"; pass++) {
      result = await fixture.runMutation(() =>
        purge.reconcilePurge(fixture.caller, request._id, now),
      );
    }
    expect(result).toBe("completed");
    expect(await fixture.db.get(call._id)).toBeNull();
    await expect(admit()).resolves.toBe("completed");
    expect(await fixture.db.get(sibling._id)).toEqual(sibling);
    expect(await fixture.db.get(removalId)).toMatchObject({ status: "requested" });
  });

  it.each(["RECOVERING", "READY"])(
    "admits the saved ENDED/%s chapter after independent teardown without releasing credit",
    async (status) => {
      const live = await setupRecordingTest();
      const { db, internal, invoke } = live;
      const scheduler = (
        internal as TestContext & {
          scheduler: {
            runAt: (at: number, ref: unknown, args: unknown) => Promise<unknown>;
            runAfter: (delay: number, ref: unknown, args: unknown) => Promise<unknown>;
          };
        }
      ).scheduler;
      scheduler.runAfter = (delay, ref, args) => scheduler.runAt(Date.now() + delay, ref, args);
      const connected = await live.join(await live.claim());
      const nearby = db.asAdult(GUARDIAN_ID, {
        issuer: "https://synthetic.example",
        sid: PHONE_SESSION,
        storytime_reauthenticated_at: Date.now(),
      });
      const verified = await invoke(lobby.verify, nearby, verificationArgs(connected));
      const notice = { ...lobbyCommand(verified), noticeVersion: RECORDING_NOTICE_VERSION };
      await invoke(recordingOps.accept, db.caller, { ...notice, requestId: commandId(301) });
      await invoke(recordingOps.accept, nearby, { ...notice, requestId: commandId(302) });
      const handoff = await invoke(
        recordingOps.confirmHandoff,
        nearby,
        verificationArgs(verified, commandId(303)),
      );
      const closure = await invoke(handoffClosure.claim, internal, {
        intentId: db.tables.handoffClosureIntents[0]._id,
      });
      if (!closure) throw new Error("missing synthetic lobby closure lease");
      await invoke(handoffClosure.settle, internal, { ...closure, roomAbsent: true });
      const prepared = await invoke(chapterMedia.prepare, internal, {
        callId: handoff.callId,
        handoffId: handoff.handoff.handoffId,
        expectedCallVersion: handoff.version,
        expectedAuthorityRevision: handoff.authorityRevision,
      });
      const roomSid = "RM_admission";
      await db.db.patch(db.tables.chapterProvisionIntents[0]._id, {
        status: "COMPLETED",
        operation: "verify",
        chapterRoomName: prepared.chapterRoomName,
        remoteParticipantId: prepared.remoteParticipantId,
        childParticipantId: prepared.childParticipantId,
        supervisorParticipantId: prepared.supervisorParticipantId,
        roomSid,
        attempt: 1,
        completedAt: Date.now(),
      });
      const [targetCall] = db.tables.callSessions;
      const [targetChapter] = db.tables.chapters;
      const startCallVersion = Number(targetCall.version) + 1;
      await db.db.patch(targetCall._id, { status: "ACTIVE", version: startCallVersion });
      await db.db.patch(targetChapter._id, { status: "STORY_ACTIVE" });
      const recordingId = await db.db.insert("chapterRecordings", {
        schemaVersion: 1,
        callId: targetCall._id,
        chapterId: targetChapter._id,
        binding: { ...prepared, roomSid },
        phase: "recording",
        startedAt: ISSUED_AT,
        startCallVersion,
        startAuthorityRevision: targetCall.authorityRevision,
        boundaryVersion: 1,
        version: 1,
        activation: { status: "confirmed" },
      });
      const ledgerId = await db.db.insert("chapterCreditLedger", {
        chapterId: targetChapter._id,
        kind: "RESERVE",
      });
      const reserved = structuredClone(await db.db.get(ledgerId));
      vi.setSystemTime(now);
      const deletionJobId = await db.runMutation(async () => {
        const profileRemovalId = await db.db.insert("dataRemovalRequests", {
          scope: "profile",
          profileId: PROFILE_ID,
          requestedByUserId: OTHER_ID,
          status: "requested",
          requestedAt: now,
        });
        await db.db.patch(PROFILE_ID, { status: "archived", updatedAt: now });
        const id = await db.db.insert("profileDeletionJobs", {
          ...Object.fromEntries(Object.entries(job).filter(([key]) => !key.startsWith("_"))),
          status: "queued",
          attempt: 0,
          version: 1,
          deviceId: live.tabletId,
          removalRequestId: profileRemovalId,
          createdAt: now,
          updatedAt: now,
          notBefore: now,
          heartbeatAt: undefined,
          leaseExpiresAt: undefined,
        });
        const savedJob = await db.db.get(id);
        if (!savedJob) throw new Error("missing saved profile job");
        await shutdownProfileCalls(internal, savedJob, now);
        return id;
      });
      const roomLease = await invoke(chapterShutdown.claim, internal, {
        intentId: db.tables.chapterShutdownIntents[0]._id,
      });
      if (!roomLease) throw new Error("missing synthetic chapter room lease");
      await invoke(chapterShutdown.settle, internal, { ...roomLease, roomAbsent: true });
      const [lobbyReceipt] = db.tables.callShutdownIntents;
      expect(lobbyReceipt.status).toBe("PENDING");
      expect(targetCall.status).toBe("ENDING");
      expect(db.tables.chapterDeletionRequests ?? []).toHaveLength(0);
      const stoppedAt = now + 1;
      vi.setSystemTime(stoppedAt);
      await db.db.patch(recordingId, {
        phase: "stopped",
        stoppedAt,
        revocation: { status: "confirmed", confirmedAt: stoppedAt, requestId: commandId(304) },
      });
      await expect(invoke(finalization.reconcile, internal, { recordingId })).resolves.toBe(
        "ended",
      );
      expect(targetCall).toMatchObject({ status: "ENDED", open: false });
      expect(targetChapter.status).toBe("RECOVERING");
      await db.db.patch(deletionJobId, {
        status: "running",
        attempt: 1,
        version: 2,
        updatedAt: stoppedAt,
        heartbeatAt: stoppedAt,
        notBefore: stoppedAt + 100,
        leaseExpiresAt: stoppedAt + 100,
      });
      const savedJob = await db.db.get(deletionJobId);
      if (!savedJob) throw new Error("missing leased profile job");
      const admitSaved = () =>
        db.runMutation(() => admitProfileChapter(internal, savedJob, targetChapter, stoppedAt));
      await expect(admitSaved()).resolves.toBe("blocked");
      const lobbyLease = await invoke(callShutdown.claim, internal, { intentId: lobbyReceipt._id });
      if (!lobbyLease) throw new Error("missing synthetic lobby shutdown lease");
      await invoke(callShutdown.settle, internal, { ...lobbyLease, roomAbsent: true });
      expect(lobbyReceipt.status).toBe("COMPLETED");
      await db.db.patch(recordingId, { phase: "stopping" });
      await expect(admitSaved()).resolves.toBe("blocked");
      await db.db.patch(recordingId, { phase: "stopped" });
      await db.db.patch(targetChapter._id, { status });
      const shutdownEvidence = structuredClone(db.tables.chapterShutdownIntents);
      await expect(admitSaved()).resolves.toBe("pending");
      expect(targetChapter.status).toBe("DELETING");
      expect(db.tables.chapterShutdownIntents).toEqual(shutdownEvidence);
      expect(db.tables.chapterCreditLedger).toEqual([reserved]);
      expect(await purge.listReadyPurges(internal)).toHaveLength(1);
    },
  );
});
