import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConsentFixture } from "./fixtures/consentDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  family,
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

type Handler<Args, Result = unknown> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Result>;
  exportArgs: () => string;
  isInternal?: boolean;
  isPublic?: boolean;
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
  outcome: { status: "verified"; evidenceRef: string; expiresAt: number } | { status: "rejected" };
};
type Projection = { grantId: string; status: string; version: number };
type NoticeArgs = {
  noticeVersion: string;
  privacyPolicyVersion: string;
  termsVersion: string;
  acceptedRecordingNotice: boolean;
  acceptedAiProcessingNotice: boolean;
  acceptedDeletionNotice: boolean;
};

const consent = await vi.importActual<{
  acceptCurrentNotices: Handler<NoticeArgs>;
  current: Handler<Subject, Projection | { grantId: null; status: "NOT_STARTED"; version: null }>;
  begin: Handler<BeginArgs, Projection>;
  withdraw: Handler<Subject & Transition>;
  applyProviderOutcome: Handler<Outcome>;
  reconcile: Handler<Transition>;
}>("../../../convex/consentOps");

const { readProfileConsentAuthority } = await vi.importActual<{
  readProfileConsentAuthority: (
    ctx: TestContext,
    target: Required<Subject>,
    scopes: string[],
    timestamp: number,
  ) => Promise<unknown>;
}>("../../../convex/lib/consentGrants");

const subject = { familyId: FAMILY_ID, profileId: PROFILE_ID };
const notices = {
  noticeVersion: "notice-1",
  privacyPolicyVersion: "privacy-1",
  termsVersion: "terms-1",
  acceptedRecordingNotice: true,
  acceptedAiProcessingNotice: true,
  acceptedDeletionNotice: true,
};
const scopes = ["child_session", "chapter_capture", "submitted_turn_processing", "private_replay"];
const expiresAt = ISSUED_AT + 60_000;
const evidenceRef = "synthetic-private-provider-evidence";
const secondFamilyId = "family-unrelated";

function setup() {
  const fixture = createConsentFixture({
    families: [family(), { ...family(), _id: secondFamilyId, ownerUserId: GUARDIAN_ID }],
    consentGrants: [],
    consentCommandReceipts: [],
    consentAuthorityLosses: [],
    noticeAcceptances: [],
    consentRecords: [],
  });

  const recentAdult = (actor = OWNER_ID) =>
    fixture.asAdult(actor, { storytime_reauthenticated_at: Date.now() });
  const beginArgs = (requestId: string) => ({
    ...subject,
    noticeVersion: notices.noticeVersion,
    privacyPolicyVersion: notices.privacyPolicyVersion,
    termsVersion: notices.termsVersion,
    scopes,
    requestId,
  });
  const begin = (requestId: string) =>
    fixture.runMutation(() => consent.begin._handler(recentAdult(), beginArgs(requestId)));
  const apply = (outcome: Outcome) =>
    fixture.runMutation(() =>
      consent.applyProviderOutcome._handler(fixture.asAdult(null), outcome),
    );
  const grant = (grantId: string) => {
    const row = fixture.tables.consentGrants.find((item) => item._id === grantId);
    if (!row) throw new Error(`Missing persisted consent grant ${grantId}`);
    return row;
  };
  const providerOutcome = (pending: Projection, requestId = "provider-first"): Outcome => {
    const attemptId = grant(pending.grantId).attemptId;
    if (typeof attemptId !== "string") throw new Error("Missing persisted provider attempt ID");
    return {
      grantId: pending.grantId,
      expectedVersion: pending.version,
      attemptId,
      providerId: "mock",
      requestId,
      outcome: { status: "verified", evidenceRef, expiresAt },
    };
  };
  const verify = async () => {
    const pending = await begin("begin-first");
    const outcome = providerOutcome(pending);
    await apply(outcome);
    return { pending, outcome, verifiedVersion: pending.version + 1 };
  };
  const current = () => consent.current._handler(fixture.asAdult(OWNER_ID), subject);
  const withdraw = (command: Transition) =>
    fixture.runMutation(() => consent.withdraw._handler(recentAdult(), { ...subject, ...command }));
  const audits = () => fixture.tables.auditLogs.filter((row) => row.targetType === "consent_grant");

  return {
    ...fixture,
    recentAdult,
    beginArgs,
    begin,
    apply,
    grant,
    providerOutcome,
    verify,
    current,
    withdraw,
    audits,
  };
}

describe("persisted consent lifecycle", () => {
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

  it("stores legacy notice acceptance without granting scoped consent", async () => {
    const db = setup();
    await db.runMutation(() =>
      consent.acceptCurrentNotices._handler(db.asAdult(OWNER_ID), notices),
    );
    expect(db.tables.noticeAcceptances).toHaveLength(1);
    expect(db.tables.consentGrants).toEqual([]);

    db.tables.consentRecords.push({
      _id: "legacy-verified-notice",
      userId: OWNER_ID,
      status: "verified",
      provider: "mock",
      verifiedAt: ISSUED_AT,
    });
    expect(await db.current()).toMatchObject({
      grantId: null,
      status: "NOT_STARTED",
      authority: { allowed: false, reason: "missing_grant" },
    });
    expect(
      await readProfileConsentAuthority(db.asAdult(OWNER_ID), subject, scopes, ISSUED_AT),
    ).toEqual({ allowed: false, reason: "missing_grant" });
    expect(db.tables.consentGrants).toEqual([]);
  });

  it.each([undefined, "production"] as const)(
    "fails closed in environment %s even with a saved mock grant",
    async (environment) => {
      const db = setup();
      await db.verify();
      expect(await db.current()).toMatchObject({ authority: { allowed: true } });
      const before = db.snapshot();

      vi.stubEnv("APP_ENV", environment);
      expect(await db.current()).toMatchObject({ authority: { allowed: false } });
      await expect(db.begin("begin-unconfigured")).rejects.toMatchObject({
        code: "consent_provider_unavailable",
      });
      expect(db.snapshot()).toEqual(before);
    },
  );

  it("rejects a new attempt carrying a stale privacy notice version", async () => {
    const db = setup();
    const before = db.snapshot();
    vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", "privacy-2");

    await expect(db.begin("begin-stale-privacy")).rejects.toMatchObject({
      code: "consent_notice_stale",
    });
    expect(db.snapshot()).toEqual(before);
  });

  it("denies writes for an unassigned adult or an unrelated family/profile combination", async () => {
    const db = setup();
    const { pending, verifiedVersion } = await db.verify();
    const before = db.snapshot();
    await expect(
      db.runMutation(() =>
        consent.begin._handler(db.recentAdult(GUARDIAN_ID), {
          ...db.beginArgs("begin-wrong-recipient"),
          profileId: SECOND_PROFILE_ID,
        }),
      ),
    ).rejects.toThrow();
    await expect(
      db.runMutation(() =>
        consent.withdraw._handler(db.recentAdult(), {
          ...subject,
          familyId: secondFamilyId,
          grantId: pending.grantId,
          expectedVersion: verifiedVersion,
          requestId: "withdraw-wrong-family",
        }),
      ),
    ).rejects.toThrow();
    expect(db.snapshot()).toEqual(before);
  });

  it("binds provider outcomes to the saved attempt and applies duplicates once", async () => {
    const db = setup();
    const pending = await db.begin("begin-first");
    const outcome = db.providerOutcome(pending);
    const before = db.snapshot();
    await expect(db.apply({ ...outcome, attemptId: "other-attempt" })).rejects.toMatchObject({
      code: "attempt_mismatch",
    });
    expect(db.snapshot()).toEqual(before);
    expect(await db.current()).toMatchObject({
      status: "PENDING",
      authority: { allowed: false },
    });

    await Promise.all([db.apply(outcome), db.apply(outcome)]);
    expect(db.grant(pending.grantId)).toMatchObject({
      status: "VERIFIED",
      version: pending.version + 1,
      evidenceRef,
      expiresAt,
    });
    const projection = await db.current();
    expect(projection).toMatchObject({ status: "VERIFIED", authority: { allowed: true } });
    expect(JSON.stringify(projection)).not.toContain(evidenceRef);
    expect(JSON.stringify(projection)).not.toContain(outcome.attemptId);
    expect(db.tables.consentCommandReceipts).toHaveLength(2);
    expect(db.audits()).toHaveLength(2);
    expect(JSON.stringify(db.tables.auditLogs)).not.toContain(evidenceRef);
    expect(JSON.stringify(db.tables.auditLogs)).not.toContain(outcome.attemptId);
    expect(JSON.stringify(db.tables.consentCommandReceipts)).not.toContain(evidenceRef);
  });

  it("keeps withdrawal authoritative after a late outcome and retried commands", async () => {
    const db = setup();
    const { outcome, pending, verifiedVersion } = await db.verify();
    const command = {
      grantId: pending.grantId,
      expectedVersion: verifiedVersion,
      requestId: "withdraw-first",
    };
    await expect(
      db.withdraw({ ...command, expectedVersion: pending.version, requestId: "withdraw-stale" }),
    ).rejects.toMatchObject({ code: "stale" });
    await db.withdraw(command);
    const revoked = db.snapshot();

    await expect(
      db.apply({ ...outcome, requestId: "provider-late", outcome: { status: "rejected" } }),
    ).rejects.toMatchObject({ code: "stale" });
    expect(await db.apply(outcome)).toMatchObject({
      status: "REVOKED",
      authority: { allowed: false },
    });
    expect(await db.withdraw(command)).toMatchObject({
      status: "REVOKED",
      authority: { allowed: false },
    });

    expect(db.snapshot()).toEqual(revoked);
    expect(db.grant(pending.grantId)).toMatchObject({
      status: "REVOKED",
      version: verifiedVersion + 1,
      withdrawnAt: ISSUED_AT,
    });
    expect(await db.current()).toMatchObject({
      status: "REVOKED",
      authority: { allowed: false },
    });
    expect(db.audits()).toHaveLength(3);
    expect(db.tables.consentAuthorityLosses).toEqual([
      expect.objectContaining({
        grantId: pending.grantId,
        grantVersion: verifiedVersion + 1,
        reason: "REVOKED",
      }),
    ]);
  });

  it("rolls back withdrawal when writing the audit fails and commits a retry once", async () => {
    const db = setup();
    const { pending, verifiedVersion } = await db.verify();
    const command = {
      grantId: pending.grantId,
      expectedVersion: verifiedVersion,
      requestId: "withdraw-audit-retry",
    };
    const before = db.snapshot();

    db.failNextAudit();
    await expect(db.withdraw(command)).rejects.toThrow("synthetic audit write failure");
    expect(db.snapshot()).toEqual(before);
    expect(await db.current()).toMatchObject({
      status: "VERIFIED",
      authority: { allowed: true },
    });

    await db.withdraw(command);
    await db.withdraw(command);
    expect(db.grant(pending.grantId)).toMatchObject({
      status: "REVOKED",
      version: verifiedVersion + 1,
    });
    expect(await db.current()).toMatchObject({ authority: { allowed: false } });
    expect(db.tables.consentCommandReceipts).toHaveLength(3);
    expect(db.audits()).toHaveLength(3);
  });

  it("supersedes a grant on notice change and links a fresh evidence attempt", async () => {
    const db = setup();
    const { pending, verifiedVersion, outcome } = await db.verify();
    vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", "notice-2");
    expect(await db.current()).toMatchObject({ authority: { allowed: false } });

    await db.runMutation(() =>
      consent.reconcile._handler(db.asAdult(null), {
        grantId: pending.grantId,
        expectedVersion: verifiedVersion,
        requestId: "supersede-first",
      }),
    );
    const successor = await db.runMutation(() =>
      consent.begin._handler(db.recentAdult(), {
        ...db.beginArgs("begin-renewal"),
        noticeVersion: "notice-2",
      }),
    );
    expect(successor.grantId).not.toBe(pending.grantId);
    expect(db.grant(pending.grantId)).toMatchObject({
      status: "SUPERSEDED",
      version: verifiedVersion + 1,
    });
    expect(db.grant(successor.grantId)).toMatchObject({
      status: "PENDING",
      previousGrantId: pending.grantId,
      configuration: { noticeVersion: "notice-2" },
    });
    expect(db.grant(successor.grantId).attemptId).not.toBe(outcome.attemptId);
    expect(db.grant(successor.grantId)).not.toHaveProperty("evidenceRef");
    expect(await db.current()).toMatchObject({
      grantId: successor.grantId,
      status: "PENDING",
      authority: { allowed: false },
    });
    expect(db.tables.consentAuthorityLosses).toEqual([
      expect.objectContaining({ grantId: pending.grantId, reason: "SUPERSEDED" }),
    ]);
  });

  it("denies an expired grant before the expiry reconciler persists its transition", async () => {
    const db = setup();
    const { pending, verifiedVersion } = await db.verify();
    vi.setSystemTime(expiresAt);
    expect(db.grant(pending.grantId).status).toBe("VERIFIED");
    expect(await db.current()).toMatchObject({ authority: { allowed: false } });

    const reconcile = () =>
      db.runMutation(() =>
        consent.reconcile._handler(db.asAdult(null), {
          grantId: pending.grantId,
          expectedVersion: verifiedVersion,
          requestId: "expire-first",
        }),
      );
    await reconcile();
    await reconcile();
    expect(db.grant(pending.grantId)).toMatchObject({
      status: "EXPIRED",
      version: verifiedVersion + 1,
    });
    expect(await db.current()).toMatchObject({
      status: "EXPIRED",
      authority: { allowed: false },
    });
    expect(db.audits()).toHaveLength(3);
  });

  it("does not expose provider proof or reconciliation as public inputs", () => {
    expect(consent.applyProviderOutcome.isInternal).toBe(true);
    expect(consent.reconcile.isInternal).toBe(true);
    expect(consent.current.isPublic).toBe(true);
    expect(consent.begin.isPublic).toBe(true);
    expect(consent.withdraw.isPublic).toBe(true);
    for (const handler of Object.values(consent).filter((entry) => entry.isPublic)) {
      expect(handler.exportArgs()).not.toMatch(
        /"(attemptId|evidenceRef|verifiedAt|guardianAdultId|authority|outcome|providerId)"/,
      );
    }
  });
});
