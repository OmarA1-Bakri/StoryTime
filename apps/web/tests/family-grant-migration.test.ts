import {
  FAMILY_ACCESS_POLICY_VERSION,
  FAMILY_CONFIG_VERSION,
  FAMILY_MEMBER_SCHEMA_VERSION,
  FAMILY_MEMBERSHIP_MIGRATION_VERSION,
  FAMILY_SCHEMA_VERSION,
  FAMILY_TENANT_MIGRATION_VERSION,
} from "@storytime/validators";
import { describe, expect, it, vi } from "vitest";

vi.mock("./_generated/server", async () => {
  const { internalMutationGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internalMutation: internalMutationGeneric };
});

type Row = { _id: string } & Record<string, unknown>;
type Rows = Record<string, Row[]>;

function fixture(
  overrides: {
    profile?: Partial<Row>;
    family?: Partial<Row>;
    owners?: Row[];
    ownerUser?: Row | null;
  } = {},
) {
  const { ownerUser = { _id: "owner", status: "active" } } = overrides;
  const tables: Rows = {
    profiles: [
      {
        _id: "profile",
        familyId: "family",
        ownerUserId: "owner",
        status: "active",
        tenantMigrationVersion: FAMILY_TENANT_MIGRATION_VERSION,
        ...overrides.profile,
      },
    ],
    families: [
      {
        _id: "family",
        ownerUserId: "owner",
        status: "active",
        schemaVersion: FAMILY_SCHEMA_VERSION,
        configVersion: FAMILY_CONFIG_VERSION,
        regionKey: "local",
        ...overrides.family,
      },
    ],
    users: [{ _id: "adult", status: "active" }, ...(ownerUser ? [ownerUser] : [])],
    familyMembers: [...(overrides.owners ?? [canonicalOwner])],
    accessGrants: [
      {
        _id: "grant",
        profileId: "profile",
        adultUserId: "adult",
        role: "guardian",
        status: "active",
      },
    ],
    familyProfileAssignments: [],
  };

  const paginate = vi.fn(async (page: Row[]) => ({
    page,
    isDone: true,
    continueCursor: "end",
  }));
  const db = {
    get: async (id: string) =>
      Object.values(tables)
        .flat()
        .find((row) => row._id === id) ?? null,
    query: vi.fn((table: string) => ({
      withIndex: (_index: string, build: (range: { eq: typeof eq }) => unknown) => {
        let rows = tables[table];
        function eq(field: string, value: unknown) {
          rows = rows.filter((row) => row[field] === value);
          return { eq };
        }
        build({ eq });
        return {
          take: async (limit: number) => rows.slice(0, limit),
          paginate: () => paginate(rows),
        };
      },
    })),
    insert: vi.fn(async (table: string, value: Record<string, unknown>) => {
      const id = `${table}-${tables[table].length}`;
      tables[table].push({ ...value, _id: id });
      return id;
    }),
  };
  return { db, tables, paginate };
}

const canonicalOwner = {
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

const { backfillProfileGrants } = await vi.importActual<{
  backfillProfileGrants: {
    _handler: (
      ctx: { db: ReturnType<typeof fixture>["db"] },
      args: { profileId: string; batchSize: number },
    ) => Promise<unknown>;
  };
}>("../../../convex/familyMembers");

describe("backfillProfileGrants", () => {
  it.each([
    ["archived profile", { profile: { status: "archived" } }, "profile_unavailable"],
    [
      "unversioned profile",
      { profile: { tenantMigrationVersion: undefined } },
      "profile_unavailable",
    ],
    ["future profile version", { profile: { tenantMigrationVersion: 2 } }, "profile_unavailable"],
    ["future family schema", { family: { schemaVersion: 2 } }, "family_metadata_invalid"],
    ["future family configuration", { family: { configVersion: 2 } }, "family_metadata_invalid"],
    ["mismatched profile owner", { profile: { ownerUserId: "other" } }, "profile_owner_mismatch"],
  ] as const)(
    "rejects an invalid tenant with a %s before reading grants",
    async (_, overrides, code) => {
      const { db, paginate } = fixture(overrides);

      await expect(
        backfillProfileGrants._handler({ db }, { profileId: "profile", batchSize: 10 }),
      ).rejects.toThrow(new Error(`membership_migration_${code}`));

      expect(db.query).not.toHaveBeenCalledWith("accessGrants");
      expect(paginate).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["missing", []],
    ["revoked", [{ ...canonicalOwner, status: "revoked" }]],
    ["mismatched", [{ ...canonicalOwner, adultUserId: "other" }]],
    ["unsupported", [{ ...canonicalOwner, policyVersion: 2 }]],
    ["owner without invite authority", [{ ...canonicalOwner, canInviteApprovedAdults: false }]],
    ["duplicate", [canonicalOwner, { ...canonicalOwner, _id: "second-owner-membership" }]],
    [
      "duplicate owner-adult membership",
      [canonicalOwner, { ...canonicalOwner, _id: "second-owner-membership", role: "guardian" }],
    ],
    [
      "duplicate revoked owner-adult membership",
      [canonicalOwner, { ...canonicalOwner, _id: "second-owner-membership", status: "revoked" }],
    ],
    [
      "competing active owner",
      [canonicalOwner, { ...canonicalOwner, _id: "second-owner-membership", adultUserId: "adult" }],
    ],
  ] satisfies Array<[string, Row[]]>)(
    "rejects canonical owner row case '%s' before reading grants",
    async (_, owners) => {
      const { db, paginate } = fixture({ owners });

      await expect(
        backfillProfileGrants._handler({ db }, { profileId: "profile", batchSize: 10 }),
      ).rejects.toThrow(new Error("family_owner_invariant_broken"));

      expect(db.query).not.toHaveBeenCalledWith("accessGrants");
      expect(paginate).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["missing", null],
    ["disabled", { _id: "owner", status: "disabled" }],
    ["deleted", { _id: "owner", status: "deleted" }],
    ["identity-disabled", { _id: "owner", status: "active", identityStatus: "disabled" }],
    ["identity-deleted", { _id: "owner", status: "active", identityStatus: "deleted" }],
  ] satisfies Array<[string, Row | null]>)(
    "rejects owner user case '%s' before reading grants",
    async (_, ownerUser) => {
      const { db, paginate } = fixture({ ownerUser });

      await expect(
        backfillProfileGrants._handler({ db }, { profileId: "profile", batchSize: 10 }),
      ).rejects.toThrow(new Error("family_owner_invariant_broken"));

      expect(db.query).not.toHaveBeenCalledWith("accessGrants");
      expect(paginate).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
    },
  );

  it("backfills a restricted member and profile assignment once and retains the legacy grant", async () => {
    const { db, tables } = fixture();
    const legacyGrant = { ...tables.accessGrants[0] };
    const args = { profileId: "profile", batchSize: 10 };
    const pageResult = { scannedGrants: 1, ignoredGrants: 0, isDone: true, continueCursor: "end" };

    await expect(backfillProfileGrants._handler({ db }, args)).resolves.toEqual({
      ...pageResult,
      insertedMembers: 1,
      insertedAssignments: 1,
      alreadyCurrent: 0,
    });
    expect(tables.familyMembers).toEqual([
      canonicalOwner,
      expect.objectContaining({
        familyId: "family",
        adultUserId: "adult",
        role: "approved_adult",
        canInviteApprovedAdults: false,
      }),
    ]);
    expect(tables.familyProfileAssignments).toEqual([
      expect.objectContaining({
        familyId: "family",
        profileId: "profile",
        memberId: tables.familyMembers[1]._id,
        replayPermitted: false,
      }),
    ]);

    db.insert.mockClear();
    await expect(backfillProfileGrants._handler({ db }, args)).resolves.toEqual({
      ...pageResult,
      insertedMembers: 0,
      insertedAssignments: 0,
      alreadyCurrent: 1,
    });
    expect(db.insert).not.toHaveBeenCalled();
    expect(tables.accessGrants).toEqual([legacyGrant]);
  });
});
