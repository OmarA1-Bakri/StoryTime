import { INVITATION_POLICY_VERSION, INVITATION_SCHEMA_VERSION } from "@storytime/validators";
import { describe, expect, it, vi } from "vitest";
import {
  assignment,
  createInvitationFixture,
  DISABLED_ID,
  FAMILY_ID,
  GUARDIAN_ASSIGNMENT_ID,
  GUARDIAN_ID,
  GUARDIAN_MEMBERSHIP_ID,
  INVITED_ID,
  ISSUED_AT,
  membership,
  OTHER_ID,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  STRANGER_ID,
  user,
  type Fixture,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const { queryGeneric } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { query: queryGeneric };
});

type QueryHandler<Args extends unknown[], Result> = {
  _handler: (ctx: TestContext, ...args: Args) => Promise<Result>;
  exportReturns: () => string;
};
type ProfileView = {
  role: "owner" | "guardian";
  history: Array<{
    invitationId: string;
    invitedUserId: string;
    status: "accepted" | "declined" | "expired" | "revoked" | "superseded";
    updatedAt: number;
  }>;
  adults: Array<{ userId: string; assignmentId: string; updatedAt: number }>;
  truncated: boolean;
};

const { self: selfHandler, forProfile: profileHandler } = await vi.importActual<{
  self: QueryHandler<[], { userId: string }>;
  forProfile: QueryHandler<[{ profileId: string }], ProfileView>;
}>("../../../convex/invitationViews");
const { createInvitationForProfile, acceptInvitationByToken } = await vi.importActual<{
  createInvitationForProfile: (
    ctx: TestContext,
    args: { profileId: string; invitedUserId: string },
    options: { nowMs: number; recentAuthenticationVerified: boolean },
  ) => Promise<{ invitationId: string; token: string }>;
  acceptInvitationByToken: (
    ctx: TestContext,
    args: { token: string },
    options: { nowMs: number },
  ) => Promise<{ assignmentId: string }>;
}>("../../../convex/lib/invitations");

function actor(fixture: Fixture, id: string | null) {
  return fixture.asAdult(id);
}

function view(fixture: Fixture, id: string, profileId = PROFILE_ID) {
  return profileHandler._handler(actor(fixture, id), { profileId });
}

function outcome(id: string, status: string, updatedAt: number, invitedByUserId = OWNER_ID) {
  return {
    _id: id,
    status,
    updatedAt,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    invitedUserId: INVITED_ID,
    invitedByUserId,
    role: "approved_adult",
    tokenHash: "a".repeat(64),
    policyVersion: INVITATION_POLICY_VERSION,
    schemaVersion: INVITATION_SCHEMA_VERSION,
    version: 2,
    createdAt: ISSUED_AT,
    expiresAt: ISSUED_AT + 100_000,
  };
}

describe("invitationViews:self", () => {
  it("returns only the internal ID to an active adult without a family or profiles", async () => {
    const f = createInvitationFixture({ families: [], profiles: [], familyMembers: [] });
    await expect(selfHandler._handler(actor(f, INVITED_ID))).resolves.toStrictEqual({
      userId: INVITED_ID,
    });
    expect(f.db.calls.get).toEqual([]);
    expect(JSON.parse(selfHandler.exportReturns())).toMatchObject({
      type: "object",
      value: { userId: { fieldType: { type: "id", tableName: "users" }, optional: false } },
    });
  });

  it.each([
    [null, "authentication_required"],
    ["missing", "adult_not_registered"],
    [DISABLED_ID, "adult_not_registered"],
  ])("denies actor %s with %s", async (id, code) => {
    await expect(selfHandler._handler(actor(createInvitationFixture(), id))).rejects.toMatchObject({
      code,
    });
  });

  it("blocks both projections for a handed-off adult session", async () => {
    const f = createInvitationFixture({
      childModeLocks: [{ _id: "lock", userId: OWNER_ID }],
    });
    await expect(selfHandler._handler(actor(f, OWNER_ID))).rejects.toMatchObject({
      code: "child_mode_session_unavailable",
    });
    await expect(view(f, OWNER_ID)).rejects.toMatchObject({
      code: "child_mode_session_unavailable",
    });
    expect(f.db.calls.get).toEqual([]);
  });
});

describe("invitationViews:forProfile", () => {
  it("projects only terminal outcomes in updated time order and uses the current tenant", async () => {
    const f = createInvitationFixture({
      invitations: [
        outcome("revoked", "revoked", ISSUED_AT + 4),
        outcome("expired", "expired", ISSUED_AT + 5),
        outcome("accepted", "accepted", ISSUED_AT + 2),
        outcome("superseded", "superseded", ISSUED_AT + 3),
        outcome("declined", "declined", ISSUED_AT + 1, GUARDIAN_ID),
        outcome("pending", "pending", ISSUED_AT + 9),
        { ...outcome("bad-family", "revoked", ISSUED_AT + 10), familyId: "different-family" },
        { ...outcome("bad-profile", "revoked", ISSUED_AT + 11), profileId: SECOND_PROFILE_ID },
        { ...outcome("unsupported", "accepted", ISSUED_AT + 12), policyVersion: 2 },
      ],
    });
    await expect(view(f, OWNER_ID)).resolves.toStrictEqual({
      role: "owner",
      history: ["expired", "revoked", "superseded", "accepted", "declined"].map((status, i) => ({
        invitationId: status,
        invitedUserId: INVITED_ID,
        status,
        updatedAt: ISSUED_AT + 5 - i,
      })),
      adults: [],
      truncated: false,
    });
    const returns = JSON.parse(profileHandler.exportReturns());
    expect(Object.keys(returns.value).sort()).toEqual(["adults", "history", "role", "truncated"]);
    expect(Object.keys(returns.value.history.fieldType.value.value).sort()).toEqual([
      "invitationId",
      "invitedUserId",
      "status",
      "updatedAt",
    ]);
    expect(Object.keys(returns.value.adults.fieldType.value.value).sort()).toEqual([
      "assignmentId",
      "updatedAt",
      "userId",
    ]);
    expect(f.db.calls.insert).toEqual([]);
    expect(f.db.calls.patch).toEqual([]);
  });

  it("limits a delegated guardian to their own outcomes without scanning other issuers", async () => {
    const own = outcome("mine", "declined", ISSUED_AT + 1, GUARDIAN_ID);
    const f = createInvitationFixture({
      invitations: [
        ...Array.from({ length: 120 }, (_, i) =>
          outcome(`other-${i}`, "declined", ISSUED_AT + i + 2),
        ),
        own,
      ],
    });
    await expect(view(f, GUARDIAN_ID)).resolves.toStrictEqual({
      role: "guardian",
      history: [
        {
          invitationId: own._id,
          invitedUserId: own.invitedUserId,
          status: own.status,
          updatedAt: own.updatedAt,
        },
      ],
      adults: [],
      truncated: false,
    });
    const reads = f.db.calls.take.filter((read) => read.table === "invitations");
    expect(reads).toHaveLength(5);
    for (const read of reads) {
      expect(read.index).toBe("by_family_profile_issuer_status_updated");
      expect(read.filters).toContainEqual({
        field: "invitedByUserId",
        op: "eq",
        value: GUARDIAN_ID,
      });
    }
    expect(f.db.calls.take.some((read) => read.index === "by_family_profile")).toBe(false);
  });

  it("rechecks delegation and assignment, denies disabled and unrelated adults, and rejects a mismatched tenant", async () => {
    const f = createInvitationFixture();
    await expect(view(f, STRANGER_ID)).rejects.toMatchObject({ code: "membership_missing" });
    await expect(view(f, DISABLED_ID)).rejects.toMatchObject({ code: "adult_not_registered" });
    await expect(view(f, GUARDIAN_ID, SECOND_PROFILE_ID)).rejects.toMatchObject({
      code: "profile_assignment_required",
    });
    await f.db.patch(GUARDIAN_MEMBERSHIP_ID, { canInviteApprovedAdults: false });
    await expect(view(f, GUARDIAN_ID)).rejects.toMatchObject({
      code: "invite_delegation_required",
    });
    await f.db.patch(GUARDIAN_MEMBERSHIP_ID, { canInviteApprovedAdults: true });
    await f.db.patch(GUARDIAN_ASSIGNMENT_ID, { status: "revoked" });
    await expect(view(f, GUARDIAN_ID)).rejects.toMatchObject({
      code: "profile_assignment_required",
    });
    await f.db.patch(PROFILE_ID, { ownerUserId: STRANGER_ID });
    await expect(view(f, OWNER_ID)).rejects.toMatchObject({ code: "profile_tenant_mismatch" });
    expect(f.db.calls.take.some((read) => read.table === "invitations")).toBe(false);
  });

  it("shows canonical accepted access and retains its history after assignment revocation", async () => {
    const f = createInvitationFixture();
    const created = await createInvitationForProfile(
      f.asAdult(OWNER_ID),
      { profileId: PROFILE_ID, invitedUserId: INVITED_ID },
      { nowMs: ISSUED_AT, recentAuthenticationVerified: true },
    );
    const accepted = await acceptInvitationByToken(
      f.asAdult(INVITED_ID),
      { token: created.token },
      { nowMs: ISSUED_AT + 1 },
    );
    const projected = await view(f, OWNER_ID);
    expect(projected).toStrictEqual({
      role: "owner",
      adults: [
        { userId: INVITED_ID, assignmentId: accepted.assignmentId, updatedAt: ISSUED_AT + 1 },
      ],
      history: [
        {
          invitationId: created.invitationId,
          invitedUserId: INVITED_ID,
          status: "accepted",
          updatedAt: ISSUED_AT + 1,
        },
      ],
      truncated: false,
    });
    await expect(view(f, INVITED_ID)).rejects.toMatchObject({ code: "capability_denied" });
    await f.db.patch(accepted.assignmentId, { status: "revoked" });
    await expect(view(f, OWNER_ID)).resolves.toStrictEqual({ ...projected, adults: [] });
  });

  it.each([
    "revoked membership",
    "unsupported membership",
    "wrong family membership",
    "disabled identity",
    "missing identity",
    "duplicate membership",
    "duplicate assignment",
    "cross-tenant assignment",
  ])("excludes an approved adult with %s", async (condition) => {
    const f = createInvitationFixture();
    const member = membership({
      id: "approved-member",
      adultUserId: OTHER_ID,
      role: "approved_adult",
    });
    const candidate = assignment({
      id: "approved-assignment",
      memberId: member._id,
    });
    f.tables.familyMembers.push(member);
    f.tables.familyProfileAssignments.push(candidate);
    switch (condition) {
      case "revoked membership":
        await f.db.patch(member._id, { status: "revoked" });
        break;
      case "unsupported membership":
        await f.db.patch(member._id, { policyVersion: 2 });
        break;
      case "wrong family membership":
        await f.db.patch(member._id, { familyId: "different-family" });
        break;
      case "disabled identity":
        await f.db.patch(OTHER_ID, { identityStatus: "disabled" });
        break;
      case "missing identity":
        await f.db.delete(OTHER_ID);
        break;
      case "duplicate membership":
        f.tables.familyMembers.push({ ...member, _id: "duplicate-member", status: "revoked" });
        break;
      case "duplicate assignment":
        f.tables.familyProfileAssignments.push({
          ...candidate,
          _id: "duplicate-assignment",
          status: "revoked",
        });
        break;
      case "cross-tenant assignment":
        await f.db.patch(candidate._id, { familyId: "different-family" });
        break;
    }
    await expect(view(f, OWNER_ID)).resolves.toMatchObject({ adults: [] });
  });

  it("bounds history and active-adult results and signals an incomplete view", async () => {
    const f = createInvitationFixture({
      invitations: Array.from({ length: 50 }, (_, i) =>
        outcome(`invite-${i}`, i % 2 ? "declined" : "accepted", ISSUED_AT + i),
      ),
    });
    for (let i = 0; i < 30; i += 1) {
      const adult = user(`adult-${i}`);
      const member = membership({
        id: `membership-${i}`,
        adultUserId: adult._id,
        role: "approved_adult",
      });
      f.tables.users.push(adult);
      f.tables.familyMembers.push(member);
      f.tables.familyProfileAssignments.push(
        assignment({ id: `assignment-${i}`, memberId: member._id }),
      );
    }
    const result = await view(f, OWNER_ID);
    expect(result.history.map((entry) => entry.updatedAt)).toEqual(
      Array.from({ length: 25 }, (_, i) => ISSUED_AT + 49 - i),
    );
    expect(result.adults).toHaveLength(25);
    expect(result.truncated).toBe(true);
    const reads = f.db.calls.take;
    expect(reads.filter((read) => read.table === "invitations").map((read) => read.limit)).toEqual([
      26, 26, 26, 26, 26,
    ]);
    expect(reads.find((read) => read.index === "by_family_profile")?.limit).toBe(101);
  });
});
