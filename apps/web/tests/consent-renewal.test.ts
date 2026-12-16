import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROVISIONAL_SLOT_VERSION, type ConsentGrant } from "@storytime/validators";
import { createConsentFixture } from "./fixtures/consentDb";
import {
  FAMILY_ID,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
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
  isPublic?: boolean;
};
type Target = { familyId: string; profileId?: string };
type Scope = Extract<ConsentGrant, { status: "PENDING" }>["scopes"][number];
type BeginArgs = Target & typeof notices & { scopes: Scope[]; requestId: string };
type Versioned = { grantId: string; expectedVersion: number; requestId: string };
type RenewArgs = BeginArgs & Required<Target> & Versioned & { confirmSupersession: boolean };
type Projection = {
  grantId: string;
  version: number;
  status: string;
  attemptExpiresAt?: number;
};
type Outcome = Versioned & {
  attemptId: string;
  providerId: string;
  outcome: { status: "verified"; evidenceRef: string; expiresAt: number } | { status: "rejected" };
};

const consent = await vi.importActual<{
  begin: Handler<BeginArgs, Projection>;
  current: Handler<Target>;
  renew: Handler<RenewArgs, Projection>;
  applyProviderOutcome: Handler<Outcome, Projection>;
}>("../../../convex/consentOps");

const notices = {
  noticeVersion: "notice-1",
  privacyPolicyVersion: "privacy-1",
  termsVersion: "terms-1",
};
const target = { familyId: FAMILY_ID, profileId: PROFILE_ID };
const evidenceRef = "synthetic-old-evidence";
const grantExpiry = ISSUED_AT + 60_000;

function setup() {
  const fixture = createConsentFixture({
    consentGrants: [],
    consentCommandReceipts: [],
    consentAuthorityLosses: [],
    provisionalChildSlots: [
      {
        _id: "provisional-slot",
        familyId: FAMILY_ID,
        ownerUserId: OWNER_ID,
        schemaVersion: PROVISIONAL_SLOT_VERSION,
        jurisdiction: "US",
        ageBand: "6-8",
        createdAt: ISSUED_AT,
        expiresAt: ISSUED_AT + 60 * 60_000,
      },
    ],
  });
  const recent = (actor = OWNER_ID) =>
    fixture.asAdult(actor, { storytime_reauthenticated_at: Date.now() });
  const begin = (requestId: string, changes: Partial<BeginArgs> = {}) =>
    fixture.runMutation(() =>
      consent.begin._handler(recent(), {
        ...target,
        ...notices,
        scopes: ["child_session"],
        requestId,
        ...changes,
      }),
    );
  const renew = (args: RenewArgs, ctx = recent()) =>
    fixture.runMutation(() => consent.renew._handler(ctx, args));
  const grant = (grantId: string) => {
    const row = fixture.tables.consentGrants.find((item) => item._id === grantId);
    if (!row) throw new Error("Missing consent grant");
    return row;
  };
  const outcome = (pending: Projection): Outcome => {
    const { attemptId } = grant(pending.grantId);
    if (typeof attemptId !== "string") throw new Error("Missing attempt ID");
    return {
      grantId: pending.grantId,
      expectedVersion: pending.version,
      requestId: "provider-first",
      attemptId,
      providerId: "mock",
      outcome: { status: "verified", evidenceRef, expiresAt: grantExpiry },
    };
  };
  const apply = (args: Outcome) =>
    fixture.runMutation(() => consent.applyProviderOutcome._handler(fixture.asAdult(null), args));
  const verify = async (changes?: Partial<BeginArgs>) => {
    const pending = await begin("first", changes);
    const provider = outcome(pending);
    return { verified: await apply(provider), provider };
  };
  const renewal = (prior: Projection, changes: Partial<RenewArgs> = {}): RenewArgs => ({
    ...target,
    ...notices,
    requestId: "renewal",
    grantId: prior.grantId,
    expectedVersion: prior.version,
    scopes: ["child_session", "chapter_capture"],
    confirmSupersession: true,
    ...changes,
  });
  const current = (subject: Target = target) =>
    consent.current._handler(fixture.asAdult(OWNER_ID), subject);
  const failSuccessorAudit = () => {
    const insert = fixture.db.insert;
    fixture.db.insert = async (table, value) => {
      const id = await insert(table, value);
      if (table === "auditLogs" && value.action === "consent.begin") {
        fixture.db.insert = insert;
        throw new Error("synthetic successor audit failure");
      }
      return id;
    };
  };
  return {
    ...fixture,
    recent,
    begin,
    renew,
    grant,
    outcome,
    apply,
    verify,
    renewal,
    current,
    failSuccessorAudit,
  };
}

describe("consent renewal handlers", () => {
  beforeEach(() => {
    vi.setSystemTime(ISSUED_AT);
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("VPC_PROVIDER", "mock");
    vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", notices.noticeVersion);
    vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", notices.privacyPolicyVersion);
    vi.stubEnv("STORYTIME_CONSENT_TERMS_VERSION", notices.termsVersion);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("requires confirmation and atomically ends old authority and creates one pending successor", async () => {
    const db = setup();
    const { verified, provider } = await db.verify();
    const args = db.renewal(verified);
    const before = db.snapshot();
    await expect(db.renew({ ...args, confirmSupersession: false })).rejects.toMatchObject({
      data: { code: "consent_supersession_confirmation_required" },
    });
    expect(db.snapshot()).toEqual(before);
    expect(await db.current()).toMatchObject({ authority: { allowed: true } });

    const [successor, duplicate] = await Promise.all([db.renew(args), db.renew(args)]);
    expect(duplicate).toEqual(successor);
    expect(await db.renew({ ...args, scopes: [...args.scopes].reverse() })).toEqual(successor);
    expect(successor).toMatchObject({
      status: "PENDING",
      scopes: ["chapter_capture", "child_session"],
      authority: { allowed: false },
    });
    expect(db.grant(verified.grantId)).toMatchObject({
      status: "SUPERSEDED",
      version: verified.version + 1,
    });
    expect(db.grant(successor.grantId)).toMatchObject({ previousGrantId: verified.grantId });
    expect(db.grant(successor.grantId).attemptId).not.toBe(provider.attemptId);
    expect(db.grant(successor.grantId)).not.toHaveProperty("evidenceRef");
    expect(JSON.stringify(successor)).not.toMatch(/evidenceRef|attemptId/);
    expect(db.tables.consentAuthorityLosses).toEqual([
      expect.objectContaining({
        grantId: verified.grantId,
        grantVersion: verified.version + 1,
        reason: "SUPERSEDED",
      }),
    ]);
    expect(db.tables.consentCommandReceipts).toHaveLength(3);

    await expect(db.renew({ ...args, confirmSupersession: false })).rejects.toMatchObject({
      code: "consent_request_conflict",
    });
    await expect(db.renew({ ...args, requestId: "competing-renewal" })).rejects.toMatchObject({
      code: "consent_grant_stale",
    });
    await expect(db.apply({ ...provider, requestId: "late-provider" })).rejects.toMatchObject({
      code: "consent_grant_stale",
    });
    expect(await db.apply(provider)).toMatchObject({
      status: "SUPERSEDED",
      authority: { allowed: false },
    });
    await expect(
      db.apply({ ...db.outcome(successor), requestId: "duplicate-evidence" }),
    ).rejects.toMatchObject({
      code: "consent_evidence_replayed",
    });
    expect(await db.current()).toEqual(successor);
    expect(
      await db.apply({
        ...db.outcome(successor),
        requestId: "fresh-provider",
        outcome: {
          status: "verified",
          evidenceRef: "synthetic-new-evidence",
          expiresAt: grantExpiry,
        },
      }),
    ).toMatchObject({
      grantId: successor.grantId,
      status: "VERIFIED",
      authority: { allowed: true },
    });
  });

  it("denies unchanged scope sets, stale versions, unauthorized adults, and unrelated subjects", async () => {
    const db = setup();
    const { verified } = await db.verify({ scopes: ["chapter_capture", "child_session"] });
    const args = db.renewal(verified, { scopes: ["private_replay"] });
    const before = db.snapshot();
    await expect(
      db.renew({ ...args, scopes: ["child_session", "chapter_capture"] }),
    ).rejects.toMatchObject({ code: "invalid_transition" });
    await expect(
      db.renew({ ...args, expectedVersion: verified.version - 1 }),
    ).rejects.toMatchObject({ code: "consent_grant_stale" });
    await expect(db.renew({ ...args, profileId: SECOND_PROFILE_ID })).rejects.toMatchObject({
      code: "consent_grant_stale",
    });
    await expect(db.renew({ ...args, familyId: "unrelated-family" })).rejects.toMatchObject({
      code: "consent_subject_unavailable",
    });
    await expect(db.renew(args, db.recent(OTHER_ID))).rejects.toThrow();
    await expect(db.renew(args, db.asAdult(OWNER_ID))).rejects.toMatchObject({
      data: { code: "recent_authentication_required" },
    });
    await expect(db.renew({ ...args, termsVersion: "stale-terms" })).rejects.toMatchObject({
      data: { code: "consent_notice_stale" },
    });
    vi.stubEnv("APP_ENV", "production");
    await expect(db.renew(args)).rejects.toMatchObject({
      data: { code: "consent_provider_unavailable" },
    });
    expect(db.snapshot()).toEqual(before);
  });

  it("reconciles obsolete policy and rolls back the predecessor when successor audit fails", async () => {
    const db = setup();
    const { verified } = await db.verify();
    vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", "privacy-2");
    const args = db.renewal(verified, {
      privacyPolicyVersion: "privacy-2",
      scopes: ["child_session"],
      confirmSupersession: false,
    });
    const before = db.snapshot();
    db.failSuccessorAudit();
    await expect(db.renew(args)).rejects.toThrow("synthetic successor audit failure");
    expect(db.snapshot()).toEqual(before);
    const replacement = await db.renew(args);
    expect(await db.renew(args)).toEqual(replacement);
    expect(db.grant(verified.grantId).status).toBe("SUPERSEDED");
    expect(await db.current()).toMatchObject({ status: "PENDING", authority: { allowed: false } });
    expect(db.tables.consentAuthorityLosses).toHaveLength(1);
  });

  it.each(["PENDING", "VERIFIED"] as const)(
    "retries %s only at expiry within the same subject",
    async (status) => {
      const db = setup();
      const pending = await db.begin("first");
      const provider = db.outcome(pending);
      const prior = status === "VERIFIED" ? await db.apply(provider) : pending;
      const deadline = status === "VERIFIED" ? grantExpiry : pending.attemptExpiresAt;
      if (deadline === undefined) throw new Error("Missing attempt expiry");
      const args = db.renewal(prior, { scopes: ["child_session"], confirmSupersession: false });
      vi.setSystemTime(deadline - 1);
      const before = db.snapshot();
      await expect(db.renew(args)).rejects.toThrow();
      expect(db.snapshot()).toEqual(before);
      vi.setSystemTime(deadline);
      const next = await db.renew(args);
      expect(db.grant(prior.grantId).status).toBe(status === "VERIFIED" ? "EXPIRED" : "REJECTED");
      expect(db.grant(next.grantId)).toMatchObject({
        previousGrantId: prior.grantId,
        status: "PENDING",
      });
      expect(db.tables.consentAuthorityLosses).toHaveLength(status === "VERIFIED" ? 1 : 0);
    },
  );

  it.each(["PENDING", "VERIFIED"] as const)(
    "atomically retries a provisional %s grant at exact expiry and rejects late outcomes",
    async (status) => {
      const db = setup();
      const slot = { profileId: undefined };
      await expect(
        db.begin("bad-scope", { ...slot, scopes: ["child_session", "private_replay"] }),
      ).rejects.toMatchObject({
        code: "consent_initial_scope_invalid",
      });
      const pending = await db.begin("first", slot);
      const provider = db.outcome(pending);
      if (status === "VERIFIED") await db.apply(provider);
      const deadline = status === "VERIFIED" ? grantExpiry : pending.attemptExpiresAt;
      if (deadline === undefined) throw new Error("Missing attempt expiry");
      const retry = () => db.begin("retry", slot);
      vi.setSystemTime(deadline - 1);
      const before = db.snapshot();
      await expect(retry()).rejects.toMatchObject({ code: "consent_successor_denied" });
      expect(db.snapshot()).toEqual(before);

      vi.setSystemTime(deadline);
      db.failSuccessorAudit();
      await expect(retry()).rejects.toThrow("synthetic successor audit failure");
      expect(db.snapshot()).toEqual(before);
      const successor = await retry();
      expect(await retry()).toEqual(successor);
      expect(db.grant(pending.grantId)).toMatchObject(
        status === "VERIFIED"
          ? { status: "EXPIRED" }
          : { status: "REJECTED", reason: "attempt_expired" },
      );
      expect(db.grant(successor.grantId)).toMatchObject({
        previousGrantId: pending.grantId,
        slotId: "provisional-slot",
        status: "PENDING",
      });
      await expect(
        db.apply({ ...provider, requestId: "late-slot-provider" }),
      ).rejects.toMatchObject({
        code: "consent_grant_stale",
      });
      expect(db.tables.consentAuthorityLosses).toHaveLength(status === "VERIFIED" ? 1 : 0);
      expect(await db.current({ familyId: FAMILY_ID })).toEqual(successor);
    },
  );

  it("requires a public profile target and only exposes client inputs", () => {
    expect(consent.renew.isPublic).toBe(true);
    expect(JSON.parse(consent.renew.exportArgs()).value.profileId).toMatchObject({
      optional: false,
    });
    expect(consent.renew.exportArgs()).not.toMatch(
      /attemptId|evidenceRef|verifiedAt|guardianAdultId|providerId/,
    );
  });
});
