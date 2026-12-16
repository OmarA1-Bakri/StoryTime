import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCallFixture } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  type TestContext,
} from "./fixtures/invitationDb";

type Fixture = ReturnType<typeof createCallFixture>;
type Snapshot = NonNullable<Awaited<ReturnType<Fixture["db"]["get"]>>>;
const credit = await vi.importActual<{
  reserveChapterCredit(ctx: TestContext, call: Snapshot, now: number): Promise<boolean>;
  releaseChapterCredit(ctx: TestContext, call: Snapshot, now: number): Promise<boolean>;
  releaseProfileCancellationCredit(
    ctx: TestContext,
    call: Snapshot,
    job: Snapshot,
    now: number,
  ): Promise<boolean>;
}>("../../../convex/lib/chapterCredits");

const now = ISSUED_AT + 100;
const callId = "profile-cancellation-call";
const chapterId = "profile-cancellation-chapter";
let fixture: Fixture;
let jobId: string;
let removalId: string;

async function read(id: string) {
  const row = await fixture.db.get(id);
  if (!row) throw new Error(`Missing fixture row ${id}`);
  return { ...row };
}

async function release(call?: Snapshot, job?: Snapshot, timestamp = now) {
  const callSnapshot = call ?? (await read(callId));
  const jobSnapshot = job ?? (await read(jobId));
  return fixture.runMutation(() =>
    credit.releaseProfileCancellationCredit(fixture.caller, callSnapshot, jobSnapshot, timestamp),
  );
}

beforeEach(async () => {
  vi.stubEnv("APP_ENV", "test");
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("synthetic suite has no network")));
  fixture = createCallFixture();
  fixture.tables.chapters.push({
    _id: chapterId,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    status: "DRAFT",
    version: 1,
  });
  fixture.tables.callSessions.push({
    _id: callId,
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
    createdAt: ISSUED_AT,
  });
  const openCall = await read(callId);
  await expect(
    fixture.runMutation(() => credit.reserveChapterCredit(fixture.caller, openCall, ISSUED_AT)),
  ).resolves.toBe(true);

  await fixture.db.patch(PROFILE_ID, { status: "archived" });
  removalId = await fixture.db.insert("dataRemovalRequests", {
    profileId: PROFILE_ID,
    requestedByUserId: GUARDIAN_ID,
    scope: "profile",
    status: "requested",
    requestedAt: now,
  });
  jobId = await fixture.db.insert("profileDeletionJobs", {
    schemaVersion: 1,
    environment: "test",
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    requestedByUserId: GUARDIAN_ID,
    deviceId: "deletion-device",
    requestId: "d6ad2996-2f01-4569-948c-6cce73eb1bc2",
    removalRequestId: removalId,
    status: "queued",
    version: 1,
    attempt: 0,
    createdAt: now,
    updatedAt: now,
    notBefore: now,
  });
  await fixture.db.patch(callId, {
    status: "CANCELLED",
    open: false,
    version: 2,
    authorityRevision: 2,
    updatedAt: now,
  });
  await fixture.db.patch(chapterId, { status: "CANCELLED", version: 2, updatedAt: now });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("unused credit during profile cancellation", () => {
  it("releases the exact reservation once with the profile hold already in place", async () => {
    const call = await read(callId);
    await expect(credit.releaseChapterCredit(fixture.caller, call, now)).resolves.toBe(false);
    const [reservation] = fixture.tables.chapterCreditLedger;
    await expect(release()).resolves.toBe(true);
    expect(fixture.tables.chapterCreditLedger).toMatchObject([
      { _id: reservation._id, kind: "RESERVE" },
      {
        kind: "RELEASE",
        reservationId: reservation._id,
        chapterId,
        callId,
        profileId: PROFILE_ID,
        legacyPlanId: "entitlement-owner",
      },
    ]);
    expect(fixture.tables.chapterCreditAccounts).toMatchObject([
      { reserved: 0, released: 1, consumed: 0 },
    ]);
    expect(fixture.tables.entitlements).toMatchObject([{ remainingAdventureCredits: 1 }]);

    const snapshot = fixture.storedJson();
    await expect(release()).resolves.toBe(true);
    expect(fixture.storedJson()).toBe(snapshot);
  });

  it.each([
    ["competing chapter removal", "chapterDeletionRequests", { chapterId }],
    [
      "competing account removal",
      "dataRemovalRequests",
      {
        scope: "account",
        requestedByUserId: OWNER_ID,
      },
    ],
    [
      "competing profile removal",
      "dataRemovalRequests",
      {
        scope: "profile",
        profileId: PROFILE_ID,
        status: "completed",
      },
    ],
    ["recording", "chapterRecordings", { chapterId, callId, phase: "stopped" }],
    ["capture intent", "chapterCaptureIntents", { chapterId }],
    ["captured segment", "chapterSegments", { "chapter.chapterId": chapterId }],
    ["submitted work", "chapterTurns", { chapterId }],
  ] as const)("rejects %s without ledger writes", async (_label, table, row) => {
    await fixture.db.insert(table, row);
    const snapshot = fixture.storedJson();
    await expect(release()).resolves.toBe(false);
    expect(fixture.storedJson()).toBe(snapshot);
  });

  it("allows a sibling removal to coexist but rejects a sibling job as authority", async () => {
    const siblingRemoval = await fixture.db.insert("dataRemovalRequests", {
      ...(await read(removalId)),
      _id: "sibling-removal",
      profileId: SECOND_PROFILE_ID,
    });
    const siblingJobId = await fixture.db.insert("profileDeletionJobs", {
      ...(await read(jobId)),
      _id: "sibling-job",
      profileId: SECOND_PROFILE_ID,
      removalRequestId: siblingRemoval,
    });
    const snapshot = fixture.storedJson();
    await expect(release(await read(callId), await read(siblingJobId))).resolves.toBe(false);
    expect(fixture.storedJson()).toBe(snapshot);
    await expect(release()).resolves.toBe(true);
  });

  it("rejects a stale creation time and a spoofed job snapshot", async () => {
    const call = await read(callId);
    const job = await read(jobId);
    const snapshot = fixture.storedJson();
    await expect(release(call, job, now + 1)).resolves.toBe(false);
    await expect(release(call, { ...job, removalRequestId: "forged-removal" })).resolves.toBe(
      false,
    );
    await expect(release({ ...call, version: 1 }, job)).resolves.toBe(false);
    expect(fixture.storedJson()).toBe(snapshot);
  });

  it("uses the persisted call creation time to bind the cancellation", async () => {
    const staleSnapshot = await read(callId);
    await fixture.db.patch(callId, { createdAt: now + 1 });
    const snapshot = fixture.storedJson();
    await expect(release(staleSnapshot)).resolves.toBe(false);
    expect(fixture.storedJson()).toBe(snapshot);
  });

  it.each([
    ["open call", callId, { open: true }],
    ["non-cancelled chapter", chapterId, { status: "FAILED_TERMINAL" }],
    ["processed job", "job", { version: 2, attempt: 1 }],
    ["non-profile removal", "removal", { scope: "session" }],
    ["malformed reservation", "reserve", { operationKey: "reserve:unrelated" }],
  ] as const)("rejects %s without writes", async (_label, target, fields) => {
    const ids: Record<string, string> = {
      job: jobId,
      removal: removalId,
      reserve: fixture.tables.chapterCreditLedger[0]._id,
    };
    const id = ids[target] ?? target;
    await fixture.db.patch(id, fields);
    const snapshot = fixture.storedJson();
    await expect(release()).resolves.toBe(false);
    expect(fixture.storedJson()).toBe(snapshot);
  });
});
