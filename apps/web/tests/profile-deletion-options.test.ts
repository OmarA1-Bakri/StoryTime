import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assignment,
  createInvitationFixture,
  family,
  FAMILY_ID,
  GUARDIAN_ID,
  GUARDIAN_MEMBERSHIP_ID,
  ISSUED_AT,
  membership,
  OTHER_ID,
  OWNER_ID,
  profile,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  type Fixture,
  type TestContext,
} from "./fixtures/invitationDb";

type Receipt = { status: "quarantined" | "partial"; updatedAt: number };
type Options = {
  profiles: Array<{
    profileId: string;
    familyId: string;
    displayName: string;
    role: "owner" | "guardian";
  }>;
  receipts: Array<Receipt & { profileId: string; familyId: string }>;
};

vi.mock("./_generated/server", async () => {
  const { queryGeneric } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { query: queryGeneric };
});

const { list } = await vi.importActual<{
  list: { _handler: (ctx: TestContext, args: Record<string, never>) => Promise<Options | null> };
}>("../../../convex/profileDeletionOptions");

const issuer = "https://synthetic.example";
const sessions = {
  [OWNER_ID]: "sess_Owner",
  [GUARDIAN_ID]: "sess_Guardian",
  [OTHER_ID]: "sess_Other",
};
type AdultId = keyof typeof sessions;

function sessionHash(sid: string) {
  return createHash("sha256")
    .update(JSON.stringify([issuer, sid]))
    .digest("hex");
}

function setup() {
  const fixture = createInvitationFixture({
    trustedDevices: Object.entries(sessions).map(([adultUserId, sid]) => ({
      _id: `device-${adultUserId}`,
      adultUserId,
      environment: "test",
      sessionBindingHash: sessionHash(sid),
      status: "active",
    })),
  });
  fixture.tables.familyMembers[1].canInviteApprovedAdults = false;
  return fixture;
}

const options = (fixture: Fixture, adult: AdultId | null = GUARDIAN_ID) =>
  list._handler(fixture.asAdult(adult, adult ? { issuer, sid: sessions[adult] } : {}), {});

const receiptReads = (fixture: Fixture) =>
  fixture.db.calls.take.filter(({ table }) => table === "profileDeletionJobs");

beforeEach(() => vi.stubEnv("APP_ENV", "test"));
afterEach(() => vi.unstubAllEnvs());

describe("profile deletion options", () => {
  it("lists both owner profiles and only the nondelegated guardian's assigned profile", async () => {
    const fixture = setup();
    await expect(options(fixture, OWNER_ID)).resolves.toStrictEqual({
      profiles: [
        { profileId: PROFILE_ID, familyId: FAMILY_ID, displayName: "Ada", role: "owner" },
        { profileId: SECOND_PROFILE_ID, familyId: FAMILY_ID, displayName: "Bea", role: "owner" },
      ],
      receipts: [],
    });
    await expect(options(fixture)).resolves.toStrictEqual({
      profiles: [
        { profileId: PROFILE_ID, familyId: FAMILY_ID, displayName: "Ada", role: "guardian" },
      ],
      receipts: [],
    });
    await expect(options(fixture, OTHER_ID)).resolves.toStrictEqual({ profiles: [], receipts: [] });
    expect(receiptReads(fixture)).toEqual([]);
  });

  it("preserves family context for same-name profiles across owner and guardian roles", async () => {
    const fixture = setup();
    const familyId = "other-family";
    const profileId = "other-profile";
    const memberId = "other-guardian-membership";
    fixture.tables.families.push({ ...family(), _id: familyId, ownerUserId: OTHER_ID });
    fixture.tables.familyMembers.push(
      {
        ...membership({ id: "other-owner-membership", adultUserId: OTHER_ID, role: "owner" }),
        familyId,
      },
      {
        ...membership({
          id: memberId,
          adultUserId: OWNER_ID,
          role: "guardian",
          canInviteApprovedAdults: false,
        }),
        familyId,
      },
    );
    fixture.tables.profiles.push({
      ...profile(profileId),
      familyId,
      ownerUserId: OTHER_ID,
      displayName: "Ada",
    });
    fixture.tables.familyProfileAssignments.push({
      ...assignment({ id: "other-assignment", profileId, memberId }),
      familyId,
    });

    await expect(options(fixture, OWNER_ID)).resolves.toStrictEqual({
      profiles: [
        { profileId: PROFILE_ID, familyId: FAMILY_ID, displayName: "Ada", role: "owner" },
        { profileId: SECOND_PROFILE_ID, familyId: FAMILY_ID, displayName: "Bea", role: "owner" },
        { profileId, familyId, displayName: "Ada", role: "guardian" },
      ],
      receipts: [],
    });
    await expect(options(fixture)).resolves.toStrictEqual({
      profiles: [
        { profileId: PROFILE_ID, familyId: FAMILY_ID, displayName: "Ada", role: "guardian" },
      ],
      receipts: [],
    });
  });

  it.each([
    ["unauthenticated", null, "test", false],
    ["child mode", GUARDIAN_ID, "test", true],
    ["production", GUARDIAN_ID, "production", false],
    ["preview", GUARDIAN_ID, "preview", false],
    ["unset environment", GUARDIAN_ID, undefined, false],
  ] as const)("returns null before discovery for %s", async (_name, adult, env, locked) => {
    const fixture = setup();
    vi.stubEnv("APP_ENV", env);
    if (locked) {
      fixture.tables.childModeLocks = [
        { _id: "lock", userId: adult, sessionHash: sessionHash(sessions[GUARDIAN_ID]) },
      ];
    }
    await expect(options(fixture, adult)).resolves.toBeNull();
    expect(fixture.db.calls.take.map(({ table }) => table)).not.toContain("familyMembers");
    expect(receiptReads(fixture)).toEqual([]);
  });

  it.each([
    ["approved-adult role", "familyMembers", { role: "approved_adult" }],
    ["revoked membership", "familyMembers", { status: "revoked" }],
    ["revoked assignment", "familyProfileAssignments", { status: "revoked" }],
    ["foreign assignment tenant", "familyProfileAssignments", { familyId: "foreign-family" }],
    ["foreign profile tenant", "profiles", { familyId: "foreign-family" }],
    ["foreign profile owner", "profiles", { ownerUserId: OTHER_ID }],
    ["legacy profile", "profiles", { tenantMigrationVersion: undefined }],
    ["malformed display name", "profiles", { displayName: " " }],
  ] as const)("omits %s", async (_name, table, changes) => {
    const fixture = setup();
    Object.assign(fixture.tables[table][table === "familyMembers" ? 1 : 0], changes);
    await expect(options(fixture)).resolves.toStrictEqual({ profiles: [], receipts: [] });
    expect(receiptReads(fixture)).toEqual([]);
  });

  it("projects an archived receipt without a name and reflects status and authority changes", async () => {
    const fixture = setup();
    const [archived, sibling] = fixture.tables.profiles;
    archived.status = "archived";
    sibling.status = "archived";
    fixture.tables.profileDeletionJobs = [
      {
        _id: "private-job",
        schemaVersion: 1,
        environment: "test",
        familyId: FAMILY_ID,
        profileId: PROFILE_ID,
        requestId: "aa83fecb-f2a4-4776-ad3d-3717fcb1a865",
        requestedByUserId: OWNER_ID,
        removalRequestId: "private-removal",
        status: "queued",
        createdAt: ISSUED_AT,
        updatedAt: ISSUED_AT,
      },
    ];
    fixture.tables.dataRemovalRequests = [
      {
        _id: "private-removal",
        profileId: PROFILE_ID,
        scope: "profile",
        requestedByUserId: OWNER_ID,
        requestedAt: ISSUED_AT,
        status: "requested",
      },
    ];
    await expect(options(fixture)).resolves.toStrictEqual({
      profiles: [],
      receipts: [
        { profileId: PROFILE_ID, familyId: FAMILY_ID, status: "quarantined", updatedAt: ISSUED_AT },
      ],
    });
    expect(
      receiptReads(fixture).flatMap(({ filters }) => filters.map(({ value }) => value)),
    ).toEqual([PROFILE_ID]);

    Object.assign(fixture.tables.profileDeletionJobs[0], {
      status: "partial",
      updatedAt: ISSUED_AT + 1,
    });
    await expect(options(fixture)).resolves.toStrictEqual({
      profiles: [],
      receipts: [
        { profileId: PROFILE_ID, familyId: FAMILY_ID, status: "partial", updatedAt: ISSUED_AT + 1 },
      ],
    });
    fixture.tables.dataRemovalRequests[0].profileId = SECOND_PROFILE_ID;
    await expect(options(fixture)).resolves.toStrictEqual({ profiles: [], receipts: [] });
    fixture.tables.dataRemovalRequests[0].profileId = PROFILE_ID;
    fixture.tables.familyProfileAssignments[0].status = "revoked";
    const before = receiptReads(fixture);
    await expect(options(fixture)).resolves.toStrictEqual({ profiles: [], receipts: [] });
    expect(receiptReads(fixture)).toStrictEqual(before);
  });

  it("denies duplicate guardian assignments without reading a receipt", async () => {
    const fixture = setup();
    fixture.tables.profiles[0].status = "archived";
    fixture.tables.familyProfileAssignments.push({
      ...fixture.tables.familyProfileAssignments[0],
      _id: "duplicate-assignment",
    });
    await expect(options(fixture)).resolves.toStrictEqual({ profiles: [], receipts: [] });
    expect(receiptReads(fixture)).toEqual([]);
  });

  it.each(["profiles", "familyMembers", "familyProfileAssignments"] as const)(
    "fails closed on %s discovery overflow before reading receipts",
    async (table) => {
      const fixture = setup();
      fixture.tables.profiles[0].status = "archived";
      for (let i = 0; i < 75; i += 1) {
        const id = `overflow-${i}`;
        if (table === "profiles") fixture.tables.profiles.push(profile(id));
        if (table === "familyMembers") {
          fixture.tables.familyMembers.push(
            membership({ id, adultUserId: GUARDIAN_ID, role: "guardian" }),
          );
        }
        if (table === "familyProfileAssignments") {
          fixture.tables.familyProfileAssignments.push(
            assignment({ id, memberId: GUARDIAN_MEMBERSHIP_ID }),
          );
        }
      }
      await expect(
        options(fixture, table === "profiles" ? OWNER_ID : GUARDIAN_ID),
      ).resolves.toBeNull();
      expect(receiptReads(fixture)).toEqual([]);
      expect(fixture.db.calls.take.find((call) => call.table === table)?.index).toBeDefined();
    },
  );
});
