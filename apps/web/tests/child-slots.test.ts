import { createHash } from "node:crypto";
import {
  FAMILY_ACCESS_POLICY_VERSION,
  FAMILY_CONFIG_VERSION,
  FAMILY_MEMBER_SCHEMA_VERSION,
  FAMILY_MEMBERSHIP_MIGRATION_VERSION,
  FAMILY_SCHEMA_VERSION,
  PROVISIONAL_SLOT_TTL_MS,
  PROVISIONAL_SLOT_VERSION,
} from "@storytime/validators";
import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DomainError } from "../../../convex/lib/errors";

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
type Identity = { subject: string; issuer?: string; sid?: string } | null;
type IndexRange = {
  eq: (field: string, value: unknown) => IndexRange;
  lte: (field: string, value: number) => IndexRange;
};

const startTime = Date.UTC(2026, 0, 1);
const expiresAt = startTime + PROVISIONAL_SLOT_TTL_MS;
const familyArgs = { familyId: "family" };
const eligibility = { ...familyArgs, jurisdiction: "US", ageBand: "6-8" };
const secondFamilyEligibility = { ...eligibility, familyId: "other-family" };
const sessionIssuer = "https://issuer.example.test";

function family(_id: string, ownerUserId: string): Row {
  return {
    _id,
    ownerUserId,
    status: "active",
    regionKey: "local",
    schemaVersion: FAMILY_SCHEMA_VERSION,
    configVersion: FAMILY_CONFIG_VERSION,
  };
}

function membership(familyId: string, adultUserId: string, role: string, status = "active"): Row {
  return {
    _id: `${familyId}-${adultUserId}`,
    familyId,
    adultUserId,
    role,
    status,
    canInviteApprovedAdults: role === "owner",
    schemaVersion: FAMILY_MEMBER_SCHEMA_VERSION,
    policyVersion: FAMILY_ACCESS_POLICY_VERSION,
    migrationVersion: FAMILY_MEMBERSHIP_MIGRATION_VERSION,
  };
}

function fixture() {
  const tables: Record<string, Row[]> = {
    users: ["owner", "other-owner", "guardian", "approved", "revoked", "disabled"].map((id) => ({
      _id: id,
      authSubject: `${id}-subject`,
      status: id === "disabled" ? "disabled" : "active",
      identityStatus: "active",
    })),
    families: [family("family", "owner"), family("other-family", "other-owner")],
    familyMembers: [
      membership("family", "owner", "owner"),
      membership("family", "guardian", "guardian"),
      membership("family", "approved", "approved_adult"),
      membership("family", "revoked", "guardian", "revoked"),
      membership("other-family", "other-owner", "owner"),
    ],
    provisionalChildSlots: [],
    profiles: [],
    childModeLocks: [],
  };
  let nextId = 0;
  const db = {
    get: async (id: string) =>
      Object.values(tables)
        .flat()
        .find((row) => row._id === id) ?? null,
    query: vi.fn((table: string) => ({
      withIndex: (index: string, build: (range: IndexRange) => unknown) => {
        let rows = [...tables[table]];
        if (index === "by_expiry") {
          rows.sort((left, right) => Number(left.expiresAt) - Number(right.expiresAt));
        }
        const range: IndexRange = {
          eq(field, value) {
            rows = rows.filter((row) => row[field] === value);
            return range;
          },
          lte(field, value) {
            rows = rows.filter((row) => Number(row[field]) <= value);
            return range;
          },
        };
        build(range);
        return {
          first: async () => rows[0] ?? null,
          take: async (limit: number) => rows.slice(0, limit),
          unique: async () => {
            if (rows.length > 1) throw new Error(`Multiple rows in ${table}`);
            return rows[0] ?? null;
          },
        };
      },
    })),
    insert: vi.fn(async (table: string, value: Record<string, unknown>) => {
      const id = `${table}-${++nextId}`;
      tables[table].push({ ...value, _id: id });
      return id;
    }),
    delete: vi.fn(async (id: string) => {
      for (const [table, rows] of Object.entries(tables)) {
        tables[table] = rows.filter((row) => row._id !== id);
      }
    }),
  };

  function asAdult(adult: string | null = "owner", sid?: string) {
    const identity: Identity =
      adult === null ? null : { subject: `${adult}-subject`, issuer: sessionIssuer, sid };
    return { db, auth: { getUserIdentity: async () => identity } };
  }

  return { asAdult, db, tables };
}

type Context = ReturnType<ReturnType<typeof fixture>["asAdult"]>;
type Handler<Args> = {
  _handler: (ctx: Context, args: Args) => Promise<unknown>;
  exportArgs: () => string;
};

async function rejection(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("Expected the provisional slot command to fail");
}

const { begin, current, purgeExpired } = await vi.importActual<{
  begin: Handler<typeof eligibility>;
  current: Handler<typeof familyArgs>;
  purgeExpired: Handler<Record<string, never>> & { isInternal: boolean };
}>("../../../convex/childSlots");

const { createMine, createProfile } = await vi.importActual<{
  createMine: Handler<{ displayName: string; ageBand: string }>;
  createProfile: Handler<{ displayName: string; ageBand: string }>;
}>("../../../convex/profiles");

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(startTime);
  vi.stubEnv("APP_ENV", "test");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("AT-ID-008 consent-first provisional slots", () => {
  it("denies slot reads and writes under an active child-mode session before touching slots", async () => {
    const { asAdult, db, tables } = fixture();
    const sid = "sess_childMode";
    const lock = {
      _id: "child-mode-lock",
      userId: "owner",
      sessionHash: createHash("sha256")
        .update(JSON.stringify([sessionIssuer, sid]))
        .digest("hex"),
    };
    tables.childModeLocks.push(lock);
    const locked = asAdult("owner", sid);

    await expect(current._handler(locked, familyArgs)).rejects.toMatchObject({
      code: "child_mode_locked",
    });
    await expect(begin._handler(locked, eligibility)).rejects.toMatchObject({
      code: "child_mode_locked",
    });
    expect(db.query).not.toHaveBeenCalledWith("provisionalChildSlots");
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.delete).not.toHaveBeenCalled();

    await expect(
      current._handler(asAdult("owner", "sess_separate"), familyArgs),
    ).resolves.toBeNull();
    tables.childModeLocks[0] = { ...lock, releasedAt: startTime };
    await expect(begin._handler(locked, eligibility)).resolves.toEqual({ expiresAt });
  });

  it("returns only expiry and writes only the minimal eligibility record", async () => {
    const { asAdult, db, tables } = fixture();

    await expect(current._handler(asAdult(), familyArgs)).resolves.toBeNull();
    await expect(begin._handler(asAdult(), eligibility)).resolves.toEqual({ expiresAt });
    await expect(current._handler(asAdult(), familyArgs)).resolves.toEqual({ expiresAt });

    expect(db.insert).toHaveBeenCalledTimes(1);
    expect(db.insert).toHaveBeenCalledWith("provisionalChildSlots", {
      ...eligibility,
      ownerUserId: "owner",
      schemaVersion: PROVISIONAL_SLOT_VERSION,
      createdAt: startTime,
      expiresAt,
    });
    expect(tables.profiles).toEqual([]);
  });

  it("accepts exactly the public eligibility fields and registers purge as internal", () => {
    expect(JSON.parse(begin.exportArgs())).toMatchObject({ type: "object" });
    expect(Object.keys(JSON.parse(begin.exportArgs()).value).sort()).toEqual([
      "ageBand",
      "familyId",
      "jurisdiction",
    ]);
    expect(Object.keys(JSON.parse(current.exportArgs()).value)).toEqual(["familyId"]);
    expect(purgeExpired.isInternal).toBe(true);
  });

  it("retries the same eligibility without writing again or extending the original expiry", async () => {
    const { asAdult, db, tables } = fixture();
    await begin._handler(asAdult(), eligibility);

    vi.mocked(Date.now).mockReturnValue(expiresAt - 1);
    await expect(begin._handler(asAdult(), eligibility)).resolves.toEqual({ expiresAt });

    expect(db.insert).toHaveBeenCalledTimes(1);
    expect(db.delete).not.toHaveBeenCalled();
    expect(tables.provisionalChildSlots).toHaveLength(1);
  });

  it.each([{ ageBand: "9-10" }, { jurisdiction: "CA" }])(
    "preserves the live slot when another request changes %j",
    async (changes) => {
      const { asAdult, db, tables } = fixture();
      await begin._handler(asAdult(), eligibility);
      const savedSlot = { ...tables.provisionalChildSlots[0] };

      await expect(begin._handler(asAdult(), { ...eligibility, ...changes })).rejects.toMatchObject(
        {
          code: "provisional_slot_conflict",
        },
      );

      expect(db.insert).toHaveBeenCalledTimes(1);
      expect(db.delete).not.toHaveBeenCalled();
      expect(tables.provisionalChildSlots).toEqual([savedSlot]);
      await expect(current._handler(asAdult(), familyArgs)).resolves.toEqual({ expiresAt });
    },
  );

  it("rejects duplicate stored slots on both endpoints without writing", async () => {
    const { asAdult, db, tables } = fixture();
    await begin._handler(asAdult(), eligibility);
    const original = tables.provisionalChildSlots[0];
    const duplicate = { ...original, _id: "duplicate-slot" };
    tables.provisionalChildSlots.push(duplicate);
    db.insert.mockClear();

    await expect(begin._handler(asAdult(), eligibility)).rejects.toMatchObject({
      code: "provisional_slot_conflict",
    });
    await expect(current._handler(asAdult(), familyArgs)).rejects.toMatchObject({
      code: "provisional_slot_conflict",
    });
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.delete).not.toHaveBeenCalled();
    expect(tables.provisionalChildSlots).toEqual([original, duplicate]);
  });

  it("expires at the exact deadline and purges only expired records across families", async () => {
    const { asAdult, db, tables } = fixture();
    await begin._handler(asAdult(), eligibility);
    const expiredId = tables.provisionalChildSlots[0]._id;
    vi.mocked(Date.now).mockReturnValue(expiresAt - 1);
    await begin._handler(asAdult("other-owner"), secondFamilyEligibility);
    const activeSlot = tables.provisionalChildSlots[1];

    await expect(purgeExpired._handler(asAdult(null), {})).resolves.toEqual({ deletedCount: 0 });
    expect(db.delete).not.toHaveBeenCalled();
    await expect(current._handler(asAdult(), familyArgs)).resolves.toEqual({ expiresAt });

    vi.mocked(Date.now).mockReturnValue(expiresAt);
    await expect(current._handler(asAdult(), familyArgs)).resolves.toBeNull();
    expect(tables.provisionalChildSlots).toHaveLength(2);
    await expect(purgeExpired._handler(asAdult(null), {})).resolves.toEqual({ deletedCount: 1 });
    await expect(purgeExpired._handler(asAdult(null), {})).resolves.toEqual({ deletedCount: 0 });

    expect(db.delete.mock.calls).toEqual([[expiredId]]);
    expect(tables.provisionalChildSlots).toEqual([activeSlot]);
    await expect(
      current._handler(asAdult("other-owner"), { familyId: "other-family" }),
    ).resolves.toEqual({ expiresAt: expiresAt - 1 + PROVISIONAL_SLOT_TTL_MS });
    expect(tables.profiles).toEqual([]);
  });

  it("can replace an expired slot before purge runs", async () => {
    const { asAdult, tables } = fixture();
    await begin._handler(asAdult(), eligibility);
    const expiredId = tables.provisionalChildSlots[0]._id;
    vi.mocked(Date.now).mockReturnValue(expiresAt);
    const replacement = { ...eligibility, ageBand: "9-10" };
    const renewedExpiry = expiresAt + PROVISIONAL_SLOT_TTL_MS;

    await expect(begin._handler(asAdult(), replacement)).resolves.toEqual({
      expiresAt: renewedExpiry,
    });
    await purgeExpired._handler(asAdult(null), {});
    await expect(current._handler(asAdult(), familyArgs)).resolves.toEqual({
      expiresAt: renewedExpiry,
    });

    expect(tables.provisionalChildSlots).toEqual([
      expect.objectContaining({ ...replacement, createdAt: expiresAt, expiresAt: renewedExpiry }),
    ]);
    expect(tables.provisionalChildSlots[0]._id).not.toBe(expiredId);
    expect(tables.profiles).toEqual([]);
  });

  it.each([
    [null, "authentication_required"],
    ["disabled", "adult_not_registered"],
    ["other-owner", "membership_missing"],
    ["guardian", "capability_denied"],
    ["approved", "capability_denied"],
    ["revoked", "membership_inactive"],
  ])("denies %s before either endpoint accesses an existing slot", async (adult, code) => {
    const { asAdult, db } = fixture();
    await begin._handler(asAdult(), eligibility);
    db.query.mockClear();
    db.insert.mockClear();

    await expect(begin._handler(asAdult(adult), eligibility)).rejects.toMatchObject({ code });
    await expect(current._handler(asAdult(adult), familyArgs)).rejects.toMatchObject({ code });
    expect(db.query).not.toHaveBeenCalledWith("provisionalChildSlots");
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.delete).not.toHaveBeenCalled();
  });

  it("denies an inactive family before reading its existing slot", async () => {
    const { asAdult, db, tables } = fixture();
    await begin._handler(asAdult(), eligibility);
    tables.families[0].status = "deleting";
    db.query.mockClear();
    db.insert.mockClear();

    await expect(begin._handler(asAdult(), eligibility)).rejects.toMatchObject({
      code: "family_missing",
    });
    await expect(current._handler(asAdult(), familyArgs)).rejects.toMatchObject({
      code: "family_missing",
    });
    expect(db.query).not.toHaveBeenCalledWith("provisionalChildSlots");
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.delete).not.toHaveBeenCalled();
  });

  it("denies the owner after their membership is revoked", async () => {
    const { asAdult, db, tables } = fixture();
    await begin._handler(asAdult(), eligibility);
    tables.familyMembers[0].status = "revoked";
    db.query.mockClear();
    db.insert.mockClear();

    await expect(begin._handler(asAdult(), eligibility)).rejects.toThrow(
      "family_owner_invariant_broken",
    );
    await expect(current._handler(asAdult(), familyArgs)).rejects.toThrow(
      "family_owner_invariant_broken",
    );
    expect(db.query).not.toHaveBeenCalledWith("provisionalChildSlots");
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.delete).not.toHaveBeenCalled();
  });

  it("denies reads and retries for an unsupported live slot version", async () => {
    const { asAdult, db, tables } = fixture();
    await begin._handler(asAdult(), eligibility);
    tables.provisionalChildSlots[0].schemaVersion = PROVISIONAL_SLOT_VERSION + 1;

    await expect(begin._handler(asAdult(), eligibility)).rejects.toMatchObject({
      code: "provisional_slot_version_invalid",
    });
    await expect(current._handler(asAdult(), familyArgs)).rejects.toMatchObject({
      code: "provisional_slot_version_invalid",
    });
    expect(db.insert).toHaveBeenCalledTimes(1);
    expect(db.delete).not.toHaveBeenCalled();
  });

  it.each([{ jurisdiction: "us" }, { jurisdiction: "USA" }, { ageBand: "11-12" }])(
    "rejects malformed eligibility %j without writes",
    async (changes) => {
      const { asAdult, db } = fixture();

      await expect(begin._handler(asAdult(), { ...eligibility, ...changes })).rejects.toMatchObject(
        {
          code: "provisional_slot_eligibility_invalid",
        },
      );
      expect(db.query).not.toHaveBeenCalledWith("provisionalChildSlots");
      expect(db.insert).not.toHaveBeenCalled();
      expect(db.delete).not.toHaveBeenCalled();
    },
  );

  it.each(["production", "staging", undefined])(
    "denies public slot creation outside development/test with exact safe data (%s)",
    async (environment) => {
      vi.stubEnv("APP_ENV", environment);
      const { asAdult, db, tables } = fixture();

      const failure = await rejection(() => begin._handler(asAdult(), eligibility));
      expect(failure).toBeInstanceOf(ConvexError);
      expect(failure).not.toBeInstanceOf(DomainError);
      const denied = failure as ConvexError<{ code: string }>;

      expect(denied.name).toBe("ConvexError");
      expect(denied.data).toStrictEqual({ code: "provisional_slot_environment_denied" });
      expect(Object.keys(denied.data)).toStrictEqual(["code"]);
      // Hosted serialization carries only the allowlisted code, never the raw domain message,
      // family id, owner id, or eligibility details.
      expect(JSON.parse(JSON.stringify(denied))).toStrictEqual({
        name: "ConvexError",
        data: { code: "provisional_slot_environment_denied" },
      });
      expect(JSON.stringify(denied)).not.toContain("family");
      expect(JSON.stringify(denied)).not.toContain("owner");
      expect(denied.message).not.toContain("family");
      expect(denied.message).not.toContain("owner");
      expect(db.query).not.toHaveBeenCalledWith("provisionalChildSlots");
      expect(db.insert).not.toHaveBeenCalled();
      expect(db.delete).not.toHaveBeenCalled();
      expect(tables.provisionalChildSlots).toEqual([]);
    },
  );

  it.each([
    [null, "authentication_required"],
    ["guardian", "capability_denied"],
  ])("keeps authorization ahead of the environment denial for %s", async (adult, code) => {
    vi.stubEnv("APP_ENV", "production");
    const { asAdult, db, tables } = fixture();

    const failure = await rejection(() => begin._handler(asAdult(adult), eligibility));
    expect(failure).toBeInstanceOf(DomainError);
    expect(failure).not.toBeInstanceOf(ConvexError);
    expect(failure).toMatchObject({ code });
    expect(db.query).not.toHaveBeenCalledWith("provisionalChildSlots");
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.delete).not.toHaveBeenCalled();
    expect(tables.provisionalChildSlots).toEqual([]);
  });

  it("rejects both named profile entry points before production consent is available", async () => {
    vi.stubEnv("APP_ENV", "production");
    const { asAdult, db } = fixture();
    const profile = { displayName: "Synthetic", ageBand: "6-8" };

    await expect(createMine._handler(asAdult(), profile)).rejects.toThrow(
      "consent_first_profile_creation_not_implemented",
    );
    await expect(createProfile._handler(asAdult(), profile)).rejects.toThrow(
      "consent_first_profile_creation_not_implemented",
    );
    expect(db.insert).not.toHaveBeenCalled();
  });
});
