import { issueRecentAuthProof } from "@storytime/validators";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChapterDeletionStatus } from "../../../packages/validators/src/chapterDeletion";
import type {
  ChapterPurgeOutcome,
  chapterPurgeClaimSchema,
  chapterPurgeFenceSchema,
} from "../../../packages/validators/src/chapterPurge";
import { CALLER_SESSION, createCallFixture } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  identityFor,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  PROFILE_ID,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: convex.internalMutationGeneric,
    internalQuery: convex.internalQueryGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

type Handler<Args, Result = unknown> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Result>;
};
type Target = { deletionId: string };
type Fence = ReturnType<typeof chapterPurgeFenceSchema.parse>;
type Claim = ReturnType<typeof chapterPurgeClaimSchema.parse>;
const credit = await vi.importActual<{
  reserveRecordedChapter: Handler<{ callId: string }, boolean>;
  consumeStoppedChapter: Handler<{ callId: string }, boolean>;
  releaseCancelledChapter: Handler<{ callId: string }, boolean>;
  reconcileOwner: Handler<{ ownerUserId: string }>;
}>("../../../convex/chapterCredits");
const deletion = await vi.importActual<{
  requestChapterDeletion: Handler<
    {
      chapterId: string;
      requestId: string;
      recentAuthProof: string;
    },
    ChapterDeletionStatus
  >;
}>("../../../convex/chapterDeletion");
const purge = await vi.importActual<{
  reconcile: Handler<Target, string>;
  claim: Handler<Target & { captureEnabled: boolean }, Claim | null>;
  authorize: Handler<{ fence: Fence; versionId: null }, boolean>;
  commit: Handler<{ fence: Fence; outcome: ChapterPurgeOutcome; sha256?: string }, string>;
}>("../../../convex/chapterPurge");
const devices = await vi.importActual<{
  register: Handler<{ environment: "test"; platform: "web" }>;
}>("../../../convex/devices");

const chapterId = "credit-chapter";
const callId = "credit-call";
const segmentId = "credit-segment";
const issuer = "https://synthetic.example";
const secret = "synthetic-credit-deletion-reverification-secret";
const sha256 = "de".repeat(32);
const objectKey = "chapter-egress/v1/test/child-video/synthetic-EG_x.mp4";
let fixture: ReturnType<typeof createCallFixture>;
let recordingId: string;

const run = <Args, Result>(handler: Handler<Args, Result>, args: Args) =>
  fixture.runMutation(() => handler._handler(fixture.caller, args));
const reconcile = (ownerUserId = OWNER_ID) =>
  credit.reconcileOwner._handler(fixture.caller, { ownerUserId });

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("synthetic suite has no network")));
  for (const [key, value] of Object.entries({
    APP_ENV: "test",
    CLERK_JWT_ISSUER_DOMAIN: issuer,
    STORYTIME_REAUTH_SECRET: secret,
    VPC_PROVIDER: "mock",
    STORYTIME_CONSENT_NOTICE_VERSION: "notice-call",
    STORYTIME_CONSENT_TERMS_VERSION: "terms-call",
    STORYTIME_CONSENT_PRIVACY_VERSION: "privacy-call",
  })) {
    vi.stubEnv(key, value);
  }
  fixture = createCallFixture();
  fixture.tables.chapters.push({
    _id: chapterId,
    schemaVersion: 1,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    status: "DRAFT",
    version: 1,
  });
  fixture.tables.callSessions.push({
    _id: callId,
    schemaVersion: 1,
    environment: "test",
    chapterId,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    callerAdultId: OWNER_ID,
    recipientAdultId: GUARDIAN_ID,
    status: "HANDOFF_CONFIRMED",
    open: true,
    version: 1,
    authorityRevision: 1,
  });
  fixture.tables.entitlements.push({
    _id: "unrelated-entitlement",
    userId: OTHER_ID,
    active: true,
    remainingAdventureCredits: 2,
  });
  for (const grant of fixture.tables.consentGrants) {
    grant.scopes = ["child_session", "chapter_capture", "private_replay"];
  }
  Object.assign(fixture.db, {
    normalizeId: (table: string, id: string) =>
      fixture.tables[table]?.some((row) => row._id === id) ? id : null,
  });
  await run(devices.register, { environment: "test", platform: "web" });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function deletionCommand() {
  const payload = { chapterId, requestId: "credit-delete" };
  const recentAuthProof = await issueRecentAuthProof({
    key: secret,
    identity: { issuer, subject: identityFor(OWNER_ID).subject, sid: CALLER_SESSION },
    action: "chapterDeletion:requestChapterDeletion",
    environment: "test",
    payload,
    claims: { fva: [0, -1], iat: ISSUED_AT / 1_000 - 1, exp: ISSUED_AT / 1_000 + 120 },
    nowMs: Date.now(),
  });
  if (!recentAuthProof) throw new Error("Could not issue synthetic recent-auth proof");
  return { ...payload, recentAuthProof };
}

async function recordCapture() {
  const scope = { chapterId, callId, environment: "test" };
  const binding = { ...scope, chapterRoomName: "credit-room", roomSid: "RM_credit" };
  await fixture.db.patch(chapterId, { version: 2, status: "FINALIZING" });
  await fixture.db.patch(callId, { version: 2, status: "ENDING" });
  recordingId = await fixture.db.insert("chapterRecordings", {
    ...scope,
    binding,
    phase: "stopping",
    version: 1,
  });
  await fixture.db.insert("chapterCaptureIntents", {
    chapterId,
    recordingId,
    segmentId,
    writeUntil: ISSUED_AT,
    // The shared database fixture projects index keys as top-level properties.
    "manifest.environment": "test",
    "manifest.objectKey": objectKey,
    manifest: {
      ...scope,
      familyId: FAMILY_ID,
      recordingId,
      segmentId,
      objectKey,
      egressId: "EG_x",
      expectation: { sha256, sizeBytes: 300 },
    },
  });
}

async function confirmTeardown() {
  // Seed trusted provider teardown evidence at the boundary. The purge mutations consume it.
  await fixture.db.patch(callId, { version: 3, status: "ENDED", open: false });
  await fixture.db.patch(recordingId, {
    phase: "stopped",
    revocation: { status: "confirmed" },
  });
  await fixture.db.insert("chapterShutdownIntents", {
    chapterId,
    callId,
    environment: "test",
    chapterRoomName: "credit-room",
    roomSid: "RM_credit",
    status: "COMPLETED",
    roomAbsentConfirmedAt: Date.now(),
  });
}

async function completePurge(deletionId: string) {
  const target = { deletionId };
  const receipts: string[] = [];
  for (let pass = 0; pass < 64; pass++) {
    vi.setSystemTime(ISSUED_AT + pass + 1);
    if ((await run(purge.reconcile, target)) === "completed") {
      expect(receipts).toEqual(["object", "capture_probe", "capture"]);
      return;
    }
    const claim = await run(purge.claim, { ...target, captureEnabled: true });
    if (!claim) continue;
    const { fence } = claim;
    receipts.push(claim.target.kind);
    if (claim.target.kind === "capture_probe") {
      await expect(run(purge.commit, { fence, outcome: "provider_final", sha256 })).resolves.toBe(
        "committed",
      );
    } else {
      await expect(run(purge.authorize, { fence, versionId: null })).resolves.toBe(true);
      const outcome = claim.target.kind === "object" ? "absent" : "deleted";
      await expect(run(purge.commit, { fence, outcome })).resolves.toBe("committed");
    }
  }
  const { step, hold } = fixture.tables.chapterPurgeProgress[0] ?? {};
  throw new Error(
    `Synthetic purge stalled at ${step}/${hold} after receipts ${receipts.join(",")}`,
  );
}

describe("chapter credit reconciliation across deletion", () => {
  it("accepts an active call with an open reservation", async () => {
    await expect(run(credit.reserveRecordedChapter, { callId })).resolves.toBe(true);
    await fixture.db.patch(chapterId, { status: "RECORDING_STARTING" });
    await fixture.db.patch(callId, { status: "ACTIVE" });
    await expect(reconcile()).resolves.toMatchObject({
      ok: true,
      reserved: 1,
      available: 0,
      orphanedReservations: [],
    });
  });

  it.each(["before teardown", "after teardown"])(
    "reports an unresolved reservation when quarantine commits %s and purge erases the call",
    async (order) => {
      await expect(run(credit.reserveRecordedChapter, { callId })).resolves.toBe(true);
      await recordCapture();
      await expect(reconcile()).resolves.toMatchObject({ ok: true, reserved: 1, available: 0 });
      if (order === "after teardown") await confirmTeardown();
      const args = await deletionCommand();
      const result = await run(deletion.requestChapterDeletion, args);
      expect(result.status).toBe("quarantined");
      await expect(run(deletion.requestChapterDeletion, args)).resolves.toEqual(result);
      if (order === "before teardown") await confirmTeardown();
      const { _id: deletionId } = fixture.tables.chapterDeletionRequests[0];
      await expect(run(credit.consumeStoppedChapter, { callId })).resolves.toBe(false);
      await expect(run(credit.releaseCancelledChapter, { callId })).resolves.toBe(false);
      await expect(reconcile()).resolves.toMatchObject({
        ok: false,
        issues: ["orphaned_reservation"],
        orphanedReservations: [
          {
            reservationId: fixture.tables.chapterCreditLedger[0]._id,
            reason: "chapter_quarantined",
          },
        ],
      });
      await completePurge(deletionId);
      await expect(run(purge.reconcile, { deletionId })).resolves.toBe("completed");
      await expect(run(deletion.requestChapterDeletion, args)).resolves.toMatchObject({
        status: "completed",
      });
      expect(await fixture.db.get(callId)).toBeNull();
      expect(await fixture.db.get(recordingId)).toBeNull();
      expect(fixture.tables.chapterCaptureIntents).toEqual([]);

      const snapshot = fixture.storedJson();
      const finding = {
        ok: false,
        reserved: 1,
        consumed: 0,
        released: 0,
        refunded: 0,
        grantedRemaining: 1,
        available: 0,
        issues: ["orphaned_reservation"],
        orphanedReservations: [
          { reservationId: fixture.tables.chapterCreditLedger[0]._id, reason: "chapter_deleted" },
        ],
      };
      await expect(reconcile()).resolves.toMatchObject(finding);
      await expect(reconcile()).resolves.toMatchObject(finding);
      await expect(reconcile(OTHER_ID)).resolves.toMatchObject({
        ok: true,
        available: 2,
        orphanedReservations: [],
      });
      expect(fixture.storedJson()).toBe(snapshot);
    },
  );

  it("keeps a previously consumed retained chapter reconciled after quarantine and purge", async () => {
    await expect(run(credit.reserveRecordedChapter, { callId })).resolves.toBe(true);
    await recordCapture();
    await confirmTeardown();
    vi.setSystemTime(ISSUED_AT + 1);
    await fixture.db.patch(chapterId, { status: "STOPPED", version: 3 });
    // Start from the persisted settlement checkpoint produced by retained-chapter finalization.
    const {
      _id: reservationId,
      _creationTime,
      ...reservation
    } = fixture.tables.chapterCreditLedger[0];
    const ledgerId = await fixture.db.insert("chapterCreditLedger", {
      ...reservation,
      kind: "CONSUME",
      operationKey: `consume:${chapterId}`,
      reservationId,
      createdAt: Date.now(),
      evidence: {
        kind: "consume",
        callVersion: 3,
        chapterVersion: 3,
        recordingVersion: 1,
        retainedSegments: 4,
        evidenceTruncated: false,
        grantedRemainingBefore: 1,
      },
    });
    await fixture.db.patch(fixture.tables.chapterCreditAccounts[0]._id, {
      reserved: 0,
      consumed: 1,
      lastLedgerId: ledgerId,
      version: 2,
      updatedAt: Date.now(),
    });
    await fixture.db.patch("entitlement-owner", { remainingAdventureCredits: 0 });

    await expect(
      run(deletion.requestChapterDeletion, await deletionCommand()),
    ).resolves.toMatchObject({
      status: "quarantined",
    });
    const healthy = {
      ok: true,
      issues: [],
      orphanedReservations: [],
      reserved: 0,
      consumed: 1,
      available: 0,
    };
    await expect(reconcile()).resolves.toMatchObject(healthy);
    await completePurge(fixture.tables.chapterDeletionRequests[0]._id);
    expect(await fixture.db.get(callId)).toBeNull();
    await expect(reconcile()).resolves.toMatchObject(healthy);
  });
});
