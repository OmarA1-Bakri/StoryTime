import { issueRecentAuthProof } from "@storytime/validators";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CALLER_SESSION } from "./fixtures/callDb";
import {
  DISABLED_ID,
  FAMILY_ID,
  GUARDIAN_ASSIGNMENT_ID,
  GUARDIAN_ID,
  GUARDIAN_MEMBERSHIP_ID,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  OWNER_MEMBERSHIP_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  family,
  legacyGrant,
  membership,
  type TestContext,
} from "./fixtures/invitationDb";
import { setupRecordingTest } from "./fixtures/recordingDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalAction: convex.internalActionGeneric,
    internalMutation: convex.internalMutationGeneric,
    internalQuery: convex.internalQueryGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

type Command = {
  profileId: string;
  memberUserId: string;
  assignmentId: string;
  expectedUpdatedAt: number;
  requestId: string;
};
type Receipt = Command & { status: "revoked"; revokedAt: number };
type Handler<Args, Result> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Result>;
};

const { removeMember, removalStatus } = await vi.importActual<{
  removeMember: Handler<Command & { recentAuthProof: string }, Receipt>;
  removalStatus: Handler<{ familyId: string; requestId: string }, Receipt | null>;
}>("../../../convex/profileMembers");
const { requireProfileCapability } = await vi.importActual<{
  requireProfileCapability: (
    ctx: TestContext,
    profileId: string,
    capability: "profiles:view",
  ) => Promise<unknown>;
}>("../../../convex/guards");
const { acceptInvitation } = await vi.importActual<{
  acceptInvitation: Handler<{ token: string }, unknown>;
}>("../../../convex/invitations");
const { hashInvitationToken } = await vi.importActual<{
  hashInvitationToken: (token: string) => Promise<string>;
}>("../../../convex/lib/invitations");

const secret = "synthetic-member-removal-command-test-key";
const issuer = "https://synthetic.example";
const command: Command = {
  profileId: PROFILE_ID,
  memberUserId: GUARDIAN_ID,
  assignmentId: GUARDIAN_ASSIGNMENT_ID,
  expectedUpdatedAt: ISSUED_AT - 10_000,
  requestId: "25bf9204-d48b-4baa-8b0f-3f5184906a71",
};
const secondCommand: Command = {
  ...command,
  profileId: SECOND_PROFILE_ID,
  assignmentId: "second-assignment",
  requestId: "d2a74547-ffd5-4fe2-9b24-5c25520e7679",
};
const otherFamilyId = "different-family";
const grantId = "target-legacy-grant";
const siblingGrantId = "sibling-legacy-grant";
let fixture: Awaited<ReturnType<typeof setupRecordingTest>>;

function publicError(code: string) {
  return { data: { code } };
}

async function proof(payload: Command = command) {
  const signed = await issueRecentAuthProof({
    key: secret,
    identity: { issuer, subject: `${OWNER_ID}-subject`, sid: CALLER_SESSION },
    environment: "test",
    action: "profileMembers:removeMember",
    payload,
    nowMs: Date.now(),
    claims: { iat: ISSUED_AT / 1000, exp: ISSUED_AT / 1000 + 120, fva: [0, -1] },
  });
  if (!signed) throw new Error("Missing synthetic proof");
  return signed;
}

function remove(recentAuthProof: string, payload = command, ctx = fixture.db.caller) {
  return fixture.invoke(removeMember, ctx, { ...payload, recentAuthProof });
}

function status(ctx = fixture.db.caller, familyId = FAMILY_ID) {
  return removalStatus._handler(ctx, { familyId, requestId: command.requestId });
}

function acceptedInvitation(payload: Command, id: string) {
  return {
    _id: id,
    familyId: FAMILY_ID,
    profileId: payload.profileId,
    invitedUserId: GUARDIAN_ID,
    invitedByUserId: OWNER_ID,
    role: "approved_adult",
    status: "accepted",
    tokenHash: "synthetic-token-digest",
    expiresAt: ISSUED_AT + 120_000,
    schemaVersion: 1,
    policyVersion: 1,
    version: 2,
    createdAt: command.expectedUpdatedAt,
    updatedAt: command.expectedUpdatedAt,
    acceptedAt: command.expectedUpdatedAt,
    acceptedMembershipId: GUARDIAN_MEMBERSHIP_ID,
    acceptedAssignmentId: payload.assignmentId,
  };
}

beforeEach(async () => {
  fixture = await setupRecordingTest();
  vi.stubEnv("STORYTIME_REAUTH_SECRET", secret);
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected network request")));
  const { db, tables } = fixture.db;
  await db.patch(GUARDIAN_MEMBERSHIP_ID, {
    role: "approved_adult",
    canInviteApprovedAdults: false,
  });
  tables.accessGrants.push(
    { ...legacyGrant(), _id: grantId, adultUserId: GUARDIAN_ID },
    {
      ...legacyGrant(),
      _id: siblingGrantId,
      adultUserId: GUARDIAN_ID,
      profileId: SECOND_PROFILE_ID,
    },
  );
  tables.invitations = [
    acceptedInvitation(command, "accepted-target"),
    acceptedInvitation(secondCommand, "accepted-sibling"),
    {
      ...acceptedInvitation(command, "unrelated-accepted"),
      familyId: otherFamilyId,
      acceptedMembershipId: "unrelated-member",
    },
  ];
  tables.families.push({ ...family(), _id: otherFamilyId, ownerUserId: OTHER_ID });
  tables.familyMembers.push({
    ...membership({ id: "unrelated-member", adultUserId: GUARDIAN_ID, role: "approved_adult" }),
    familyId: otherFamilyId,
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("registered owner membership removal", () => {
  it("revokes the exact assignment and legacy grant, closes the affected call, and preserves sibling authority", async () => {
    const { db, tables } = fixture.db;
    await requireProfileCapability(fixture.db.recipient, PROFILE_ID, "profiles:view");
    const connected = await fixture.join(await fixture.claim());
    const before = fixture.db.snapshot();
    vi.setSystemTime(ISSUED_AT + 5);
    const signed = await proof();
    const result = { ...command, status: "revoked", revokedAt: Date.now() };
    await expect(remove(signed)).resolves.toEqual(result);
    await expect(status()).resolves.toEqual(result);
    expect(tables.callSessions[0]).toMatchObject({
      status: "CANCELLED",
      open: false,
      authorityRevision: connected.authorityRevision + 1,
    });
    expect(tables.callShutdownIntents).toHaveLength(1);
    expect(tables.callShutdownIntents[0]).toMatchObject({
      status: "PENDING",
      memberLoss: {
        assignmentId: command.assignmentId,
        actorUserId: OWNER_ID,
        revokedAt: Date.now(),
      },
    });
    expect(await db.get(command.assignmentId)).toMatchObject({
      status: "revoked",
      revokedAt: Date.now(),
      revokedByUserId: OWNER_ID,
      updatedAt: Date.now(),
    });
    expect(await db.get(grantId)).toMatchObject({ status: "revoked" });
    expect(await db.get(siblingGrantId)).toEqual(
      before.accessGrants.find((row) => row._id === siblingGrantId),
    );
    expect(tables.familyMembers).toEqual(before.familyMembers);
    expect(tables.invitations).toEqual(before.invitations);
    await expect(
      requireProfileCapability(fixture.db.recipient, PROFILE_ID, "profiles:view"),
    ).rejects.toMatchObject({
      code: "profile_assignment_required",
    });
    await expect(
      requireProfileCapability(fixture.db.recipient, SECOND_PROFILE_ID, "profiles:view"),
    ).resolves.toBeDefined();
    expect(tables.auditLogs.at(-1)).toMatchObject({
      action: "member.profile_assignment_revoked",
      targetId: command.assignmentId,
      metadata: { membershipRevoked: false },
    });
    expect(fixture.db.storedJson()).not.toContain(signed);
  });

  it("revokes the membership and both linked accepted invitations on the last assignment", async () => {
    const { db, tables } = fixture.db;
    const unrelated = await db.get("unrelated-member");
    await remove(await proof());
    vi.setSystemTime(ISSUED_AT + 8);
    await remove(await proof(secondCommand), secondCommand);
    expect(await db.get(GUARDIAN_MEMBERSHIP_ID)).toMatchObject({
      status: "revoked",
      revokedByUserId: OWNER_ID,
      revokedAt: Date.now(),
      updatedAt: Date.now(),
    });
    expect(await db.get("unrelated-member")).toEqual(unrelated);
    expect(tables.invitations.slice(0, 2)).toEqual(
      ["accepted-target", "accepted-sibling"].map((_id) =>
        expect.objectContaining({
          _id,
          status: "revoked",
          version: 3,
          revokedByUserId: OWNER_ID,
          acceptedAt: command.expectedUpdatedAt,
          revokedAt: Date.now(),
        }),
      ),
    );
    expect(tables.invitations[2]).toMatchObject({ status: "accepted", version: 2 });
    expect(tables.auditLogs.filter((row) => row.action === "invitation.revoked")).toHaveLength(2);
    expect(tables.auditLogs.at(-1)).toMatchObject({ metadata: { membershipRevoked: true } });
    await expect(
      requireProfileCapability(fixture.db.recipient, SECOND_PROFILE_ID, "profiles:view"),
    ).rejects.toBeDefined();
  });

  it("blocks redemption of a pending invitation for a partially removed adult", async () => {
    const { db, tables, recipient } = fixture.db;
    const token = "7".repeat(64);
    const pendingId = "pending-target";
    const pending = {
      _id: pendingId,
      familyId: FAMILY_ID,
      profileId: PROFILE_ID,
      invitedUserId: GUARDIAN_ID,
      invitedByUserId: OWNER_ID,
      role: "approved_adult",
      status: "pending",
      tokenHash: await hashInvitationToken(token),
      expiresAt: ISSUED_AT + 120_000,
      schemaVersion: 1,
      policyVersion: 1,
      version: 1,
      createdAt: command.expectedUpdatedAt,
      updatedAt: command.expectedUpdatedAt,
    };
    tables.invitations.push(pending);
    await remove(await proof());
    await expect(fixture.invoke(acceptInvitation, recipient, { token })).rejects.toMatchObject(
      publicError("invitation_unavailable"),
    );
    await db.delete(grantId);
    await expect(fixture.invoke(acceptInvitation, recipient, { token })).rejects.toMatchObject({
      code: "invitation_assignment_conflict",
    });
    expect(await db.get(pendingId)).toEqual(pending);
    expect(await db.get(command.assignmentId)).toMatchObject({ status: "revoked" });
    expect(await db.get(GUARDIAN_MEMBERSHIP_ID)).toMatchObject({ status: "active" });
  });

  it("recovers a lost response and collapses concurrent retries with fresh proofs", async () => {
    const firstProof = await proof();
    const retryProof = await proof();
    const [first, retry] = await Promise.all([remove(firstProof), remove(retryProof)]);
    expect(retry).toEqual(first);
    expect(await status()).toEqual(first);
    await expect(remove(firstProof)).rejects.toMatchObject(
      publicError("recent_authentication_required"),
    );
    expect(fixture.db.tables.memberRemovalReceipts).toHaveLength(1);
    expect(
      fixture.db.tables.auditLogs.filter(
        (row) => row.action === "member.profile_assignment_revoked",
      ),
    ).toHaveLength(1);
    const changed = { ...secondCommand, requestId: command.requestId };
    await expect(remove(await proof(changed), changed)).rejects.toMatchObject(
      publicError("member_removal_request_conflict"),
    );
    expect(await status()).toEqual(first);
    await fixture.db.db.patch(OWNER_MEMBERSHIP_ID, { status: "revoked" });
    await expect(status()).rejects.toMatchObject(publicError("member_removal_denied"));
    await expect(remove(await proof())).rejects.toMatchObject(publicError("member_removal_denied"));
  });

  it.each([null, GUARDIAN_ID, OTHER_ID, DISABLED_ID])(
    "denies the actor %s for mutation and receipt recovery",
    async (actor) => {
      const ctx = fixture.db.asAdult(actor);
      const before = fixture.db.snapshot();
      await expect(remove(await proof(), command, ctx)).rejects.toMatchObject(
        publicError("member_removal_denied"),
      );
      await expect(status(ctx)).rejects.toMatchObject(publicError("member_removal_denied"));
      expect(fixture.db.snapshot()).toEqual(before);
    },
  );

  it("denies an adult session locked in child mode", async () => {
    const { db, caller } = fixture.db;
    const device = await db.get(fixture.callerDeviceId);
    if (!device?.sessionBindingHash) throw new Error("Missing fixture session binding");
    await db.insert("childModeLocks", { userId: OWNER_ID, sessionHash: device.sessionBindingHash });
    const ctx = caller;
    await expect(remove(await proof(), command, ctx)).rejects.toMatchObject(
      publicError("member_removal_denied"),
    );
    await expect(status(ctx)).rejects.toMatchObject(publicError("member_removal_denied"));
  });

  it("denies cross-tenant status, self-removal, guardians and ambiguous target rows", async () => {
    await expect(status()).resolves.toBeNull();
    await expect(status(fixture.db.caller, otherFamilyId)).rejects.toMatchObject(
      publicError("member_removal_denied"),
    );
    const self = { ...command, memberUserId: OWNER_ID };
    await expect(remove(await proof(self), self)).rejects.toMatchObject(
      publicError("member_removal_denied"),
    );
    const signed = await proof();
    const { db, tables } = fixture.db;
    await db.patch(GUARDIAN_MEMBERSHIP_ID, { role: "guardian" });
    await expect(remove(signed)).rejects.toMatchObject(publicError("member_removal_denied"));
    await db.patch(GUARDIAN_MEMBERSHIP_ID, { role: "approved_adult" });
    const target = await db.get(command.assignmentId);
    if (!target) throw new Error("Missing fixture assignment");
    tables.familyProfileAssignments.push({ ...target, _id: "duplicate-assignment" });
    await expect(remove(signed)).rejects.toMatchObject(publicError("member_removal_denied"));
    expect(tables.memberRemovalReceipts ?? []).toEqual([]);
    expect(tables.recentAuthReceipts ?? []).toEqual([]);
  });

  it("rejects changed commands, stale revisions, expired proofs and malformed input without writes", async () => {
    const before = fixture.db.snapshot();
    const signed = await proof();
    await expect(remove(signed, secondCommand)).rejects.toMatchObject(
      publicError("recent_authentication_required"),
    );
    const stale = { ...command, expectedUpdatedAt: command.expectedUpdatedAt - 1 };
    await expect(remove(await proof(stale), stale)).rejects.toMatchObject(
      publicError("member_removal_stale"),
    );
    await expect(
      remove(signed, { ...command, requestId: command.requestId.toUpperCase() }),
    ).rejects.toMatchObject(publicError("member_removal_invalid"));
    vi.setSystemTime(ISSUED_AT + 60_000);
    await expect(remove(signed)).rejects.toMatchObject(
      publicError("recent_authentication_required"),
    );
    expect(fixture.db.snapshot()).toEqual(before);
  });

  it("rolls back removal, proof consumption, scheduling and audit if shutdown or audit fails", async () => {
    const { db, tables } = fixture.db;
    await fixture.join(await fixture.claim());
    const before = fixture.db.snapshot();
    const signed = await proof();
    const caller = fixture.db.caller;
    const brokenScheduler = {
      ...caller,
      scheduler: {
        ...caller.scheduler,
        runAt: async () => {
          throw new Error("Synthetic scheduler failure");
        },
      },
    };
    await expect(remove(signed, command, brokenScheduler)).rejects.toMatchObject(
      publicError("member_removal_unavailable"),
    );
    expect(fixture.db.snapshot()).toEqual(before);
    const insert = db.insert;
    const auditFailure = {
      ...caller,
      db: {
        ...db,
        insert: async (table: string, value: Record<string, unknown>) => {
          if (table === "auditLogs" && value.action === "member.profile_assignment_revoked") {
            throw new Error("Synthetic audit failure");
          }
          return insert(table, value);
        },
      },
    };
    await expect(remove(signed, command, auditFailure)).rejects.toMatchObject(
      publicError("member_removal_unavailable"),
    );
    expect(fixture.db.snapshot()).toEqual(before);
    await expect(status()).resolves.toBeNull();
    await expect(remove(signed)).resolves.toMatchObject({ status: "revoked" });
    expect(tables.callShutdownIntents).toHaveLength(1);
  });
});
