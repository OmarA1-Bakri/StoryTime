import {
  FAMILY_ACCESS_POLICY_VERSION,
  FAMILY_CONFIG_VERSION,
  FAMILY_MEMBER_SCHEMA_VERSION,
  FAMILY_MEMBERSHIP_MIGRATION_VERSION,
  FAMILY_PROFILE_ASSIGNMENT_SCHEMA_VERSION,
  FAMILY_SCHEMA_VERSION,
  FAMILY_TENANT_MIGRATION_VERSION,
} from "@storytime/validators";
import { describe, expect, it, vi } from "vitest";

vi.mock("./_generated/server", async () => {
  const { internalMutationGeneric, mutationGeneric, queryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: internalMutationGeneric,
    mutation: mutationGeneric,
    query: queryGeneric,
  };
});

type Row = { _id: string } & Record<string, unknown>;
type Tables = Record<string, Row[]>;
type Identity = { subject: string } | null;

type FixtureOverrides = {
  family?: Partial<Row>;
  profile?: Partial<Row>;
  users?: Row[];
  families?: Row[];
  familyMembers?: Row[];
  familyProfileAssignments?: Row[];
  profiles?: Row[];
  accessGrants?: Row[];
  childModeLocks?: Row[];
};

const ownerIdentity = { subject: "owner-subject" };
const guardianIdentity = { subject: "guardian-subject" };
const approvedIdentity = { subject: "approved-subject" };
const strangerIdentity = { subject: "stranger-subject" };

const ownerMembership: Row = {
  _id: "owner-membership",
  familyId: "family",
  adultUserId: "owner",
  role: "owner",
  status: "active",
  canInviteApprovedAdults: true,
  schemaVersion: FAMILY_MEMBER_SCHEMA_VERSION,
  policyVersion: FAMILY_ACCESS_POLICY_VERSION,
  migrationVersion: FAMILY_MEMBERSHIP_MIGRATION_VERSION,
};

const guardianMembership: Row = {
  ...ownerMembership,
  _id: "guardian-membership",
  adultUserId: "guardian",
  role: "guardian",
};

const approvedMembership: Row = {
  ...ownerMembership,
  _id: "approved-membership",
  adultUserId: "approved",
  role: "approved_adult",
  canInviteApprovedAdults: false,
};

const guardianAssignment: Row = {
  _id: "guardian-assignment",
  familyId: "family",
  profileId: "profile",
  memberId: "guardian-membership",
  status: "active",
  replayPermitted: true,
  schemaVersion: FAMILY_PROFILE_ASSIGNMENT_SCHEMA_VERSION,
};

const approvedAssignment: Row = {
  ...guardianAssignment,
  _id: "approved-assignment",
  memberId: "approved-membership",
};

const family: Row = {
  _id: "family",
  ownerUserId: "owner",
  status: "active",
  regionKey: "local",
  configVersion: FAMILY_CONFIG_VERSION,
  schemaVersion: FAMILY_SCHEMA_VERSION,
};

const mainProfile: Row = {
  _id: "profile",
  familyId: "family",
  tenantMigrationVersion: FAMILY_TENANT_MIGRATION_VERSION,
  ownerUserId: "owner",
  displayName: "Ada",
  ageBand: "6-8",
  replayAllowedForProfile: true,
  status: "active",
  createdAt: 1,
  updatedAt: 1,
};

const legacyProfile: Row = {
  ...mainProfile,
  _id: "legacy-profile",
  familyId: undefined,
  tenantMigrationVersion: undefined,
};

const archivedProfile: Row = { ...mainProfile, _id: "archived-profile", status: "archived" };

const futureProfile: Row = { ...mainProfile, _id: "future-profile", tenantMigrationVersion: 2 };

const otherFamilyProfile: Row = {
  ...mainProfile,
  _id: "other-family-profile",
  familyId: "other-family",
};

const ownerGrant: Row = {
  _id: "grant-owner",
  profileId: "profile",
  adultUserId: "owner",
  role: "owner",
  status: "active",
};

const activeGrant: Row = {
  _id: "grant-approved",
  profileId: "profile",
  adultUserId: "approved",
  role: "guardian",
  status: "active",
};

const invitedGrant: Row = {
  _id: "grant-invited",
  profileId: "profile",
  adultUserId: "stranger",
  role: "guardian",
  status: "invited",
};

const users: Row[] = [
  { _id: "owner", authSubject: "owner-subject", status: "active", identityStatus: "active" },
  { _id: "guardian", authSubject: "guardian-subject", status: "active", identityStatus: "active" },
  { _id: "approved", authSubject: "approved-subject", status: "active", identityStatus: "active" },
  { _id: "stranger", authSubject: "stranger-subject", status: "active", identityStatus: "active" },
];

type Eq = (field: string, value: unknown) => { eq: Eq };

function fixture(overrides: FixtureOverrides = {}) {
  const tables: Tables = {
    users: overrides.users ?? users,
    families: overrides.families ?? [{ ...family, ...overrides.family }],
    familyMembers: overrides.familyMembers ?? [
      ownerMembership,
      guardianMembership,
      approvedMembership,
    ],
    familyProfileAssignments: overrides.familyProfileAssignments ?? [
      guardianAssignment,
      approvedAssignment,
    ],
    profiles: overrides.profiles ?? [
      { ...mainProfile, ...overrides.profile },
      legacyProfile,
      archivedProfile,
      futureProfile,
      otherFamilyProfile,
    ],
    accessGrants: overrides.accessGrants ?? [ownerGrant, activeGrant, invitedGrant],
    childModeLocks: overrides.childModeLocks ?? [],
  };

  const get = vi.fn(
    async (id: string) =>
      Object.values(tables)
        .flat()
        .find((row) => row._id === id) ?? null,
  );
  const query = vi.fn((table: string) => ({
    withIndex: (_index: string, build: (range: { eq: Eq }) => unknown) => {
      let rows = [...(tables[table] ?? [])];
      const eq: Eq = (field, value) => {
        rows = rows.filter((row) => row[field] === value);
        return { eq };
      };
      build({ eq });
      return {
        first: async () => rows[0] ?? null,
        take: async (limit: number) => rows.slice(0, limit),
        collect: async () => rows,
        unique: async () => {
          if (rows.length > 1) {
            throw new Error(`expected at most one ${table} row, received ${rows.length}`);
          }
          return rows[0] ?? null;
        },
      };
    },
  }));
  const insert = vi.fn(async () => "inserted");
  const patch = vi.fn(async () => undefined);
  const db = { get, query, insert, patch };
  return { tables, db };
}

type TestContext = {
  auth: { getUserIdentity: () => Promise<Identity> };
  db: ReturnType<typeof fixture>["db"];
};

function context(db: TestContext["db"], identity: Identity): TestContext {
  return { auth: { getUserIdentity: async () => identity }, db };
}

type Handler<Args> = {
  _handler: (ctx: TestContext, args: Args) => Promise<unknown>;
};

type ExpectedError = { code: string } | { message: string } | { name: string };

async function expectRejection(run: () => Promise<unknown>, expected: ExpectedError) {
  if ("code" in expected) {
    await expect(run()).rejects.toMatchObject({ code: expected.code });
  } else if ("name" in expected) {
    await expect(run()).rejects.toMatchObject({ name: expected.name });
  } else {
    await expect(run()).rejects.toThrow(expected.message);
  }
}

const { listMembers } = await vi.importActual<{
  listMembers: Handler<{ profileId: string }>;
}>("../../../convex/profileMembers");

const { listInvites } = await vi.importActual<{
  listInvites: Handler<{ profileId: string }>;
}>("../../../convex/profileInvites");

const { listMine, listByOwner } = await vi.importActual<{
  listMine: Handler<Record<string, never>>;
  listByOwner: Handler<Record<string, never>>;
}>("../../../convex/profiles");

const { requireProfileCapability } = await vi.importActual<{
  requireProfileCapability: (
    ctx: TestContext,
    profileId: string,
    capability: "profiles:view" | "members:list",
    gates?: { consentVerified?: boolean },
  ) => Promise<unknown>;
}>("../../../convex/guards");

const memberListings = [
  {
    name: "profiles:listMembers",
    handler: listMembers,
    expectedGrants: (tables: Tables) => tables.accessGrants,
  },
  {
    name: "profiles:listInvites",
    handler: listInvites,
    expectedGrants: (tables: Tables) =>
      tables.accessGrants.filter((grant) => grant.status === "invited"),
  },
];

const memberListingDenials: Array<{
  name: string;
  identity: Identity;
  overrides?: FixtureOverrides;
  error: ExpectedError;
}> = [
  {
    name: "an assigned approved adult",
    identity: approvedIdentity,
    error: { code: "capability_denied" },
  },
  {
    name: "an assigned guardian",
    identity: guardianIdentity,
    error: { code: "capability_denied" },
  },
  {
    name: "an adult without family membership",
    identity: strangerIdentity,
    error: { code: "membership_missing" },
  },
  {
    name: "an archived profile",
    identity: ownerIdentity,
    overrides: { profile: { status: "archived" } },
    error: { code: "profile_unavailable" },
  },
  {
    name: "a profile without tenant migration",
    identity: ownerIdentity,
    overrides: { profile: { tenantMigrationVersion: undefined } },
    error: { code: "profile_unavailable" },
  },
  {
    name: "a profile with a future tenant version",
    identity: ownerIdentity,
    overrides: { profile: { tenantMigrationVersion: 2 } },
    error: { code: "profile_unavailable" },
  },
  {
    name: "a profile without a family",
    identity: ownerIdentity,
    overrides: { profile: { familyId: undefined } },
    error: { code: "profile_unavailable" },
  },
  {
    name: "a profile owned by another adult",
    identity: ownerIdentity,
    overrides: { profile: { ownerUserId: "stranger" } },
    error: { code: "profile_tenant_mismatch" },
  },
  {
    name: "a family with unsupported metadata",
    identity: ownerIdentity,
    overrides: { family: { schemaVersion: 2 } },
    error: { name: "ZodError" },
  },
  {
    name: "an inactive family",
    identity: ownerIdentity,
    overrides: { families: [{ ...family, status: "deleting" }] },
    error: { code: "family_missing" },
  },
  {
    name: "a missing family",
    identity: ownerIdentity,
    overrides: { families: [] },
    error: { code: "family_missing" },
  },
  {
    name: "a family without the canonical owner membership",
    identity: ownerIdentity,
    overrides: { familyMembers: [guardianMembership, approvedMembership] },
    error: { message: "family_owner_invariant_broken" },
  },
  {
    name: "a family with duplicate owner memberships",
    identity: ownerIdentity,
    overrides: {
      familyMembers: [ownerMembership, { ...ownerMembership, _id: "duplicate-owner" }],
    },
    error: { message: "family_owner_invariant_broken" },
  },
  {
    name: "a disabled adult",
    identity: ownerIdentity,
    overrides: {
      users: [{ ...users[0], status: "disabled" }, ...users.slice(1)],
    },
    error: { code: "adult_not_registered" },
  },
  {
    name: "an unauthenticated caller",
    identity: null,
    error: { code: "authentication_required" },
  },
];

describe.each(memberListings)("$name owner-only listing", ({ handler, expectedGrants }) => {
  it("returns the owner-visible grants on every repeated read without writing", async () => {
    const { db, tables } = fixture();
    const ctx = context(db, ownerIdentity);

    const first = await handler._handler(ctx, { profileId: "profile" });
    const second = await handler._handler(ctx, { profileId: "profile" });

    expect(first).toEqual(expectedGrants(tables));
    expect(second).toEqual(first);
    expect(db.query).toHaveBeenCalledWith("accessGrants");
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.patch).not.toHaveBeenCalled();
  });

  it.each(memberListingDenials)(
    "denies $name before reading grants",
    async ({ identity, overrides, error }) => {
      const { db } = fixture(overrides);

      await expectRejection(
        () => handler._handler(context(db, identity), { profileId: "profile" }),
        error,
      );

      expect(db.query).not.toHaveBeenCalledWith("accessGrants");
      expect(db.insert).not.toHaveBeenCalled();
      expect(db.patch).not.toHaveBeenCalled();
    },
  );
});

const profileListings = [
  { name: "profiles:listMine", handler: listMine },
  { name: "profiles:listByOwner", handler: listByOwner },
];

describe.each(profileListings)("$name owner profile read", ({ handler }) => {
  it("returns only active current-tenant profiles in the owner's family on repeated reads", async () => {
    const { db } = fixture();
    const ctx = context(db, ownerIdentity);

    const first = await handler._handler(ctx, {});
    const second = await handler._handler(ctx, {});

    expect(first).toEqual([expect.objectContaining({ _id: "profile" })]);
    expect(second).toEqual(first);
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.patch).not.toHaveBeenCalled();
  });

  it("returns profiles from two owned families in owner-index order and checks each family once per read", async () => {
    const secondFamily = { ...family, _id: "second-family" };
    const firstFromSecondFamily = { ...otherFamilyProfile, familyId: secondFamily._id };
    const lastFromSecondFamily = { ...firstFromSecondFamily, _id: "last-profile" };
    const { db } = fixture({
      families: [family, secondFamily],
      familyMembers: [
        ownerMembership,
        { ...ownerMembership, _id: "second-owner-membership", familyId: secondFamily._id },
      ],
      profiles: [firstFromSecondFamily, legacyProfile, mainProfile, lastFromSecondFamily],
    });
    const ctx = context(db, ownerIdentity);
    const expected = [firstFromSecondFamily, mainProfile, lastFromSecondFamily];

    await expect(handler._handler(ctx, {})).resolves.toEqual(expected);
    await expect(handler._handler(ctx, {})).resolves.toEqual(expected);

    const familyLookups = db.get.mock.calls.filter(
      ([id]) => id === family._id || id === secondFamily._id,
    );
    expect(familyLookups).toEqual([["second-family"], ["family"], ["second-family"], ["family"]]);
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.patch).not.toHaveBeenCalled();
  });

  it("rejects an owned profile that references an active family belonging to another owner", async () => {
    const foreignFamily = { ...family, _id: "other-family", ownerUserId: "stranger" };
    const { db } = fixture({
      families: [family, foreignFamily],
      familyMembers: [
        ownerMembership,
        {
          ...ownerMembership,
          _id: "foreign-owner-membership",
          familyId: foreignFamily._id,
          adultUserId: foreignFamily.ownerUserId,
        },
      ],
      profiles: [mainProfile, otherFamilyProfile],
    });

    await expectRejection(() => handler._handler(context(db, ownerIdentity), {}), {
      code: "profile_tenant_mismatch",
    });
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.patch).not.toHaveBeenCalled();
  });

  it.each([
    ["an assigned approved adult", approvedIdentity],
    ["an assigned guardian", guardianIdentity],
    ["an adult without an owned family", strangerIdentity],
  ])("returns no profiles to %s", async (_name, identity) => {
    const { db } = fixture();

    await expect(handler._handler(context(db, identity), {})).resolves.toEqual([]);
    expect(db.get).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.patch).not.toHaveBeenCalled();
  });

  it("returns no profiles when the owner has no active family", async () => {
    const { db } = fixture({ families: [{ ...family, status: "deleting" }] });

    await expect(handler._handler(context(db, ownerIdentity), {})).resolves.toEqual([]);
    expect(db.query).not.toHaveBeenCalledWith("familyMembers");
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.patch).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "a family without the canonical owner membership",
      overrides: {
        familyMembers: [guardianMembership, approvedMembership],
      } satisfies FixtureOverrides,
      error: { message: "family_owner_invariant_broken" } satisfies ExpectedError,
    },
    {
      name: "a family with unsupported tenant metadata",
      overrides: { family: { schemaVersion: 2 } } satisfies FixtureOverrides,
      error: { name: "ZodError" } satisfies ExpectedError,
    },
  ])("denies $name before returning profiles", async ({ overrides, error }) => {
    const { db } = fixture(overrides);

    await expectRejection(() => handler._handler(context(db, ownerIdentity), {}), error);

    expect(db.insert).not.toHaveBeenCalled();
    expect(db.patch).not.toHaveBeenCalled();
  });

  it("denies a disabled adult before reading profiles", async () => {
    const { db } = fixture({ users: [{ ...users[0], status: "disabled" }, ...users.slice(1)] });

    await expectRejection(() => handler._handler(context(db, ownerIdentity), {}), {
      code: "adult_not_registered",
    });

    expect(db.query).not.toHaveBeenCalledWith("profiles");
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.patch).not.toHaveBeenCalled();
  });
});

describe("requireProfileCapability profile tenancy", () => {
  it("denies an owner without a session claim while any of their child-mode locks is active", async () => {
    const { db } = fixture({
      childModeLocks: [
        { _id: "released-owner-lock", userId: "owner", releasedAt: 1 },
        { _id: "first-active-owner-lock", userId: "owner" },
        { _id: "second-active-owner-lock", userId: "owner" },
      ],
    });

    await expectRejection(
      () => requireProfileCapability(context(db, ownerIdentity), "profile", "profiles:view"),
      { code: "child_mode_session_unavailable" },
    );
    expect(db.get).not.toHaveBeenCalled();
  });

  it("ignores released owner locks and active locks for other adults", async () => {
    const { db } = fixture({
      childModeLocks: [
        { _id: "released-owner-lock", userId: "owner", releasedAt: 1 },
        { _id: "active-guardian-lock", userId: "guardian" },
      ],
    });

    await expect(
      requireProfileCapability(context(db, ownerIdentity), "profile", "profiles:view"),
    ).resolves.toMatchObject({ profile: { _id: "profile" } });
  });

  it("allows the family owner to read an active current-tenant profile", async () => {
    const { db } = fixture();

    await expect(
      requireProfileCapability(context(db, ownerIdentity), "profile", "profiles:view"),
    ).resolves.toMatchObject({
      profile: expect.objectContaining({ _id: "profile" }),
      family: expect.objectContaining({ _id: "family" }),
    });
  });

  it("allows an assigned approved adult to read the assigned profile", async () => {
    const { db } = fixture();

    await expect(
      requireProfileCapability(context(db, approvedIdentity), "profile", "profiles:view"),
    ).resolves.toMatchObject({
      profile: expect.objectContaining({ _id: "profile" }),
      member: expect.objectContaining({ role: "approved_adult" }),
    });
  });

  it("denies an approved adult without a profile assignment", async () => {
    const { db } = fixture({ familyProfileAssignments: [] });

    await expectRejection(
      () => requireProfileCapability(context(db, approvedIdentity), "profile", "profiles:view"),
      { code: "profile_assignment_required" },
    );
  });

  it("rejects a profile whose owner does not match the family owner", async () => {
    const { db } = fixture({ profile: { ownerUserId: "stranger" } });

    await expectRejection(
      () => requireProfileCapability(context(db, ownerIdentity), "profile", "profiles:view"),
      { code: "profile_tenant_mismatch" },
    );
  });

  it.each([
    ["an archived profile", { status: "archived" }],
    ["an unversioned profile", { tenantMigrationVersion: undefined }],
    ["a future-version profile", { tenantMigrationVersion: 2 }],
  ])("rejects %s", async (_name, profile) => {
    const { db } = fixture({ profile });

    await expectRejection(
      () => requireProfileCapability(context(db, ownerIdentity), "profile", "profiles:view"),
      { code: "profile_unavailable" },
    );
  });
});
