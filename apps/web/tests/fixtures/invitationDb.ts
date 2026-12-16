import {
  DEFAULT_INVITATION_TTL_MS,
  FAMILY_ACCESS_POLICY_VERSION,
  FAMILY_CONFIG_VERSION,
  FAMILY_MEMBER_SCHEMA_VERSION,
  FAMILY_MEMBERSHIP_MIGRATION_VERSION,
  FAMILY_PROFILE_ASSIGNMENT_SCHEMA_VERSION,
  FAMILY_SCHEMA_VERSION,
  FAMILY_TENANT_MIGRATION_VERSION,
} from "@storytime/validators";

/**
 * Deterministic in-memory fixture for the synthetic ST-104 invitation boundary.
 *
 * The shape mirrors the canonical Convex tables used by the real handlers: one active family
 * owner, one delegated guardian assigned to a profile, an active internal invitee, an unrelated
 * active adult, a disabled adult, and one untouched legacy access grant. Tests call the real
 * handlers and transaction helpers with this context and inspect the resulting rows.
 */

export type Row = {
  _id: string;
  _creationTime?: number;
} & Record<string, unknown>;
export type Tables = Record<string, Row[]>;
export type Identity = ({ subject: string } & Record<string, unknown>) | null;

export const ISSUED_AT = Date.UTC(2026, 0, 1, 12, 0, 0);
export const INVITATION_TTL_MS = DEFAULT_INVITATION_TTL_MS;
export const INVITATION_EXPIRES_AT = ISSUED_AT + INVITATION_TTL_MS;

export const OWNER_ID = "user-owner";
export const GUARDIAN_ID = "user-guardian";
export const INVITED_ID = "user-invited";
export const OTHER_ID = "user-other";
export const STRANGER_ID = "user-stranger";
export const DISABLED_ID = "user-disabled";
export const FAMILY_ID = "family";
export const PROFILE_ID = "profile";
export const SECOND_PROFILE_ID = "second-profile";
export const LEGACY_GRANT_ID = "grant-legacy";

export const OWNER_MEMBERSHIP_ID = "membership-owner";
export const GUARDIAN_MEMBERSHIP_ID = "membership-guardian";
export const GUARDIAN_ASSIGNMENT_ID = "assignment-guardian";

const SUBJECT_SUFFIX = "-subject";

export function identityFor(
  userId: string,
  claims: Record<string, unknown> = {},
): Exclude<Identity, null> {
  return { subject: `${userId}${SUBJECT_SUFFIX}`, ...claims };
}

export function user(userId: string, status: "active" | "disabled" = "active"): Row {
  return {
    _id: userId,
    authSubject: `${userId}${SUBJECT_SUFFIX}`,
    authProvider: "clerk",
    role: "adult",
    status,
    identityStatus: status,
    createdAt: ISSUED_AT - 10_000,
    updatedAt: ISSUED_AT - 10_000,
  };
}

export function family(): Row {
  return {
    _id: FAMILY_ID,
    ownerUserId: OWNER_ID,
    status: "active",
    regionKey: "local",
    configVersion: FAMILY_CONFIG_VERSION,
    schemaVersion: FAMILY_SCHEMA_VERSION,
    creationRequestId: "synthetic-family-create",
    origin: "created",
    createdAt: ISSUED_AT - 10_000,
    updatedAt: ISSUED_AT - 10_000,
  };
}

export function membership(options: {
  id: string;
  adultUserId: string;
  role: "owner" | "guardian" | "approved_adult";
  status?: "active" | "revoked";
  canInviteApprovedAdults?: boolean;
}): Row {
  return {
    _id: options.id,
    familyId: FAMILY_ID,
    adultUserId: options.adultUserId,
    role: options.role,
    status: options.status ?? "active",
    canInviteApprovedAdults:
      options.canInviteApprovedAdults ?? (options.role === "owner" || options.role === "guardian"),
    schemaVersion: FAMILY_MEMBER_SCHEMA_VERSION,
    policyVersion: FAMILY_ACCESS_POLICY_VERSION,
    migrationVersion: FAMILY_MEMBERSHIP_MIGRATION_VERSION,
    source: "created",
    createdByUserId: OWNER_ID,
    createdAt: ISSUED_AT - 10_000,
    updatedAt: ISSUED_AT - 10_000,
  };
}

export function profile(profileId = PROFILE_ID): Row {
  return {
    _id: profileId,
    familyId: FAMILY_ID,
    tenantMigrationVersion: FAMILY_TENANT_MIGRATION_VERSION,
    ownerUserId: OWNER_ID,
    displayName: profileId === PROFILE_ID ? "Ada" : "Bea",
    ageBand: "6-8",
    replayAllowedForProfile: true,
    status: "active",
    createdAt: ISSUED_AT - 10_000,
    updatedAt: ISSUED_AT - 10_000,
  };
}

export function assignment(options: {
  id: string;
  profileId?: string;
  memberId: string;
  status?: "active" | "revoked";
}): Row {
  return {
    _id: options.id,
    familyId: FAMILY_ID,
    profileId: options.profileId ?? PROFILE_ID,
    memberId: options.memberId,
    status: options.status ?? "active",
    replayPermitted: false,
    schemaVersion: FAMILY_PROFILE_ASSIGNMENT_SCHEMA_VERSION,
    source: "created",
    createdByUserId: OWNER_ID,
    createdAt: ISSUED_AT - 10_000,
    updatedAt: ISSUED_AT - 10_000,
  };
}

export function legacyGrant(): Row {
  return {
    _id: LEGACY_GRANT_ID,
    profileId: PROFILE_ID,
    adultUserId: OTHER_ID,
    role: "guardian",
    status: "active",
    invitedBy: OWNER_ID,
    createdAt: ISSUED_AT - 10_000,
    updatedAt: ISSUED_AT - 10_000,
  };
}

export type Filter = {
  field: string;
  op: "eq" | "lt" | "lte" | "gt" | "gte";
  value: unknown;
};

type IndexRange = {
  eq: (field: string, value: unknown) => IndexRange;
  lt: (field: string, value: number) => IndexRange;
  lte: (field: string, value: number) => IndexRange;
  gt: (field: string, value: number) => IndexRange;
  gte: (field: string, value: number) => IndexRange;
};

type Query = {
  withIndex: (index: string, build: (range: IndexRange) => unknown) => Query;
  order: (direction: "asc" | "desc") => Query;
  collect: () => Promise<Row[]>;
  take: (limit: number) => Promise<Row[]>;
  first: () => Promise<Row | null>;
  unique: () => Promise<Row | null>;
  paginate: (options: { numItems: number; cursor?: string | null }) => Promise<{
    page: Row[];
    isDone: boolean;
    continueCursor: string;
  }>;
};

export type Database = {
  get: (id: string) => Promise<Row | null>;
  query: (table: string) => Query;
  insert: (table: string, value: Record<string, unknown>) => Promise<string>;
  patch: (id: string, value: Record<string, unknown>) => Promise<void>;
  replace: (id: string, value: Record<string, unknown>) => Promise<void>;
  delete: (id: string) => Promise<void>;
  calls: {
    get: string[];
    take: Array<{ table: string; index?: string; filters: Filter[]; limit: number }>;
    insert: Array<{ table: string; id: string; value: Record<string, unknown> }>;
    patch: Array<{ id: string; value: Record<string, unknown> }>;
    replace: Array<{ id: string; value: Record<string, unknown> }>;
    delete: string[];
  };
};

export type TestContext = {
  db: Database;
  auth: { getUserIdentity: () => Promise<Identity> };
};

export type Fixture = {
  tables: Tables;
  db: Database;
  asAdult: (userId: string | null, claims?: Record<string, unknown>) => TestContext;
  runMutation: <Result>(run: () => Promise<Result>) => Promise<Result>;
  snapshot: () => Tables;
  rows: () => Row[];
  storedJson: () => string;
};

function matches(value: unknown, filter: Filter): boolean {
  if (filter.op === "eq") return value === filter.value;
  const left = Number(value);
  const right = Number(filter.value);
  if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
  switch (filter.op) {
    case "lt":
      return left < right;
    case "lte":
      return left <= right;
    case "gt":
      return left > right;
    case "gte":
      return left >= right;
    default:
      return false;
  }
}

function compareRows(left: Row, right: Row, fields: string[]): number {
  for (const field of fields) {
    const leftValue = left[field];
    const rightValue = right[field];
    if (leftValue === rightValue) continue;
    if (typeof leftValue === "number" && typeof rightValue === "number") {
      return leftValue - rightValue;
    }
    const leftText = String(leftValue ?? "");
    const rightText = String(rightValue ?? "");
    if (leftText !== rightText) return leftText < rightText ? -1 : 1;
  }
  return 0;
}

function createQuery(
  tables: Tables,
  table: string,
  takes: Database["calls"]["take"],
  filters: Filter[] = [],
  index?: string,
  descending = false,
): Query {
  const resolve = () =>
    (tables[table] ?? [])
      .filter((row) => filters.every((filter) => matches(row[filter.field], filter)))
      .sort((left, right) => {
        const compared = compareRows(
          left,
          right,
          filters.map((filter) => filter.field),
        );
        return descending ? -compared : compared;
      });

  const query: Query = {
    withIndex: (nextIndex, build) => {
      const nextFilters = [...filters];
      const range: IndexRange = {
        eq(field, value) {
          nextFilters.push({ field, op: "eq", value });
          return range;
        },
        lt(field, value) {
          nextFilters.push({ field, op: "lt", value });
          return range;
        },
        lte(field, value) {
          nextFilters.push({ field, op: "lte", value });
          return range;
        },
        gt(field, value) {
          nextFilters.push({ field, op: "gt", value });
          return range;
        },
        gte(field, value) {
          nextFilters.push({ field, op: "gte", value });
          return range;
        },
      };
      build(range);
      return createQuery(tables, table, takes, nextFilters, nextIndex, descending);
    },
    order: (direction) => createQuery(tables, table, takes, filters, index, direction === "desc"),
    collect: async () => resolve(),
    take: async (limit) => {
      takes.push({ table, index, filters, limit });
      return resolve().slice(0, limit);
    },
    first: async () => resolve()[0] ?? null,
    unique: async () => {
      const rows = resolve();
      if (rows.length > 1) {
        throw new Error(`expected at most one ${table} row, received ${rows.length}`);
      }
      return rows[0] ?? null;
    },
    paginate: async ({ numItems, cursor }) => {
      const rows = resolve();
      const offset = cursor ? Number(cursor) : 0;
      const page = rows.slice(offset, offset + numItems);
      const next = offset + page.length;
      return {
        page,
        isDone: next >= rows.length,
        continueCursor: String(next),
      };
    },
  };
  return query;
}

export function createInvitationFixture(
  overrides: Partial<Tables> & { now?: number } = {},
): Fixture {
  const seed: Tables = {
    users: overrides.users ?? [
      user(OWNER_ID),
      user(GUARDIAN_ID),
      user(INVITED_ID),
      user(OTHER_ID),
      user(STRANGER_ID),
      user(DISABLED_ID, "disabled"),
    ],
    families: overrides.families ?? [family()],
    familyMembers: overrides.familyMembers ?? [
      membership({ id: OWNER_MEMBERSHIP_ID, adultUserId: OWNER_ID, role: "owner" }),
      membership({
        id: GUARDIAN_MEMBERSHIP_ID,
        adultUserId: GUARDIAN_ID,
        role: "guardian",
      }),
    ],
    profiles: overrides.profiles ?? [profile(PROFILE_ID), profile(SECOND_PROFILE_ID)],
    familyProfileAssignments: overrides.familyProfileAssignments ?? [
      assignment({
        id: GUARDIAN_ASSIGNMENT_ID,
        memberId: GUARDIAN_MEMBERSHIP_ID,
      }),
    ],
    accessGrants: overrides.accessGrants ?? [legacyGrant()],
    invitations: overrides.invitations ?? [],
    auditLogs: overrides.auditLogs ?? [],
  };
  for (const [table, rows] of Object.entries(overrides)) {
    if (table === "now") continue;
    seed[table] = rows as Row[];
  }

  const tables = structuredClone(seed);
  let nextId = 0;
  let nextCreationTime = 1_000;
  let pendingMutation = Promise.resolve();
  const calls: Database["calls"] = {
    get: [],
    take: [],
    insert: [],
    patch: [],
    replace: [],
    delete: [],
  };

  const find = (id: string): Row | undefined =>
    Object.values(tables)
      .flat()
      .find((row) => row._id === id);

  const db: Database = {
    calls,
    get: async (id) => {
      calls.get.push(id);
      return find(id) ?? null;
    },
    query: (table) => createQuery(tables, table, calls.take),
    insert: async (table, value) => {
      const id = `${table}-${++nextId}`;
      calls.insert.push({ table, id, value: { ...value } });
      tables[table] = tables[table] ?? [];
      tables[table].push({ ...value, _id: id, _creationTime: nextCreationTime++ });
      return id;
    },
    patch: async (id, value) => {
      calls.patch.push({ id, value: { ...value } });
      const row = find(id);
      if (!row) throw new Error(`patch missing row ${id}`);
      for (const [key, next] of Object.entries(value)) {
        if (next === undefined) delete row[key];
        else row[key] = next;
      }
    },
    replace: async (id, value) => {
      calls.replace.push({ id, value: { ...value } });
      const row = find(id);
      if (!row) throw new Error(`replace missing row ${id}`);
      for (const key of Object.keys(row)) {
        if (key !== "_id" && key !== "_creationTime") delete row[key];
      }
      Object.assign(row, value);
    },
    delete: async (id) => {
      calls.delete.push(id);
      for (const [table, rows] of Object.entries(tables)) {
        tables[table] = rows.filter((row) => row._id !== id);
      }
    },
  };

  const fixture: Fixture = {
    tables,
    db,
    asAdult: (userId, claims = {}) => ({
      db,
      auth: {
        getUserIdentity: async () => (userId === null ? null : identityFor(userId, claims)),
      },
    }),
    runMutation: (run) => {
      const mutation = pendingMutation.then(async () => {
        const before = structuredClone(tables);
        const beforeId = nextId;
        const beforeCreationTime = nextCreationTime;
        try {
          return await run();
        } catch (error) {
          // Keep attempted calls observable even when the mutation commits no writes.
          for (const table of Object.keys(tables)) delete tables[table];
          Object.assign(tables, before);
          nextId = beforeId;
          nextCreationTime = beforeCreationTime;
          throw error;
        }
      });
      pendingMutation = mutation.then(
        () => undefined,
        () => undefined,
      );
      return mutation;
    },
    snapshot: () => structuredClone(tables),
    rows: () => Object.values(tables).flat(),
    storedJson: () => JSON.stringify(tables),
  };
  return fixture;
}

export function invitationRows(fixture: Fixture): Row[] {
  return fixture.tables.invitations ?? [];
}

export function auditRows(fixture: Fixture): Row[] {
  return fixture.tables.auditLogs ?? [];
}

export function membershipRowsFor(fixture: Fixture, adultUserId: string): Row[] {
  return (fixture.tables.familyMembers ?? []).filter((row) => row.adultUserId === adultUserId);
}

export function assignmentRowsFor(fixture: Fixture, memberId: string): Row[] {
  return (fixture.tables.familyProfileAssignments ?? []).filter((row) => row.memberId === memberId);
}

export function rowsWithTokenMaterial(fixture: Fixture, rawToken: string): Row[] {
  return fixture.rows().filter((row) => JSON.stringify(row).includes(rawToken));
}
