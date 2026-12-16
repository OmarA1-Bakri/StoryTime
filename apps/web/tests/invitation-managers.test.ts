import { describe, expect, it, vi } from "vitest";
import {
  assignment,
  createInvitationFixture,
  DISABLED_ID,
  family,
  FAMILY_ID,
  GUARDIAN_ASSIGNMENT_ID,
  GUARDIAN_ID,
  GUARDIAN_MEMBERSHIP_ID,
  INVITED_ID,
  membership,
  OTHER_ID,
  OWNER_ID,
  OWNER_MEMBERSHIP_ID,
  profile,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  type Fixture,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const { queryGeneric } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { query: queryGeneric };
});

const { delegatedProfiles } = await vi.importActual<{
  delegatedProfiles: {
    _handler: (ctx: TestContext) => Promise<{
      profiles: Array<{ familyId: string; profileId: string; displayName: string }>;
      truncated: boolean;
    }>;
    exportArgs: () => string;
    exportReturns: () => string;
  };
}>("../../../convex/invitationManagers");
const empty = { profiles: [], truncated: false };

function list(fixture: Fixture, adultId: string | null = GUARDIAN_ID) {
  return delegatedProfiles._handler(fixture.asAdult(adultId));
}

function addDelegatedFamily(fixture: Fixture, familyId: string) {
  const memberId = `${familyId}-guardian`;
  const profileId = `${familyId}-profile`;
  fixture.tables.families.push({ ...family(), _id: familyId, ownerUserId: OTHER_ID });
  fixture.tables.familyMembers.push(
    {
      ...membership({ id: `${familyId}-owner`, adultUserId: OTHER_ID, role: "owner" }),
      familyId,
    },
    { ...membership({ id: memberId, adultUserId: GUARDIAN_ID, role: "guardian" }), familyId },
  );
  fixture.tables.profiles.push({
    ...profile(profileId),
    familyId,
    ownerUserId: OTHER_ID,
    displayName: "Sam",
  });
  fixture.tables.familyProfileAssignments.push({
    ...assignment({ id: `${familyId}-assignment`, memberId, profileId }),
    familyId,
  });
  return { familyId, profileId, displayName: "Sam" };
}

describe("invitationManagers:delegatedProfiles", () => {
  it("lists the active adult's assigned profiles across families with only their IDs and names", async () => {
    const fixture = createInvitationFixture();
    const second = addDelegatedFamily(fixture, "second-family");
    const ownedFamilyId = "guardian-owned-family";
    fixture.tables.families.push({ ...family(), _id: ownedFamilyId, ownerUserId: GUARDIAN_ID });
    fixture.tables.familyMembers.push({
      ...membership({ id: "guardian-as-owner", adultUserId: GUARDIAN_ID, role: "owner" }),
      familyId: ownedFamilyId,
    });
    fixture.tables.profiles.push({
      ...profile("owned-profile"),
      familyId: ownedFamilyId,
      ownerUserId: GUARDIAN_ID,
    });
    const before = fixture.snapshot();

    await expect(list(fixture)).resolves.toStrictEqual({
      profiles: [{ familyId: FAMILY_ID, profileId: PROFILE_ID, displayName: "Ada" }, second],
      truncated: false,
    });
    expect(fixture.snapshot()).toStrictEqual(before);
    expect(fixture.db.calls.get).not.toContain(SECOND_PROFILE_ID);
    expect(fixture.db.calls.get).not.toContain("owned-profile");
    const reads = fixture.db.calls.take;
    expect(reads[0]).toMatchObject({
      index: "by_adult_status",
      filters: [
        { field: "adultUserId", op: "eq", value: GUARDIAN_ID },
        { field: "status", op: "eq", value: "active" },
      ],
      limit: 26,
    });
    expect(reads.filter((read) => read.index === "by_member_status")).toHaveLength(2);
    expect(JSON.parse(delegatedProfiles.exportArgs())).toEqual({ type: "object", value: {} });
    const returns = JSON.parse(delegatedProfiles.exportReturns());
    expect(Object.keys(returns.value).sort()).toEqual(["profiles", "truncated"]);
    expect(Object.keys(returns.value.profiles.fieldType.value.value).sort()).toEqual([
      "displayName",
      "familyId",
      "profileId",
    ]);
  });

  it("returns an empty result for adults with zero profiles, owner-only access or a legacy grant", async () => {
    const fixture = createInvitationFixture();
    for (const adultId of [INVITED_ID, OWNER_ID, OTHER_ID]) {
      await expect(list(fixture, adultId)).resolves.toStrictEqual(empty);
    }
    expect(fixture.db.calls.get).toEqual([]);
  });

  it.each([
    [null, "authentication_required"],
    ["unregistered-adult", "adult_not_registered"],
    [DISABLED_ID, "adult_not_registered"],
  ])("denies %s before discovery", async (adultId, code) => {
    const fixture = createInvitationFixture();
    await expect(list(fixture, adultId)).rejects.toMatchObject({ code });
    expect(fixture.db.calls.take).toEqual([]);
  });

  it("denies a child-locked session before discovery", async () => {
    const fixture = createInvitationFixture({
      childModeLocks: [{ _id: "child-lock", userId: GUARDIAN_ID }],
    });
    await expect(list(fixture)).rejects.toMatchObject({ code: "child_mode_session_unavailable" });
    expect(fixture.db.calls.take).toEqual([]);
    expect(fixture.db.calls.get).toEqual([]);
  });

  it.each([
    [GUARDIAN_MEMBERSHIP_ID, { canInviteApprovedAdults: false }],
    [GUARDIAN_MEMBERSHIP_ID, { role: "approved_adult" }],
    [GUARDIAN_MEMBERSHIP_ID, { status: "revoked" }],
    [GUARDIAN_MEMBERSHIP_ID, { policyVersion: 2 }],
    [GUARDIAN_ASSIGNMENT_ID, { status: "revoked" }],
    [GUARDIAN_ASSIGNMENT_ID, { schemaVersion: 2 }],
    [GUARDIAN_ASSIGNMENT_ID, { familyId: "unrelated-family" }],
    [PROFILE_ID, { familyId: "unrelated-family" }],
    [PROFILE_ID, { ownerUserId: INVITED_ID }],
    [PROFILE_ID, { status: "deleted" }],
    [PROFILE_ID, { tenantMigrationVersion: undefined }],
    [FAMILY_ID, { status: "suspended" }],
    [FAMILY_ID, { schemaVersion: 2 }],
    [OWNER_ID, { identityStatus: "disabled" }],
    [OWNER_MEMBERSHIP_ID, { status: "revoked" }],
  ] as const)(
    "excludes a changed scope on %s (%j) while retaining unrelated valid delegation",
    async (id, patch) => {
      const fixture = createInvitationFixture();
      const second = addDelegatedFamily(fixture, "second-family");
      expect((await list(fixture)).profiles).toHaveLength(2);
      await fixture.db.patch(id, patch);
      await expect(list(fixture)).resolves.toStrictEqual({ profiles: [second], truncated: false });
    },
  );

  it.each(["familyMembers", "familyProfileAssignments"])(
    "excludes conflicting %s rows even when the duplicate is revoked",
    async (table) => {
      const fixture = createInvitationFixture();
      const id = table === "familyMembers" ? GUARDIAN_MEMBERSHIP_ID : GUARDIAN_ASSIGNMENT_ID;
      const rows = fixture.tables[table];
      rows.push({ ...rows.find((row) => row._id === id), _id: "duplicate", status: "revoked" });
      await expect(list(fixture)).resolves.toStrictEqual(empty);
    },
  );

  it("reports membership overflow, including when no profile qualifies", async () => {
    const fixture = createInvitationFixture({ familyMembers: [] });
    for (let index = 0; index < 25; index++) {
      fixture.tables.familyMembers.push({
        ...membership({
          id: `non-manager-${index}`,
          adultUserId: GUARDIAN_ID,
          role: "approved_adult",
        }),
        familyId: `family-${index}`,
      });
    }
    await expect(list(fixture)).resolves.toStrictEqual(empty);
    fixture.tables.familyMembers.push({
      ...membership({ id: "overflow-manager", adultUserId: GUARDIAN_ID, role: "guardian" }),
      familyId: "overflow-family",
    });
    await expect(list(fixture)).resolves.toStrictEqual({ profiles: [], truncated: true });
    expect(fixture.db.calls.take.map((read) => read.limit)).toEqual([26, 26]);
  });

  it("reports assignment overflow before filtering and leaves the sentinel unread", async () => {
    const fixture = createInvitationFixture({ familyProfileAssignments: [] });
    fixture.tables.familyProfileAssignments.push(
      ...Array.from({ length: 26 }, (_, index) => ({
        ...assignment({ id: `assignment-${index}`, memberId: GUARDIAN_MEMBERSHIP_ID }),
        profileId: `missing-${index}`,
      })),
    );
    await expect(list(fixture)).resolves.toStrictEqual({ profiles: [], truncated: true });
    const scan = fixture.db.calls.take.find((read) => read.index === "by_member_status");
    expect(scan).toMatchObject({
      limit: 26,
      filters: [
        { field: "memberId", op: "eq", value: GUARDIAN_MEMBERSHIP_ID },
        { field: "status", op: "eq", value: "active" },
      ],
    });
    expect(fixture.db.calls.get).toHaveLength(25);
    expect(fixture.db.calls.get).not.toContain("missing-25");
  });

  it("reports result overflow across families and returns at most 25 profiles", async () => {
    const fixture = createInvitationFixture();
    for (let index = 0; index < 24; index++) {
      const profileId = `profile-${index}`;
      fixture.tables.profiles.push(profile(profileId));
      fixture.tables.familyProfileAssignments.push(
        assignment({ id: `assignment-${index}`, memberId: GUARDIAN_MEMBERSHIP_ID, profileId }),
      );
    }
    const full = await list(fixture);
    expect(full.profiles).toHaveLength(25);
    expect(full.truncated).toBe(false);
    addDelegatedFamily(fixture, "overflow-family");
    await expect(list(fixture)).resolves.toStrictEqual({
      profiles: full.profiles,
      truncated: true,
    });
  });
});
