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
  const { internalMutationGeneric, mutationGeneric, queryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: internalMutationGeneric,
    mutation: mutationGeneric,
    query: queryGeneric,
  };
});

type Row = { _id: string } & Record<string, unknown>;
type Rows = Record<string, Row[]>;
const creationRequestId = "web_first_family_v1";
const ownerId = "owner-fixture-id";

function fixture(
  overrides: {
    profile?: Partial<Row>;
    family?: Partial<Row>;
    owners?: Row[];
    ownerUser?: Row | null;
  } = {},
) {
  const { ownerUser = { _id: ownerId, authSubject: "owner-subject", status: "active" } } =
    overrides;
  const tables: Rows = {
    childModeLocks: [],
    profiles: [
      {
        _id: "profile",
        familyId: "family",
        ownerUserId: ownerId,
        status: "active",
        tenantMigrationVersion: FAMILY_TENANT_MIGRATION_VERSION,
        ...overrides.profile,
      },
    ],
    families: [
      {
        _id: "family",
        ownerUserId: ownerId,
        status: "active",
        schemaVersion: FAMILY_SCHEMA_VERSION,
        configVersion: FAMILY_CONFIG_VERSION,
        regionKey: "local",
        creationRequestId,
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
          first: async () => rows[0] ?? null,
          unique: async () => {
            if (rows.length > 1) throw new Error("Expected a unique row");
            return rows[0] ?? null;
          },
          collect: async () => rows,
          paginate: () => paginate(rows),
        };
      },
    })),
    insert: vi.fn(async (table: string, value: Record<string, unknown>) => {
      const id = `${table}-${tables[table].length}`;
      tables[table].push({ ...value, _id: id });
      return id;
    }),
    patch: vi.fn(async (id: string, patch: Record<string, unknown>) => {
      const row = await db.get(id);
      if (!row) throw new Error("Expected an existing row");
      Object.assign(row, patch);
    }),
  };
  const auth = { getUserIdentity: async () => ({ subject: "owner-subject" }) };
  return { db, auth, tables, paginate };
}

const canonicalOwner = {
  _id: "owner-membership",
  familyId: "family",
  adultUserId: ownerId,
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

type FamilyContext = Pick<ReturnType<typeof fixture>, "db" | "auth">;
const { backfillOwnerProfiles, createMine, getMine, listMine } = await vi.importActual<{
  backfillOwnerProfiles: {
    _handler: (
      ctx: Pick<FamilyContext, "db">,
      args: { ownerUserId: string; batchSize: number },
    ) => Promise<unknown>;
  };
  createMine: {
    _handler: (ctx: FamilyContext, args: { creationRequestId: string }) => Promise<unknown>;
  };
  getMine: { _handler: (ctx: FamilyContext, args: { familyId: string }) => Promise<unknown> };
  listMine: { _handler: (ctx: FamilyContext, args: Record<string, never>) => Promise<unknown> };
}>("../../../convex/families");

describe("family ownership quarantine", () => {
  it.each([
    ["inactive", false, "family_inactive"],
    ["ambiguous", true, "ambiguous_family"],
  ] as const)(
    "denies owner profile backfill for an %s tenant before reading profiles",
    async (_, hasActiveFamily, reason) => {
      const { db, tables, paginate } = fixture({
        family: { status: "ownership_pending" },
        profile: { familyId: undefined, tenantMigrationVersion: undefined },
        owners: [],
      });
      if (hasActiveFamily) {
        tables.families.push({ ...tables.families[0], _id: "active-family", status: "active" });
      }

      await expect(
        backfillOwnerProfiles._handler({ db }, { ownerUserId: ownerId, batchSize: 10 }),
      ).rejects.toThrow(new Error(`family_migration_${reason}`));

      expect(db.query).not.toHaveBeenCalledWith("profiles");
      expect(paginate).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
      expect(db.patch).not.toHaveBeenCalled();
    },
  );

  it("keeps the quarantined family hidden and denies setup replay and replacement", async () => {
    const { db, auth } = fixture({ family: { status: "ownership_pending" }, owners: [] });
    const ctx = { db, auth };

    await expect(getMine._handler(ctx, { familyId: "family" })).resolves.toBeNull();
    await expect(listMine._handler(ctx, {})).resolves.toEqual([]);
    for (const requestId of [creationRequestId, "web_another_family_v1"]) {
      await expect(createMine._handler(ctx, { creationRequestId: requestId })).rejects.toThrow(
        new Error("family_ownership_pending"),
      );
    }
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.patch).not.toHaveBeenCalled();
  });

  it("continues to replay an existing active setup without creating another family", async () => {
    const { db, auth, tables } = fixture();
    tables.families.push({
      ...tables.families[0],
      _id: "pending-family",
      creationRequestId: "web_another_family_v1",
      status: "ownership_pending",
    });

    await expect(createMine._handler({ db, auth }, { creationRequestId })).resolves.toBe("family");
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.patch).not.toHaveBeenCalled();
  });
});

describe("backfillProfileGrants", () => {
  it.each([
    ["archived profile", { profile: { status: "archived" } }, "profile_unavailable"],
    [
      "unversioned profile",
      { profile: { tenantMigrationVersion: undefined } },
      "profile_unavailable",
    ],
    ["future profile version", { profile: { tenantMigrationVersion: 2 } }, "profile_unavailable"],
    ["quarantined family", { family: { status: "ownership_pending" } }, "family_missing"],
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
    ["disabled", { _id: ownerId, status: "disabled" }],
    ["deleted", { _id: ownerId, status: "deleted" }],
    ["identity-disabled", { _id: ownerId, status: "active", identityStatus: "disabled" }],
    ["identity-deleted", { _id: ownerId, status: "active", identityStatus: "deleted" }],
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
