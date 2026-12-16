import { issueRecentAuthProof, type RecentAuthAction } from "@storytime/validators";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  auditRows,
  createInvitationFixture,
  identityFor,
  invitationRows,
  INVITED_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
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

type CreateArgs = { profileId: string; invitedUserId: string };
type ResendArgs = { invitationId: string };
type Issued = { invitationId: string; expiresAt: number; status: "pending"; token: string };
type Transaction<Args> = (
  ctx: TestContext,
  args: Args,
  options: { nowMs: number; recentAuthenticationVerified: boolean },
) => Promise<Issued>;
type Payload = Record<string, unknown>;
type Command = {
  _handler: (
    ctx: TestContext,
    args: Payload,
  ) => Promise<Omit<Issued, "token"> & { token?: string }>;
};

const { createInvitationForProfile, resendInvitationById } = await vi.importActual<{
  createInvitationForProfile: Transaction<CreateArgs>;
  resendInvitationById: Transaction<ResendArgs>;
}>("../../../convex/lib/invitations");
const { createInvitation, resendInvitation, reconcileExpired } = await vi.importActual<{
  createInvitation: Command;
  resendInvitation: Command;
  reconcileExpired: {
    _handler: (ctx: TestContext, args: object) => Promise<{ expiredCount: number }>;
  };
}>("../../../convex/invitations");

const createArgs = { profileId: PROFILE_ID, invitedUserId: INVITED_ID };
const options = { nowMs: ISSUED_AT, recentAuthenticationVerified: true };
const issuer = "https://invitation-scope.example";
const key = "synthetic-invitation-scope-key-at-least-32-bytes";
const sid = "sess_invitation_scope";

async function runCommand(
  fixture: Fixture,
  command: Command,
  action: RecentAuthAction,
  payload: Payload,
) {
  const seconds = ISSUED_AT / 1000;
  const recentAuthProof = await issueRecentAuthProof({
    key,
    identity: { issuer, sid, subject: identityFor(OWNER_ID).subject },
    environment: "test",
    action,
    payload,
    claims: { fva: [0, -1], iat: seconds - 1, exp: seconds + 120 },
    nowMs: ISSUED_AT,
  });
  if (!recentAuthProof) throw new Error("Expected a synthetic proof");
  return fixture.runMutation(() =>
    command._handler(fixture.asAdult(OWNER_ID, { issuer, sid }), { ...payload, recentAuthProof }),
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(ISSUED_AT);
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.reject(new Error("Network disabled"))),
  );
  let nonce = 0;
  vi.spyOn(crypto, "getRandomValues").mockImplementation((bytes) => {
    if (bytes instanceof Uint8Array) bytes.fill(++nonce);
    return bytes;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("invitation deployment scope", () => {
  it.each(["development", "test"])("binds create and resend rows to server %s", async (scope) => {
    vi.stubEnv("APP_ENV", scope);
    const fixture = createInvitationFixture();
    const owner = fixture.asAdult(OWNER_ID);
    const untrustedArgs = { ...createArgs, environment: "client-supplied" };
    const issued = await createInvitationForProfile(owner, untrustedArgs, options);
    const untrustedResend = { invitationId: issued.invitationId, environment: "client-supplied" };
    const replacement = await resendInvitationById(owner, untrustedResend, options);

    expect(invitationRows(fixture)).toMatchObject([
      { _id: issued.invitationId, environment: scope, status: "superseded" },
      { _id: replacement.invitationId, environment: scope, status: "pending" },
    ]);
    expect(issued).not.toHaveProperty("environment");
    expect(replacement).not.toHaveProperty("environment");
    for (const audit of auditRows(fixture)) {
      expect(audit.metadata).toEqual({ role: "approved_adult", status: expect.any(String) });
    }
  });

  it.each([undefined, "production", "preview"])(
    "leaves new rows unbound when APP_ENV is %s",
    async (scope) => {
      vi.stubEnv("APP_ENV", scope);
      const fixture = createInvitationFixture();
      const owner = fixture.asAdult(OWNER_ID);
      const { invitationId } = await createInvitationForProfile(owner, createArgs, options);
      await resendInvitationById(owner, { invitationId }, options);
      expect(invitationRows(fixture)).toHaveLength(2);
      for (const row of invitationRows(fixture)) expect(row).not.toHaveProperty("environment");
    },
  );

  it.each(["development", undefined])(
    "denies rotating a test invitation under APP_ENV %s",
    async (scope) => {
      vi.stubEnv("APP_ENV", "test");
      const fixture = createInvitationFixture();
      const owner = fixture.asAdult(OWNER_ID);
      const { invitationId } = await createInvitationForProfile(owner, createArgs, options);
      vi.stubEnv("APP_ENV", scope);
      const before = fixture.snapshot();
      const { insert, patch } = fixture.db.calls;
      const writes = [insert.length, patch.length];

      await expect(
        fixture.runMutation(() => resendInvitationById(owner, { invitationId }, options)),
      ).rejects.toMatchObject({ code: "invitation_record_invalid" });
      expect(fixture.snapshot()).toEqual(before);
      expect([insert.length, patch.length]).toEqual(writes);
    },
  );

  it("binds a replacement for a legacy row and still expires unbound pending rows", async () => {
    vi.stubEnv("APP_ENV", undefined);
    const fixture = createInvitationFixture();
    const owner = fixture.asAdult(OWNER_ID);
    const legacy = await createInvitationForProfile(owner, createArgs, options);
    const expiring = await createInvitationForProfile(
      owner,
      { ...createArgs, profileId: SECOND_PROFILE_ID },
      options,
    );
    vi.stubEnv("APP_ENV", "test");
    const replacement = await resendInvitationById(
      owner,
      { invitationId: legacy.invitationId },
      {
        ...options,
        nowMs: ISSUED_AT + 1,
      },
    );
    vi.setSystemTime(expiring.expiresAt);
    await expect(reconcileExpired._handler(owner, {})).resolves.toEqual({ expiredCount: 1 });
    const [superseded, expired, pending] = invitationRows(fixture);
    expect(superseded).toMatchObject({ _id: legacy.invitationId, status: "superseded" });
    expect(superseded).not.toHaveProperty("environment");
    expect(expired).toMatchObject({ _id: expiring.invitationId, status: "expired" });
    expect(expired).not.toHaveProperty("environment");
    expect(pending).toMatchObject({
      _id: replacement.invitationId,
      environment: "test",
      status: "pending",
    });
  });

  it("recovers create and resend receipts without issuing another row or exposing scope", async () => {
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
    vi.stubEnv("STORYTIME_REAUTH_SECRET", key);
    const fixture = createInvitationFixture();
    const createPayload = {
      ...createArgs,
      requestId: "ac904cbb-6fba-490f-8a55-a63f2e5ec25d",
    };
    const create = () =>
      runCommand(fixture, createInvitation, "invitations:createInvitation", createPayload);
    const { token: createToken, ...created } = await create();
    expect(createToken).toMatch(/^[0-9a-f]{64}$/);
    await expect(create()).resolves.toEqual(created);

    const resendPayload = {
      invitationId: created.invitationId,
      expectedVersion: 1,
      requestId: "20fc9cc0-3d86-4771-a12b-a664c538bab1",
    };
    const resend = () =>
      runCommand(fixture, resendInvitation, "invitations:resendInvitation", resendPayload);
    const { token: resendToken, ...resent } = await resend();
    expect(resendToken).toMatch(/^[0-9a-f]{64}$/);
    await expect(resend()).resolves.toEqual(resent);
    expect(invitationRows(fixture)).toMatchObject([
      { _id: created.invitationId, environment: "test" },
      { _id: resent.invitationId, environment: "test" },
    ]);
    expect(auditRows(fixture)).toHaveLength(3);
    expect(fixture.tables.invitationCommandReceipts).toHaveLength(2);
    expect(created).not.toHaveProperty("environment");
    expect(resent).not.toHaveProperty("environment");
  });
});
