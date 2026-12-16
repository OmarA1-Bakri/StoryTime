import { afterEach, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  FAMILY_ID,
  INVITED_ID,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  type Row,
  type TestContext,
} from "./fixtures/invitationDb";

type Scope = { familyId: string; profileId: string; environment: string };
type Removal = { state: "pending" | "verified" | "blocked" };

const { removeProfileInvitationPage } = await vi.importActual<{
  removeProfileInvitationPage: (
    ctx: TestContext,
    job: Scope,
    timestamp: number,
  ) => Promise<Removal>;
}>("../../../convex/lib/profileInvitationCleanup");

const job = { familyId: FAMILY_ID, profileId: PROFILE_ID, environment: "test" };

function invitation(id: string, overrides: Partial<Row> = {}): Row {
  return {
    _id: id,
    ...job,
    invitedUserId: INVITED_ID,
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

function setup(invitations: Row[]) {
  const fixture = createInvitationFixture({ invitations });
  fixture.tables.profiles.find(({ _id }) => _id === PROFILE_ID)!.status = "archived";
  return {
    ...fixture,
    remove: (timestamp = ISSUED_AT, scope = job) =>
      fixture.runMutation(() =>
        removeProfileInvitationPage(fixture.asAdult(null), scope, timestamp),
      ),
  };
}

function headRead(limit: number) {
  return {
    table: "invitations",
    index: "by_profile_status",
    limit,
    filters: [
      { field: "profileId", op: "eq", value: PROFILE_ID },
      { field: "status", op: "eq", value: "pending" },
    ],
  };
}

function auditFor(id: string, status: "revoked" | "expired", createdAt = ISSUED_AT) {
  return {
    table: "auditLogs",
    value: {
      action: `invitation.${status}`,
      targetType: "invitation",
      targetId: id,
      metadata: { role: "approved_adult", status },
      createdAt,
    },
  };
}

function expectNoWrites(fixture: ReturnType<typeof setup>) {
  expect(fixture.db.calls.patch).toEqual([]);
  expect(fixture.db.calls.insert).toEqual([]);
  expect(fixture.db.calls.replace).toEqual([]);
  expect(fixture.db.calls.delete).toEqual([]);
}

afterEach(() => vi.restoreAllMocks());

it.each([
  { environment: undefined },
  { environment: "development" },
  { familyId: "other-family" },
  { version: 0 },
  { version: Number.MAX_SAFE_INTEGER },
  { policyVersion: 2 },
  { role: "guardian" },
  { tokenHash: "malformed" },
  { expiresAt: -1 },
])("blocks the whole page on unresolved stored evidence %j", async (overrides) => {
  const fixture = setup([invitation("valid"), invitation("unresolved", overrides)]);
  const before = fixture.snapshot();

  expect(await fixture.remove()).toEqual({ state: "blocked" });
  expect(fixture.snapshot()).toStrictEqual(before);
  expectNoWrites(fixture);
});

it.each([
  ["missing", null],
  ["different row ID", { _id: "other-invitation" }],
  ["stale version", { version: 4 }],
  ["wrong profile", { profileId: SECOND_PROFILE_ID }],
  ["wrong family", { familyId: "other-family" }],
  ["wrong environment", { environment: "development" }],
  ["unbound environment", { environment: undefined }],
  ["wrong recipient", { invitedUserId: OTHER_ID }],
  ["wrong issuer", { invitedByUserId: OTHER_ID }],
  ["changed expiry", { expiresAt: ISSUED_AT }],
  ["terminal", { status: "accepted" }],
] as const)("blocks the whole page when the re-read is %s", async (_, overrides) => {
  const fixture = setup([invitation("valid"), invitation("changed")]);
  const get = fixture.db.get;
  vi.spyOn(fixture.db, "get").mockImplementation(async (id) => {
    const row = await get(id);
    return id === "changed" && row ? overrides && { ...row, ...overrides } : row;
  });
  const before = fixture.snapshot();

  expect(await fixture.remove()).toEqual({ state: "blocked" });
  expect(fixture.snapshot()).toStrictEqual(before);
  expectNoWrites(fixture);
});

it("rejects invalid timestamps and production scope before reading invitations", async () => {
  const fixture = setup([invitation("valid")]);

  expect(await fixture.remove(-1)).toEqual({ state: "blocked" });
  expect(await fixture.remove(1.5)).toEqual({ state: "blocked" });
  expect(await fixture.remove(ISSUED_AT, { ...job, environment: "production" })).toEqual({
    state: "blocked",
  });
  expect(fixture.db.calls.take).toEqual([]);
  expect(fixture.db.calls.get).toEqual([]);
  expectNoWrites(fixture);
});

it("reconciles only scoped pending invitations, preserving siblings, terminal rows and receipts", async () => {
  const awaiting = invitation("awaiting", { replacedInvitationId: "superseded" });
  const atExpiry = invitation("at-expiry", { expiresAt: ISSUED_AT });
  const pastExpiry = invitation("past-expiry", { expiresAt: ISSUED_AT - 1 });
  const fixture = setup([
    awaiting,
    atExpiry,
    pastExpiry,
    invitation("sibling", { profileId: SECOND_PROFILE_ID }),
    invitation("accepted", {
      status: "accepted",
      acceptedMembershipId: "shared-membership",
      acceptedAssignmentId: "accepted-assignment",
    }),
    ...["declined", "revoked", "expired", "superseded"].map((status) =>
      invitation(status, { status }),
    ),
  ]);
  fixture.tables.invitationCommandReceipts = [{ _id: "receipt", invitationId: awaiting._id }];
  const expected = fixture.snapshot();
  expected.invitations[0] = {
    ...expected.invitations[0],
    status: "revoked",
    revokedAt: ISSUED_AT,
    updatedAt: ISSUED_AT,
    version: 4,
  };
  for (const row of expected.invitations.slice(1, 3)) {
    Object.assign(row, {
      status: "expired",
      expiredAt: ISSUED_AT,
      updatedAt: ISSUED_AT,
      version: 4,
    });
  }

  expect(await fixture.remove()).toEqual({ state: "verified" });
  expected.auditLogs = fixture.tables.auditLogs;
  expect(fixture.snapshot()).toStrictEqual(expected);
  expect(fixture.db.calls.get).toEqual([awaiting._id, atExpiry._id, pastExpiry._id]);
  expect(fixture.db.calls.take).toEqual([headRead(16), headRead(1)]);
  expect(fixture.db.calls.insert.map(({ table, value }) => ({ table, value }))).toStrictEqual([
    auditFor(awaiting._id, "revoked"),
    auditFor(atExpiry._id, "expired"),
    auditFor(pastExpiry._id, "expired"),
  ]);
});

it("drains bounded pending heads after a lost acknowledgement without duplicate audits", async () => {
  const rows = Array.from({ length: 17 }, (_, index) => invitation(`pending-${index}`));
  const fixture = setup(rows);

  expect(await fixture.remove()).toEqual({ state: "pending" });
  const firstPage = rows.slice(0, 16);
  expect(fixture.db.calls.patch.map(({ id }) => id)).toEqual(firstPage.map(({ _id }) => _id));
  expect(await fixture.remove(ISSUED_AT + 1)).toEqual({ state: "verified" });
  const committed = fixture.snapshot();
  expect(await fixture.remove(ISSUED_AT + 2)).toEqual({ state: "verified" });
  expect(fixture.snapshot()).toStrictEqual(committed);
  expect(fixture.db.calls.patch).toHaveLength(17);
  expect(fixture.db.calls.take).toEqual([
    headRead(16),
    headRead(1),
    headRead(16),
    headRead(1),
    headRead(16),
  ]);
  expect(fixture.db.calls.insert.map(({ table, value }) => ({ table, value }))).toStrictEqual([
    ...firstPage.map(({ _id }) => auditFor(_id, "revoked")),
    auditFor(rows[16]._id, "expired", ISSUED_AT + 1),
  ]);
});

it("rolls back the page and retries after an audit write fails", async () => {
  const fixture = setup([invitation("first"), invitation("second")]);
  const before = fixture.snapshot();
  const insert = fixture.db.insert;
  const audit = vi.spyOn(fixture.db, "insert").mockImplementation(async (table, value) => {
    if (value.targetId === "second") throw new Error("Synthetic audit failure");
    return insert(table, value);
  });

  await expect(fixture.remove()).rejects.toThrow("Synthetic audit failure");
  expect(fixture.snapshot()).toStrictEqual(before);
  audit.mockRestore();
  expect(await fixture.remove(ISSUED_AT + 1)).toEqual({ state: "verified" });
  expect(fixture.tables.auditLogs).toHaveLength(2);
  expect(fixture.tables.invitations.map(({ version, status }) => [version, status])).toEqual([
    [4, "expired"],
    [4, "expired"],
  ]);
});
