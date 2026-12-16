import { afterEach, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  DISABLED_ID,
  FAMILY_ID,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  PROFILE_ID,
  type Row,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: convex.internalMutationGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

type Scope = { userId: string; environment: "test" | "development" };
type Removal = { state: "pending"; cursor: "" } | { state: "verified" } | { state: "blocked" };

const { removeAccountInvitationPage } = await vi.importActual<{
  removeAccountInvitationPage: (
    ctx: TestContext,
    scope: Scope,
    timestamp: number,
    cursor: string | null,
  ) => Promise<Removal>;
}>("../../../convex/lib/accountInvitationCleanup");
const { reconcileExpiredInvitations } = await vi.importActual<{
  reconcileExpiredInvitations: (ctx: TestContext) => Promise<{ expiredCount: number }>;
}>("../../../convex/lib/invitations");

const scope: Scope = { userId: DISABLED_ID, environment: "test" };
const pending = { state: "pending", cursor: "" };
const verified = { state: "verified" };
const blocked = { state: "blocked" };

function invitation(id: string, overrides: Partial<Row> = {}): Row {
  return {
    _id: id,
    environment: scope.environment,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    invitedUserId: DISABLED_ID,
    invitedByUserId: OWNER_ID,
    role: "approved_adult",
    status: "pending",
    tokenHash: "a".repeat(64),
    expiresAt: ISSUED_AT + 1,
    schemaVersion: 1,
    policyVersion: 1,
    version: 3,
    createdAt: ISSUED_AT - 100,
    updatedAt: ISSUED_AT - 100,
    ...overrides,
  };
}

function issued(id: string, overrides: Partial<Row> = {}): Row {
  return invitation(id, { invitedUserId: OTHER_ID, invitedByUserId: DISABLED_ID, ...overrides });
}

function setup(invitations: Row[]) {
  const fixture = createInvitationFixture({ invitations });
  const ctx = fixture.asAdult(null);
  return {
    ...fixture,
    remove: (cursor: string | null = null, timestamp = ISSUED_AT, job = scope) =>
      fixture.runMutation(() => removeAccountInvitationPage(ctx, job, timestamp, cursor)),
  };
}

function expectedReads(limit: number, job = scope) {
  return [
    ["by_environment_invited_user_status", "invitedUserId"],
    ["by_environment_invited_by_user_status", "invitedByUserId"],
  ].map(([index, adult]) => ({
    table: "invitations",
    index,
    limit,
    filters: [
      { field: "environment", op: "eq", value: job.environment },
      { field: adult, op: "eq", value: job.userId },
      { field: "status", op: "eq", value: "pending" },
    ],
  }));
}

function auditFor(row: Row, status: "revoked" | "expired", createdAt = ISSUED_AT) {
  return {
    table: "auditLogs",
    value: {
      action: `invitation.${status}`,
      targetType: "invitation",
      targetId: row._id,
      metadata: { role: "approved_adult", status },
      createdAt,
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("reconciles both roles and a dual-role row once, preserving history, links and grants", async () => {
  const beforeDeadline = invitation("received", { replacedInvitationId: "prior" });
  const atDeadline = issued("issued", { expiresAt: ISSUED_AT });
  const afterDeadline = invitation("dual", {
    invitedByUserId: DISABLED_ID,
    expiresAt: ISSUED_AT - 1,
  });
  const fixture = setup([
    beforeDeadline,
    atDeadline,
    afterDeadline,
    invitation("unrelated", { invitedUserId: OTHER_ID }),
    invitation("development", { environment: "development", expiresAt: ISSUED_AT }),
    issued("legacy", { environment: undefined, expiresAt: ISSUED_AT }),
    ...["accepted", "declined", "revoked", "expired", "superseded"].map((status) =>
      issued(status, { status }),
    ),
  ]);
  const expected = fixture.snapshot();
  Object.assign(expected.invitations[0], {
    status: "revoked",
    revokedAt: ISSUED_AT,
    updatedAt: ISSUED_AT,
    version: 4,
  });
  for (const row of expected.invitations.slice(1, 3)) {
    Object.assign(row, {
      status: "expired",
      expiredAt: ISSUED_AT,
      updatedAt: ISSUED_AT,
      version: 4,
    });
  }

  expect(await fixture.remove()).toEqual(verified);
  expected.auditLogs = fixture.tables.auditLogs;
  expect(fixture.snapshot()).toStrictEqual(expected);
  expect(fixture.db.calls.get).toEqual(["received", "dual", "issued"]);
  expect(fixture.db.calls.take).toEqual([...expectedReads(16), ...expectedReads(1)]);
  expect(fixture.db.calls.patch.map(({ id }) => id)).toEqual(["received", "dual", "issued"]);
  expect(fixture.db.calls.insert.map(({ table, value }) => ({ table, value }))).toStrictEqual([
    auditFor(beforeDeadline, "revoked"),
    auditFor(afterDeadline, "expired"),
    auditFor(atDeadline, "expired"),
  ]);
  expect(fixture.db.calls.delete).toEqual([]);
  expect(fixture.db.calls.replace).toEqual([]);
});

it("drains both bounded heads across retries and applies expiry at each page's server time", async () => {
  const received = Array.from({ length: 17 }, (_, index) => invitation(`received-${index}`));
  const sent = Array.from({ length: 33 }, (_, index) => issued(`issued-${index}`));
  const fixture = setup([...received, ...sent]);

  expect(await fixture.remove()).toEqual(pending);
  const first = [...received.slice(0, 16), ...sent.slice(0, 16)];
  expect(fixture.db.calls.patch.map(({ id }) => id)).toEqual(first.map((row) => row._id));

  // The first page committed but its acknowledgement was lost.
  expect(await fixture.remove(null, ISSUED_AT + 1)).toEqual(pending);
  expect(await fixture.remove("", ISSUED_AT + 2)).toEqual(verified);
  const after = fixture.snapshot();
  expect(await fixture.remove("", ISSUED_AT + 3)).toEqual(verified);
  expect(fixture.snapshot()).toStrictEqual(after);
  expect(fixture.db.calls.patch).toHaveLength(50);
  expect(fixture.db.calls.insert.map(({ table, value }) => ({ table, value }))).toStrictEqual([
    ...first.map((row) => auditFor(row, "revoked")),
    ...[received[16], ...sent.slice(16, 32)].map((row) => auditFor(row, "expired", ISSUED_AT + 1)),
    auditFor(sent[32], "expired", ISSUED_AT + 2),
  ]);
  expect(fixture.db.calls.take).toEqual([
    ...expectedReads(16),
    ...expectedReads(1),
    ...expectedReads(16),
    ...expectedReads(1),
    ...expectedReads(16),
    ...expectedReads(1),
    ...expectedReads(16),
  ]);
});

it.each(["cleanup", "expiry"])("preserves canonical expiry when %s runs first", async (first) => {
  vi.useFakeTimers();
  vi.setSystemTime(ISSUED_AT);
  const scoped = invitation("scoped", { expiresAt: ISSUED_AT });
  const legacy = issued("legacy", { environment: undefined, expiresAt: ISSUED_AT });
  const fixture = setup([scoped, legacy]);
  const expire = () =>
    fixture.runMutation(() => reconcileExpiredInvitations(fixture.asAdult(null)));
  if (first === "cleanup") {
    expect(await fixture.remove()).toEqual(verified);
    expect(fixture.tables.invitations[1]).toStrictEqual(legacy);
    expect(await expire()).toEqual({ expiredCount: 1 });
  } else {
    expect(await expire()).toEqual({ expiredCount: 2 });
    expect(await fixture.remove()).toEqual(verified);
  }
  expect(fixture.db.calls.patch.map(({ id }) => id)).toEqual(["scoped", "legacy"]);
  expect(fixture.db.calls.insert.map(({ table, value }) => ({ table, value }))).toStrictEqual([
    auditFor(scoped, "expired"),
    auditFor(legacy, "expired"),
  ]);
});

it.each([
  { version: 0 },
  { version: 1.5 },
  { version: Number.MAX_SAFE_INTEGER },
  { role: "guardian" },
  { policyVersion: 2 },
  { tokenHash: "malformed" },
  { expiresAt: -1 },
])("blocks both pages before any writes for malformed state %j", async (overrides) => {
  const fixture = setup([invitation("valid"), issued("invalid", overrides)]);
  const before = fixture.snapshot();
  expect(await fixture.remove()).toEqual(blocked);
  expect(fixture.snapshot()).toStrictEqual(before);
  expect(fixture.db.calls.patch).toEqual([]);
  expect(fixture.db.calls.insert).toEqual([]);
});

it.each([
  ["missing", null],
  ["stale version", { version: 4 }],
  ["wrong recipient", { invitedUserId: OWNER_ID }],
  ["wrong issuer", { invitedByUserId: OTHER_ID }],
  ["wrong environment", { environment: "development" }],
  ["unbound environment", { environment: undefined }],
  ["terminal", { status: "accepted" }],
] as const)("blocks both pages when the re-read is %s", async (_, overrides) => {
  const fixture = setup([invitation("valid"), issued("changed")]);
  const get = fixture.db.get;
  vi.spyOn(fixture.db, "get").mockImplementation(async (id) => {
    const row = await get(id);
    return id === "changed" && row ? overrides && { ...row, ...overrides } : row;
  });
  const before = fixture.snapshot();
  expect(await fixture.remove()).toEqual(blocked);
  expect(fixture.snapshot()).toStrictEqual(before);
  expect(fixture.db.calls.patch).toEqual([]);
  expect(fixture.db.calls.insert).toEqual([]);
});

it("checks each index result against its specific role even for a duplicate row", async () => {
  const received = invitation("received");
  const fixture = setup([received]);
  const query = fixture.db.query;
  vi.spyOn(fixture.db, "query").mockImplementation((table) => {
    const result = query(table);
    return {
      ...result,
      withIndex(index, build) {
        const indexed = result.withIndex(index, build);
        return index === "by_environment_invited_by_user_status"
          ? { ...indexed, take: async () => [received] }
          : indexed;
      },
    };
  });
  const before = fixture.snapshot();
  expect(await fixture.remove()).toEqual(blocked);
  expect(fixture.snapshot()).toStrictEqual(before);
  expect(fixture.db.calls.patch).toEqual([]);
  expect(fixture.db.calls.insert).toEqual([]);
});

it("rejects an unexpected cursor or timestamp before any reads and supports development scope", async () => {
  const fixture = setup([
    invitation("test"),
    issued("development", { environment: "development" }),
  ]);
  expect(await fixture.remove("opaque")).toEqual(blocked);
  expect(await fixture.remove(null, -1)).toEqual(blocked);
  expect(fixture.db.calls.take).toEqual([]);
  expect(fixture.db.calls.get).toEqual([]);
  expect(fixture.db.calls.patch).toEqual([]);
  expect(fixture.db.calls.insert).toEqual([]);

  const development: Scope = { ...scope, environment: "development" };
  expect(await fixture.remove(null, ISSUED_AT, development)).toEqual(verified);
  expect(fixture.db.calls.take).toEqual([
    ...expectedReads(16, development),
    ...expectedReads(1, development),
  ]);
  expect(fixture.db.calls.patch.map(({ id }) => id)).toEqual(["development"]);
});

it("rolls back every transition and audit on a failed audit write, then retries", async () => {
  const first = invitation("first");
  const second = issued("second");
  const fixture = setup([first, second]);
  const before = fixture.snapshot();
  const insert = fixture.db.insert;
  const audit = vi.spyOn(fixture.db, "insert").mockImplementation(async (table, value) => {
    if (value.targetId === second._id) throw new Error("Synthetic audit failure");
    return insert(table, value);
  });
  await expect(fixture.remove()).rejects.toThrow("Synthetic audit failure");
  expect(fixture.snapshot()).toStrictEqual(before);
  expect(fixture.db.calls.patch).toHaveLength(2);
  expect(fixture.db.calls.insert).toHaveLength(1);

  audit.mockRestore();
  expect(await fixture.remove(null, ISSUED_AT + 1)).toEqual(verified);
  expect(fixture.tables.invitations.map(({ status, version }) => ({ status, version }))).toEqual([
    { status: "expired", version: 4 },
    { status: "expired", version: 4 },
  ]);
  expect(fixture.tables.auditLogs.map(({ _id, _creationTime, ...value }) => value)).toStrictEqual([
    auditFor(first, "expired", ISSUED_AT + 1).value,
    auditFor(second, "expired", ISSUED_AT + 1).value,
  ]);
});
