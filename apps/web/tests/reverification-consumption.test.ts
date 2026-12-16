import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issueRecentAuthProof, type RecentAuthAction } from "@storytime/validators";
import { createActivationFixture } from "./fixtures/activationDb";
import { createConsentFixture } from "./fixtures/consentDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  identityFor,
  type Fixture,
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
type Projection = { grantId: string; version: number; status: string };
type Transition = { grantId: string; expectedVersion: number; requestId: string };
type Outcome = Transition & {
  attemptId: string;
  providerId: string;
  outcome: { status: "verified"; evidenceRef: string; expiresAt: number } | { status: "rejected" };
};

const consent = await vi.importActual<{
  begin: Handler<
    Target & typeof notice & { scopes: string[]; requestId: string } & ProofArg,
    Projection
  >;
  renew: Handler<
    Target &
      Required<Target> &
      typeof notice & {
        scopes: string[];
        requestId: string;
        grantId: string;
        expectedVersion: number;
        confirmSupersession: boolean;
      } & ProofArg,
    Projection
  >;
  withdraw: Handler<Target & Transition & ProofArg, Projection>;
  applyProviderOutcome: Handler<Outcome, Projection>;
}>("../../../convex/consentOps");
const profiles = await vi.importActual<{
  activateFirst: Handler<
    Transition & { familyId: string; displayName: string } & ProofArg,
    { profileId: string }
  >;
  activationStatus: Handler<
    { familyId: string; grantId: string; expectedVersion: number; requestId: string },
    { profileId: string } | null
  >;
}>("../../../convex/profiles");
const families = await vi.importActual<{
  createMine: Handler<{ creationRequestId: string }, string>;
}>("../../../convex/families");
const slots = await vi.importActual<{
  begin: Handler<
    { familyId: string; jurisdiction: string; ageBand: string },
    { expiresAt: number }
  >;
}>("../../../convex/childSlots");
const { readProfileConsentAuthority } = await vi.importActual<{
  readProfileConsentAuthority: (
    ctx: TestContext,
    target: Required<Target>,
    scopes: string[],
    timestamp: number,
  ) => Promise<unknown>;
}>("../../../convex/lib/consentGrants");
const { recentAuthReceiptCleanupLimit, recentAuthReceiptRetentionMs, requireRecentAuthentication } =
  await vi.importActual<{
    recentAuthReceiptCleanupLimit: number;
    recentAuthReceiptRetentionMs: number;
    requireRecentAuthentication: (
      ctx: TestContext,
      nowMs: number,
      command: {
        action: RecentAuthAction;
        payload: Record<string, unknown>;
        proof: string | undefined;
      },
    ) => Promise<void>;
  }>("../../../convex/lib/recentAuth");

type ProofArg = { recentAuthProof?: string };

const issuer = "https://test-clerk.example";
const secret = "synthetic-consumption-secret-at-least-32-bytes";
const sid = "sess_synthetic";
const notice = {
  noticeVersion: "notice-1",
  privacyPolicyVersion: "privacy-1",
  termsVersion: "terms-1",
};
const childSessionScopes = ["child_session"] as const;
const signedClaims = {
  fva: [0, -1],
  iat: Math.floor(ISSUED_AT / 1000) - 10,
  exp: Math.floor(ISSUED_AT / 1000) + 110,
};
const grantExpiry = ISSUED_AT + 60 * 60_000;

type IdentityOverrides = Record<string, unknown>;

function adultClaims(overrides: IdentityOverrides = {}) {
  return { issuer, sid, ...overrides };
}

async function issueProof(
  action: RecentAuthAction,
  payload: Record<string, unknown>,
  overrides: {
    key?: string;
    issuer?: string;
    subject?: string;
    sid?: string;
    environment?: string;
    claims?: unknown;
    nowMs?: number;
  } = {},
) {
  const proof = await issueRecentAuthProof({
    key: overrides.key ?? secret,
    identity: {
      issuer: overrides.issuer ?? issuer,
      subject: overrides.subject ?? identityFor(OWNER_ID).subject,
      sid: overrides.sid ?? sid,
    },
    environment: overrides.environment ?? "test",
    action,
    payload,
    claims: overrides.claims ?? signedClaims,
    nowMs: overrides.nowMs ?? Date.now(),
  });
  if (proof === null) throw new Error("Synthetic proof issuance unexpectedly failed");
  return proof;
}

async function digestOf(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function withProof<Args extends object>(args: Args, proof: string | undefined): Args & ProofArg {
  return proof === undefined ? args : { ...args, recentAuthProof: proof };
}

function beginArgs(changes: Record<string, unknown> = {}) {
  return {
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    ...notice,
    scopes: ["child_session"],
    requestId: "begin-1",
    ...changes,
  };
}

function beginPayload(changes: Record<string, unknown> = {}) {
  return {
    familyId: FAMILY_ID,
    requestId: "begin-1",
    profileId: PROFILE_ID,
    ...notice,
    scopes: ["child_session"],
    ...changes,
  };
}

function renewArgs(verified: Projection, changes: Record<string, unknown> = {}) {
  return {
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    ...notice,
    requestId: "renew-1",
    grantId: verified.grantId,
    expectedVersion: verified.version,
    scopes: ["child_session", "chapter_capture"],
    confirmSupersession: true,
    ...changes,
  };
}

function renewPayload(verified: Projection, changes: Record<string, unknown> = {}) {
  return {
    familyId: FAMILY_ID,
    requestId: "renew-1",
    profileId: PROFILE_ID,
    grantId: verified.grantId,
    expectedVersion: verified.version,
    ...notice,
    scopes: ["child_session", "chapter_capture"],
    confirmSupersession: true,
    ...changes,
  };
}

function withdrawArgs(verified: Projection, changes: Record<string, unknown> = {}) {
  return {
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    grantId: verified.grantId,
    expectedVersion: verified.version,
    requestId: "withdraw-1",
    ...changes,
  };
}

function withdrawPayload(verified: Projection, changes: Record<string, unknown> = {}) {
  return {
    familyId: FAMILY_ID,
    requestId: "withdraw-1",
    profileId: PROFILE_ID,
    grantId: verified.grantId,
    expectedVersion: verified.version,
    ...changes,
  };
}

function consentSetup() {
  const fixture = createConsentFixture({
    consentGrants: [],
    consentCommandReceipts: [],
    consentAuthorityLosses: [],
    noticeAcceptances: [],
    recentAuthReceipts: [],
  });
  const adult = (claims: IdentityOverrides = {}) => fixture.asAdult(OWNER_ID, adultClaims(claims));
  const begin = (args: Parameters<typeof consent.begin._handler>[1]) =>
    fixture.runMutation(() => consent.begin._handler(adult(), args));
  return { ...fixture, adult, begin };
}

function grantRow(setup: Fixture, grantId: string) {
  const row = setup.tables.consentGrants.find((item) => item._id === grantId);
  if (!row) throw new Error(`Missing consent grant ${grantId}`);
  return row;
}

async function verifyPending(setup: Fixture, pending: Projection) {
  const attemptId = grantRow(setup, pending.grantId).attemptId;
  if (typeof attemptId !== "string") throw new Error("Missing provider attempt ID");
  return setup.runMutation(() =>
    consent.applyProviderOutcome._handler(setup.asAdult(null), {
      grantId: pending.grantId,
      expectedVersion: pending.version,
      attemptId,
      providerId: "mock",
      requestId: `provider-${pending.grantId}`,
      outcome: {
        status: "verified",
        evidenceRef: `evidence-${pending.grantId}`,
        expiresAt: grantExpiry,
      },
    }),
  );
}

async function activationSetup() {
  const fixture = createActivationFixture();
  const adult = (claims: IdentityOverrides = {}) => fixture.asAdult(OWNER_ID, adultClaims(claims));
  const familyId = await fixture.runMutation(() =>
    families.createMine._handler(adult(), { creationRequestId: "create-consent-family" }),
  );
  await fixture.runMutation(() =>
    slots.begin._handler(adult(), { familyId, jurisdiction: "US", ageBand: "9-10" }),
  );
  const beginCommand = {
    familyId,
    requestId: "slot-begin",
    ...notice,
    scopes: [...childSessionScopes],
  };
  const beginProof = await issueProof("consentOps:begin", beginCommand);
  const pending = await fixture.runMutation(() =>
    consent.begin._handler(adult(), { ...beginCommand, recentAuthProof: beginProof }),
  );
  const verified = await verifyPending(fixture, pending);
  const activationCommand = {
    familyId,
    requestId: "activate-1",
    grantId: verified.grantId,
    expectedVersion: verified.version,
    displayName: "Synthetic Sprout",
  };
  const activationProof = await issueProof("profiles:activateFirst", activationCommand);
  const activate = (
    args: Parameters<typeof profiles.activateFirst._handler>[1],
    claims: IdentityOverrides = {},
  ) => fixture.runMutation(() => profiles.activateFirst._handler(adult(claims), args));
  return {
    ...fixture,
    adult,
    familyId,
    beginCommand,
    beginProof,
    verified,
    activationCommand,
    activationProof,
    activate,
  };
}

type ActivationSetup = Awaited<ReturnType<typeof activationSetup>>;

function expectDenied(promise: Promise<unknown>) {
  return expect(promise).rejects.toMatchObject({
    data: { code: "recent_authentication_required" },
  });
}

function receipts(setup: Pick<Fixture, "tables">) {
  return setup.tables.recentAuthReceipts ?? [];
}

const selfDeletionAction = "accountDeletion:request";
const selfDeletionPayload = { requestId: "25bf9204-d48b-4baa-8b0f-3f5184906a71" };
const selfDeletionSid = "sess_selfDeletion";

function expectSelfDeletionDenied(promise: Promise<unknown>) {
  return expect(promise).rejects.toMatchObject({ code: "recent_authentication_required" });
}

function selfDeletionSetup() {
  const db = createConsentFixture({ childModeLocks: [] });
  const issue = (overrides: NonNullable<Parameters<typeof issueProof>[2]> = {}) =>
    issueProof(selfDeletionAction, selfDeletionPayload, { sid: selfDeletionSid, ...overrides });
  const consume = (
    proof: string | undefined,
    payload: Record<string, unknown> = selfDeletionPayload,
  ) =>
    db.runMutation(() =>
      requireRecentAuthentication(
        db.asAdult(
          OWNER_ID,
          adultClaims({ sid: selfDeletionSid, storytime_reauthenticated_at: ISSUED_AT }),
        ),
        Date.now(),
        { action: selfDeletionAction, payload, proof },
      ),
    );
  return { ...db, issue, consume };
}

describe("ADR-031 proof consumption", () => {
  beforeEach(() => {
    vi.setSystemTime(ISSUED_AT);
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("VPC_PROVIDER", "mock");
    vi.stubEnv("CONVEX_DEPLOYMENT", undefined);
    vi.stubEnv("STORYTIME_DATA_REGION", undefined);
    vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", notice.noticeVersion);
    vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", notice.privacyPolicyVersion);
    vi.stubEnv("STORYTIME_CONSENT_TERMS_VERSION", notice.termsVersion);
    vi.stubEnv("STORYTIME_REAUTH_SECRET", secret);
    vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  describe("self-account deletion", () => {
    it("consumes the exact proof once and saves only its digest and timestamps", async () => {
      const db = selfDeletionSetup();
      const proof = await db.issue();

      const results = await Promise.allSettled([db.consume(proof), db.consume(proof)]);
      expect(results).toEqual(
        expect.arrayContaining([
          { status: "fulfilled", value: undefined },
          {
            status: "rejected",
            reason: expect.objectContaining({
              code: "recent_authentication_required",
            }),
          },
        ]),
      );
      await expectSelfDeletionDenied(db.consume(proof));
      expect(receipts(db)).toHaveLength(1);
      expect(receipts(db)[0]).toMatchObject({
        digest: await digestOf(proof),
        createdAt: ISSUED_AT,
        expiresAt: ISSUED_AT + recentAuthReceiptRetentionMs,
      });
      expect(db.storedJson()).not.toContain(proof);
      expect(db.storedJson()).not.toContain(selfDeletionPayload.requestId);
    });

    it("denies missing, malformed, stale and wrong-command proofs despite a trusted claim", async () => {
      const db = selfDeletionSetup();
      const chapterProof = await issueProof(
        "chapterDeletion:requestChapterDeletion",
        { ...selfDeletionPayload, chapterId: "chapter_synthetic" },
        { sid: selfDeletionSid },
      );
      const proof = await db.issue();
      await expectSelfDeletionDenied(db.consume(undefined));
      await expectSelfDeletionDenied(db.consume("not-a-proof"));
      await expectSelfDeletionDenied(db.consume(chapterProof));
      vi.setSystemTime(ISSUED_AT + 60_000);
      await expectSelfDeletionDenied(db.consume(proof));
      expect(receipts(db)).toEqual([]);
    });

    it("rejects changes to the request, actor, session or environment without consuming the proof", async () => {
      const db = selfDeletionSetup();
      const proof = await db.issue();
      await expectSelfDeletionDenied(
        db.consume(proof, { requestId: "25bf9204-d48b-4baa-8b0f-3f5184906a72" }),
      );
      await expectSelfDeletionDenied(
        db.consume(proof, { ...selfDeletionPayload, adultUserId: GUARDIAN_ID }),
      );
      for (const binding of [
        { subject: identityFor(GUARDIAN_ID).subject },
        { sid: "sess_other" },
        { environment: "development" },
      ]) {
        await expectSelfDeletionDenied(db.consume(await db.issue(binding)));
      }
      expect(receipts(db)).toEqual([]);
      await expect(db.consume(proof)).resolves.toBeUndefined();
    });

    it("denies a valid proof while the verified session is in child mode", async () => {
      const db = selfDeletionSetup();
      const proof = await db.issue();
      db.tables.childModeLocks.push({
        _id: "child-lock",
        userId: OWNER_ID,
        sessionHash: await digestOf(JSON.stringify([issuer, selfDeletionSid])),
      });
      const before = db.snapshot();
      await expect(db.consume(proof)).rejects.toMatchObject({ code: "child_mode_locked" });
      expect(db.snapshot()).toEqual(before);
      expect(receipts(db)).toEqual([]);
    });
  });

  describe("child profile deletion", () => {
    const action = "profileDeletion:request";
    const payload = {
      profileId: PROFILE_ID,
      requestId: "25bf9204-d48b-4baa-8b0f-3f5184906a71",
    };

    function setup() {
      const db = consentSetup();
      const adult = db.adult({ storytime_reauthenticated_at: ISSUED_AT });
      const consume = (proof: string | undefined, commandPayload = payload) =>
        db.runMutation(async () => {
          await requireRecentAuthentication(adult, Date.now(), {
            action,
            payload: commandPayload,
            proof,
          });
          // Model a downstream write in the same transaction as proof consumption.
          await adult.db.insert("auditLogs", { action, createdAt: Date.now() });
        });
      return { ...db, consume };
    }

    it("denies a missing proof before writing, even with a fresh trusted claim", async () => {
      const db = setup();
      const before = db.snapshot();
      await expect(db.consume(undefined)).rejects.toMatchObject({
        code: "recent_authentication_required",
      });
      expect(db.snapshot()).toEqual(before);
    });

    it("denies a changed profile, changed request or wrong action without consuming the proof", async () => {
      const db = setup();
      const proof = await issueProof(action, payload);
      const wrongActionProof = await issueProof("chapterDeletion:requestChapterDeletion", {
        chapterId: payload.profileId,
        requestId: payload.requestId,
      });
      const before = db.snapshot();
      for (const [candidate, commandPayload] of [
        [proof, { ...payload, profileId: SECOND_PROFILE_ID }],
        [proof, { ...payload, requestId: "25bf9204-d48b-4baa-8b0f-3f5184906a72" }],
        [wrongActionProof, payload],
      ] as const) {
        await expect(db.consume(candidate, commandPayload)).rejects.toMatchObject({
          code: "recent_authentication_required",
        });
        expect(db.snapshot()).toEqual(before);
      }
      await expect(db.consume(proof)).resolves.toBeUndefined();
      expect(receipts(db)).toHaveLength(1);
    });

    it("rolls back a failed write, then commits the original proof once", async () => {
      const db = setup();
      const proof = await issueProof(action, payload);
      const before = db.snapshot();
      db.failNextAudit();
      await expect(db.consume(proof)).rejects.toThrow("synthetic audit write failure");
      expect(db.snapshot()).toEqual(before);
      expect(receipts(db)).toEqual([]);

      await expect(db.consume(proof)).resolves.toBeUndefined();
      expect(receipts(db)).toEqual([
        expect.objectContaining({
          digest: await digestOf(proof),
          createdAt: ISSUED_AT,
          expiresAt: ISSUED_AT + recentAuthReceiptRetentionMs,
        }),
      ]);
      const committed = db.snapshot();
      await expect(db.consume(proof)).rejects.toMatchObject({
        code: "recent_authentication_required",
      });
      expect(db.snapshot()).toEqual(committed);
    });
  });

  it("accepts exact proofs on the real begin, renew and withdraw handlers", async () => {
    const db = consentSetup();

    // Property order is canonical inside the shared schema; the consumer rebuilds the same order.
    const reordered = Object.fromEntries(Object.entries(beginPayload()).reverse());
    const beginProof = await issueProof("consentOps:begin", reordered);
    const pending = await db.begin(withProof(beginArgs(), beginProof));
    const verified = await verifyPending(db, pending);

    const renewProof = await issueProof("consentOps:renew", renewPayload(verified));
    const successor = await db.runMutation(() =>
      consent.renew._handler(db.adult(), withProof(renewArgs(verified), renewProof)),
    );
    expect(successor).toMatchObject({
      status: "PENDING",
      version: 2,
      scopes: ["chapter_capture", "child_session"],
    });
    expect(grantRow(db, verified.grantId)).toMatchObject({ status: "SUPERSEDED" });

    const verifiedSuccessor = await verifyPending(db, successor);
    const withdrawProof = await issueProof(
      "consentOps:withdraw",
      withdrawPayload(verifiedSuccessor),
    );
    const withdrawn = await db.runMutation(() =>
      consent.withdraw._handler(
        db.adult(),
        withProof(withdrawArgs(verifiedSuccessor), withdrawProof),
      ),
    );
    expect(withdrawn).toMatchObject({ status: "REVOKED", version: 4 });

    expect(receipts(db)).toHaveLength(3);
    for (const receipt of receipts(db)) {
      expect(
        Object.keys(receipt)
          .filter((key) => !key.startsWith("_"))
          .sort(),
      ).toEqual(["createdAt", "digest", "expiresAt"]);
      expect(receipt.digest).toMatch(/^[0-9a-f]{64}$/);
    }
    const proofs = [beginProof, renewProof, withdrawProof];
    expect(new Set(receipts(db).map((receipt) => receipt.digest))).toEqual(
      new Set(await Promise.all(proofs.map(digestOf))),
    );
    expect(receipts(db)[0]).toMatchObject({ expiresAt: ISSUED_AT + recentAuthReceiptRetentionMs });
    for (const proof of proofs) {
      expect(db.storedJson()).not.toContain(proof);
    }
  });

  it("accepts exact proofs on the real first-profile activation handler", async () => {
    const db = await activationSetup();
    const result = await db.activate(withProof(db.activationCommand, db.activationProof));

    expect(result.profileId).toBeTypeOf("string");
    expect(db.tables.profiles).toEqual([expect.objectContaining({ _id: result.profileId })]);
    expect(db.tables.provisionalChildSlots).toEqual([]);
    expect(db.tables.profileActivationReceipts).toHaveLength(1);
    expect(receipts(db)).toHaveLength(2);
    expect(JSON.stringify(db.tables.profileActivationReceipts)).not.toContain(
      db.activationCommand.displayName,
    );
    expect(JSON.stringify(db.tables.auditLogs)).not.toContain(db.activationCommand.displayName);
    expect(db.storedJson()).not.toContain(db.activationProof);

    for (const scope of ["chapter_capture", "submitted_turn_processing", "private_replay"]) {
      await expect(
        readProfileConsentAuthority(
          db.adult(),
          { familyId: db.familyId, profileId: result.profileId },
          [scope],
          Date.now(),
        ),
      ).resolves.toMatchObject({ allowed: false });
    }
  });

  it("rejects a proof issued for another subject", async () => {
    const db = consentSetup();
    const proof = await issueProof("consentOps:begin", beginPayload(), {
      subject: identityFor("user-other").subject,
    });
    const before = db.snapshot();
    await expectDenied(db.begin(withProof(beginArgs(), proof)));
    expect(db.snapshot()).toEqual(before);
  });

  it.each([
    ["a different session binding", { issuer, sid: "sess_other" }],
    ["a missing session binding", { issuer, sid: undefined }],
    ["an untrusted identity issuer", { issuer: "https://other-clerk.example", sid }],
  ])("rejects %s even with a valid proof", async (_label, claims) => {
    const db = consentSetup();
    const proof = await issueProof("consentOps:begin", beginPayload());
    const before = db.snapshot();
    const ctx = db.adult(claims);
    await expectDenied(
      db.runMutation(() => consent.begin._handler(ctx, withProof(beginArgs(), proof))),
    );
    expect(db.snapshot()).toEqual(before);
  });

  it("rejects an expired proof at the exact boundary", async () => {
    const db = consentSetup();
    const proof = await issueProof("consentOps:begin", beginPayload());
    vi.setSystemTime(ISSUED_AT + 59_999);
    await expect(db.begin(withProof(beginArgs(), proof))).resolves.toMatchObject({
      status: "PENDING",
    });

    const second = consentSetup();
    vi.setSystemTime(ISSUED_AT);
    const expiredProof = await issueProof("consentOps:begin", beginPayload());
    vi.setSystemTime(ISSUED_AT + 60_000);
    const before = second.snapshot();
    await expectDenied(second.begin(withProof(beginArgs(), expiredProof)));
    expect(second.snapshot()).toEqual(before);
  });

  it("rejects replayed proofs sequentially and concurrently without repeating writes", async () => {
    const db = consentSetup();
    const proof = await issueProof("consentOps:begin", beginPayload());
    const pending = await db.begin(withProof(beginArgs(), proof));
    const committed = db.snapshot();
    await expectDenied(db.begin(withProof(beginArgs(), proof)));
    expect(db.snapshot()).toEqual(committed);

    const concurrent = consentSetup();
    const concurrentProof = await issueProof("consentOps:begin", beginPayload());
    const results = await Promise.allSettled([
      concurrent.begin(withProof(beginArgs(), concurrentProof)),
      concurrent.begin(withProof(beginArgs(), concurrentProof)),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(receipts(concurrent)).toHaveLength(1);
    expect(concurrent.tables.consentGrants).toHaveLength(1);
    expect(pending.grantId).toBeTypeOf("string");
  });

  it("rolls back consumption with a failed audit and allows the original proof once", async () => {
    const db = consentSetup();
    const proof = await issueProof("consentOps:begin", beginPayload());
    db.failNextAudit();
    const before = db.snapshot();
    await expect(db.begin(withProof(beginArgs(), proof))).rejects.toThrow(
      "synthetic audit write failure",
    );
    expect(db.snapshot()).toEqual(before);
    expect(receipts(db)).toEqual([]);

    await expect(db.begin(withProof(beginArgs(), proof))).resolves.toMatchObject({
      status: "PENDING",
    });
    expect(receipts(db)).toHaveLength(1);
    expect(db.tables.consentGrants).toHaveLength(1);
  });

  it("rolls back activation consumption on audit failure and commits one retry", async () => {
    const db = await activationSetup();
    const before = db.snapshot();
    db.failNextAudit();
    await expect(db.activate(withProof(db.activationCommand, db.activationProof))).rejects.toThrow(
      "synthetic audit write failure",
    );
    expect(db.snapshot()).toEqual(before);
    expect(db.tables.profiles).toEqual([]);
    expect(receipts(db)).toHaveLength(1);

    const result = await db.activate(withProof(db.activationCommand, db.activationProof));
    expect(result.profileId).toBeTypeOf("string");
    expect(db.tables.profiles).toHaveLength(1);
    expect(db.tables.profileActivationReceipts).toHaveLength(1);
    expect(receipts(db)).toHaveLength(2);
  });

  it("allows a fresh proof to retry the same requestId without another domain write", async () => {
    const db = consentSetup();
    const firstProof = await issueProof("consentOps:begin", beginPayload());
    const first = await db.begin(withProof(beginArgs(), firstProof));
    const domainBefore = {
      consentGrants: structuredClone(db.tables.consentGrants),
      consentCommandReceipts: structuredClone(db.tables.consentCommandReceipts),
      auditLogs: structuredClone(db.tables.auditLogs),
    };

    const secondProof = await issueProof("consentOps:begin", beginPayload());
    const replay = await db.begin(withProof(beginArgs(), secondProof));
    expect(replay).toEqual(first);
    expect(db.tables.consentGrants).toEqual(domainBefore.consentGrants);
    expect(db.tables.consentCommandReceipts).toEqual(domainBefore.consentCommandReceipts);
    expect(db.tables.auditLogs).toEqual(domainBefore.auditLogs);
    expect(receipts(db)).toHaveLength(2);

    await expectDenied(db.begin(withProof(beginArgs(), secondProof)));
  });

  it("binds the exact action arguments and rejects altered values", async () => {
    const db = consentSetup();
    const proof = await issueProof("consentOps:begin", beginPayload());
    const before = db.snapshot();
    await expectDenied(db.begin(withProof(beginArgs({ requestId: "begin-other" }), proof)));
    expect(db.snapshot()).toEqual(before);

    const reversedProof = await issueProof("consentOps:begin", {
      ...beginPayload(),
      scopes: ["chapter_capture", "child_session"],
    });
    await expectDenied(db.begin(withProof(beginArgs(), reversedProof)));
    expect(db.snapshot()).toEqual(before);

    const activation = await activationSetup();
    const wrongNameProof = await issueProof("profiles:activateFirst", {
      ...activation.activationCommand,
      displayName: "Other Name",
    });
    const activationCount = receipts(activation).length;
    await expectDenied(
      activation.activate(withProof(activation.activationCommand, wrongNameProof)),
    );
    expect(activation.tables.profiles).toEqual([]);
    expect(receipts(activation)).toHaveLength(activationCount);
    await expect(
      activation.activate(withProof(activation.activationCommand, activation.activationProof)),
    ).resolves.toMatchObject({ profileId: expect.any(String) });
  });

  it("rejects supplied proofs when server configuration is missing or mismatched", async () => {
    for (const changes of [
      { STORYTIME_REAUTH_SECRET: undefined },
      { STORYTIME_REAUTH_SECRET: "short" },
      { CLERK_JWT_ISSUER_DOMAIN: undefined },
      { APP_ENV: "production" },
      { APP_ENV: "preview" },
    ] as const) {
      const db = consentSetup();
      const proof = await issueProof("consentOps:begin", beginPayload());
      for (const [name, value] of Object.entries(changes)) vi.stubEnv(name, value);
      await expectDenied(db.begin(withProof(beginArgs(), proof)));
      expect(db.tables.consentGrants).toEqual([]);
      for (const name of Object.keys(changes)) vi.stubEnv(name, undefined);
      vi.stubEnv("APP_ENV", "test");
      vi.stubEnv("STORYTIME_REAUTH_SECRET", secret);
      vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
    }

    const db = consentSetup();
    const mismatchedKey = await issueProof("consentOps:begin", beginPayload(), {
      key: `${secret}-rotated`,
    });
    await expectDenied(db.begin(withProof(beginArgs(), mismatchedKey)));

    const otherEnvironment = await issueProof("consentOps:begin", beginPayload(), {
      environment: "development",
    });
    await expectDenied(db.begin(withProof(beginArgs(), otherEnvironment)));
  });

  it("never falls back to the trusted claim when a proof is supplied and invalid", async () => {
    const db = consentSetup();
    const trustedOnly = db.adult({ storytime_reauthenticated_at: ISSUED_AT });
    const valid = await issueProof("consentOps:begin", beginPayload());
    const tampered = `${valid.slice(0, -1)}${valid.endsWith("0") ? "1" : "0"}`;
    const before = db.snapshot();
    for (const proof of ["not-a-proof", tampered]) {
      await expectDenied(
        db.runMutation(() => consent.begin._handler(trustedOnly, withProof(beginArgs(), proof))),
      );
    }
    expect(db.snapshot()).toEqual(before);
  });

  it("preserves the trusted-claim path when no proof is supplied", async () => {
    const db = consentSetup();
    vi.stubEnv("STORYTIME_REAUTH_SECRET", undefined);
    const trustedOnly = db.adult({ storytime_reauthenticated_at: ISSUED_AT });
    const pending = await db.runMutation(() => consent.begin._handler(trustedOnly, beginArgs()));
    expect(pending).toMatchObject({ status: "PENDING" });
    expect(receipts(db)).toEqual([]);
  });

  it("stores only the proof digest and cleans expired receipts with a bounded batch", async () => {
    const db = consentSetup();
    const expired = Array.from({ length: 12 }, (_, index) => ({
      _id: `expired-${index}`,
      digest: `digest-${index}`,
      expiresAt: ISSUED_AT - (index + 1),
      createdAt: ISSUED_AT - 10_000,
    }));
    const live = {
      _id: "live-receipt",
      digest: "live-digest",
      expiresAt: ISSUED_AT + 1,
      createdAt: ISSUED_AT,
    };
    db.tables.recentAuthReceipts.push(...expired, live);

    const proof = await issueProof("consentOps:begin", beginPayload());
    await db.begin(withProof(beginArgs(), proof));

    const proofDigest = await digestOf(proof);
    const consumed = receipts(db).find((receipt) => receipt.digest === proofDigest);
    expect(consumed).toMatchObject({
      expiresAt: ISSUED_AT + recentAuthReceiptRetentionMs,
      createdAt: ISSUED_AT,
    });
    expect(
      Object.keys(consumed ?? {})
        .filter((key) => !key.startsWith("_"))
        .sort(),
    ).toEqual(["createdAt", "digest", "expiresAt"]);
    expect(receipts(db).filter((receipt) => Number(receipt.expiresAt) <= ISSUED_AT)).toHaveLength(
      12 - recentAuthReceiptCleanupLimit,
    );
    expect(receipts(db).find((receipt) => receipt._id === "live-receipt")).toBeDefined();
    expect(JSON.stringify(receipts(db))).not.toContain(secret);
    expect(JSON.stringify(receipts(db))).not.toContain(proof);
  });

  it("keeps the activation status lookup available after a lost response without the name", async () => {
    const db = await activationSetup();
    const result = await db.activate(withProof(db.activationCommand, db.activationProof));
    const statusKey = {
      familyId: db.familyId,
      grantId: db.activationCommand.grantId,
      expectedVersion: db.activationCommand.expectedVersion,
      requestId: db.activationCommand.requestId,
    };
    const status = await profiles.activationStatus._handler(db.adult(), statusKey);
    expect(status).toEqual(result);
    expect(db.storedJson()).not.toContain(db.activationProof);
    expect(Object.keys(statusKey).sort()).toEqual([
      "expectedVersion",
      "familyId",
      "grantId",
      "requestId",
    ]);
  });

  it("keeps family authorization independent of a verified proof", async () => {
    const db = consentSetup();
    const guardianSubject = identityFor(GUARDIAN_ID).subject;
    const args = beginArgs({ profileId: SECOND_PROFILE_ID, requestId: "guardian-begin" });
    const payload = beginPayload({ profileId: SECOND_PROFILE_ID, requestId: "guardian-begin" });
    const proof = await issueProof("consentOps:begin", payload, { subject: guardianSubject });
    const before = db.snapshot();
    await expect(
      db.runMutation(() =>
        consent.begin._handler(db.adult({ subject: guardianSubject }), withProof(args, proof)),
      ),
    ).rejects.toMatchObject({ code: "profile_assignment_required" });
    expect(db.snapshot()).toEqual(before);
    expect(receipts(db)).toEqual([]);
  });

  it("exposes only the optional proof as a new public argument on the four commands", () => {
    for (const handler of [
      consent.begin,
      consent.renew,
      consent.withdraw,
      profiles.activateFirst,
    ]) {
      expect(handler.isPublic).toBe(true);
      expect(JSON.parse(handler.exportArgs()).value.recentAuthProof).toMatchObject({
        optional: true,
      });
    }
  });
});
