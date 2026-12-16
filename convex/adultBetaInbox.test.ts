import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { betaContext, loadBetaHandlers } from "../apps/web/tests/fixtures/betaGrants";
import { CALLER_SESSION, createCallFixture } from "../apps/web/tests/fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  assignment,
  family,
  membership,
  profile,
  type TestContext,
} from "../apps/web/tests/fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const { mutationGeneric, queryGeneric, internalMutationGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    mutation: mutationGeneric,
    query: queryGeneric,
    internalMutation: internalMutationGeneric,
  };
});

type Handler<Args, Result> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Result>;
};

const scope = { familyId: FAMILY_ID, profileId: PROFILE_ID };
const environment = { environment: "test" } as const;
const registerArgs = { ...environment, platform: "web" } as const;
const issuer = "https://synthetic.example";
const convexUrl = "https://synthetic-inbox.convex.cloud";
const expiresAt = ISSUED_AT + 60_000;
const otherFamily = { familyId: "other-family", profileId: "other-family-profile" };
const callDenial = { data: { code: "call_access_denied" } };
const deviceDenial = { data: { code: "device_access_denied" } };
const recipient = { adultId: GUARDIAN_ID, label: "Guardian" };

type CallView = { callId: string; status: string };
type CallCommand = { callId: string; expectedVersion: number; requestId: string };
type Device = { deviceId: string; version: number; status: string };

const devices = await vi.importActual<{
  register: Handler<typeof registerArgs, Device>;
  revoke: Handler<typeof environment & { deviceId: string; expectedVersion: number }, Device>;
}>("./devices");
const inbox = await vi.importActual<{
  recipients: Handler<typeof scope, { adultId: string; label: string }[]>;
  list: Handler<Record<string, never>, CallView[]>;
  detail: Handler<{ callId: string }, CallView | null>;
  acknowledge: Handler<CallCommand, CallView>;
  pendingSafetyAlerts: Handler<
    Record<string, never>,
    { callId: string; childSafetyRequested: true }[]
  >;
  acknowledgeSafetyAlert: Handler<{ callId: string }, { ok: true }>;
}>("./callInbox");
const calls = await vi.importActual<{
  create: Handler<
    typeof scope & { recipientAdultId: string; requestId: string },
    { callId: string; version: number }
  >;
  cancel: Handler<CallCommand, unknown>;
}>("./calls");
const beta = await loadBetaHandlers();

const request = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function configureHosted(adultIds = [OWNER_ID, GUARDIAN_ID]) {
  vi.stubEnv("CONVEX_CLOUD_URL", convexUrl);
  vi.stubEnv(
    "STORYTIME_ADULT_BETA_COHORT",
    JSON.stringify({
      version: 1,
      convexUrl,
      issuer,
      adultIds,
      familyId: FAMILY_ID,
      syntheticProfileId: PROFILE_ID,
      expiresAt,
    }),
  );
}

function configureLocal() {
  vi.stubEnv("CONVEX_CLOUD_URL", "http://127.0.0.1:3210");
  vi.stubEnv("STORYTIME_ADULT_BETA_COHORT", undefined);
}

let fixture: ReturnType<typeof createCallFixture>;

function register(ctx: TestContext) {
  return fixture.runMutation(() => devices.register._handler(ctx, registerArgs));
}

function addGuardian(adultId: string, profileId: string, familyId: string) {
  const memberId = `guardian-${adultId}-${familyId}`;
  fixture.tables.familyMembers.push({
    ...membership({ id: memberId, adultUserId: adultId, role: "guardian" }),
    familyId,
  });
  fixture.tables.familyProfileAssignments.push({
    ...assignment({ id: `assignment-${memberId}`, memberId, profileId }),
    familyId,
  });
}

async function seedMixedFamily() {
  fixture.tables.families.push({ ...family(), _id: otherFamily.familyId });
  fixture.tables.familyMembers.push({
    ...membership({ id: "owner-other-family", adultUserId: OWNER_ID, role: "owner" }),
    familyId: otherFamily.familyId,
  });
  fixture.tables.profiles.push({
    ...profile(otherFamily.profileId),
    familyId: otherFamily.familyId,
  });
  fixture.tables.consentGrants.push({
    ...fixture.tables.consentGrants[0],
    _id: "other-family-grant",
    ...otherFamily,
  });
  addGuardian(GUARDIAN_ID, otherFamily.profileId, otherFamily.familyId);
  addGuardian(OTHER_ID, PROFILE_ID, FAMILY_ID);
  for (const familyId of [FAMILY_ID, otherFamily.familyId]) {
    await fixture.runMutation(() =>
      beta.issue._handler(betaContext(fixture.db), {
        familyId,
        ownerUserId: OWNER_ID,
        ...environment,
        operationId: `inbox-beta-issue-${familyId}`,
        expiresAt,
        credits: 5,
        storageLimitBytes: 1_000_000,
      }),
    );
  }
  await register(fixture.caller);
  await register(fixture.recipient);
  await register(fixture.bind(OTHER_ID, "sess_Other"));
}

async function createHistory(
  target: typeof scope,
  recipientAdultId: string,
  recipientContext: TestContext,
  requestNumber: number,
) {
  const call = await fixture.runMutation(() =>
    calls.create._handler(fixture.caller, {
      ...target,
      recipientAdultId,
      requestId: request(requestNumber),
    }),
  );
  const receipt = {
    callId: call.callId,
    expectedVersion: call.version,
    requestId: request(requestNumber + 1),
  };
  await fixture.runMutation(() => inbox.acknowledge._handler(recipientContext, receipt));
  const { version } = (await fixture.db.get(call.callId))!;
  await fixture.runMutation(() =>
    calls.cancel._handler(fixture.caller, {
      callId: call.callId,
      expectedVersion: Number(version),
      requestId: request(requestNumber + 2),
    }),
  );
  await fixture.db.patch(call.callId, {
    childSafetyRequested: true,
    callerSafetyAlertPending: true,
    recipientSafetyAlertPending: true,
  });
  return receipt;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
  vi.stubEnv("VPC_PROVIDER", "mock");
  vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", "notice-call");
  vi.stubEnv("STORYTIME_CONSENT_TERMS_VERSION", "terms-call");
  vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", "privacy-call");
  configureHosted();
  fixture = createCallFixture();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("registered device enrollment", () => {
  it.each(["unapproved", "wrong issuer", "expired", "missing policy"] as const)(
    "leaves no device or audit record for %s enrollment",
    async (reason) => {
      let ctx: TestContext = fixture.caller;
      if (reason === "unapproved") ctx = fixture.bind(OTHER_ID, "sess_Other");
      if (reason === "wrong issuer") {
        ctx = fixture.asAdult(OWNER_ID, { issuer: "https://other.example", sid: CALLER_SESSION });
      }
      if (reason === "expired") vi.setSystemTime(expiresAt);
      if (reason === "missing policy") vi.stubEnv("STORYTIME_ADULT_BETA_COHORT", undefined);

      const before = fixture.snapshot();
      await expect(register(ctx)).rejects.toMatchObject(deviceDenial);
      expect(fixture.snapshot()).toEqual(before);
      expect(fixture.tables.trustedDevices).toEqual([]);
    },
  );

  it("allows an approved adult to revoke a device after enrollment access expires", async () => {
    const enrolled = await register(fixture.caller);
    await expect(register(fixture.caller)).resolves.toEqual(enrolled);
    vi.setSystemTime(expiresAt);
    await expect(register(fixture.caller)).rejects.toMatchObject(deviceDenial);
    await expect(
      fixture.runMutation(() =>
        devices.revoke._handler(fixture.caller, {
          ...environment,
          deviceId: enrolled.deviceId,
          expectedVersion: enrolled.version,
        }),
      ),
    ).resolves.toMatchObject({ status: "revoked" });
  });
});

describe("registered inbox discovery", () => {
  it("returns only the nominated family, profile and eligible recipient in hosted mode", async () => {
    configureLocal();
    await seedMixedFamily();
    await expect(inbox.recipients._handler(fixture.caller, scope)).resolves.toEqual([
      recipient,
      { adultId: OTHER_ID, label: "Guardian" },
    ]);
    await expect(inbox.recipients._handler(fixture.caller, otherFamily)).resolves.toEqual([
      recipient,
    ]);

    configureHosted();
    await expect(inbox.recipients._handler(fixture.caller, scope)).resolves.toEqual([recipient]);
    await expect(inbox.recipients._handler(fixture.caller, otherFamily)).rejects.toMatchObject(
      callDenial,
    );
    await expect(
      inbox.recipients._handler(fixture.caller, { ...scope, profileId: SECOND_PROFILE_ID }),
    ).rejects.toMatchObject(callDenial);
    fixture.tables.consentGrants[0].status = "REVOKED";
    await expect(inbox.recipients._handler(fixture.caller, scope)).rejects.toMatchObject({
      data: { code: "call_consent_unavailable" },
    });
  });

  it.each(["unapproved", "wrong issuer", "expired"] as const)(
    "denies discovery by an enrolled %s actor",
    async (reason) => {
      configureLocal();
      await seedMixedFamily();
      const ctx =
        reason === "unapproved"
          ? fixture.bind(OTHER_ID, "sess_Other")
          : reason === "wrong issuer"
            ? fixture.asAdult(OWNER_ID, { issuer: "https://other.example", sid: CALLER_SESSION })
            : fixture.caller;
      const enrolled = await register(ctx);
      const { callId } = await createHistory(scope, GUARDIAN_ID, fixture.recipient, 10);
      configureHosted();
      if (reason === "expired") vi.setSystemTime(expiresAt);

      const before = fixture.snapshot();
      await expect(inbox.recipients._handler(ctx, scope)).rejects.toMatchObject(callDenial);
      await expect(inbox.list._handler(ctx, {})).rejects.toMatchObject(callDenial);
      await expect(inbox.detail._handler(ctx, { callId })).rejects.toMatchObject(callDenial);
      await expect(inbox.pendingSafetyAlerts._handler(ctx, {})).rejects.toMatchObject(callDenial);
      await expect(register(ctx)).rejects.toMatchObject(deviceDenial);
      expect(fixture.snapshot()).toEqual(before);
      expect(fixture.tables.trustedDevices).toContainEqual(
        expect.objectContaining({ _id: enrolled.deviceId }),
      );
    },
  );

  it("filters existing history, safety alerts and terminal receipt replays by the whole call tuple", async () => {
    configureLocal();
    await seedMixedFamily();
    const nominated = await createHistory(scope, GUARDIAN_ID, fixture.recipient, 10);
    const foreign = await createHistory(otherFamily, GUARDIAN_ID, fixture.recipient, 20);
    const differentProfile = await createHistory(
      { ...scope, profileId: SECOND_PROFILE_ID },
      GUARDIAN_ID,
      fixture.recipient,
      30,
    );
    const unapprovedPeer = await createHistory(
      scope,
      OTHER_ID,
      fixture.bind(OTHER_ID, "sess_Other"),
      40,
    );
    await expect(inbox.list._handler(fixture.caller, {})).resolves.toHaveLength(4);
    await expect(inbox.list._handler(fixture.recipient, {})).resolves.toHaveLength(3);

    configureHosted();
    for (const ctx of [fixture.caller, fixture.recipient]) {
      await expect(inbox.list._handler(ctx, {})).resolves.toEqual([
        expect.objectContaining({ callId: nominated.callId, status: "CANCELLED" }),
      ]);
      for (const hidden of [foreign, differentProfile, unapprovedPeer]) {
        await expect(inbox.detail._handler(ctx, { callId: hidden.callId })).resolves.toBeNull();
      }
      await expect(inbox.pendingSafetyAlerts._handler(ctx, {})).resolves.toEqual([
        { callId: nominated.callId, childSafetyRequested: true },
      ]);
    }
    const before = fixture.snapshot();
    await expect(
      fixture.runMutation(() => inbox.acknowledge._handler(fixture.recipient, foreign)),
    ).rejects.toMatchObject(callDenial);
    await expect(
      fixture.runMutation(() =>
        inbox.acknowledgeSafetyAlert._handler(fixture.recipient, { callId: foreign.callId }),
      ),
    ).rejects.toMatchObject(callDenial);
    await expect(
      fixture.runMutation(() => inbox.acknowledge._handler(fixture.recipient, nominated)),
    ).resolves.toMatchObject({ callId: nominated.callId, status: "CANCELLED" });
    expect(fixture.snapshot()).toEqual(before);

    configureHosted([OWNER_ID, OTHER_ID]);
    await expect(
      inbox.detail._handler(fixture.caller, { callId: nominated.callId }),
    ).resolves.toBeNull();
  });
});
