import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConvexError, convexToJson } from "convex/values";
import { DomainError } from "../../../convex/lib/errors";
import { createActivationFixture } from "./fixtures/activationDb";
import { ISSUED_AT, OTHER_ID, OWNER_ID, type TestContext } from "./fixtures/invitationDb";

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
};

type Subject = { familyId: string; profileId?: string };
type Transition = { grantId: string; expectedVersion: number; requestId: string };
type ActivationStatus = { familyId: string } & Transition;
type Activation = ActivationStatus & { displayName: string };
type ActivationResult = { profileId: string };
type Projection = { grantId: string; version: number; status: string };
type CurrentConsent = Projection | { grantId: null; version: null; status: "NOT_STARTED" };
type Versions = typeof versions;

const families = await vi.importActual<{
  createMine: Handler<{ creationRequestId: string }, string>;
}>("../../../convex/families");
const slots = await vi.importActual<{
  begin: Handler<
    { familyId: string; jurisdiction: string; ageBand: string },
    { expiresAt: number }
  >;
  current: Handler<{ familyId: string }>;
}>("../../../convex/childSlots");
const consent = await vi.importActual<{
  acceptCurrentNotices: Handler<
    Versions & {
      acceptedRecordingNotice: boolean;
      acceptedAiProcessingNotice: boolean;
      acceptedDeletionNotice: boolean;
    }
  >;
  current: Handler<Subject, CurrentConsent>;
  begin: Handler<Subject & Versions & { scopes: string[]; requestId: string }, Projection>;
  withdraw: Handler<Subject & Transition>;
  applyProviderOutcome: Handler<
    Transition & {
      attemptId: string;
      providerId: string;
      outcome:
        { status: "verified"; evidenceRef: string; expiresAt: number } | { status: "rejected" };
    },
    Projection
  >;
}>("../../../convex/consentOps");
const profiles = await vi.importActual<{
  activateFirst: Handler<Activation, ActivationResult>;
  activationStatus: Handler<ActivationStatus, ActivationResult | null>;
  listMine: Handler<Record<string, never>>;
}>("../../../convex/profiles");
const { readProfileConsentAuthority } = await vi.importActual<{
  readProfileConsentAuthority: (
    ctx: TestContext,
    subject: Required<Subject>,
    scopes: string[],
    timestamp: number,
  ) => Promise<unknown>;
}>("../../../convex/lib/consentGrants");

const versions = {
  noticeVersion: "notice-1",
  privacyPolicyVersion: "privacy-1",
  termsVersion: "terms-1",
};
const scopes = ["child_session"];
const additionalScopes = ["chapter_capture", "submitted_turn_processing", "private_replay"];
const eligibility = { jurisdiction: "US", ageBand: "9-10" };
const displayName = "Synthetic Sprout";
const evidenceRef = "synthetic-activation-evidence";
const grantExpiresAt = ISSUED_AT + 60 * 60 * 1000;

async function setup() {
  const fixture = createActivationFixture();
  const adult = (actor: string | null = OWNER_ID) =>
    fixture.asAdult(actor, { storytime_reauthenticated_at: Date.now() });
  const createFamily = (actor = OWNER_ID, creationRequestId = "create-first-family") =>
    fixture.runMutation(() => families.createMine._handler(adult(actor), { creationRequestId }));
  const familyId = await createFamily();
  await fixture.runMutation(() =>
    consent.acceptCurrentNotices._handler(adult(), {
      ...versions,
      acceptedRecordingNotice: true,
      acceptedAiProcessingNotice: true,
      acceptedDeletionNotice: true,
    }),
  );
  const beginSlot = () =>
    fixture.runMutation(() => slots.begin._handler(adult(), { familyId, ...eligibility }));
  const { expiresAt: slotExpiresAt } = await beginSlot();
  const begin = (requestId = "begin-slot-consent", requestedScopes = scopes) =>
    fixture.runMutation(() =>
      consent.begin._handler(adult(), {
        familyId,
        ...versions,
        scopes: requestedScopes,
        requestId,
      }),
    );
  const applyOutcome = (
    pending: Projection,
    status: "verified" | "rejected" = "verified",
    expiresAt = grantExpiresAt,
  ) => {
    const { attemptId } = fixture.record("consentGrants", pending.grantId);
    if (typeof attemptId !== "string") throw new Error("Missing persisted provider attempt ID");
    return fixture.runMutation(() =>
      consent.applyProviderOutcome._handler(fixture.asAdult(null), {
        grantId: pending.grantId,
        expectedVersion: pending.version,
        requestId: `provider-${status}-${pending.grantId}`,
        providerId: "mock",
        attemptId,
        outcome: status === "verified" ? { status, evidenceRef, expiresAt } : { status },
      }),
    );
  };
  const activation = (grant: Projection): Activation => ({
    familyId,
    grantId: grant.grantId,
    expectedVersion: grant.version,
    requestId: "activate-first",
    displayName,
  });
  const activate = (command: Activation, ctx = adult()) =>
    fixture.runMutation(() => profiles.activateFirst._handler(ctx, command));
  const status = (
    { familyId, grantId, expectedVersion, requestId }: ActivationStatus,
    ctx = adult(),
  ) => profiles.activationStatus._handler(ctx, { familyId, grantId, expectedVersion, requestId });
  const current = (profileId?: string) =>
    consent.current._handler(adult(), { familyId, profileId });
  const authority = (profileId: string, requiredScopes = scopes) =>
    readProfileConsentAuthority(adult(), { familyId, profileId }, requiredScopes, Date.now());
  const withdraw = (grant: Projection, profileId?: string) =>
    fixture.runMutation(() =>
      consent.withdraw._handler(adult(), {
        familyId,
        profileId,
        grantId: grant.grantId,
        expectedVersion: grant.version,
        requestId: "withdraw-consent",
      }),
    );
  return {
    ...fixture,
    adult,
    createFamily,
    familyId,
    beginSlot,
    slotExpiresAt,
    begin,
    applyOutcome,
    verify: async (expiresAt?: number) => applyOutcome(await begin(), "verified", expiresAt),
    activation,
    activate,
    status,
    current,
    authority,
    withdraw,
  };
}

describe("first profile activation persistence", () => {
  beforeEach(() => {
    vi.setSystemTime(ISSUED_AT);
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("CONVEX_DEPLOYMENT", undefined);
    vi.stubEnv("STORYTIME_DATA_REGION", undefined);
    vi.stubEnv("VPC_PROVIDER", "mock");
    vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", versions.noticeVersion);
    vi.stubEnv("STORYTIME_CONSENT_TERMS_VERSION", versions.termsVersion);
    vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", versions.privacyPolicyVersion);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("keeps notice receipts and pending or rejected provider outcomes separate from activation", async () => {
    const db = await setup();
    expect(db.record("families", db.familyId)).toMatchObject({
      ownerUserId: OWNER_ID,
      origin: "created",
    });
    expect(db.tables.familyMembers).toEqual([
      expect.objectContaining({
        familyId: db.familyId,
        adultUserId: OWNER_ID,
        role: "owner",
        status: "active",
      }),
    ]);
    expect(db.tables.noticeAcceptances).toHaveLength(1);
    expect(db.tables.consentGrants).toEqual([]);
    expect(db.tables.provisionalChildSlots).toEqual([
      expect.objectContaining({ familyId: db.familyId, ownerUserId: OWNER_ID, ...eligibility }),
    ]);
    const checkDenied = async (grant: Projection) => {
      const before = db.snapshot();
      await expect(db.activate(db.activation(grant))).rejects.toBeInstanceOf(DomainError);
      expect(db.snapshot()).toEqual(before);
    };
    await checkDenied({ grantId: "missing-grant", version: 1, status: "NOT_STARTED" });
    const pending = await db.begin();
    await checkDenied(pending);
    const rejected = await db.applyOutcome(pending, "rejected");
    expect(rejected.status).toBe("REJECTED");
    await checkDenied(rejected);
    expect(db.tables.profiles).toEqual([]);
    expect(db.storedJson()).not.toContain(displayName);
  });

  it("rejects broader provisional consent without persisting an attempt", async () => {
    const db = await setup();
    const before = db.snapshot();
    await expect(
      db.begin("broad-slot-consent", [...scopes, ...additionalScopes]),
    ).rejects.toMatchObject({
      code: "consent_initial_scope_invalid",
    });
    expect(db.snapshot()).toEqual(before);
  });

  it("derives age from the slot and moves verified consent to the named profile immediately", async () => {
    const db = await setup();
    const grant = await db.verify();
    expect(await db.current()).toMatchObject({
      ...grant,
      status: "VERIFIED",
      authority: { allowed: true },
    });
    const { profileId } = await db.activate(db.activation(grant));

    expect(db.tables.profiles).toHaveLength(1);
    expect(db.record("profiles", profileId)).toMatchObject({
      familyId: db.familyId,
      ownerUserId: OWNER_ID,
      displayName,
      ageBand: eligibility.ageBand,
      status: "active",
    });
    expect(db.record("profiles", profileId)).not.toHaveProperty("jurisdiction");
    expect(await profiles.listMine._handler(db.adult(), {})).toEqual([
      expect.objectContaining({ _id: profileId }),
    ]);
    expect(await profiles.listMine._handler(db.adult(OTHER_ID), {})).toEqual([]);
    expect(db.tables.provisionalChildSlots).toEqual([]);
    expect(await slots.current._handler(db.adult(), { familyId: db.familyId })).toBeNull();
    expect(await db.current()).toMatchObject({
      status: "NOT_STARTED",
      authority: { allowed: false },
    });
    expect(db.tables.consentGrants).toHaveLength(1);
    expect(db.record("consentGrants", grant.grantId)).toMatchObject({
      familyId: db.familyId,
      profileId,
      status: "VERIFIED",
      evidenceRef,
      expiresAt: grantExpiresAt,
    });
    expect(db.record("consentGrants", grant.grantId).slotId).toBeUndefined();
    expect(db.tables.noticeAcceptances).toHaveLength(1);
    expect(db.tables.familyProfileAssignments).toEqual([]);
    expect(db.tables.accessGrants).toEqual([]);
    expect(db.rows().filter((row) => JSON.stringify(row).includes(displayName))).toEqual([
      db.record("profiles", profileId),
    ]);
    expect(JSON.stringify(db.tables.auditLogs)).not.toContain(evidenceRef);
    expect(db.tables.sessions ?? []).toEqual([]);
    expect(db.tables.recordings ?? []).toEqual([]);
    expect(db.tables.assets ?? []).toEqual([]);

    const bound = await db.current(profileId);
    expect(bound).toMatchObject({
      grantId: grant.grantId,
      status: "VERIFIED",
      authority: { allowed: true },
    });
    if (bound.grantId === null) throw new Error("Missing profile consent projection");
    expect(bound.version).toBeGreaterThan(grant.version);
    expect(await db.authority(profileId)).toMatchObject({ allowed: true });
    for (const scope of additionalScopes) {
      expect(await db.authority(profileId, [scope])).toMatchObject({ allowed: false });
    }
    await db.withdraw(bound, profileId);
    expect(await db.authority(profileId)).toMatchObject({ allowed: false });
    expect(db.record("consentGrants", grant.grantId)).toMatchObject({
      profileId,
      status: "REVOKED",
      version: bound.version + 1,
    });
    expect(db.tables.consentAuthorityLosses).toEqual([
      expect.objectContaining({
        familyId: db.familyId,
        profileId,
        grantId: grant.grantId,
        reason: "REVOKED",
      }),
    ]);
  });

  it("commits duplicate requests once and rejects a changed payload or a second activation", async () => {
    const db = await setup();
    const command = db.activation(await db.verify());
    const [first, duplicate] = await Promise.all([db.activate(command), db.activate(command)]);
    expect(duplicate).toEqual(first);
    expect(db.tables.profiles).toHaveLength(1);
    const committed = db.snapshot();
    await expect(
      db.activate({ ...command, displayName: "Another synthetic name" }),
    ).rejects.toBeInstanceOf(DomainError);
    await expect(db.activate({ ...command, requestId: "other-activation" })).rejects.toMatchObject({
      data: { code: "provisional_slot_unavailable" },
    });
    await expect(db.activate(command, db.adult(OTHER_ID))).rejects.toBeInstanceOf(DomainError);
    expect(db.snapshot()).toEqual(committed);
  });

  it("recovers a committed activation after response loss and slot consumption", async () => {
    const db = await setup();
    const command = db.activation(await db.verify());
    expect(await db.status(command)).toBeNull();

    // Discard the first response, as if the connection dropped after the transaction committed.
    await db.activate(command);
    const committed = db.snapshot();
    const receipt = db.tables.profileActivationReceipts[0];
    const result = { profileId: receipt.profileId };
    expect(receipt.grantVersion).toBe(command.expectedVersion + 1);
    expect(await slots.current._handler(db.adult(), { familyId: db.familyId })).toBeNull();
    expect(await db.status(command, db.asAdult(OWNER_ID))).toEqual(result);
    expect(await db.status({ ...command, requestId: "different-request" })).toBeNull();
    expect(await db.status({ ...command, grantId: "different-grant" })).toBeNull();
    expect(
      await db.status({ ...command, expectedVersion: command.expectedVersion + 1 }),
    ).toBeNull();
    expect(await db.status(command, db.adult(OTHER_ID))).toBeNull();
    expect(await db.status(command, db.adult(null))).toBeNull();
    expect(await db.activate(command)).toEqual(result);
    expect(db.snapshot()).toEqual(committed);
  });

  it.each(["family", "membership", "profile"] as const)(
    "denies status and mutation receipt replay after losing %s access",
    async (resource) => {
      const db = await setup();
      const command = db.activation(await db.verify());
      const { profileId } = await db.activate(command);
      switch (resource) {
        case "family":
          db.tables.families.length = 0;
          break;
        case "membership":
          db.tables.familyMembers.length = 0;
          break;
        case "profile":
          db.tables.profiles.length = 0;
          break;
      }
      const before = db.snapshot();
      const status = db.status(command);
      if (resource === "membership") {
        await expect(status).rejects.not.toHaveProperty("data");
      } else {
        await expect(status).resolves.toBeNull();
      }
      await expect(db.activate(command)).rejects.not.toHaveProperty("data");
      expect(db.tables.profileActivationReceipts).toEqual([expect.objectContaining({ profileId })]);
      expect(db.snapshot()).toEqual(before);
    },
  );

  it("serializes only allowlisted activation recovery codes", async () => {
    const db = await setup();
    const command = db.activation(await db.verify());
    const before = db.snapshot();

    async function expectPublicCode(attempt: Promise<ActivationResult>, code: string) {
      const error: unknown = await attempt.catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(ConvexError);
      if (!(error instanceof ConvexError)) throw new Error("Missing serialized Convex error");
      expect(convexToJson(error.data)).toEqual({ code });
    }

    await expectPublicCode(
      db.activate(command, db.asAdult(OWNER_ID)),
      "recent_authentication_required",
    );
    await expectPublicCode(
      db.activate({ ...command, expectedVersion: command.expectedVersion - 1 }),
      "consent_grant_stale",
    );
    await expect(db.activate(command, db.adult(OTHER_ID))).rejects.not.toHaveProperty("data");
    expect(db.snapshot()).toEqual(before);
  });

  it("rejects cross-tenant grants, unauthenticated activation and stale versions without writes", async () => {
    const db = await setup();
    const otherFamilyId = await db.createFamily(OTHER_ID, "create-other-family");
    const command = db.activation(await db.verify());
    const before = db.snapshot();
    await expect(
      db.activate({ ...command, familyId: otherFamilyId }, db.adult(OTHER_ID)),
    ).rejects.toMatchObject({ data: { code: "provisional_slot_unavailable" } });
    await expect(
      db.activate(
        { ...command, familyId: otherFamilyId, grantId: "unrelated-grant" },
        db.adult(OTHER_ID),
      ),
    ).rejects.toMatchObject({ data: { code: "provisional_slot_unavailable" } });
    await expect(db.activate(command, db.adult(OTHER_ID))).rejects.toBeInstanceOf(DomainError);
    await expect(db.activate(command, db.adult(null))).rejects.toBeInstanceOf(DomainError);
    await expect(
      db.activate({ ...command, expectedVersion: command.expectedVersion - 1 }),
    ).rejects.toMatchObject({ data: { code: "consent_grant_stale" } });
    expect(db.snapshot()).toEqual(before);
  });

  it("does not apply a verified grant to a replacement slot", async () => {
    const db = await setup();
    const grant = await db.verify();
    const originalSlotId = db.record("consentGrants", grant.grantId).slotId;
    vi.setSystemTime(db.slotExpiresAt);
    await db.beginSlot();
    expect(db.tables.provisionalChildSlots).toHaveLength(1);
    expect(db.tables.provisionalChildSlots[0]._id).not.toBe(originalSlotId);
    expect(await db.current()).toMatchObject({
      status: "NOT_STARTED",
      authority: { allowed: false },
    });
    const before = db.snapshot();
    await expect(db.activate(db.activation(grant))).rejects.toBeInstanceOf(DomainError);
    expect(db.snapshot()).toEqual(before);
  });

  it.each(["slot", "grant", "policy", "withdrawal", "production"] as const)(
    "denies activation after %s invalidates verified authority",
    async (condition) => {
      const db = await setup();
      const expiresBeforeSlot = db.slotExpiresAt - 1;
      const grant = await db.verify(condition === "grant" ? expiresBeforeSlot : undefined);
      switch (condition) {
        case "slot":
          vi.setSystemTime(db.slotExpiresAt);
          break;
        case "grant":
          vi.setSystemTime(expiresBeforeSlot);
          break;
        case "policy":
          vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", "notice-2");
          break;
        case "withdrawal":
          await db.withdraw(grant);
          break;
        case "production":
          vi.stubEnv("APP_ENV", "production");
          break;
      }
      const latest = await db.current();
      expect(latest).toMatchObject({ authority: { allowed: false } });
      if (condition === "policy" || condition === "grant" || condition === "production") {
        expect(latest.status).toBe("VERIFIED");
      }
      const before = db.snapshot();
      const attempt = db.activate({
        ...db.activation(grant),
        expectedVersion: latest.version ?? grant.version,
      });
      if (condition === "slot") {
        await expect(attempt).rejects.toMatchObject({
          data: { code: "provisional_slot_unavailable" },
        });
      } else {
        await expect(attempt).rejects.toBeInstanceOf(DomainError);
      }
      expect(db.snapshot()).toEqual(before);
      expect(db.storedJson()).not.toContain(displayName);
    },
  );

  it("rolls back all candidate writes on audit failure and commits a retry once", async () => {
    const db = await setup();
    const grant = await db.verify();
    const command = db.activation(grant);
    const before = db.snapshot();
    const insertCount = db.db.calls.insert.length;
    db.failNextAudit();
    await expect(db.activate(command)).rejects.toThrow("synthetic audit write failure");
    expect(db.db.calls.insert.slice(insertCount)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ table: "profiles" }),
        expect.objectContaining({ table: "auditLogs" }),
      ]),
    );
    expect(db.snapshot()).toEqual(before);
    expect(await db.status(command)).toBeNull();
    expect(await db.current()).toMatchObject({ ...grant, authority: { allowed: true } });

    const result = await db.activate(command);
    const committed = db.snapshot();
    expect(await db.activate(command)).toEqual(result);
    expect(db.snapshot()).toEqual(committed);
    expect(db.tables.profiles).toHaveLength(1);
    expect(db.tables.provisionalChildSlots).toEqual([]);
    expect(db.tables.auditLogs).toHaveLength(before.auditLogs.length + 1);
    expect(await db.authority(result.profileId)).toMatchObject({ allowed: true });
  });

  it("exposes only the command fields and accepts no caller authority or age fields", () => {
    const args = JSON.parse(profiles.activateFirst.exportArgs()) as {
      value: Record<string, unknown>;
    };
    expect(Object.keys(args.value).sort()).toEqual([
      "displayName",
      "expectedVersion",
      "familyId",
      "grantId",
      "recentAuthProof",
      "requestId",
    ]);
    const statusArgs = JSON.parse(profiles.activationStatus.exportArgs()) as {
      value: Record<string, unknown>;
    };
    expect(Object.keys(statusArgs.value).sort()).toEqual([
      "expectedVersion",
      "familyId",
      "grantId",
      "requestId",
    ]);
  });
});
