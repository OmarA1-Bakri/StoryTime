import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { betaContext, GRANT_END, loadBetaHandlers } from "./fixtures/betaGrants";
import { createCallFixture } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  type Database,
  type Row,
} from "./fixtures/invitationDb";

/**
 * Synthetic ST entitlement-credit ledger evidence.
 *
 * These tests drive the real `convex/lib/chapterCredits.ts` helpers with the canonical in-memory
 * fixture. `fixture.runMutation` serializes concurrent callers the way a Convex mutation does and
 * restores the whole table snapshot on a throw, so duplicate, concurrent, stale, rollback and
 * settlement cases are deterministic with controlled time and no sleeps or provider calls.
 *
 * The module is imported with `vi.importActual` and a local structural type (the established repo
 * pattern) so the web typecheck does not depend on generated Convex table declarations.
 */

type MutationContext = { db: Database };
type RefundArgs = { callId: string; policyOperationId: string; reason: string };
type Reconciliation = {
  ok: boolean;
  ownerUserId: string;
  grantedRemaining: number | null;
  reserved: number;
  consumed: number;
  released: number;
  refunded: number;
  available: number | null;
  expected: {
    reserved: number;
    consumed: number;
    released: number;
    refunded: number;
  } | null;
  issues: string[];
  orphanedReservations: { reservationId: string; reason: string }[];
};
type CreditLedgerModule = {
  reserveChapterCredit: (ctx: MutationContext, call: Row, now: number) => Promise<boolean>;
  consumeChapterCredit: (ctx: MutationContext, call: Row, now: number) => Promise<boolean>;
  releaseChapterCredit: (ctx: MutationContext, call: Row, now: number) => Promise<boolean>;
  refundChapterCredit: (ctx: MutationContext, args: RefundArgs, now: number) => Promise<boolean>;
  chapterCreditAvailable: (ctx: MutationContext, ownerUserId: string) => Promise<number | null>;
  hasOpenChapterCreditReservation: (
    ctx: MutationContext,
    call: { _id: string; chapterId: string; environment: string },
  ) => Promise<boolean>;
  reconcileOwnerChapterCredits: (
    ctx: MutationContext,
    ownerUserId: string,
  ) => Promise<Reconciliation>;
};

const credits = await vi.importActual<CreditLedgerModule>("../../../convex/lib/chapterCredits");
const beta = await loadBetaHandlers();

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: convex.internalMutationGeneric,
    internalQuery: convex.internalQueryGeneric,
  };
});

type CreditHandler<Args> = { _handler: (ctx: MutationContext, args: Args) => Promise<boolean> };
const creditCommands = await vi.importActual<{
  reserveRecordedChapter: CreditHandler<{ callId: string }>;
  releaseCancelledChapter: CreditHandler<{ callId: string }>;
  refundPolicyOperation: CreditHandler<RefundArgs>;
}>("../../../convex/chapterCredits");

const CALL_ID = "call-credit";
const SECOND_CALL_ID = "call-credit-second";
const CHAPTER_ID = "chapter-credit";
const SECOND_CHAPTER_ID = "chapter-credit-second";
const RECORDING_ID = "recording-credit";
const DEVICE_ID = "device-credit";
const POLICY_ID = "policy-operation-0001";
const SECOND_POLICY_ID = "policy-operation-0002";

type Fixture = ReturnType<typeof createCallFixture>;

function callRow(overrides: Partial<Row> = {}): Row {
  return {
    _id: CALL_ID,
    schemaVersion: 1,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    chapterId: CHAPTER_ID,
    environment: "test",
    callerAdultId: OWNER_ID,
    recipientAdultId: GUARDIAN_ID,
    callerDeviceId: DEVICE_ID,
    consentGrantId: "verified-grant",
    consentGrantVersion: 2,
    status: "HANDOFF_CONFIRMED",
    open: true,
    version: 4,
    authorityRevision: 1,
    expiresAt: ISSUED_AT + 600_000,
    createdAt: ISSUED_AT,
    updatedAt: ISSUED_AT,
    ...overrides,
  };
}

function chapterRow(overrides: Partial<Row> = {}): Row {
  return {
    _id: CHAPTER_ID,
    schemaVersion: 1,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    status: "DRAFT",
    version: 1,
    createdAt: ISSUED_AT,
    updatedAt: ISSUED_AT,
    ...overrides,
  };
}

function recordingRow(overrides: Partial<Row> = {}): Row {
  return {
    _id: RECORDING_ID,
    schemaVersion: 1,
    callId: CALL_ID,
    chapterId: CHAPTER_ID,
    boundaryVersion: 1,
    phase: "stopped",
    remoteParticipantSid: "PA_remote0001",
    childParticipantSid: "PA_child00001",
    binding: {
      environment: "test",
      callId: CALL_ID,
      chapterId: CHAPTER_ID,
      authorityRevision: 1,
      chapterRoomName: "st-chapter-test-0000000000000000000000000000000000000000",
      roomSid: "RM_credit",
      remoteParticipantId: "chapter-remote-0000000000000000000000000000000000000000",
      childParticipantId: "chapter-child-00000000000000000000000000000000000000000",
      supervisorParticipantId: "nearby-00000000000000000000000000000000000000000",
    },
    startedAt: ISSUED_AT,
    startCallVersion: 4,
    startAuthorityRevision: 1,
    stoppedAt: ISSUED_AT + 60_000,
    version: 3,
    activation: {
      requestId: "activation-credit",
      status: "confirmed",
      attempt: 1,
      dueAt: ISSUED_AT,
      confirmedAt: ISSUED_AT,
    },
    ...overrides,
  };
}

function segmentRow(overrides: Partial<Row> = {}): Row {
  return {
    _id: "segment-credit-1",
    schemaVersion: 1,
    recordingId: RECORDING_ID,
    chapter: { _id: CHAPTER_ID },
    role: "remote",
    source: "camera",
    participantSid: "PA_remote0001",
    trackSid: "TR_credit",
    segmentIndex: 0,
    publishedAt: ISSUED_AT,
    stopRequested: true,
    open: false,
    startDispatched: true,
    confirmedAt: ISSUED_AT,
    observation: {
      egressId: "EG_credit",
      phase: "stopped",
      objectKeyPrefix: "private/credit",
      outputPath: "private/credit/out.mp4",
      objectKey: "private/credit/out.mp4",
      file: { sizeBytes: 2048, durationMs: 4_000 },
    },
    attempt: 1,
    failures: 0,
    lateRecoveryUsed: false,
    ...overrides,
  };
}

function createCreditFixture(options: { remaining?: number; active?: boolean } = {}): Fixture {
  const fixture = createCallFixture();
  fixture.tables.entitlements = [
    {
      _id: "entitlement-owner",
      userId: OWNER_ID,
      plan: "family",
      storageLimitBytes: 1_000_000,
      weeklyAdventureCredits: 1,
      remainingAdventureCredits: options.remaining ?? 1,
      visualTier: "basic",
      canDownload: false,
      canCloudBackup: false,
      canRemaster: false,
      active: options.active ?? true,
      provider: "manual",
      updatedAt: ISSUED_AT,
    },
  ];
  fixture.tables.callSessions = [callRow()];
  fixture.tables.chapters = [chapterRow()];
  fixture.tables.chapterRecordings = [];
  fixture.tables.chapterSegments = [];
  fixture.tables.chapterCreditAccounts = [];
  fixture.tables.chapterCreditLedger = [];
  fixture.tables.chapterCreditPolicyOperations = [];
  fixture.tables.dataRemovalRequests = [];
  fixture.tables.auditLogs = [];
  return fixture;
}

let fixture: Fixture;

beforeEach(() => {
  vi.stubEnv("APP_ENV", "test");
  fixture = createCreditFixture();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function context(): MutationContext {
  return { db: fixture.db };
}

function call(id = CALL_ID): Row {
  const row = (fixture.tables.callSessions ?? []).find((entry) => entry._id === id);
  if (!row) throw new Error(`missing synthetic call ${id}`);
  return row;
}

function chapter(id = CHAPTER_ID): Row {
  const row = (fixture.tables.chapters ?? []).find((entry) => entry._id === id);
  if (!row) throw new Error(`missing synthetic chapter ${id}`);
  return row;
}

function plan(): Row {
  const row = (fixture.tables.entitlements ?? [])[0];
  if (!row) throw new Error("missing synthetic entitlement");
  return row;
}

function account(): Row | null {
  return (fixture.tables.chapterCreditAccounts ?? [])[0] ?? null;
}

function entries(): Row[] {
  return fixture.tables.chapterCreditLedger ?? [];
}

function addSecondChapterContext() {
  fixture.tables.chapters = [
    chapter(),
    chapterRow({ _id: SECOND_CHAPTER_ID, profileId: SECOND_PROFILE_ID }),
  ];
  fixture.tables.callSessions = [
    call(),
    callRow({
      _id: SECOND_CALL_ID,
      chapterId: SECOND_CHAPTER_ID,
      profileId: SECOND_PROFILE_ID,
    }),
  ];
}

async function reserve(id = CALL_ID): Promise<boolean> {
  return await fixture.runMutation(() =>
    credits.reserveChapterCredit(context(), call(id), ISSUED_AT),
  );
}

function stopChapter(id = CHAPTER_ID) {
  const row = chapter(id);
  row.status = "STOPPED";
  row.version = (row.version as number) + 1;
  row.updatedAt = ISSUED_AT;
  const boundCall = (fixture.tables.callSessions ?? []).find((entry) => entry.chapterId === id);
  if (boundCall) {
    boundCall.status = "ENDED";
    boundCall.open = false;
    boundCall.version = Number(boundCall.version) + 1;
  }
}

// The ledger unit tests start from the coordinator's persisted contract. The full evidence,
// teardown and transaction are exercised through real handlers in chapter-finalization.test.ts.
function seedSealedBoundary() {
  const stopped = recordingRow();
  fixture.tables.chapterRecordings = [stopped];
  fixture.tables.chapterReplayBoundaries = [
    {
      _id: "boundary-credit",
      environment: call().environment,
      familyId: FAMILY_ID,
      profileId: PROFILE_ID,
      chapterId: CHAPTER_ID,
      callId: CALL_ID,
      callVersion: call().version,
      authorityRevision: call().authorityRevision,
      chapterVersion: chapter().version,
      recordingId: RECORDING_ID,
      recordingVersion: stopped.version,
      startedAt: stopped.startedAt,
      stoppedAt: stopped.stoppedAt,
      ledger: {
        closedSequence: 8,
        events: Array.from({ length: 8 }, (_, i) => ({ sequence: i + 1 })),
      },
      inputs: Array.from({ length: 4 }, (_, i) => ({ segmentId: `segment-credit-${i}` })),
    },
  ];
  fixture.tables.chapterCompositionOutbox = [
    {
      _id: "composition-credit",
      boundaryId: "boundary-credit",
      chapterId: CHAPTER_ID,
      kind: "COMPOSE_REPLAY",
      status: "PENDING",
      idempotencyKey: `compose:${CHAPTER_ID}:1`,
    },
  ];
}

function cancelChapter(id = CHAPTER_ID) {
  const row = chapter(id);
  row.status = "CANCELLED";
  row.version = (row.version as number) + 1;
  row.updatedAt = ISSUED_AT;
  const boundCall = (fixture.tables.callSessions ?? []).find((entry) => entry.chapterId === id);
  if (boundCall) {
    boundCall.status = "CANCELLED";
    boundCall.open = false;
    boundCall.version = (boundCall.version as number) + 1;
    boundCall.updatedAt = ISSUED_AT;
  }
}

async function consume(id = CALL_ID): Promise<boolean> {
  return await fixture.runMutation(() =>
    credits.consumeChapterCredit(context(), call(id), ISSUED_AT),
  );
}

async function release(id = CALL_ID): Promise<boolean> {
  return await fixture.runMutation(() =>
    credits.releaseChapterCredit(context(), call(id), ISSUED_AT),
  );
}

async function refund(
  reason = "provider_failure",
  policyOperationId = POLICY_ID,
  callId = CALL_ID,
): Promise<boolean> {
  return await fixture.runMutation(() =>
    credits.refundChapterCredit(context(), { callId, policyOperationId, reason }, ISSUED_AT),
  );
}

async function consumedChapter() {
  expect(await reserve()).toBe(true);
  stopChapter();
  seedSealedBoundary();
  expect(await consume()).toBe(true);
}

describe("grant-bound chapter lifecycle", () => {
  const scope = { familyId: FAMILY_ID, ownerUserId: OWNER_ID, environment: "test" };

  async function issue(operationId = "grant-issue-first", expiresAt = GRANT_END) {
    const result = await fixture.runMutation(() =>
      beta.issue._handler(betaContext(fixture.db), {
        ...scope,
        operationId,
        expiresAt,
        credits: 1,
        storageLimitBytes: 1_000_000,
      }),
    );
    expect(result).toMatchObject({ status: "active", version: 1 });
    return result!.grantId;
  }

  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(ISSUED_AT);
  });

  it("releases the original hold after expiry and leaves its replacement untouched", async () => {
    const grantId = await issue();
    addSecondChapterContext();
    expect(await reserve()).toBe(true);
    expect(await reserve()).toBe(true);
    expect(await reserve(SECOND_CALL_ID)).toBe(false);
    expect(await credits.chapterCreditAvailable(context(), OWNER_ID)).toBeNull();
    vi.mocked(Date.now).mockReturnValue(GRANT_END);
    expect(
      await fixture.runMutation(() =>
        credits.reserveChapterCredit(context(), call(SECOND_CALL_ID), GRANT_END),
      ),
    ).toBe(false);
    const replacement = await issue("grant-issue-second", GRANT_END + 60_000);
    cancelChapter();
    const settle = () =>
      fixture.runMutation(() =>
        creditCommands.releaseCancelledChapter._handler(context(), { callId: CALL_ID }),
      );
    expect(await settle()).toBe(true);
    expect(await settle()).toBe(true);
    expect(entries().map(({ kind, grantId }) => [kind, grantId])).toEqual([
      ["RESERVE", grantId],
      ["RELEASE", grantId],
    ]);
    expect(fixture.tables.betaGrants).toMatchObject([
      { _id: grantId, status: "expired", reserved: 0, released: 1, remainingAdventureCredits: 1 },
      {
        _id: replacement,
        status: "active",
        reserved: 0,
        released: 0,
        remainingAdventureCredits: 1,
      },
    ]);
    expect(plan().remainingAdventureCredits).toBe(1);
  });

  it("consumes and refunds a revoked grant after the replacement holds its last credit", async () => {
    const grantId = await issue();
    addSecondChapterContext();
    expect(await reserve()).toBe(true);
    const revoked = await fixture.runMutation(() =>
      beta.revoke._handler(betaContext(fixture.db), {
        ...scope,
        grantId,
        operationId: "grant-revoke-first",
        expectedVersion: 1,
      }),
    );
    expect(revoked).toMatchObject({ status: "revoked" });
    expect(await reserve(SECOND_CALL_ID)).toBe(false);
    const replacement = await issue("grant-issue-second");
    expect(await reserve(SECOND_CALL_ID)).toBe(true);
    stopChapter();
    seedSealedBoundary();
    expect(await consume()).toBe(true);
    expect(await consume()).toBe(true);
    const refundRevoked = () =>
      fixture.runMutation(() =>
        creditCommands.refundPolicyOperation._handler(context(), {
          callId: CALL_ID,
          reason: "provider_failure",
          policyOperationId: POLICY_ID,
        }),
      );
    expect(await refundRevoked()).toBe(true);
    expect(await refundRevoked()).toBe(true);
    expect(fixture.tables.betaGrants).toMatchObject([
      {
        _id: grantId,
        status: "revoked",
        reserved: 0,
        consumed: 0,
        refunded: 1,
        remainingAdventureCredits: 1,
      },
      {
        _id: replacement,
        status: "active",
        reserved: 1,
        consumed: 0,
        refunded: 0,
        remainingAdventureCredits: 1,
      },
    ]);
    expect(
      entries()
        .filter((entry) => entry.callId === CALL_ID)
        .map((entry) => entry.grantId),
    ).toEqual([grantId, grantId, grantId]);
    expect(await credits.reconcileOwnerChapterCredits(context(), OWNER_ID)).toMatchObject({
      ok: true,
      grants: [
        { grantId, expected: { reserved: 0, consumed: 0, refunded: 1 }, issues: [] },
        { grantId: replacement, expected: { reserved: 1, consumed: 0, refunded: 0 }, issues: [] },
      ],
    });
    fixture.tables.betaGrants[0].remainingAdventureCredits = 2;
    expect(await credits.reconcileOwnerChapterCredits(context(), OWNER_ID)).toMatchObject({
      ok: false,
      issues: ["grant_drift"],
    });
    expect(plan().remainingAdventureCredits).toBe(1);
  });

  it("rolls back a failed reservation, serializes contention and rejects misbound funding", async () => {
    await issue();
    addSecondChapterContext();
    const before = fixture.snapshot();
    await expect(
      fixture.runMutation(async () => {
        expect(await credits.reserveChapterCredit(context(), call(), ISSUED_AT)).toBe(true);
        throw new Error("synthetic transaction rollback");
      }),
    ).rejects.toThrow("synthetic transaction rollback");
    expect(fixture.snapshot()).toEqual(before);
    const reserveRecorded = (callId: string) =>
      fixture.runMutation(() =>
        creditCommands.reserveRecordedChapter._handler(context(), { callId }),
      );
    expect(await Promise.all([reserveRecorded(CALL_ID), reserveRecorded(SECOND_CALL_ID)])).toEqual([
      true,
      false,
    ]);
    fixture.tables.betaGrants[0].familyId = "foreign-family";
    expect(
      await credits.hasOpenChapterCreditReservation(context(), {
        _id: CALL_ID,
        chapterId: CHAPTER_ID,
        environment: "test",
      }),
    ).toBe(false);
    cancelChapter();
    expect(await release()).toBe(false);
  });
});

describe("reserveChapterCredit", () => {
  it("reserves the final credit, measures the hold and replays idempotently", async () => {
    expect(await reserve()).toBe(true);
    expect(await reserve()).toBe(true);

    expect(entries()).toHaveLength(1);
    expect(entries()[0]).toMatchObject({
      kind: "RESERVE",
      quantity: 1,
      ownerUserId: OWNER_ID,
      chapterId: CHAPTER_ID,
      callId: CALL_ID,
      operationKey: `reserve:${CHAPTER_ID}`,
    });
    expect(account()).toMatchObject({
      ownerUserId: OWNER_ID,
      reserved: 1,
      consumed: 0,
      released: 0,
      refunded: 0,
    });
    expect(plan().remainingAdventureCredits).toBe(1);
    expect(await credits.chapterCreditAvailable(context(), OWNER_ID)).toBe(0);
  });

  it("keeps the current call authorized on its final reserved credit", async () => {
    const held = () =>
      fixture.runMutation(() =>
        credits.hasOpenChapterCreditReservation(context(), {
          _id: call()._id as string,
          chapterId: call().chapterId as string,
          environment: call().environment as string,
        }),
      );

    expect(await held()).toBe(false);
    await reserve();
    expect(await held()).toBe(true);

    const foreignCall = fixture.runMutation(() =>
      credits.hasOpenChapterCreditReservation(context(), {
        _id: SECOND_CALL_ID,
        chapterId: CHAPTER_ID,
        environment: "test",
      }),
    );
    expect(await foreignCall).toBe(false);

    account()!.reserved = 0;
    expect(await held()).toBe(false);
  });

  it("allows exactly one of two concurrent starts on one shared credit", async () => {
    addSecondChapterContext();

    const [first, second] = await Promise.all([reserve(CALL_ID), reserve(SECOND_CALL_ID)]);

    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(entries()).toHaveLength(1);
    expect(account()?.reserved).toBe(1);
    expect(plan().remainingAdventureCredits).toBe(1);
    expect(await credits.chapterCreditAvailable(context(), OWNER_ID)).toBe(0);
  });

  it("denies a stale call snapshot without writing", async () => {
    const stale = { ...call(), version: 3 };

    const reserved = await fixture.runMutation(() =>
      credits.reserveChapterCredit(context(), stale, ISSUED_AT),
    );

    expect(reserved).toBe(false);
    expect(entries()).toHaveLength(0);
    expect(account()).toBeNull();
  });

  it("denies a stale chapter that already advanced past the start threshold", async () => {
    chapter().status = "SETUP_IN_PROGRESS";
    chapter().version = 2;

    expect(await reserve()).toBe(false);
    expect(entries()).toHaveLength(0);
  });

  it("denies when the entitlement belongs to a different owner", async () => {
    fixture.tables.entitlements = [{ ...plan(), userId: OTHER_ID }];

    expect(await reserve()).toBe(false);
    expect(entries()).toHaveLength(0);
  });

  it("denies when the profile and family owners disagree", async () => {
    fixture.tables.profiles = (fixture.tables.profiles ?? []).map((row) =>
      row._id === PROFILE_ID ? { ...row, ownerUserId: GUARDIAN_ID } : row,
    );

    expect(await reserve()).toBe(false);
    expect(entries()).toHaveLength(0);
  });

  it("denies an inactive plan, family, profile or call", async () => {
    plan().active = false;
    expect(await reserve()).toBe(false);

    fixture.tables.entitlements = [{ ...plan(), active: true, remainingAdventureCredits: 1 }];
    (fixture.tables.families ?? [])[0].status = "deleted";
    expect(await reserve()).toBe(false);

    (fixture.tables.families ?? [])[0].status = "active";
    (fixture.tables.profiles ?? [])[0].status = "archived";
    expect(await reserve()).toBe(false);

    (fixture.tables.profiles ?? [])[0].status = "active";
    call().status = "ENDED";
    call().open = false;
    expect(await reserve()).toBe(false);
    expect(entries()).toHaveLength(0);
  });

  it("denies outside the matching synthetic environment", async () => {
    vi.stubEnv("APP_ENV", "production");

    expect(await reserve()).toBe(false);
    expect(entries()).toHaveLength(0);
  });

  it("denies insufficient net balance, including a credit already held elsewhere", async () => {
    fixture.tables.entitlements = [{ ...plan(), remainingAdventureCredits: 0 }];
    expect(await reserve()).toBe(false);

    fixture.tables.entitlements = [{ ...plan(), remainingAdventureCredits: 1 }];
    addSecondChapterContext();
    expect(await reserve(SECOND_CALL_ID)).toBe(true);
    expect(await reserve(CALL_ID)).toBe(false);
    expect(entries()).toHaveLength(1);
  });

  it("denies a pending deletion request for the profile", async () => {
    fixture.tables.dataRemovalRequests = [
      {
        _id: "deletion-credit",
        requestedByUserId: OWNER_ID,
        profileId: PROFILE_ID,
        status: "requested",
        scope: "profile",
        requestedAt: ISSUED_AT,
      },
    ];

    expect(await reserve()).toBe(false);
    expect(entries()).toHaveLength(0);
  });

  it("denies an ambiguous second open call for the same family and profile", async () => {
    fixture.tables.callSessions = [
      call(),
      callRow({ _id: SECOND_CALL_ID, version: 1, status: "ACTIVE" }),
    ];

    expect(await reserve()).toBe(false);
    expect(entries()).toHaveLength(0);
  });

  it("rolls back the reservation when the surrounding mutation fails", async () => {
    const before = fixture.snapshot();

    await expect(
      fixture.runMutation(async () => {
        expect(await credits.reserveChapterCredit(context(), call(), ISSUED_AT)).toBe(true);
        throw new Error("synthetic rollback");
      }),
    ).rejects.toThrow("synthetic rollback");

    expect(fixture.snapshot()).toEqual(before);
  });

  it("rolls back every write when the audit evidence cannot be persisted", async () => {
    fixture.failNextAudit();

    await expect(reserve()).rejects.toThrow("synthetic audit write failure");

    expect(entries()).toHaveLength(0);
    expect(account()).toBeNull();
    expect(plan().remainingAdventureCredits).toBe(1);
  });
});

describe("consumeChapterCredit", () => {
  it("refuses to settle before a persisted STOPPED chapter and stopped recording", async () => {
    expect(await reserve()).toBe(true);

    chapter().status = "FINALIZING";
    expect(await consume()).toBe(false);

    stopChapter();
    expect(await consume()).toBe(false);

    fixture.tables.chapterRecordings = [recordingRow({ phase: "recording" })];
    expect(await consume()).toBe(false);
    fixture.tables.chapterRecordings = [recordingRow()];
    expect(await consume()).toBe(false);

    expect(entries()).toHaveLength(1);
    expect(plan().remainingAdventureCredits).toBe(1);
    expect(account()?.reserved).toBe(1);
  });

  it("consumes a retained STOPPED chapter exactly once", async () => {
    await consumedChapter();

    expect(plan().remainingAdventureCredits).toBe(0);
    expect(account()).toMatchObject({ reserved: 0, consumed: 1 });
    expect(entries().map((entry) => entry.kind)).toEqual(["RESERVE", "CONSUME"]);
    expect(await credits.chapterCreditAvailable(context(), OWNER_ID)).toBe(0);
    expect(
      await fixture.runMutation(() =>
        credits.hasOpenChapterCreditReservation(context(), {
          _id: CALL_ID,
          chapterId: CHAPTER_ID,
          environment: "test",
        }),
      ),
    ).toBe(false);

    expect(await consume()).toBe(true);
    expect(plan().remainingAdventureCredits).toBe(0);
    expect(account()?.consumed).toBe(1);
    expect(entries()).toHaveLength(2);
  });

  it("refuses a STOPPED chapter without a reservation", async () => {
    stopChapter();
    seedSealedBoundary();

    expect(await consume()).toBe(false);
    expect(plan().remainingAdventureCredits).toBe(1);
  });

  it("refuses settlement while deletion is pending", async () => {
    await reserve();
    stopChapter();
    seedSealedBoundary();
    fixture.tables.dataRemovalRequests = [
      {
        _id: "deletion-credit",
        requestedByUserId: OWNER_ID,
        profileId: PROFILE_ID,
        status: "processing",
        scope: "profile",
        requestedAt: ISSUED_AT,
      },
    ];

    expect(await consume()).toBe(false);
    expect(entries()).toHaveLength(1);
    expect(plan().remainingAdventureCredits).toBe(1);
  });

  it("rolls back the consumption when the transaction fails", async () => {
    await reserve();
    stopChapter();
    seedSealedBoundary();
    fixture.failNextAudit();

    await expect(consume()).rejects.toThrow("synthetic audit write failure");

    expect(entries()).toHaveLength(1);
    expect(entries()[0].kind).toBe("RESERVE");
    expect(plan().remainingAdventureCredits).toBe(1);
    expect(account()?.reserved).toBe(1);
  });
});

describe("releaseChapterCredit", () => {
  it("releases a cancelled chapter with no retained work and restores availability", async () => {
    expect(await reserve()).toBe(true);
    cancelChapter();

    expect(await release()).toBe(true);
    expect(plan().remainingAdventureCredits).toBe(1);
    expect(account()).toMatchObject({ reserved: 0, released: 1 });
    expect(entries().map((entry) => entry.kind)).toEqual(["RESERVE", "RELEASE"]);
    expect(await credits.chapterCreditAvailable(context(), OWNER_ID)).toBe(1);

    expect(await release()).toBe(true);
    expect(entries()).toHaveLength(2);
    expect(account()?.released).toBe(1);
  });

  it("refuses release when any meaningful retained work may exist", async () => {
    expect(await reserve()).toBe(true);
    cancelChapter();
    fixture.tables.chapterRecordings = [recordingRow({ phase: "stopped" })];
    fixture.tables.chapterSegments = [segmentRow()];

    expect(await release()).toBe(false);
    expect(entries()).toHaveLength(1);
    expect(account()?.reserved).toBe(1);
  });

  it("refuses release while the call is still open or the chapter is STOPPED", async () => {
    expect(await reserve()).toBe(true);
    chapter().status = "CANCELLED";
    chapter().version = 2;

    expect(await release()).toBe(false);

    call().status = "CANCELLED";
    call().open = false;
    call().version = 5;
    chapter().status = "STOPPED";

    expect(await release()).toBe(false);
    expect(entries()).toHaveLength(1);
  });

  it("refuses release after consumption", async () => {
    await consumedChapter();
    cancelChapter();

    expect(await release()).toBe(false);
    expect(entries()).toHaveLength(2);
  });
});

describe("refundChapterCredit", () => {
  it("restores one consumed credit through one explicit idempotent policy operation", async () => {
    await consumedChapter();

    expect(await refund()).toBe(true);
    expect(plan().remainingAdventureCredits).toBe(1);
    expect(account()).toMatchObject({ reserved: 0, consumed: 0, refunded: 1 });
    expect(entries().map((entry) => entry.kind)).toEqual(["RESERVE", "CONSUME", "REFUND"]);
    expect(fixture.tables.chapterCreditPolicyOperations).toHaveLength(1);
    expect(await credits.chapterCreditAvailable(context(), OWNER_ID)).toBe(1);

    expect(await refund()).toBe(true);
    expect(plan().remainingAdventureCredits).toBe(1);
    expect(entries()).toHaveLength(3);
    expect(fixture.tables.chapterCreditPolicyOperations).toHaveLength(1);
  });

  it("refuses a second refund for the same consumption", async () => {
    await consumedChapter();
    expect(await refund()).toBe(true);

    expect(await refund("dispute", SECOND_POLICY_ID)).toBe(false);
    expect(plan().remainingAdventureCredits).toBe(1);
    expect(entries()).toHaveLength(3);
  });

  it("refuses refunds without a consumption, with an unknown call, or with a reused operation scope", async () => {
    expect(await refund()).toBe(false);

    await consumedChapter();
    expect(await refund("provider_failure", POLICY_ID, "call-missing")).toBe(false);

    expect(await refund("provider_failure")).toBe(true);
    expect(await refund("dispute")).toBe(false);
    expect(plan().remainingAdventureCredits).toBe(1);
  });

  it("refuses a malformed policy operation identifier", async () => {
    await consumedChapter();

    expect(await refund("provider_failure", "short")).toBe(false);
    expect(await refund("provider_failure", "bad id with spaces")).toBe(false);
    expect(plan().remainingAdventureCredits).toBe(0);
  });

  it("rolls back the refund when the transaction fails", async () => {
    await consumedChapter();
    fixture.failNextAudit();

    await expect(refund()).rejects.toThrow("synthetic audit write failure");

    expect(plan().remainingAdventureCredits).toBe(0);
    expect(entries().map((entry) => entry.kind)).toEqual(["RESERVE", "CONSUME"]);
  });
});

describe("reconciliation", () => {
  it.each([
    [CALL_ID, "call_missing"],
    [CHAPTER_ID, "chapter_missing"],
  ])("reports a missing lifecycle row %s for a matching open hold", async (id, reason) => {
    await reserve();
    await fixture.db.delete(id);

    await expect(credits.reconcileOwnerChapterCredits(context(), OWNER_ID)).resolves.toMatchObject({
      ok: false,
      reserved: 1,
      available: 0,
      issues: ["orphaned_reservation"],
      orphanedReservations: [{ reservationId: entries()[0]._id, reason }],
    });
  });

  it("does not treat a misbound call as lifecycle evidence for an open hold", async () => {
    await reserve();
    await fixture.db.patch(CALL_ID, { chapterId: SECOND_CHAPTER_ID });

    await expect(credits.reconcileOwnerChapterCredits(context(), OWNER_ID)).resolves.toMatchObject({
      ok: false,
      issues: ["orphaned_reservation"],
      orphanedReservations: [{ reservationId: entries()[0]._id, reason: "scope_mismatch" }],
    });
  });

  it("reconciles a consumed and refunded chapter to the derived balance", async () => {
    await consumedChapter();
    expect(await refund()).toBe(true);

    const result = await fixture.runMutation(() =>
      credits.reconcileOwnerChapterCredits(context(), OWNER_ID),
    );

    expect(result).toMatchObject({
      ok: true,
      grantedRemaining: 1,
      reserved: 0,
      consumed: 0,
      released: 0,
      refunded: 1,
      available: 1,
      expected: { reserved: 0, consumed: 0, released: 0, refunded: 1 },
    });
    expect(result.issues).toEqual([]);
  });

  it("reconciles a released chapter without moving the entitlement pool", async () => {
    await reserve();
    cancelChapter();
    expect(await release()).toBe(true);

    const result = await fixture.runMutation(() =>
      credits.reconcileOwnerChapterCredits(context(), OWNER_ID),
    );

    expect(result.ok).toBe(true);
    expect(result).toMatchObject({
      grantedRemaining: 1,
      reserved: 0,
      released: 1,
      available: 1,
    });
  });

  it("detects counter drift and a ledger without its derived account", async () => {
    await reserve();
    account()!.reserved = 3;

    const drift = await fixture.runMutation(() =>
      credits.reconcileOwnerChapterCredits(context(), OWNER_ID),
    );
    expect(drift.ok).toBe(false);
    expect(drift.issues).toContain("counter_mismatch");

    fixture.tables.chapterCreditAccounts = [];
    const missing = await fixture.runMutation(() =>
      credits.reconcileOwnerChapterCredits(context(), OWNER_ID),
    );
    expect(missing.ok).toBe(false);
    expect(missing.issues).toContain("account_missing");
  });

  it("reports an absent entitlement as unavailable", async () => {
    fixture.tables.entitlements = [];

    expect(await credits.chapterCreditAvailable(context(), OWNER_ID)).toBeNull();
    const result = await fixture.runMutation(() =>
      credits.reconcileOwnerChapterCredits(context(), OWNER_ID),
    );
    expect(result.ok).toBe(false);
    expect(result.issues).toContain("entitlement_missing");
  });
});
