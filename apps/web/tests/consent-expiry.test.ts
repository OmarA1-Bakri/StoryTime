import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROVISIONAL_SLOT_VERSION } from "@storytime/validators";
import { createConsentFixture } from "./fixtures/consentDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  type Row,
  type Tables,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const { internalMutationGeneric, mutationGeneric, queryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: internalMutationGeneric,
    mutation: mutationGeneric,
    query: queryGeneric,
  };
});

vi.mock("./_generated/api", async () => {
  const { anyApi } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internal: anyApi };
});

type Handler<Args, Result = unknown> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Result>;
  isInternal?: boolean;
};

type Subject = { familyId: string; profileId?: string };
type BeginArgs = Subject & {
  noticeVersion: string;
  privacyPolicyVersion: string;
  termsVersion: string;
  scopes: string[];
  requestId: string;
};
type Transition = { grantId: string; expectedVersion: number; requestId: string };
type Outcome = Transition & {
  attemptId: string;
  providerId: string;
  outcome:
    { status: "verified"; evidenceRef: string; expiresAt: number | null } | { status: "rejected" };
};
type RenewArgs = Required<Subject> &
  Transition & {
    noticeVersion: string;
    privacyPolicyVersion: string;
    termsVersion: string;
    scopes: string[];
    confirmSupersession: boolean;
  };
type Projection = { grantId: string; version: number; status: string; expiresAt?: number | null };
type ExpiryArgs = { grantId: string; expectedVersion: number; expectedExpiresAt: number };
type ScheduledJob = { timestamp: number; functionName: string; args: ExpiryArgs };

const consent = await vi.importActual<{
  begin: Handler<BeginArgs, Projection>;
  current: Handler<Subject>;
  applyProviderOutcome: Handler<Outcome, Projection>;
  withdraw: Handler<Subject & Transition, Projection>;
  renew: Handler<RenewArgs, Projection>;
}>("../../../convex/consentOps");
const expiry = await vi.importActual<{
  expireAtDeadline: Handler<ExpiryArgs, boolean>;
  reconcileExpired: Handler<{ batchSize?: number }, { inspected: number; expired: number }>;
}>("../../../convex/consentExpiry");
const profiles = await vi.importActual<{
  activateFirst: Handler<
    { familyId: string; displayName: string } & Transition,
    { profileId: string }
  >;
}>("../../../convex/profiles");
const { readProfileConsentAuthority } = await vi.importActual<{
  readProfileConsentAuthority: (
    ctx: TestContext,
    target: Required<Subject>,
    scopes: string[],
    timestamp: number,
  ) => Promise<{ allowed: boolean; reason?: string }>;
}>("../../../convex/lib/consentGrants");
const { default: crons } = await vi.importActual<{
  default: { crons: Record<string, { name: string }> };
}>("../../../convex/crons");

const notices = {
  noticeVersion: "notice-1",
  privacyPolicyVersion: "privacy-1",
  termsVersion: "terms-1",
};
const allScopes = [
  "child_session",
  "chapter_capture",
  "submitted_turn_processing",
  "private_replay",
];
const grantExpiry = ISSUED_AT + 60_000;

function setup(overrides: Partial<Tables> = {}) {
  const fixture = createConsentFixture({
    consentGrants: [],
    consentCommandReceipts: [],
    consentAuthorityLosses: [],
    noticeAcceptances: [],
    ...overrides,
  });
  let sequence = 0;
  let callSequence = 0;
  const next = (prefix: string) => `${prefix}-${++sequence}`;
  const recent = (actor = OWNER_ID) =>
    fixture.asAdult(actor, { storytime_reauthenticated_at: Date.now() });
  const grant = (grantId: string) => {
    const row = fixture.tables.consentGrants.find((item) => item._id === grantId);
    if (!row) throw new Error(`Missing persisted consent grant ${grantId}`);
    return row;
  };
  const begin = (changes: Partial<BeginArgs> = {}) =>
    fixture.runMutation(() =>
      consent.begin._handler(recent(), {
        familyId: FAMILY_ID,
        profileId: PROFILE_ID,
        ...notices,
        scopes: allScopes,
        requestId: next("begin"),
        ...changes,
      }),
    );
  const apply = (
    pending: Projection,
    options: { expiresAt?: number | null; rejected?: boolean; requestId?: string } = {},
  ) =>
    fixture.runMutation(() =>
      consent.applyProviderOutcome._handler(fixture.asAdult(null), {
        grantId: pending.grantId,
        expectedVersion: pending.version,
        requestId: options.requestId ?? next("provider"),
        attemptId: String(grant(pending.grantId).attemptId),
        providerId: "mock",
        outcome: options.rejected
          ? { status: "rejected" }
          : {
              status: "verified",
              evidenceRef: next("evidence"),
              expiresAt: options.expiresAt === undefined ? grantExpiry : options.expiresAt,
            },
      }),
    );
  const verify = async (
    options: {
      expiresAt?: number | null;
      rejected?: boolean;
      beginChanges?: Partial<BeginArgs>;
    } = {},
  ) => {
    const pending = await begin(options.beginChanges);
    const verified = await apply(pending, options);
    return { pending, verified };
  };
  const withdraw = (prior: Projection) =>
    fixture.runMutation(() =>
      consent.withdraw._handler(recent(), {
        familyId: FAMILY_ID,
        profileId: PROFILE_ID,
        grantId: prior.grantId,
        expectedVersion: prior.version,
        requestId: next("withdraw"),
      }),
    );
  const renew = (prior: Projection, changes: Partial<RenewArgs> = {}) =>
    fixture.runMutation(() =>
      consent.renew._handler(recent(), {
        familyId: FAMILY_ID,
        profileId: PROFILE_ID,
        grantId: prior.grantId,
        expectedVersion: prior.version,
        ...notices,
        scopes: allScopes,
        confirmSupersession: false,
        requestId: next("renew"),
        ...changes,
      }),
    );
  const activate = (prior: Projection) =>
    fixture.runMutation(() =>
      profiles.activateFirst._handler(recent(), {
        familyId: FAMILY_ID,
        grantId: prior.grantId,
        expectedVersion: prior.version,
        requestId: next("activate"),
        displayName: "Synthetic Sprout",
      }),
    );
  const runExpiry = (args: ExpiryArgs, ctx = fixture.asAdult(null)) =>
    fixture.runMutation(() => expiry.expireAtDeadline._handler(ctx, args));
  const runCron = (args: { batchSize?: number } = {}, ctx = fixture.asAdult(null)) =>
    fixture.runMutation(() => expiry.reconcileExpired._handler(ctx, args));
  const scheduledArgs = (prior: Projection): ExpiryArgs => {
    const row = grant(prior.grantId);
    if (typeof row.expiresAt !== "number") throw new Error("Expected a finite grant deadline");
    return {
      grantId: prior.grantId,
      expectedVersion: prior.version,
      expectedExpiresAt: row.expiresAt,
    };
  };
  const schedules = () => (fixture.tables.scheduledConsentJobs ?? []) as unknown as ScheduledJob[];
  const audits = (action: string) =>
    fixture.tables.auditLogs.filter((row) => row.action === action);
  const expiryReceipts = (grantId: string) =>
    (fixture.tables.consentCommandReceipts ?? []).filter(
      (row) => row.grantId === grantId && String(row.requestId).startsWith("expiry_"),
    );
  const seedOpenCall = (prior: Projection, changes: Partial<Row> = {}) => {
    const index = ++callSequence;
    const chapter: Row = {
      _id: `chapter-${index}`,
      familyId: FAMILY_ID,
      profileId: PROFILE_ID,
      status: "DRAFT",
      version: 1,
      createdAt: ISSUED_AT,
      updatedAt: ISSUED_AT,
    };
    const call: Row = {
      _id: `call-${index}`,
      schemaVersion: 1,
      familyId: FAMILY_ID,
      profileId: PROFILE_ID,
      chapterId: chapter._id,
      environment: "test",
      callerAdultId: OWNER_ID,
      callerDeviceId: "device-caller",
      recipientAdultId: GUARDIAN_ID,
      consentGrantId: prior.grantId,
      consentGrantVersion: prior.version,
      status: "RINGING",
      open: true,
      version: 1,
      authorityRevision: 1,
      expiresAt: ISSUED_AT + 120_000,
      createdAt: ISSUED_AT,
      updatedAt: ISSUED_AT,
      ...changes,
    };
    fixture.tables.callSessions = [...(fixture.tables.callSessions ?? []), call];
    fixture.tables.chapters = [...(fixture.tables.chapters ?? []), chapter];
    return { call, chapter };
  };
  const authority = (profileId = PROFILE_ID) =>
    readProfileConsentAuthority(
      fixture.asAdult(OWNER_ID),
      { familyId: FAMILY_ID, profileId },
      allScopes,
      Date.now(),
    );
  return {
    ...fixture,
    grant,
    begin,
    apply,
    verify,
    withdraw,
    renew,
    activate,
    runExpiry,
    runCron,
    scheduledArgs,
    schedules,
    audits,
    expiryReceipts,
    seedOpenCall,
    authority,
  };
}

beforeEach(() => {
  vi.setSystemTime(ISSUED_AT);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("VPC_PROVIDER", "mock");
  vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", notices.noticeVersion);
  vi.stubEnv("STORYTIME_CONSENT_TERMS_VERSION", notices.termsVersion);
  vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", notices.privacyPolicyVersion);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("finite consent grant expiry", () => {
  it("schedules one deadline job inside the verification transaction and never for open-ended or rejected grants", async () => {
    const finite = setup();
    const { verified } = await finite.verify();
    expect(finite.schedules()).toEqual([
      expect.objectContaining({
        timestamp: grantExpiry,
        functionName: "consentExpiry:expireAtDeadline",
        args: {
          grantId: verified.grantId,
          expectedVersion: verified.version,
          expectedExpiresAt: grantExpiry,
        },
      }),
    ]);

    const openEnded = setup();
    const openResult = await openEnded.verify({ expiresAt: null });
    expect(openEnded.schedules()).toEqual([]);
    expect(openEnded.grant(openResult.verified.grantId)).toMatchObject({
      status: "VERIFIED",
      expiresAt: null,
    });

    const rejected = setup();
    const rejectedResult = await rejected.verify({ rejected: true });
    expect(rejectedResult.verified.status).toBe("REJECTED");
    expect(rejected.schedules()).toEqual([]);
  });

  it("rolls back verification, receipts, and the job when the scheduler enqueue fails, then retries once", async () => {
    const db = setup();
    const pending = await db.begin();
    const before = db.snapshot();

    db.failNextSchedule();
    await expect(db.apply(pending)).rejects.toThrow("synthetic consent schedule failure");
    expect(db.snapshot()).toEqual(before);
    expect(db.grant(pending.grantId)).toMatchObject({ status: "PENDING" });
    expect(db.grant(pending.grantId)).not.toHaveProperty("expiresAt");
    expect(db.schedules()).toEqual([]);

    const verified = await db.apply(pending);
    expect(db.grant(pending.grantId)).toMatchObject({
      status: "VERIFIED",
      version: verified.version,
    });
    expect(db.schedules()).toHaveLength(1);
  });

  it("expires exactly at the deadline once, ends bound calls, and leaves unrelated bindings untouched", async () => {
    const db = setup();
    const { verified } = await db.verify();
    const { call, chapter } = db.seedOpenCall(verified);
    const callVersion = Number(call.version);
    const callAuthorityRevision = Number(call.authorityRevision);
    db.seedOpenCall(verified, {
      _id: "unrelated-profile-call",
      profileId: SECOND_PROFILE_ID,
      authorityRevision: 7,
    });
    db.seedOpenCall(verified, {
      _id: "unrelated-version-call",
      consentGrantVersion: verified.version + 5,
      authorityRevision: 9,
    });
    const unrelatedCalls = structuredClone(db.tables.callSessions.slice(1));
    const args = db.scheduledArgs(verified);

    vi.setSystemTime(grantExpiry - 1);
    expect(await db.runExpiry(args)).toBe(false);
    expect(db.grant(verified.grantId).status).toBe("VERIFIED");
    expect(db.tables.consentAuthorityLosses).toEqual([]);
    expect(db.audits("consent.expire")).toEqual([]);
    expect(db.schedules()).toHaveLength(1);
    expect(db.tables.callSessions[0]).toMatchObject({ status: "RINGING", open: true });
    expect(await db.authority()).toMatchObject({ allowed: true });

    vi.setSystemTime(grantExpiry);
    expect(await db.runExpiry(args)).toBe(true);
    expect(db.grant(verified.grantId)).toMatchObject({
      status: "EXPIRED",
      version: verified.version + 1,
    });
    expect(db.tables.consentAuthorityLosses).toEqual([
      expect.objectContaining({
        grantId: verified.grantId,
        grantVersion: verified.version + 1,
        reason: "EXPIRED",
        createdAt: grantExpiry,
      }),
    ]);
    expect(db.tables.callSessions[0]).toMatchObject({
      status: "CANCELLED",
      open: false,
      version: callVersion + 1,
      authorityRevision: callAuthorityRevision + 1,
    });
    expect(db.tables.chapters[0]).toMatchObject({
      _id: chapter._id,
      status: "CANCELLED",
      version: 2,
    });
    expect(db.tables.callSessions.slice(1)).toEqual(unrelatedCalls);
    expect(db.audits("consent.expire")).toEqual([
      expect.objectContaining({
        actorUserId: undefined,
        targetType: "consent_grant",
        targetId: verified.grantId,
        metadata: { version: verified.version + 1, status: "EXPIRED" },
        createdAt: grantExpiry,
      }),
    ]);
    expect(db.expiryReceipts(verified.grantId)).toEqual([
      expect.objectContaining({
        actorUserId: undefined,
        appliedVersion: verified.version + 1,
        createdAt: grantExpiry,
      }),
    ]);
    expect(await db.authority()).toMatchObject({ allowed: false, reason: "not_verified" });

    const afterExpiry = db.snapshot();
    expect(await db.runExpiry(args)).toBe(false);
    expect(db.snapshot()).toEqual(afterExpiry);
  });

  it("makes the scheduled job stale after withdrawal and renewal while a renewed deadline reschedules", async () => {
    const withdrawn = setup();
    const revokedSource = await withdrawn.verify();
    const revokedArgs = withdrawn.scheduledArgs(revokedSource.verified);
    const revoked = await withdrawn.withdraw(revokedSource.verified);
    vi.setSystemTime(grantExpiry);
    expect(await withdrawn.runExpiry(revokedArgs)).toBe(false);
    expect(withdrawn.grant(revokedSource.verified.grantId)).toMatchObject({
      status: "REVOKED",
      version: revoked.version,
    });
    expect(withdrawn.tables.consentAuthorityLosses.map((row) => row.reason)).toEqual(["REVOKED"]);
    expect(withdrawn.audits("consent.expire")).toEqual([]);

    vi.setSystemTime(ISSUED_AT);
    const renewed = setup();
    const source = await renewed.verify();
    const staleArgs = renewed.scheduledArgs(source.verified);
    const successor = await renewed.renew(source.verified, {
      scopes: ["child_session", "chapter_capture"],
      confirmSupersession: true,
    });
    vi.setSystemTime(grantExpiry);
    expect(await renewed.runExpiry(staleArgs)).toBe(false);
    expect(renewed.grant(source.verified.grantId)).toMatchObject({ status: "SUPERSEDED" });

    const successorExpiry = grantExpiry + 60_000;
    const verifiedSuccessor = await renewed.apply(successor, { expiresAt: successorExpiry });
    expect(renewed.schedules()).toHaveLength(2);
    expect(renewed.schedules()[1]).toMatchObject({
      timestamp: successorExpiry,
      functionName: "consentExpiry:expireAtDeadline",
      args: {
        grantId: successor.grantId,
        expectedVersion: verifiedSuccessor.version,
        expectedExpiresAt: successorExpiry,
      },
    });
    vi.setSystemTime(successorExpiry);
    expect(
      await renewed.runExpiry({
        grantId: successor.grantId,
        expectedVersion: verifiedSuccessor.version,
        expectedExpiresAt: successorExpiry,
      }),
    ).toBe(true);
    expect(renewed.grant(successor.grantId)).toMatchObject({ status: "EXPIRED" });
    expect(renewed.tables.consentAuthorityLosses.map((row) => row.reason)).toEqual([
      "SUPERSEDED",
      "EXPIRED",
    ]);
  });

  it("treats a changed version as a stale job and lets bounded cron recovery expire the current grant", async () => {
    const db = setup();
    const { verified } = await db.verify();
    const args = db.scheduledArgs(verified);
    Object.assign(db.grant(verified.grantId), { version: verified.version + 1 });

    vi.setSystemTime(grantExpiry);
    expect(await db.runExpiry(args)).toBe(false);
    expect(db.grant(verified.grantId)).toMatchObject({
      status: "VERIFIED",
      version: verified.version + 1,
    });
    expect(db.tables.consentAuthorityLosses).toEqual([]);

    expect(await db.runCron()).toEqual({ inspected: 1, expired: 1 });
    expect(db.grant(verified.grantId)).toMatchObject({
      status: "EXPIRED",
      version: verified.version + 2,
    });
    expect(db.tables.consentAuthorityLosses).toEqual([
      expect.objectContaining({ grantId: verified.grantId, reason: "EXPIRED" }),
    ]);
  });

  it("keeps a provisional grant expirable after the first profile rebinds it", async () => {
    const slotExpiresAt = ISSUED_AT + 30 * 60_000;
    const db = setup({
      profiles: [],
      provisionalChildSlots: [
        {
          _id: "provisional-slot",
          familyId: FAMILY_ID,
          ownerUserId: OWNER_ID,
          schemaVersion: PROVISIONAL_SLOT_VERSION,
          jurisdiction: "US",
          ageBand: "6-8",
          createdAt: ISSUED_AT,
          expiresAt: slotExpiresAt,
        },
      ],
    });
    const pending = await db.begin({ profileId: undefined, scopes: ["child_session"] });
    const verified = await db.apply(pending);
    expect(db.grant(pending.grantId)).toMatchObject({
      status: "VERIFIED",
      slotId: "provisional-slot",
    });
    const staleArgs = db.scheduledArgs(verified);

    const activation = await db.activate(verified);
    const transferred = db.grant(pending.grantId);
    expect(transferred).toMatchObject({
      status: "VERIFIED",
      profileId: activation.profileId,
      version: verified.version + 1,
    });
    expect(transferred).not.toHaveProperty("slotId");
    expect(db.tables.provisionalChildSlots).toEqual([]);

    vi.setSystemTime(grantExpiry);
    expect(await db.runExpiry(staleArgs)).toBe(false);
    expect(db.grant(pending.grantId).status).toBe("VERIFIED");
    expect(await db.authority(activation.profileId)).toMatchObject({
      allowed: false,
      reason: "expired",
    });

    expect(await db.runCron()).toEqual({ inspected: 1, expired: 1 });
    expect(db.grant(pending.grantId)).toMatchObject({
      status: "EXPIRED",
      version: verified.version + 2,
    });
    expect(db.tables.consentAuthorityLosses).toEqual([
      expect.objectContaining({
        grantId: pending.grantId,
        profileId: activation.profileId,
        grantVersion: verified.version + 2,
        reason: "EXPIRED",
      }),
    ]);
    expect(db.tables.consentAuthorityLosses[0].slotId).toBeUndefined();
  });

  it("recovers missed finite deadlines in bounded index order without touching null or future grants", async () => {
    const db = setup();
    const { verified } = await db.verify();
    const template = structuredClone(db.grant(verified.grantId));
    Object.assign(db.grant(verified.grantId), { expiresAt: grantExpiry + 3_600_000 });
    const bulk = Array.from({ length: 30 }, (_, index) => ({
      ...structuredClone(template),
      _id: `bulk-grant-${index}`,
      profileId: `profile-expired-${index}`,
      expiresAt: grantExpiry - 1_000 - index,
      evidenceRef: `bulk-evidence-${index}`,
    }));
    db.tables.consentGrants.push(
      ...bulk,
      {
        ...structuredClone(template),
        _id: "open-ended-grant",
        profileId: "profile-open-ended",
        expiresAt: null,
        evidenceRef: "open-ended-evidence",
      },
      {
        ...structuredClone(template),
        _id: "future-grant",
        profileId: "profile-future",
        expiresAt: grantExpiry + 3_600_000,
        evidenceRef: "future-evidence",
      },
    );
    vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", "notice-2");
    vi.setSystemTime(grantExpiry);

    expect(await db.runCron({ batchSize: 10 })).toEqual({ inspected: 10, expired: 10 });
    expect(await db.runCron({ batchSize: 10 })).toEqual({ inspected: 10, expired: 10 });
    expect(await db.runCron({ batchSize: 10 })).toEqual({ inspected: 10, expired: 10 });
    expect(await db.runCron({ batchSize: 10 })).toEqual({ inspected: 0, expired: 0 });

    for (const row of bulk) expect(db.grant(row._id).status).toBe("EXPIRED");
    expect(db.grant("open-ended-grant")).toMatchObject({ status: "VERIFIED", expiresAt: null });
    expect(db.grant("future-grant").status).toBe("VERIFIED");
    expect(db.grant(verified.grantId).status).toBe("VERIFIED");
    expect(db.tables.consentAuthorityLosses).toHaveLength(30);
    expect(db.tables.consentAuthorityLosses.every((row) => row.reason === "EXPIRED")).toBe(true);
    expect(db.audits("consent.expire")).toHaveLength(30);
  });

  it("does not supersede a nonexpired policy-obsolete grant during deadline recovery", async () => {
    const db = setup();
    const { verified } = await db.verify();
    vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", "notice-2");
    vi.setSystemTime(grantExpiry - 1);

    expect(await db.runCron()).toEqual({ inspected: 0, expired: 0 });
    expect(db.grant(verified.grantId)).toMatchObject({ status: "VERIFIED" });
    expect(db.tables.consentAuthorityLosses).toEqual([]);
    expect(db.audits("consent.supersede")).toEqual([]);
  });

  it("rolls back the expiry cascade on audit failure and commits the retry once", async () => {
    const db = setup();
    const { verified } = await db.verify();
    const { call } = db.seedOpenCall(verified);
    const args = db.scheduledArgs(verified);
    vi.setSystemTime(grantExpiry);
    const before = db.snapshot();

    db.failNextAudit();
    await expect(db.runExpiry(args)).rejects.toThrow("synthetic audit write failure");
    expect(db.snapshot()).toEqual(before);
    expect(db.grant(verified.grantId)).toMatchObject({ status: "VERIFIED" });
    expect(db.tables.consentAuthorityLosses).toEqual([]);
    expect(db.audits("consent.expire")).toEqual([]);
    expect(db.tables.callSessions[0]).toMatchObject({
      _id: call._id,
      status: "RINGING",
      open: true,
    });

    expect(await db.runExpiry(args)).toBe(true);
    expect(db.grant(verified.grantId)).toMatchObject({
      status: "EXPIRED",
      version: verified.version + 1,
    });
    expect(db.tables.consentAuthorityLosses).toHaveLength(1);
    expect(db.audits("consent.expire")).toHaveLength(1);
    expect(db.expiryReceipts(verified.grantId)).toHaveLength(1);
  });

  it("keeps one authoritative loss when expiry and withdrawal race in either order", async () => {
    const expiryFirst = setup();
    const first = await expiryFirst.verify();
    vi.setSystemTime(grantExpiry);
    expect(await expiryFirst.runExpiry(expiryFirst.scheduledArgs(first.verified))).toBe(true);
    const afterExpiry = expiryFirst.snapshot();
    await expect(expiryFirst.withdraw(first.verified)).rejects.toMatchObject({ code: "stale" });
    expect(expiryFirst.snapshot()).toEqual(afterExpiry);
    expect(expiryFirst.tables.consentAuthorityLosses).toEqual([
      expect.objectContaining({ reason: "EXPIRED" }),
    ]);

    vi.setSystemTime(ISSUED_AT);
    const withdrawalFirst = setup();
    const second = await withdrawalFirst.verify();
    const staleArgs = withdrawalFirst.scheduledArgs(second.verified);
    await withdrawalFirst.withdraw(second.verified);
    vi.setSystemTime(grantExpiry);
    expect(await withdrawalFirst.runExpiry(staleArgs)).toBe(false);
    expect(withdrawalFirst.grant(second.verified.grantId)).toMatchObject({ status: "REVOKED" });
    expect(withdrawalFirst.tables.consentAuthorityLosses).toEqual([
      expect.objectContaining({ reason: "REVOKED" }),
    ]);
  });

  it("registers internal recovery without disturbing the existing cron set", () => {
    expect(expiry.expireAtDeadline.isInternal).toBe(true);
    expect(expiry.reconcileExpired.isInternal).toBe(true);
    expect(crons.crons).toMatchObject({
      "purge expired provisional child slots": { name: "childSlots:purgeExpired" },
      "reconcile expired invitations": { name: "invitations:reconcileExpired" },
      "reconcile unanswered calls": { name: "callExpiry:reconcileExpired" },
      "expire verified consent grants": { name: "consentExpiry:reconcileExpired" },
      "recover pending call shutdowns": { name: "callShutdown:recoverDue" },
    });
  });
});
