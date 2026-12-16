import { createHash } from "node:crypto";
import { issueRecentAuthProof, type RecentAuthAction } from "@storytime/validators";
import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DISABLED_ID,
  FAMILY_ID,
  GUARDIAN_ID,
  GUARDIAN_MEMBERSHIP_ID,
  INVITED_ID,
  INVITATION_EXPIRES_AT,
  INVITATION_TTL_MS,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  OWNER_MEMBERSHIP_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  STRANGER_ID,
  assignment,
  assignmentRowsFor,
  auditRows,
  createInvitationFixture,
  family,
  identityFor,
  invitationRows,
  legacyGrant,
  membership,
  membershipRowsFor,
  profile,
  rowsWithTokenMaterial,
  user,
  type Fixture,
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

type Handler<Args, Result> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Result>;
};

type PrivilegedTransaction<Args, Result> = (
  ctx: TestContext,
  args: Args,
  options: { nowMs: number; recentAuthenticationVerified: boolean },
) => Promise<Result>;

type CreateArgs = { profileId: string; invitedUserId: string };
type TokenArgs = { token: string };
type InvitationIdArgs = { invitationId: string };
type ProfileArgs = { profileId: string };
type RequestArgs = { requestId: string; recentAuthProof: string };
type PublicCreateArgs = CreateArgs & RequestArgs;
type PublicManageArgs = InvitationIdArgs & RequestArgs & { expectedVersion: number };

type CreateResult = {
  invitationId: string;
  status: "pending";
  expiresAt: number;
  token: string;
};
type AcceptResult = {
  invitationId: string;
  status: "accepted";
  membershipId: string;
  assignmentId: string;
};
type DeclineResult = { invitationId: string; status: "declined" };
type RevokeResult = { invitationId: string; status: "revoked" };
type ResendResult = {
  invitationId: string;
  replacedInvitationId: string;
  status: "pending";
  expiresAt: number;
  token: string;
};
type ListResult = Array<Record<string, unknown>>;
type ReconcileResult = { expiredCount: number };

const {
  createInvitation,
  acceptInvitation,
  declineInvitation,
  revokeInvitation,
  resendInvitation,
  listPendingInvitations,
  reconcileExpired,
  createInvite,
  acceptInvite,
  declineInvite,
  revokeInvite,
  resendInvite,
  listPendingInvites,
} = await vi.importActual<{
  createInvitation: Handler<PublicCreateArgs, CreateResult>;
  acceptInvitation: Handler<TokenArgs, AcceptResult>;
  declineInvitation: Handler<TokenArgs, DeclineResult>;
  revokeInvitation: Handler<PublicManageArgs, RevokeResult>;
  resendInvitation: Handler<PublicManageArgs, ResendResult>;
  listPendingInvitations: Handler<ProfileArgs, ListResult>;
  reconcileExpired: Handler<{ batchSize?: number }, ReconcileResult> & { isInternal: boolean };
  createInvite: Handler<PublicCreateArgs, CreateResult>;
  acceptInvite: Handler<TokenArgs, AcceptResult>;
  declineInvite: Handler<TokenArgs, DeclineResult>;
  revokeInvite: Handler<PublicManageArgs, RevokeResult>;
  resendInvite: Handler<PublicManageArgs, ResendResult>;
  listPendingInvites: Handler<ProfileArgs, ListResult>;
}>("../../../convex/invitations");

const profileInvites = await vi.importActual<{
  listInvites: Handler<ProfileArgs, Row[]>;
  createInvite: Handler<PublicCreateArgs, CreateResult>;
  acceptInvite: Handler<TokenArgs, AcceptResult>;
}>("../../../convex/profileInvites");

const {
  acceptInvitationByToken,
  createInvitationForProfile,
  declineInvitationByToken,
  revokeInvitationById,
  resendInvitationById,
} = await vi.importActual<{
  acceptInvitationByToken: Handler<TokenArgs, AcceptResult>["_handler"];
  declineInvitationByToken: Handler<TokenArgs, DeclineResult>["_handler"];
  createInvitationForProfile: PrivilegedTransaction<CreateArgs, CreateResult>;
  revokeInvitationById: PrivilegedTransaction<InvitationIdArgs, RevokeResult>;
  resendInvitationById: PrivilegedTransaction<InvitationIdArgs, ResendResult>;
}>("../../../convex/lib/invitations");

const proofIssuer = "https://invitation-lifecycle.example";
const proofSession = "sess_invitation_lifecycle";
const proofKey = "synthetic-lifecycle-proof-key-at-least-32-bytes";
const publicRequestId = "20fc9cc0-3d86-4771-a12b-a664c538bab1";

async function runPublicCommand<Payload extends { requestId: string }, Result>(
  fixture: Fixture,
  handler: Handler<Payload & { recentAuthProof: string }, Result>,
  action: RecentAuthAction,
  payload: Payload,
  actor = OWNER_ID,
) {
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", proofIssuer);
  vi.stubEnv("STORYTIME_REAUTH_SECRET", proofKey);
  const issuedAt = Math.floor(Date.now() / 1000);
  const recentAuthProof = await issueRecentAuthProof({
    key: proofKey,
    identity: { issuer: proofIssuer, sid: proofSession, subject: identityFor(actor).subject },
    environment: "test",
    action,
    payload,
    claims: { fva: [0, -1], iat: issuedAt - 1, exp: issuedAt + 120 },
    nowMs: Date.now(),
  });
  if (!recentAuthProof) throw new Error("Expected a synthetic proof");
  return fixture.runMutation(() =>
    handler._handler(fixture.asAdult(actor, { issuer: proofIssuer, sid: proofSession }), {
      ...payload,
      recentAuthProof,
    }),
  );
}

async function expectPublicCommandDenial(
  fixture: Fixture,
  run: () => Promise<unknown>,
  code: string,
) {
  const before = fixture.snapshot();
  const writesBefore = writeCounts(fixture);
  await expectPublicDenial(run, code);
  expect(fixture.tables).toEqual(before);
  expect(fixture.db.calls.insert.slice(writesBefore.insert).map(({ table }) => table)).toEqual([
    "recentAuthReceipts",
  ]);
  expectNoWrites(fixture, { ...writesBefore, insert: writesBefore.insert + 1 });
}

const FIVE_MINUTES_MS = 5 * 60 * 1000;
const SIXTY_SECONDS_MS = 60 * 1000;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function issue(
  fixture: Fixture,
  options: {
    actor?: string | null;
    recentAuthenticationVerified?: boolean;
    profileId?: string;
    invitedUserId?: string;
    extraArgs?: Record<string, unknown>;
  } = {},
) {
  const {
    actor = OWNER_ID,
    recentAuthenticationVerified = true,
    profileId = PROFILE_ID,
    invitedUserId = INVITED_ID,
    extraArgs = {},
  } = options;
  const args = { profileId, invitedUserId, ...extraArgs } as unknown as CreateArgs;
  return fixture.runMutation(() =>
    createInvitationForProfile(fixture.asAdult(actor), args, {
      nowMs: Date.now(),
      recentAuthenticationVerified,
    }),
  );
}

function accept(fixture: Fixture, token: string, actor: string | null = INVITED_ID) {
  return fixture.runMutation(() => acceptInvitation._handler(fixture.asAdult(actor), { token }));
}

function decline(fixture: Fixture, token: string, actor: string | null = INVITED_ID) {
  return fixture.runMutation(() => declineInvitation._handler(fixture.asAdult(actor), { token }));
}

function revoke(
  fixture: Fixture,
  invitationId: string,
  actor: string = OWNER_ID,
  recentAuthenticationVerified = true,
) {
  return fixture.runMutation(() =>
    revokeInvitationById(
      fixture.asAdult(actor),
      { invitationId },
      { nowMs: Date.now(), recentAuthenticationVerified },
    ),
  );
}

function resend(
  fixture: Fixture,
  invitationId: string,
  actor: string = OWNER_ID,
  recentAuthenticationVerified = true,
) {
  return fixture.runMutation(() =>
    resendInvitationById(
      fixture.asAdult(actor),
      { invitationId },
      { nowMs: Date.now(), recentAuthenticationVerified },
    ),
  );
}

function reconcile(fixture: Fixture, args: { batchSize?: number } = {}) {
  return fixture.runMutation(() => reconcileExpired._handler(fixture.asAdult(null), args));
}

function listPending(
  fixture: Fixture,
  actor: string | null = OWNER_ID,
  profileId: string = PROFILE_ID,
) {
  return listPendingInvitations._handler(fixture.asAdult(actor), { profileId });
}

function rowById(fixture: Fixture, id: string): Row {
  const row = fixture.tables.invitations.find((candidate) => candidate._id === id);
  expect(row).toBeDefined();
  return row as Row;
}

function writeCounts(fixture: Fixture) {
  const { insert, patch, replace, delete: deleted } = fixture.db.calls;
  return {
    insert: insert.length,
    patch: patch.length,
    replace: replace.length,
    delete: deleted.length,
  };
}

function expectNoWrites(fixture: Fixture, before = { insert: 0, patch: 0, replace: 0, delete: 0 }) {
  expect(writeCounts(fixture)).toEqual(before);
}

async function expectDenial(run: () => Promise<unknown>, code: string) {
  const result = run();
  await expect(result).rejects.toBeInstanceOf(Error);
  await expect(result).rejects.toHaveProperty("code", code);
}

async function expectPublicDenial(run: () => Promise<unknown>, code: string) {
  const result = run();
  await expect(result).rejects.toBeInstanceOf(ConvexError);
  await expect(result).rejects.toHaveProperty("data", { code });
}

function respondPrivately(
  fixture: Fixture,
  action: "accept" | "decline",
  token: string,
  actor: string | null = INVITED_ID,
) {
  const respond = action === "accept" ? acceptInvitationByToken : declineInvitationByToken;
  return fixture.runMutation<AcceptResult | DeclineResult>(() =>
    respond(fixture.asAdult(actor), { token }),
  );
}

async function expectResponseDenial(
  fixture: Fixture,
  action: "accept" | "decline",
  token: string,
  domainCode: string,
  publicCode: string,
  actor: string | null = INVITED_ID,
) {
  await expectReadOnlyDenial(
    fixture,
    () => respondPrivately(fixture, action, token, actor),
    domainCode,
  );
  const before = fixture.snapshot();
  const writesBefore = writeCounts(fixture);
  const respond = action === "accept" ? accept : decline;
  await expectPublicDenial(() => respond(fixture, token, actor), publicCode);
  expect(fixture.tables).toEqual(before);
  expectNoWrites(fixture, writesBefore);
}

async function expectReadOnlyDenial(fixture: Fixture, run: () => Promise<unknown>, code: string) {
  const tablesBefore = fixture.snapshot();
  const writesBefore = writeCounts(fixture);
  await expectDenial(run, code);
  expect(fixture.tables).toEqual(tablesBefore);
  expectNoWrites(fixture, writesBefore);
}

const ownerMember = membership({
  id: OWNER_MEMBERSHIP_ID,
  adultUserId: OWNER_ID,
  role: "owner",
});
const guardianMember = membership({
  id: GUARDIAN_MEMBERSHIP_ID,
  adultUserId: GUARDIAN_ID,
  role: "guardian",
});
const guardianAssignment = assignment({
  id: "assignment-guardian",
  memberId: GUARDIAN_MEMBERSHIP_ID,
});
const approvedMember = membership({
  id: "membership-approved",
  adultUserId: OTHER_ID,
  role: "approved_adult",
  canInviteApprovedAdults: false,
});
const approvedAssignment = assignment({
  id: "assignment-approved",
  memberId: "membership-approved",
});

const defaultTables = () => createInvitationFixture();

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(ISSUED_AT);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("AT-ID-003 invitation issuance", () => {
  it("issues one pending invitation with an opaque server token, hashed storage, and content-free audit", async () => {
    const fixture = defaultTables();
    const grantsBefore = fixture.snapshot().accessGrants;

    const result = await issue(fixture);

    expect(result.status).toBe("pending");
    expect(result.expiresAt).toBe(INVITATION_EXPIRES_AT);
    expect(result.token).toMatch(/^[0-9a-f]{64}$/);
    expect(result.token).not.toBe(sha256(result.token));

    const rows = invitationRows(fixture);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row).toMatchObject({
      _id: result.invitationId,
      familyId: FAMILY_ID,
      profileId: PROFILE_ID,
      invitedUserId: INVITED_ID,
      invitedByUserId: OWNER_ID,
      role: "approved_adult",
      status: "pending",
      schemaVersion: 1,
      policyVersion: 1,
      version: 1,
      createdAt: ISSUED_AT,
      updatedAt: ISSUED_AT,
      expiresAt: INVITATION_EXPIRES_AT,
    });
    expect(row.tokenHash).toBe(sha256(result.token));
    expect(row.tokenHash).not.toBe(result.token);
    expect(rowsWithTokenMaterial(fixture, result.token)).toEqual([]);

    const audits = auditRows(fixture);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorUserId: OWNER_ID,
      action: "invitation.created",
      targetType: "invitation",
      targetId: result.invitationId,
      metadata: { role: "approved_adult", status: "pending" },
      createdAt: ISSUED_AT,
    });
    expect(JSON.stringify(audits)).not.toContain(result.token);
    expect(JSON.stringify(audits)).not.toContain(row.tokenHash as string);

    expect(fixture.tables.accessGrants).toEqual(grantsBefore);
    expect(fixture.db.calls.insert.some((call) => call.table === "accessGrants")).toBe(false);
  });

  it("returns only a safe owner/guardian-scoped pending projection and never token material", async () => {
    const fixture = defaultTables();
    const result = await issue(fixture);
    const row = rowById(fixture, result.invitationId);

    const first = await listPending(fixture);
    const second = await listPending(fixture);

    expect(first).toEqual([
      {
        invitationId: result.invitationId,
        profileId: PROFILE_ID,
        invitedUserId: INVITED_ID,
        invitedByUserId: OWNER_ID,
        role: "approved_adult",
        status: "pending",
        expiresAt: INVITATION_EXPIRES_AT,
        createdAt: ISSUED_AT,
        updatedAt: ISSUED_AT,
        version: 1,
      },
    ]);
    expect(second).toEqual(first);
    expect(Object.keys(first[0]).sort()).toEqual([
      "createdAt",
      "expiresAt",
      "invitationId",
      "invitedByUserId",
      "invitedUserId",
      "profileId",
      "role",
      "status",
      "updatedAt",
      "version",
    ]);
    expect(JSON.stringify(first)).not.toContain(result.token);
    expect(JSON.stringify(first)).not.toContain(row.tokenHash as string);
    expect(fixture.db.calls.insert).toHaveLength(2); // invitation + creation audit
    expect(fixture.db.calls.patch).toEqual([]);
    expect(fixture.db.calls.delete).toEqual([]);
  });

  it("ignores client-supplied authority, scope, expiry, token, and role fields", async () => {
    const fixture = defaultTables();

    const result = await issue(fixture, {
      extraArgs: {
        role: "owner",
        familyId: "attacker-family",
        expiresAt: ISSUED_AT + 1,
        token: "attacker-token",
        tokenHash: "attacker-hash",
        recentAuthenticationVerified: true,
        invitedByUserId: STRANGER_ID,
      },
    });

    const row = rowById(fixture, result.invitationId);
    expect(row).toMatchObject({
      familyId: FAMILY_ID,
      role: "approved_adult",
      invitedByUserId: OWNER_ID,
      expiresAt: INVITATION_EXPIRES_AT,
    });
    expect(result.token).not.toBe("attacker-token");
    expect(row.tokenHash).toBe(sha256(result.token));
    expect(rowsWithTokenMaterial(fixture, "attacker-token")).toEqual([]);
    expect(JSON.stringify(fixture.tables)).not.toContain("attacker-family");
  });

  it("requires verified recent authentication in the issuance transaction", async () => {
    const fixture = defaultTables();

    await expectDenial(
      () => issue(fixture, { recentAuthenticationVerified: false }),
      "recent_authentication_required",
    );

    expect(invitationRows(fixture)).toEqual([]);
    expect(auditRows(fixture)).toEqual([]);
    expectNoWrites(fixture);
  });

  it("rejects a client assertion of recent authentication instead of trusting it", async () => {
    const fixture = defaultTables();

    await expectPublicDenial(
      () =>
        fixture.runMutation(() =>
          createInvitation._handler(fixture.asAdult(OWNER_ID), {
            profileId: PROFILE_ID,
            invitedUserId: INVITED_ID,
            recentAuthenticationVerified: true,
            auth_time: ISSUED_AT,
          } as unknown as PublicCreateArgs),
        ),
      "recent_authentication_required",
    );

    expect(invitationRows(fixture)).toEqual([]);
    expectNoWrites(fixture);
  });

  it.each<[string, Record<string, unknown>]>([
    ["no claim", {}],
    ["a current millisecond auth_time", { auth_time: ISSUED_AT }],
    ["a current seconds-form auth_time", { auth_time: Math.floor(ISSUED_AT / 1000) }],
    ["a current authTime", { authTime: ISSUED_AT }],
    ["a five-minute-old auth_time", { auth_time: ISSUED_AT - FIVE_MINUTES_MS }],
    ["a stale auth_time", { auth_time: ISSUED_AT - FIVE_MINUTES_MS - 1 }],
    ["a sixty-seconds-future auth_time", { auth_time: ISSUED_AT + SIXTY_SECONDS_MS }],
    [
      "an auth_time beyond the prior skew allowance",
      { auth_time: ISSUED_AT + SIXTY_SECONDS_MS + 1 },
    ],
    ["a malformed auth_time", { auth_time: "not-a-time" }],
    ["a token refresh iat", { iat: Math.floor(ISSUED_AT / 1000) }],
  ])(
    "denies public privileged actions with %s when recent auth is unconfigured",
    async (_name, claims) => {
      const fixture = defaultTables();
      const active = await issue(fixture);
      const before = fixture.snapshot();
      const writesBefore = writeCounts(fixture);
      const owner = fixture.asAdult(OWNER_ID, claims);
      const requestId = "ac904cbb-6fba-490f-8a55-a63f2e5ec25d";
      const createArgs = {
        profileId: SECOND_PROFILE_ID,
        invitedUserId: INVITED_ID,
        requestId,
        recentAuthProof: "",
      };
      const manageArgs = {
        invitationId: active.invitationId,
        expectedVersion: 1,
        requestId,
        recentAuthProof: "",
      };

      for (const create of [createInvitation, createInvite, profileInvites.createInvite]) {
        await expectPublicDenial(
          () => fixture.runMutation(() => create._handler(owner, createArgs)),
          "recent_authentication_required",
        );
      }
      for (const manage of [revokeInvitation, revokeInvite, resendInvitation, resendInvite]) {
        await expectPublicDenial(
          () => fixture.runMutation<unknown>(() => manage._handler(owner, manageArgs)),
          "recent_authentication_required",
        );
      }

      expect(fixture.tables).toEqual(before);
      expectNoWrites(fixture, writesBefore);
    },
  );

  it.each([
    {
      name: "an unauthenticated caller",
      actor: null,
      overrides: {},
      profileId: PROFILE_ID,
      code: "authentication_required",
    },
    {
      name: "a disabled internal adult",
      actor: DISABLED_ID,
      overrides: {},
      profileId: PROFILE_ID,
      code: "adult_not_registered",
    },
    {
      name: "an adult without family membership",
      actor: STRANGER_ID,
      overrides: {},
      profileId: PROFILE_ID,
      code: "membership_missing",
    },
    {
      name: "an approved adult",
      actor: OTHER_ID,
      overrides: {
        familyMembers: [ownerMember, guardianMember, approvedMember],
        familyProfileAssignments: [guardianAssignment, approvedAssignment],
      } satisfies Partial<Tables>,
      profileId: PROFILE_ID,
      code: "capability_denied",
    },
    {
      name: "a guardian without explicit invite delegation",
      actor: GUARDIAN_ID,
      overrides: {
        familyMembers: [ownerMember, { ...guardianMember, canInviteApprovedAdults: false }],
      } satisfies Partial<Tables>,
      profileId: PROFILE_ID,
      code: "invite_delegation_required",
    },
    {
      name: "a guardian targeting an unassigned profile",
      actor: GUARDIAN_ID,
      overrides: {} satisfies Partial<Tables>,
      profileId: SECOND_PROFILE_ID,
      code: "profile_assignment_required",
    },
    {
      name: "a revoked guardian membership",
      actor: GUARDIAN_ID,
      overrides: {
        familyMembers: [ownerMember, { ...guardianMember, status: "revoked" }],
      } satisfies Partial<Tables>,
      profileId: PROFILE_ID,
      code: "membership_inactive",
    },
    {
      name: "an archived profile",
      actor: OWNER_ID,
      overrides: {
        profiles: [{ ...profile(PROFILE_ID), status: "archived" }, profile(SECOND_PROFILE_ID)],
      } satisfies Partial<Tables>,
      profileId: PROFILE_ID,
      code: "profile_unavailable",
    },
    {
      name: "an inactive family",
      actor: OWNER_ID,
      overrides: {
        families: [{ ...family(), status: "deleting" }],
      } satisfies Partial<Tables>,
      profileId: PROFILE_ID,
      code: "family_missing",
    },
    {
      name: "a profile owned by another adult",
      actor: OWNER_ID,
      overrides: {
        profiles: [
          { ...profile(PROFILE_ID), ownerUserId: STRANGER_ID },
          profile(SECOND_PROFILE_ID),
        ],
      } satisfies Partial<Tables>,
      profileId: PROFILE_ID,
      code: "profile_tenant_mismatch",
    },
  ])(
    "denies invitation creation to $name without writing",
    async ({ actor, overrides, code, profileId }) => {
      const fixture = createInvitationFixture(overrides);

      await expectReadOnlyDenial(fixture, () => issue(fixture, { actor, profileId }), code);

      const payload = { profileId, invitedUserId: INVITED_ID, requestId: publicRequestId };
      if (actor === null || actor === DISABLED_ID) {
        await expectPublicDenial(
          () =>
            fixture.runMutation(() =>
              createInvitation._handler(fixture.asAdult(actor), {
                ...payload,
                recentAuthProof: "",
              }),
            ),
          "invitation_denied",
        );
        expectNoWrites(fixture);
      } else {
        await expectPublicCommandDenial(
          fixture,
          () =>
            runPublicCommand(
              fixture,
              createInvitation,
              "invitations:createInvitation",
              payload,
              actor,
            ),
          "invitation_denied",
        );
      }

      expect(invitationRows(fixture)).toEqual([]);
      expect(auditRows(fixture)).toEqual([]);
    },
  );

  it("denies creation when the canonical owner membership is revoked", async () => {
    const fixture = createInvitationFixture({
      familyMembers: [{ ...ownerMember, status: "revoked" }, guardianMember],
    });

    await expect(issue(fixture)).rejects.toThrow("family_owner_invariant_broken");
    expect(invitationRows(fixture)).toEqual([]);
    expectNoWrites(fixture);
  });

  it.each([
    {
      name: "a missing recipient",
      invitedUserId: "user-never-created",
      overrides: {} satisfies Partial<Tables>,
      code: "invitation_recipient_missing",
    },
    {
      name: "an email address used as a recipient",
      invitedUserId: "invitee@example.com",
      overrides: {} satisfies Partial<Tables>,
      code: "invitation_recipient_missing",
      invalidCommand: true,
    },
    {
      name: "a disabled recipient",
      invitedUserId: DISABLED_ID,
      overrides: {} satisfies Partial<Tables>,
      code: "invitation_recipient_inactive",
    },
    {
      name: "the issuing adult",
      invitedUserId: OWNER_ID,
      overrides: {} satisfies Partial<Tables>,
      code: "invitation_recipient_self",
    },
    {
      name: "an existing family member",
      invitedUserId: GUARDIAN_ID,
      overrides: {} satisfies Partial<Tables>,
      code: "invitation_recipient_already_member",
    },
    {
      name: "a recipient with an active legacy grant",
      invitedUserId: OTHER_ID,
      overrides: {} satisfies Partial<Tables>,
      code: "invitation_recipient_already_member",
    },
    {
      name: "a recipient with a revoked membership",
      invitedUserId: GUARDIAN_ID,
      overrides: {
        familyMembers: [ownerMember, { ...guardianMember, status: "revoked" }],
      } satisfies Partial<Tables>,
      code: "invitation_membership_revoked",
    },
    {
      name: "a recipient with a revoked legacy grant",
      invitedUserId: OTHER_ID,
      overrides: {
        accessGrants: [{ ...legacyGrant(), status: "revoked" }],
      } satisfies Partial<Tables>,
      code: "invitation_grant_revoked",
    },
    {
      name: "a recipient with a legacy invited grant",
      invitedUserId: OTHER_ID,
      overrides: {
        accessGrants: [{ ...legacyGrant(), status: "invited" }],
      } satisfies Partial<Tables>,
      code: "invitation_already_pending",
    },
  ])(
    "denies $name without any invitation write",
    async ({ invitedUserId, overrides, code, invalidCommand }) => {
      const fixture = createInvitationFixture(overrides);
      await expectReadOnlyDenial(fixture, () => issue(fixture, { invitedUserId }), code);
      const payload = { profileId: PROFILE_ID, invitedUserId, requestId: publicRequestId };
      if (invalidCommand) {
        await expectPublicDenial(
          () =>
            fixture.runMutation(() =>
              createInvitation._handler(fixture.asAdult(OWNER_ID), {
                ...payload,
                recentAuthProof: "synthetic-placeholder",
              }),
            ),
          "invitation_denied",
        );
        expectNoWrites(fixture);
      } else {
        await expectPublicCommandDenial(
          fixture,
          () =>
            runPublicCommand(fixture, createInvitation, "invitations:createInvitation", payload),
          code === "invitation_already_pending"
            ? "invitation_already_pending"
            : "invitation_unavailable",
        );
      }

      expect(invitationRows(fixture)).toEqual([]);
      expect(auditRows(fixture)).toEqual([]);
    },
  );

  it("rejects an internal recipient whose identity status is disabled", async () => {
    const fixture = defaultTables();
    fixture.tables.users.push({
      ...user("user-identity-disabled"),
      identityStatus: "disabled",
    });

    await expectDenial(
      () => issue(fixture, { invitedUserId: "user-identity-disabled" }),
      "invitation_recipient_inactive",
    );
    expect(invitationRows(fixture)).toEqual([]);
    expectNoWrites(fixture);
  });

  it("treats a repeated create as one pending invitation with no fan-out", async () => {
    const fixture = defaultTables();
    const first = await issue(fixture);
    const tablesAfterFirst = fixture.snapshot();
    const insertCalls = fixture.db.calls.insert.length;

    await expectDenial(() => issue(fixture), "invitation_already_pending");

    expect(fixture.tables).toEqual(tablesAfterFirst);
    expect(fixture.db.calls.insert).toHaveLength(insertCalls);
    expect(invitationRows(fixture)).toHaveLength(1);
    expect(rowById(fixture, first.invitationId).status).toBe("pending");
    expect(auditRows(fixture)).toHaveLength(1);
  });

  it("allows the owner on any family profile and the delegated guardian on the assigned profile only", async () => {
    const ownerFixture = defaultTables();
    await expect(issue(ownerFixture, { profileId: SECOND_PROFILE_ID })).resolves.toMatchObject({
      status: "pending",
    });

    const guardianFixture = defaultTables();
    await expect(issue(guardianFixture, { actor: GUARDIAN_ID })).resolves.toMatchObject({
      status: "pending",
    });
    await expectDenial(
      () => issue(guardianFixture, { actor: GUARDIAN_ID, profileId: SECOND_PROFILE_ID }),
      "profile_assignment_required",
    );
    expect(invitationRows(guardianFixture)).toHaveLength(1);
  });
});

describe("AT-ID-003 invitation acceptance", () => {
  it("accepts once, creating exactly one least-privilege membership and assignment while preserving legacy grants", async () => {
    const fixture = defaultTables();
    const issued = await issue(fixture);
    const grantsBefore = fixture.snapshot().accessGrants;
    vi.mocked(Date.now).mockReturnValue(ISSUED_AT + 60_000);

    const result = await accept(fixture, issued.token);

    expect(result).toEqual({
      invitationId: issued.invitationId,
      status: "accepted",
      membershipId: expect.any(String),
      assignmentId: expect.any(String),
    });

    const stored = rowById(fixture, issued.invitationId);
    expect(stored).toMatchObject({
      status: "accepted",
      version: 2,
      acceptedAt: ISSUED_AT + 60_000,
      updatedAt: ISSUED_AT + 60_000,
      acceptedMembershipId: result.membershipId,
      acceptedAssignmentId: result.assignmentId,
    });

    const memberships = membershipRowsFor(fixture, INVITED_ID);
    expect(memberships).toHaveLength(1);
    expect(memberships[0]).toMatchObject({
      _id: result.membershipId,
      familyId: FAMILY_ID,
      adultUserId: INVITED_ID,
      role: "approved_adult",
      status: "active",
      canInviteApprovedAdults: false,
      source: "accepted_invitation",
      createdByUserId: OWNER_ID,
      createdAt: ISSUED_AT + 60_000,
    });

    const assignments = assignmentRowsFor(fixture, result.membershipId);
    expect(assignments).toHaveLength(1);
    expect(assignments[0]).toMatchObject({
      _id: result.assignmentId,
      familyId: FAMILY_ID,
      profileId: PROFILE_ID,
      memberId: result.membershipId,
      status: "active",
      replayPermitted: false,
      source: "accepted_invitation",
      createdByUserId: OWNER_ID,
    });
    expect(fixture.tables.familyProfileAssignments).toHaveLength(2);
    expect(
      fixture.tables.familyProfileAssignments.filter((row) => row.profileId === SECOND_PROFILE_ID),
    ).toEqual([]);

    expect(fixture.tables.accessGrants).toEqual(grantsBefore);
    expect(fixture.db.calls.insert.some((call) => call.table === "accessGrants")).toBe(false);

    expect(auditRows(fixture).map((row) => row.action)).toEqual([
      "invitation.created",
      "invitation.accepted",
    ]);
    expect(auditRows(fixture)[1]).toMatchObject({
      actorUserId: INVITED_ID,
      targetType: "invitation",
      targetId: issued.invitationId,
      metadata: { role: "approved_adult", status: "accepted" },
      createdAt: ISSUED_AT + 60_000,
    });
    expect(JSON.stringify(auditRows(fixture))).not.toContain(issued.token);
    expect(JSON.stringify(auditRows(fixture))).not.toContain(
      String(rowById(fixture, issued.invitationId).tokenHash),
    );

    await expect(listPending(fixture)).resolves.toEqual([]);
  });

  it("rejects duplicate redemption as terminal without a second canonical grant or assignment", async () => {
    const fixture = defaultTables();
    const issued = await issue(fixture);
    const first = await accept(fixture, issued.token);
    const tablesAfterFirst = fixture.snapshot();
    const patchCount = fixture.db.calls.patch.length;
    const insertCount = fixture.db.calls.insert.length;

    await expectResponseDenial(
      fixture,
      "accept",
      issued.token,
      "invitation_terminal",
      "invitation_unavailable",
    );

    expect(fixture.tables).toEqual(tablesAfterFirst);
    expect(fixture.db.calls.patch).toHaveLength(patchCount);
    expect(fixture.db.calls.insert).toHaveLength(insertCount);
    expect(membershipRowsFor(fixture, INVITED_ID)).toHaveLength(1);
    expect(assignmentRowsFor(fixture, first.membershipId)).toHaveLength(1);
  });

  it.each([
    ["one millisecond before the deadline", INVITATION_EXPIRES_AT - 1, true],
    ["at the exact deadline", INVITATION_EXPIRES_AT, false],
    ["one millisecond after the deadline", INVITATION_EXPIRES_AT + 1, false],
  ])("handles acceptance %s", async (_name, nowMs, accepted) => {
    const fixture = defaultTables();
    const issued = await issue(fixture);
    vi.mocked(Date.now).mockReturnValue(nowMs);

    if (accepted) {
      await expect(accept(fixture, issued.token)).resolves.toMatchObject({ status: "accepted" });
      expect(rowById(fixture, issued.invitationId).status).toBe("accepted");
      return;
    }

    await expectResponseDenial(
      fixture,
      "accept",
      issued.token,
      "invitation_expired",
      "invitation_expired",
    );
    expect(rowById(fixture, issued.invitationId)).toMatchObject({ status: "pending", version: 1 });
  });

  it("denies redemption after the recipient's legacy grant is revoked following issuance", async () => {
    const fixture = defaultTables();
    const issued = await issue(fixture);
    const grant = { ...legacyGrant(), _id: "grant-recipient", adultUserId: INVITED_ID };
    fixture.tables.accessGrants.push(grant);
    await fixture.runMutation(() => fixture.db.patch(grant._id, { status: "revoked" }));

    await expectResponseDenial(
      fixture,
      "accept",
      issued.token,
      "invitation_grant_revoked",
      "invitation_unavailable",
    );
    expect(membershipRowsFor(fixture, INVITED_ID)).toEqual([]);
  });

  it("rolls back the acceptance writes when audit insertion fails, then accepts a retry", async () => {
    const fixture = defaultTables();
    const issued = await issue(fixture);
    const before = fixture.snapshot();
    const writesBefore = writeCounts(fixture);
    const insert = fixture.db.insert;
    const failure = vi.spyOn(fixture.db, "insert").mockImplementation(async (table, value) => {
      if (table === "auditLogs") throw new Error("synthetic audit write failure");
      return insert(table, value);
    });

    await expect(accept(fixture, issued.token)).rejects.toThrow("synthetic audit write failure");
    expect(fixture.tables).toEqual(before);
    expect(fixture.db.calls.insert.slice(writesBefore.insert).map(({ table }) => table)).toEqual([
      "familyMembers",
      "familyProfileAssignments",
    ]);
    expect(fixture.db.calls.patch.slice(writesBefore.patch).map(({ id }) => id)).toEqual([
      issued.invitationId,
    ]);

    failure.mockRestore();
    await expect(accept(fixture, issued.token)).resolves.toMatchObject({ status: "accepted" });
    expect(rowById(fixture, issued.invitationId)).toMatchObject({ status: "accepted", version: 2 });
    expect(membershipRowsFor(fixture, INVITED_ID)).toHaveLength(1);
    expect(auditRows(fixture).map(({ action }) => action)).toEqual([
      "invitation.created",
      "invitation.accepted",
    ]);
  });

  it("binds redemption to the authenticated internal recipient", async () => {
    const fixture = defaultTables();
    const issued = await issue(fixture);

    await expectResponseDenial(
      fixture,
      "accept",
      issued.token,
      "invitation_recipient_mismatch",
      "invitation_unavailable",
      OTHER_ID,
    );
    expect(rowById(fixture, issued.invitationId).status).toBe("pending");
    expect(membershipRowsFor(fixture, OTHER_ID)).toEqual([]);
    expect(membershipRowsFor(fixture, INVITED_ID)).toEqual([]);

    await expect(accept(fixture, issued.token)).resolves.toMatchObject({ status: "accepted" });
  });

  it("rejects unauthenticated redemption before reading or mutating invitation state", async () => {
    const fixture = defaultTables();
    const issued = await issue(fixture);
    fixture.db.calls.get.length = 0;
    fixture.db.calls.insert.length = 0;
    fixture.db.calls.patch.length = 0;

    await expectResponseDenial(
      fixture,
      "accept",
      issued.token,
      "authentication_required",
      "invitation_denied",
      null,
    );

    expectNoWrites(fixture);
    expect(fixture.db.calls.get).toEqual([]);
    expect(rowById(fixture, issued.invitationId).status).toBe("pending");
  });

  it.each([
    ["a malformed token", "not-a-token"],
    ["an unknown well-formed token", "a".repeat(64)],
  ])("rejects %s without writing or revealing stored material", async (_name, token) => {
    const fixture = defaultTables();
    await issue(fixture);
    const insertCount = fixture.db.calls.insert.length;

    await expectResponseDenial(
      fixture,
      "accept",
      token,
      "invitation_token_invalid",
      "invitation_unavailable",
    );
    expect(fixture.db.calls.insert).toHaveLength(insertCount);
    expect(fixture.db.calls.patch).toEqual([]);
    expect(fixture.db.calls.delete).toEqual([]);
  });

  it("rejects a stored token hash used as the raw token", async () => {
    const fixture = defaultTables();
    const issued = await issue(fixture);
    const stored = rowById(fixture, issued.invitationId);
    const insertCount = fixture.db.calls.insert.length;

    await expectResponseDenial(
      fixture,
      "accept",
      String(stored.tokenHash),
      "invitation_token_invalid",
      "invitation_unavailable",
    );
    expect(fixture.db.calls.insert).toHaveLength(insertCount);
    expect(fixture.db.calls.patch).toEqual([]);
  });

  it("rejects acceptance after decline or pending revocation", async () => {
    const declinedFixture = defaultTables();
    const declined = await issue(declinedFixture);
    await decline(declinedFixture, declined.token);
    await expectResponseDenial(
      declinedFixture,
      "accept",
      declined.token,
      "invitation_terminal",
      "invitation_unavailable",
    );
    expect(membershipRowsFor(declinedFixture, INVITED_ID)).toEqual([]);

    const revokedFixture = defaultTables();
    const revoked = await issue(revokedFixture);
    await revoke(revokedFixture, revoked.invitationId);
    await expectResponseDenial(
      revokedFixture,
      "accept",
      revoked.token,
      "invitation_terminal",
      "invitation_unavailable",
    );
    expect(membershipRowsFor(revokedFixture, INVITED_ID)).toEqual([]);
  });

  it.each([
    ["a future schema version", (row: Row) => (row.schemaVersion = 2)],
    ["an invalid record version", (row: Row) => (row.version = 0)],
    ["an unknown status", (row: Row) => (row.status = "cancelled")],
  ])("fails closed on %s without writing", async (_name, mutate) => {
    const fixture = defaultTables();
    const issued = await issue(fixture);
    mutate(rowById(fixture, issued.invitationId));
    const insertCount = fixture.db.calls.insert.length;

    await expectResponseDenial(
      fixture,
      "accept",
      issued.token,
      "invitation_record_invalid",
      "invitation_unavailable",
    );
    expect(fixture.db.calls.insert).toHaveLength(insertCount);
    expect(fixture.db.calls.patch).toEqual([]);
    expect(membershipRowsFor(fixture, INVITED_ID)).toEqual([]);
  });

  it.each([
    {
      name: "the issuer membership is revoked",
      prepare: (fixture: Fixture) => {
        fixture.tables.familyMembers = [ownerMember, { ...guardianMember, status: "revoked" }];
      },
    },
    {
      name: "the issuer invite delegation is withdrawn",
      prepare: (fixture: Fixture) => {
        fixture.tables.familyMembers = [
          ownerMember,
          { ...guardianMember, canInviteApprovedAdults: false },
        ];
      },
    },
    {
      name: "the issuer profile assignment is revoked",
      prepare: (fixture: Fixture) => {
        fixture.tables.familyProfileAssignments = [{ ...guardianAssignment, status: "revoked" }];
      },
    },
    {
      name: "the issuer profile assignment belongs to another family",
      prepare: (fixture: Fixture) => {
        fixture.tables.familyProfileAssignments = [
          { ...guardianAssignment, familyId: "other-family" },
        ];
      },
    },
    {
      name: "the issuer profile assignment has an unsupported schema version",
      prepare: (fixture: Fixture) => {
        fixture.tables.familyProfileAssignments = [{ ...guardianAssignment, schemaVersion: 999 }];
      },
    },
    {
      name: "the issuer internal adult is disabled",
      prepare: (fixture: Fixture) => {
        const guardian = fixture.tables.users.find((row) => row._id === GUARDIAN_ID);
        expect(guardian).toBeDefined();
        Object.assign(guardian as Row, { status: "disabled", identityStatus: "disabled" });
      },
    },
  ])("rechecks inviter authority at acceptance when $name", async ({ prepare }) => {
    const fixture = defaultTables();
    const issued = await issue(fixture, { actor: GUARDIAN_ID });
    prepare(fixture);

    await expectResponseDenial(
      fixture,
      "accept",
      issued.token,
      "invitation_inviter_authority_invalid",
      "invitation_unavailable",
    );
    expect(membershipRowsFor(fixture, INVITED_ID)).toEqual([]);
    expect(fixture.db.calls.insert).toHaveLength(2); // invitation + creation audit
  });

  it("preserves an existing active membership and reuses one canonical assignment", async () => {
    const fixture = defaultTables();
    const issued = await issue(fixture);
    const preserved = membership({
      id: "membership-preserved",
      adultUserId: INVITED_ID,
      role: "approved_adult",
      canInviteApprovedAdults: false,
    });
    fixture.tables.familyMembers.push(preserved);

    const result = await accept(fixture, issued.token);

    expect(result.membershipId).toBe(preserved._id);
    expect(membershipRowsFor(fixture, INVITED_ID)).toHaveLength(1);
    expect(membershipRowsFor(fixture, INVITED_ID)[0]._id).toBe(preserved._id);
    expect(assignmentRowsFor(fixture, preserved._id)).toHaveLength(1);
  });

  it("reuses an existing active assignment for a preserved membership", async () => {
    const fixture = defaultTables();
    const issued = await issue(fixture);
    const preservedMembership = membership({
      id: "membership-preserved",
      adultUserId: INVITED_ID,
      role: "approved_adult",
      canInviteApprovedAdults: false,
    });
    const preservedAssignment = assignment({
      id: "assignment-preserved",
      memberId: preservedMembership._id,
    });
    fixture.tables.familyMembers.push(preservedMembership);
    fixture.tables.familyProfileAssignments.push(preservedAssignment);

    const result = await accept(fixture, issued.token);

    expect(result.membershipId).toBe(preservedMembership._id);
    expect(result.assignmentId).toBe(preservedAssignment._id);
    expect(membershipRowsFor(fixture, INVITED_ID)).toHaveLength(1);
    expect(assignmentRowsFor(fixture, preservedMembership._id)).toHaveLength(1);
    expect(fixture.db.calls.insert.some((call) => call.table === "familyProfileAssignments")).toBe(
      false,
    );
    expect(fixture.db.calls.insert.some((call) => call.table === "familyMembers")).toBe(false);
  });

  it("rejects a revoked or duplicate recipient membership without resurrecting or duplicating it", async () => {
    const revokedFixture = defaultTables();
    const revokedIssue = await issue(revokedFixture);
    const revokedInsertCount = revokedFixture.db.calls.insert.length;
    revokedFixture.tables.familyMembers.push(
      membership({
        id: "membership-revoked",
        adultUserId: INVITED_ID,
        role: "approved_adult",
        status: "revoked",
      }),
    );
    await expectResponseDenial(
      revokedFixture,
      "accept",
      revokedIssue.token,
      "invitation_membership_revoked",
      "invitation_unavailable",
    );
    expect(rowById(revokedFixture, revokedIssue.invitationId).status).toBe("pending");
    expect(assignmentRowsFor(revokedFixture, "membership-revoked")).toEqual([]);
    expect(revokedFixture.db.calls.insert).toHaveLength(revokedInsertCount);

    const duplicateFixture = defaultTables();
    const duplicateIssue = await issue(duplicateFixture);
    const duplicateInsertCount = duplicateFixture.db.calls.insert.length;
    duplicateFixture.tables.familyMembers.push(
      membership({
        id: "membership-first",
        adultUserId: INVITED_ID,
        role: "approved_adult",
      }),
      membership({
        id: "membership-second",
        adultUserId: INVITED_ID,
        role: "approved_adult",
      }),
    );
    await expectReadOnlyDenial(
      duplicateFixture,
      () => respondPrivately(duplicateFixture, "accept", duplicateIssue.token),
      "invitation_membership_conflict",
    );
    expect(duplicateFixture.db.calls.insert).toHaveLength(duplicateInsertCount);
    expect(duplicateFixture.db.calls.patch).toEqual([]);
  });

  it("rejects a duplicate or revoked existing assignment without creating another one", async () => {
    const duplicateFixture = defaultTables();
    const duplicateIssue = await issue(duplicateFixture);
    const duplicateInsertCount = duplicateFixture.db.calls.insert.length;
    duplicateFixture.tables.familyMembers.push(
      membership({
        id: "membership-preserved",
        adultUserId: INVITED_ID,
        role: "approved_adult",
      }),
    );
    duplicateFixture.tables.familyProfileAssignments.push(
      assignment({ id: "assignment-first", memberId: "membership-preserved" }),
      assignment({ id: "assignment-second", memberId: "membership-preserved" }),
    );
    await expectReadOnlyDenial(
      duplicateFixture,
      () => respondPrivately(duplicateFixture, "accept", duplicateIssue.token),
      "invitation_assignment_conflict",
    );
    expect(duplicateFixture.db.calls.insert).toHaveLength(duplicateInsertCount);
    expect(duplicateFixture.db.calls.patch).toEqual([]);

    const revokedFixture = defaultTables();
    const revokedIssue = await issue(revokedFixture);
    const revokedInsertCount = revokedFixture.db.calls.insert.length;
    revokedFixture.tables.familyMembers.push(
      membership({
        id: "membership-preserved",
        adultUserId: INVITED_ID,
        role: "approved_adult",
      }),
    );
    revokedFixture.tables.familyProfileAssignments.push(
      assignment({
        id: "assignment-revoked",
        memberId: "membership-preserved",
        status: "revoked",
      }),
    );
    await expectReadOnlyDenial(
      revokedFixture,
      () => respondPrivately(revokedFixture, "accept", revokedIssue.token),
      "invitation_assignment_conflict",
    );
    expect(revokedFixture.db.calls.insert).toHaveLength(revokedInsertCount);
    expect(revokedFixture.db.calls.patch).toEqual([]);
  });

  it.each([
    ["belongs to another family", { familyId: "other-family" }],
    ["has an unsupported schema version", { schemaVersion: 999 }],
  ])("denies acceptance when the recipient assignment %s", async (_name, overrides) => {
    const fixture = defaultTables();
    const issued = await issue(fixture);
    const memberId = "membership-recipient";
    fixture.tables.familyMembers.push(
      membership({ id: memberId, adultUserId: INVITED_ID, role: "approved_adult" }),
    );
    fixture.tables.familyProfileAssignments.push({
      ...assignment({ id: "assignment-recipient", memberId }),
      ...overrides,
    });

    await expectReadOnlyDenial(
      fixture,
      () => respondPrivately(fixture, "accept", issued.token),
      "invitation_assignment_conflict",
    );
  });

  it.each([
    {
      name: "the profile is archived",
      prepare: (fixture: Fixture) => {
        const target = fixture.tables.profiles.find((row) => row._id === PROFILE_ID);
        expect(target).toBeDefined();
        Object.assign(target as Row, { status: "archived" });
      },
      code: "profile_unavailable",
    },
    {
      name: "the family is no longer active",
      prepare: (fixture: Fixture) => {
        fixture.tables.families[0].status = "deleting";
      },
      code: "family_missing",
    },
    {
      name: "the profile moved to another family",
      prepare: (fixture: Fixture) => {
        const target = fixture.tables.profiles.find((row) => row._id === PROFILE_ID);
        expect(target).toBeDefined();
        Object.assign(target as Row, { familyId: "other-family" });
      },
      code: "invitation_tenancy_invalid",
    },
    {
      name: "the profile owner no longer matches the family owner",
      prepare: (fixture: Fixture) => {
        const target = fixture.tables.profiles.find((row) => row._id === PROFILE_ID);
        expect(target).toBeDefined();
        Object.assign(target as Row, { ownerUserId: STRANGER_ID });
      },
      code: "profile_tenant_mismatch",
    },
  ])("fails closed at acceptance when $name", async ({ prepare, code }) => {
    const fixture = defaultTables();
    const issued = await issue(fixture);
    const insertCount = fixture.db.calls.insert.length;
    const patchCount = fixture.db.calls.patch.length;
    prepare(fixture);

    await expectResponseDenial(fixture, "accept", issued.token, code, "invitation_unavailable");
    expect(membershipRowsFor(fixture, INVITED_ID)).toEqual([]);
    expect(fixture.db.calls.insert).toHaveLength(insertCount);
    expect(fixture.db.calls.patch).toHaveLength(patchCount);
  });
});

describe("AT-ID-003 decline and pending revocation", () => {
  it("declines exactly once without creating membership or assignment", async () => {
    const fixture = defaultTables();
    const issued = await issue(fixture);
    const grantsBefore = fixture.snapshot().accessGrants;
    vi.mocked(Date.now).mockReturnValue(ISSUED_AT + 1_000);

    const result = await decline(fixture, issued.token);

    expect(result).toEqual({ invitationId: issued.invitationId, status: "declined" });
    expect(rowById(fixture, issued.invitationId)).toMatchObject({
      status: "declined",
      version: 2,
      declinedAt: ISSUED_AT + 1_000,
    });
    expect(membershipRowsFor(fixture, INVITED_ID)).toEqual([]);
    expect(fixture.tables.familyProfileAssignments).toHaveLength(1);
    expect(fixture.tables.accessGrants).toEqual(grantsBefore);
    expect(auditRows(fixture).map((row) => row.action)).toEqual([
      "invitation.created",
      "invitation.declined",
    ]);
    expect(auditRows(fixture)[1]).toMatchObject({ actorUserId: INVITED_ID });
    await expectResponseDenial(
      fixture,
      "decline",
      issued.token,
      "invitation_terminal",
      "invitation_unavailable",
    );
    await expectResponseDenial(
      fixture,
      "accept",
      issued.token,
      "invitation_terminal",
      "invitation_unavailable",
    );
  });

  it("denies decline by a non-recipient or after expiry", async () => {
    const wrongRecipientFixture = defaultTables();
    const wrongRecipient = await issue(wrongRecipientFixture);
    await expectResponseDenial(
      wrongRecipientFixture,
      "decline",
      wrongRecipient.token,
      "invitation_recipient_mismatch",
      "invitation_unavailable",
      OTHER_ID,
    );
    expect(rowById(wrongRecipientFixture, wrongRecipient.invitationId).status).toBe("pending");

    const expiredFixture = defaultTables();
    const expired = await issue(expiredFixture);
    vi.mocked(Date.now).mockReturnValue(INVITATION_EXPIRES_AT);
    for (const action of ["accept", "decline"] as const) {
      await expectResponseDenial(
        expiredFixture,
        action,
        expired.token,
        "invitation_expired",
        "invitation_expired",
      );
      await expectResponseDenial(
        expiredFixture,
        action,
        expired.token,
        "invitation_recipient_mismatch",
        "invitation_unavailable",
        OTHER_ID,
      );
      await expectResponseDenial(
        expiredFixture,
        action,
        "a".repeat(64),
        "invitation_token_invalid",
        "invitation_unavailable",
        OTHER_ID,
      );
    }
  });

  it("revokes only the pending invitation and never the accepted membership or legacy grant", async () => {
    const fixture = defaultTables();
    const issued = await issue(fixture);
    const grantsBefore = fixture.snapshot().accessGrants;
    vi.mocked(Date.now).mockReturnValue(ISSUED_AT + 2_000);

    const result = await revoke(fixture, issued.invitationId);

    expect(result).toEqual({ invitationId: issued.invitationId, status: "revoked" });
    expect(rowById(fixture, issued.invitationId)).toMatchObject({
      status: "revoked",
      version: 2,
      revokedAt: ISSUED_AT + 2_000,
      revokedByUserId: OWNER_ID,
    });
    expect(membershipRowsFor(fixture, INVITED_ID)).toEqual([]);
    expect(fixture.tables.familyProfileAssignments).toHaveLength(1);
    expect(fixture.tables.accessGrants).toEqual(grantsBefore);
    expect(auditRows(fixture).map((row) => row.action)).toEqual([
      "invitation.created",
      "invitation.revoked",
    ]);
    await expectResponseDenial(
      fixture,
      "accept",
      issued.token,
      "invitation_terminal",
      "invitation_unavailable",
    );
    await expectDenial(() => revoke(fixture, issued.invitationId), "invitation_terminal");
    expect(membershipRowsFor(fixture, INVITED_ID)).toEqual([]);
  });

  it("keeps an existing accepted membership, assignment, and grant when a pending invitation is revoked", async () => {
    const fixture = defaultTables();
    const issued = await issue(fixture);
    const acceptedMembership = membership({
      id: "membership-accepted",
      adultUserId: INVITED_ID,
      role: "approved_adult",
      canInviteApprovedAdults: false,
    });
    const acceptedAssignment = assignment({
      id: "assignment-accepted",
      memberId: acceptedMembership._id,
    });
    fixture.tables.familyMembers.push(acceptedMembership);
    fixture.tables.familyProfileAssignments.push(acceptedAssignment);
    const membersBefore = fixture.snapshot().familyMembers;
    const assignmentsBefore = fixture.snapshot().familyProfileAssignments;
    const grantsBefore = fixture.snapshot().accessGrants;

    await expect(revoke(fixture, issued.invitationId)).resolves.toMatchObject({
      status: "revoked",
    });

    expect(fixture.tables.familyMembers).toEqual(membersBefore);
    expect(fixture.tables.familyProfileAssignments).toEqual(assignmentsBefore);
    expect(fixture.tables.accessGrants).toEqual(grantsBefore);
    expect(membershipRowsFor(fixture, INVITED_ID)).toHaveLength(1);
  });

  it("requires trusted recent authentication for pending revocation without writing", async () => {
    const fixture = defaultTables();
    const issued = await issue(fixture);
    const insertCount = fixture.db.calls.insert.length;

    await expectDenial(
      () => revoke(fixture, issued.invitationId, OWNER_ID, false),
      "recent_authentication_required",
    );

    expect(fixture.db.calls.insert).toHaveLength(insertCount);
    expect(rowById(fixture, issued.invitationId).status).toBe("pending");
  });

  it("lets a delegated guardian revoke only the invitation they issued", async () => {
    const ownFixture = defaultTables();
    const own = await issue(ownFixture, { actor: GUARDIAN_ID });
    await expect(revoke(ownFixture, own.invitationId, GUARDIAN_ID)).resolves.toMatchObject({
      status: "revoked",
    });

    const otherFixture = defaultTables();
    const other = await issue(otherFixture, { actor: OWNER_ID });
    await expectDenial(
      () => revoke(otherFixture, other.invitationId, GUARDIAN_ID),
      "invitation_manage_denied",
    );
    expect(rowById(otherFixture, other.invitationId).status).toBe("pending");

    const ownerFixture = defaultTables();
    const guardianIssued = await issue(ownerFixture, { actor: GUARDIAN_ID });
    await expect(
      revoke(ownerFixture, guardianIssued.invitationId, OWNER_ID),
    ).resolves.toMatchObject({ status: "revoked" });
  });

  it.each([
    {
      name: "an approved adult",
      actor: OTHER_ID,
      overrides: {
        familyMembers: [ownerMember, guardianMember, approvedMember],
        familyProfileAssignments: [guardianAssignment, approvedAssignment],
      } satisfies Partial<Tables>,
      code: "capability_denied",
    },
    {
      name: "an adult without family membership",
      actor: STRANGER_ID,
      overrides: {} satisfies Partial<Tables>,
      code: "membership_missing",
    },
  ])("denies revocation to $name", async ({ actor, overrides, code }) => {
    const fixture = createInvitationFixture(overrides);
    const issued = await issue(fixture);

    await expectDenial(() => revoke(fixture, issued.invitationId, actor), code);
    expect(rowById(fixture, issued.invitationId).status).toBe("pending");
  });

  it("denies unknown invitation ids for revocation and rotation without writing", async () => {
    const fixture = defaultTables();

    const invitationId = "invitations-never-created";
    const payload = { invitationId, expectedVersion: 1, requestId: publicRequestId };
    await expectReadOnlyDenial(
      fixture,
      () => revoke(fixture, invitationId),
      "invitation_not_found",
    );
    await expectReadOnlyDenial(
      fixture,
      () => resend(fixture, invitationId),
      "invitation_not_found",
    );
    await expectPublicCommandDenial(
      fixture,
      () => runPublicCommand(fixture, revokeInvitation, "invitations:revokeInvitation", payload),
      "invitation_denied",
    );
    await expectPublicCommandDenial(
      fixture,
      () => runPublicCommand(fixture, resendInvitation, "invitations:resendInvitation", payload),
      "invitation_denied",
    );
  });

  it("denies revocation at expiry without attempting writes", async () => {
    const fixture = defaultTables();
    const issued = await issue(fixture);
    vi.mocked(Date.now).mockReturnValue(INVITATION_EXPIRES_AT);

    await expectReadOnlyDenial(
      fixture,
      () => revoke(fixture, issued.invitationId),
      "invitation_expired",
    );
  });
});

describe("AT-ID-003 invitation rotation", () => {
  it("supersedes the old invitation, rotates the token, and accepts only the replacement", async () => {
    const fixture = defaultTables();
    const original = await issue(fixture);
    const grantsBefore = fixture.snapshot().accessGrants;
    vi.mocked(Date.now).mockReturnValue(ISSUED_AT + 10_000);

    const replacement = await resend(fixture, original.invitationId);

    expect(replacement).toMatchObject({
      replacedInvitationId: original.invitationId,
      status: "pending",
      expiresAt: ISSUED_AT + 10_000 + INVITATION_TTL_MS,
    });
    expect(replacement.invitationId).not.toBe(original.invitationId);
    expect(replacement.token).not.toBe(original.token);
    expect(replacement.token).toMatch(/^[0-9a-f]{64}$/);

    expect(rowById(fixture, original.invitationId)).toMatchObject({
      status: "superseded",
      version: 2,
      supersededAt: ISSUED_AT + 10_000,
      replacementInvitationId: replacement.invitationId,
    });
    expect(rowById(fixture, replacement.invitationId)).toMatchObject({
      familyId: FAMILY_ID,
      profileId: PROFILE_ID,
      invitedUserId: INVITED_ID,
      invitedByUserId: OWNER_ID,
      role: "approved_adult",
      status: "pending",
      replacedInvitationId: original.invitationId,
      version: 1,
      expiresAt: ISSUED_AT + 10_000 + INVITATION_TTL_MS,
    });
    expect(rowById(fixture, replacement.invitationId).tokenHash).toBe(sha256(replacement.token));

    await expectResponseDenial(
      fixture,
      "accept",
      original.token,
      "invitation_terminal",
      "invitation_unavailable",
    );
    expect(membershipRowsFor(fixture, INVITED_ID)).toEqual([]);

    await expect(accept(fixture, replacement.token)).resolves.toMatchObject({
      status: "accepted",
    });
    expect(membershipRowsFor(fixture, INVITED_ID)).toHaveLength(1);
    expect(fixture.tables.familyProfileAssignments).toHaveLength(2);
    expect(fixture.tables.accessGrants).toEqual(grantsBefore);
    expect(auditRows(fixture).map((row) => row.action)).toEqual([
      "invitation.created",
      "invitation.superseded",
      "invitation.resent",
      "invitation.accepted",
    ]);
    expect(JSON.stringify(auditRows(fixture))).not.toContain(original.token);
    expect(JSON.stringify(auditRows(fixture))).not.toContain(replacement.token);
  });

  it("rejects replay of an old token after rotation even when the raw token format is valid", async () => {
    const fixture = defaultTables();
    const original = await issue(fixture);
    await resend(fixture, original.invitationId);
    const insertCount = fixture.db.calls.insert.length;

    await expectResponseDenial(
      fixture,
      "accept",
      original.token,
      "invitation_terminal",
      "invitation_unavailable",
    );
    expect(fixture.db.calls.insert).toHaveLength(insertCount);
    expect(membershipRowsFor(fixture, INVITED_ID)).toEqual([]);
  });

  it("requires trusted recent authentication for rotation without writing", async () => {
    const fixture = defaultTables();
    const original = await issue(fixture);
    const tablesBefore = fixture.snapshot();

    await expectDenial(
      () => resend(fixture, original.invitationId, OWNER_ID, false),
      "recent_authentication_required",
    );

    expect(fixture.tables).toEqual(tablesBefore);
  });

  it("rejects rotation of a terminal invitation and rotation after expiry", async () => {
    const acceptedFixture = defaultTables();
    const acceptedIssue = await issue(acceptedFixture);
    await accept(acceptedFixture, acceptedIssue.token);
    await expectDenial(
      () => resend(acceptedFixture, acceptedIssue.invitationId),
      "invitation_terminal",
    );

    const expiredFixture = defaultTables();
    const expiredIssue = await issue(expiredFixture);
    vi.mocked(Date.now).mockReturnValue(INVITATION_EXPIRES_AT);
    await expectReadOnlyDenial(
      expiredFixture,
      () => resend(expiredFixture, expiredIssue.invitationId),
      "invitation_expired",
    );
  });

  it("lets a delegated guardian rotate only their own invitation and denies another issuer's", async () => {
    const ownFixture = defaultTables();
    const own = await issue(ownFixture, { actor: GUARDIAN_ID });
    await expect(resend(ownFixture, own.invitationId, GUARDIAN_ID)).resolves.toMatchObject({
      status: "pending",
    });

    const otherFixture = defaultTables();
    const other = await issue(otherFixture, { actor: OWNER_ID });
    await expectDenial(
      () => resend(otherFixture, other.invitationId, GUARDIAN_ID),
      "invitation_manage_denied",
    );
    expect(rowById(otherFixture, other.invitationId).status).toBe("pending");
  });
});

describe("AT-ID-003 expiry reconciliation", () => {
  it("is registered as an internal bounded mutation", () => {
    expect(reconcileExpired.isInternal).toBe(true);
    expect(reconcileExpired._handler).toBeTypeOf("function");
  });

  it("does not expire live invitations, then expires due invitations exactly once", async () => {
    const fixture = defaultTables();
    const first = await issue(fixture);
    const second = await issue(fixture, { profileId: SECOND_PROFILE_ID });

    vi.mocked(Date.now).mockReturnValue(INVITATION_EXPIRES_AT - 1);
    await expect(reconcile(fixture)).resolves.toEqual({ expiredCount: 0 });
    expect(fixture.db.calls.patch).toEqual([]);

    vi.mocked(Date.now).mockReturnValue(INVITATION_EXPIRES_AT);
    for (const action of ["accept", "decline"] as const) {
      await expectResponseDenial(
        fixture,
        action,
        first.token,
        "invitation_expired",
        "invitation_expired",
      );
    }
    const payload = {
      invitationId: first.invitationId,
      expectedVersion: 1,
      requestId: publicRequestId,
    };
    await expectReadOnlyDenial(
      fixture,
      () => revoke(fixture, first.invitationId),
      "invitation_expired",
    );
    await expectReadOnlyDenial(
      fixture,
      () => resend(fixture, first.invitationId),
      "invitation_expired",
    );
    await expectPublicCommandDenial(
      fixture,
      () => runPublicCommand(fixture, revokeInvitation, "invitations:revokeInvitation", payload),
      "invitation_unavailable",
    );
    await expectPublicCommandDenial(
      fixture,
      () => runPublicCommand(fixture, resendInvitation, "invitations:resendInvitation", payload),
      "invitation_unavailable",
    );
    expect(rowById(fixture, first.invitationId)).toMatchObject({ status: "pending", version: 1 });
    expect(auditRows(fixture).map(({ action }) => action)).toEqual([
      "invitation.created",
      "invitation.created",
    ]);

    const insertCount = fixture.db.calls.insert.length;
    await expect(reconcile(fixture)).resolves.toEqual({ expiredCount: 2 });
    for (const issued of [first, second]) {
      expect(rowById(fixture, issued.invitationId)).toMatchObject({
        status: "expired",
        version: 2,
        expiredAt: INVITATION_EXPIRES_AT,
      });
    }
    expect(auditRows(fixture).map((row) => row.action)).toEqual([
      "invitation.created",
      "invitation.created",
      "invitation.expired",
      "invitation.expired",
    ]);
    expect(fixture.db.calls.insert).toHaveLength(insertCount + 2);

    const writesBefore = writeCounts(fixture);
    await expect(reconcile(fixture)).resolves.toEqual({ expiredCount: 0 });
    expectNoWrites(fixture, writesBefore);

    await expectResponseDenial(
      fixture,
      "accept",
      first.token,
      "invitation_terminal",
      "invitation_unavailable",
    );
    expect(membershipRowsFor(fixture, INVITED_ID)).toEqual([]);
  });

  it("honours the bounded batch size across runs", async () => {
    const fixture = defaultTables();
    const first = await issue(fixture);
    const second = await issue(fixture, { profileId: SECOND_PROFILE_ID });
    vi.mocked(Date.now).mockReturnValue(INVITATION_EXPIRES_AT);

    await expect(reconcile(fixture, { batchSize: 1 })).resolves.toEqual({ expiredCount: 1 });
    await expect(reconcile(fixture, { batchSize: 1 })).resolves.toEqual({ expiredCount: 1 });
    await expect(reconcile(fixture, { batchSize: 1 })).resolves.toEqual({ expiredCount: 0 });

    expect(rowById(fixture, first.invitationId).status).toBe("expired");
    expect(rowById(fixture, second.invitationId).status).toBe("expired");
  });
});

describe("AT-ID-003 pending listing and compatibility", () => {
  it("shows the owner all pending invitations and a delegated guardian only their own", async () => {
    const fixture = defaultTables();
    const secondInvitee = "user-invited-two";
    fixture.tables.users.push(user(secondInvitee));
    const ownerIssued = await issue(fixture);
    const guardianIssued = await issue(fixture, {
      actor: GUARDIAN_ID,
      invitedUserId: secondInvitee,
    });

    const ownerView = await listPending(fixture, OWNER_ID);
    expect(ownerView.map((row) => row.invitationId).sort()).toEqual(
      [ownerIssued.invitationId, guardianIssued.invitationId].sort(),
    );

    const guardianView = await listPending(fixture, GUARDIAN_ID);
    expect(guardianView.map((row) => row.invitationId)).toEqual([guardianIssued.invitationId]);
    expect(JSON.stringify(ownerView)).not.toContain(ownerIssued.token);
    expect(JSON.stringify(guardianView)).not.toContain(guardianIssued.token);
    expect(JSON.stringify(ownerView)).not.toContain(
      String(rowById(fixture, ownerIssued.invitationId).tokenHash),
    );
    expect(fixture.db.calls.insert).toHaveLength(4); // two invitations + two creation audits
  });

  it("denies pending listing when guardian delegation or assignment is stale", async () => {
    const delegationFixture = createInvitationFixture({
      familyMembers: [ownerMember, { ...guardianMember, canInviteApprovedAdults: false }],
    });
    await issue(delegationFixture);
    await expectDenial(
      () => listPending(delegationFixture, GUARDIAN_ID),
      "invite_delegation_required",
    );

    const assignmentFixture = defaultTables();
    await issue(assignmentFixture);
    await expectDenial(
      () => listPending(assignmentFixture, GUARDIAN_ID, SECOND_PROFILE_ID),
      "profile_assignment_required",
    );
  });

  it.each([
    { state: "quarantined", patch: { status: "disabled" } },
    { state: "disabled", patch: { identityStatus: "disabled" } },
    { state: "deleted", patch: { identityStatus: "deleted" } },
    { state: "missing", patch: null },
  ])("hides pending invitations when either participant is $state", async ({ patch }) => {
    for (const unavailableUserId of [GUARDIAN_ID, INVITED_ID]) {
      const fixture = defaultTables();
      const unrelated = await issue(fixture, { invitedUserId: STRANGER_ID });
      const affected = await issue(fixture, { actor: GUARDIAN_ID });
      expect((await listPending(fixture)).map((row) => row.invitationId).sort()).toEqual(
        [affected.invitationId, unrelated.invitationId].sort(),
      );

      if (patch) await fixture.db.patch(unavailableUserId, patch);
      else await fixture.db.delete(unavailableUserId);
      const before = fixture.snapshot();
      const writes = writeCounts(fixture);

      expect((await listPending(fixture)).map((row) => row.invitationId)).toEqual([
        unrelated.invitationId,
      ]);
      if (unavailableUserId === INVITED_ID) {
        await expect(listPending(fixture, GUARDIAN_ID)).resolves.toEqual([]);
      }
      expect(fixture.snapshot()).toEqual(before);
      expect(writeCounts(fixture)).toEqual(writes);
    }
  });

  it.each([
    ["membership", GUARDIAN_MEMBERSHIP_ID, { status: "revoked" }],
    ["delegation", GUARDIAN_MEMBERSHIP_ID, { canInviteApprovedAdults: false }],
    ["profile assignment", guardianAssignment._id, { status: "revoked" }],
  ] as const)("hides the issuer's pending invitation after loss of %s", async (_, id, patch) => {
    const fixture = defaultTables();
    const issued = await issue(fixture, { actor: GUARDIAN_ID });
    expect((await listPending(fixture)).map((row) => row.invitationId)).toEqual([
      issued.invitationId,
    ]);
    await fixture.db.patch(id, patch);
    const writes = writeCounts(fixture);

    await expect(listPending(fixture)).resolves.toEqual([]);
    expect(rowById(fixture, issued.invitationId).status).toBe("pending");
    expect(writeCounts(fixture)).toEqual(writes);
  });

  it("bounds invitation and issuer authority reads using scoped indexes", async () => {
    const fixture = defaultTables();
    await issue(fixture, { actor: GUARDIAN_ID });
    const readsBefore = fixture.db.calls.take.length;

    await expect(listPending(fixture)).resolves.toHaveLength(1);
    const reads = fixture.db.calls.take.slice(readsBefore);
    expect(reads.filter((read) => read.table === "invitations")).toEqual([
      {
        table: "invitations",
        index: "by_profile_status",
        filters: [
          { field: "profileId", op: "eq", value: PROFILE_ID },
          { field: "status", op: "eq", value: "pending" },
        ],
        limit: 200,
      },
    ]);
    expect(
      reads.filter((read) => read.filters.some((filter) => filter.value === GUARDIAN_ID)),
    ).toEqual([
      {
        table: "familyMembers",
        index: "by_family_adult",
        filters: [
          { field: "familyId", op: "eq", value: FAMILY_ID },
          { field: "adultUserId", op: "eq", value: GUARDIAN_ID },
        ],
        limit: 2,
      },
    ]);
    expect(
      reads.filter((read) =>
        read.filters.some((filter) => filter.value === GUARDIAN_MEMBERSHIP_ID),
      ),
    ).toEqual([
      {
        table: "familyProfileAssignments",
        index: "by_profile_member",
        filters: [
          { field: "profileId", op: "eq", value: PROFILE_ID },
          { field: "memberId", op: "eq", value: GUARDIAN_MEMBERSHIP_ID },
        ],
        limit: 2,
      },
    ]);
  });

  it("hides expired pending invitations from the listing without reconciling them", async () => {
    const fixture = defaultTables();
    const issued = await issue(fixture);
    vi.mocked(Date.now).mockReturnValue(INVITATION_EXPIRES_AT);

    await expect(listPending(fixture)).resolves.toEqual([]);
    expect(rowById(fixture, issued.invitationId).status).toBe("pending");
    expect(fixture.db.calls.patch).toEqual([]);
  });

  it.each([
    {
      name: "an approved adult",
      actor: OTHER_ID,
      overrides: {
        familyMembers: [ownerMember, guardianMember, approvedMember],
        familyProfileAssignments: [guardianAssignment, approvedAssignment],
      } satisfies Partial<Tables>,
      code: "capability_denied",
    },
    {
      name: "an adult without membership",
      actor: STRANGER_ID,
      overrides: {} satisfies Partial<Tables>,
      code: "membership_missing",
    },
    {
      name: "an unauthenticated caller",
      actor: null,
      overrides: {} satisfies Partial<Tables>,
      code: "authentication_required",
    },
  ])("denies pending listing to $name", async ({ actor, overrides, code }) => {
    const fixture = createInvitationFixture(overrides);
    await issue(fixture);

    await expectDenial(() => listPending(fixture, actor), code);
  });

  it("keeps the legacy invited-grant listing untouched across the canonical lifecycle", async () => {
    const legacyInvited = {
      ...legacyGrant(),
      _id: "grant-invited",
      adultUserId: "user-legacy-invited",
      status: "invited",
    };
    const fixture = createInvitationFixture({
      accessGrants: [legacyGrant(), legacyInvited],
    });
    const grantedBefore = await profileInvites.listInvites._handler(fixture.asAdult(OWNER_ID), {
      profileId: PROFILE_ID,
    });
    expect(grantedBefore).toEqual([legacyInvited]);

    const issued = await issue(fixture);
    const replacement = await resend(fixture, issued.invitationId);
    await accept(fixture, replacement.token);
    // Lifecycle writes must not touch legacy grants.
    const grantedAfter = await profileInvites.listInvites._handler(fixture.asAdult(OWNER_ID), {
      profileId: PROFILE_ID,
    });
    expect(grantedAfter).toEqual(grantedBefore);
    expect(fixture.tables.accessGrants).toEqual([legacyGrant(), legacyInvited]);
  });

  it("keeps short aliases and legacy wrappers on the same canonical lifecycle", async () => {
    expect(createInvite).toBe(createInvitation);
    expect(acceptInvite).toBe(acceptInvitation);
    expect(declineInvite).toBe(declineInvitation);
    expect(revokeInvite).toBe(revokeInvitation);
    expect(resendInvite).toBe(resendInvitation);
    expect(listPendingInvites).toBe(listPendingInvitations);
    expect(profileInvites.createInvite).toBe(createInvitation);
    expect(profileInvites.acceptInvite).toBe(acceptInvitation);

    const fixture = defaultTables();
    const issued = await runPublicCommand(
      fixture,
      profileInvites.createInvite,
      "invitations:createInvitation",
      {
        profileId: PROFILE_ID,
        invitedUserId: INVITED_ID,
        requestId: publicRequestId,
      },
    );
    const replacement = await runPublicCommand(
      fixture,
      resendInvite,
      "invitations:resendInvitation",
      {
        invitationId: issued.invitationId,
        expectedVersion: 1,
        requestId: "ac904cbb-6fba-490f-8a55-a63f2e5ec25d",
      },
    );
    await expectPublicDenial(
      () =>
        fixture.runMutation(() =>
          profileInvites.acceptInvite._handler(fixture.asAdult(INVITED_ID), {
            token: issued.token,
          }),
        ),
      "invitation_unavailable",
    );
    await expect(
      fixture.runMutation(() =>
        profileInvites.acceptInvite._handler(fixture.asAdult(INVITED_ID), {
          token: replacement.token,
        }),
      ),
    ).resolves.toMatchObject({ status: "accepted" });
    const pending = await runPublicCommand(fixture, createInvite, "invitations:createInvitation", {
      profileId: SECOND_PROFILE_ID,
      invitedUserId: STRANGER_ID,
      requestId: "f7717619-f0bf-4218-910a-411a8f1d67d8",
    });
    await expect(
      runPublicCommand(fixture, revokeInvite, "invitations:revokeInvitation", {
        invitationId: pending.invitationId,
        expectedVersion: 1,
        requestId: "659364b5-5ece-44e6-9b93-9c1b6e0c0597",
      }),
    ).resolves.toMatchObject({ status: "revoked" });
    expect(membershipRowsFor(fixture, INVITED_ID)).toHaveLength(1);
    expect(
      assignmentRowsFor(
        fixture,
        String(rowById(fixture, replacement.invitationId).acceptedMembershipId),
      ),
    ).toHaveLength(1);
    expect(auditRows(fixture).map(({ action }) => action)).toEqual([
      "invitation.created",
      "invitation.superseded",
      "invitation.resent",
      "invitation.accepted",
      "invitation.created",
      "invitation.revoked",
    ]);
  });
});

describe("AT-ID-003 token and record privacy", () => {
  it("never stores, audits, projects, or logs a raw token across issuance, rotation, and acceptance", async () => {
    const spies = [
      vi.spyOn(console, "log").mockImplementation(() => undefined),
      vi.spyOn(console, "info").mockImplementation(() => undefined),
      vi.spyOn(console, "warn").mockImplementation(() => undefined),
      vi.spyOn(console, "error").mockImplementation(() => undefined),
      vi.spyOn(console, "debug").mockImplementation(() => undefined),
    ];
    const fixture = defaultTables();
    const issued = await issue(fixture);
    const rotated = await resend(fixture, issued.invitationId);
    await accept(fixture, rotated.token);

    for (const token of [issued.token, rotated.token]) {
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      expect(rowsWithTokenMaterial(fixture, token)).toEqual([]);
      expect(JSON.stringify(auditRows(fixture))).not.toContain(token);
      expect(JSON.stringify(fixture.tables)).not.toContain(token);
    }

    const logged = spies.flatMap((spy) => spy.mock.calls).flat();
    expect(JSON.stringify(logged)).not.toContain(issued.token);
    expect(JSON.stringify(logged)).not.toContain(rotated.token);
    spies.forEach((spy) => spy.mockRestore());
  });

  it("stamps versions, tenancy, and role only from server-derived values", async () => {
    const fixture = defaultTables();
    const issued = await issue(fixture);
    const stored = rowById(fixture, issued.invitationId);

    expect(stored).toMatchObject({
      familyId: FAMILY_ID,
      profileId: PROFILE_ID,
      invitedUserId: INVITED_ID,
      invitedByUserId: OWNER_ID,
      role: "approved_adult",
      schemaVersion: 1,
      policyVersion: 1,
      version: 1,
    });
    expect(String(stored.tokenHash)).toMatch(/^[0-9a-f]{64}$/);
    expect(stored).not.toHaveProperty("token");
    expect(stored).not.toHaveProperty("rawToken");
    expect(stored).not.toHaveProperty("email");
    expect(stored).not.toHaveProperty("displayName");
  });
});
