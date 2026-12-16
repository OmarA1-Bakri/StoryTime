import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  FAMILY_ID,
  GUARDIAN_ID,
  OTHER_ID,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  type Fixture,
  type Row,
  type TestContext,
} from "./fixtures/invitationDb";

type Mode = "request" | "receipt";
type Authority = {
  adult: Row;
  device: Row;
  environment: "development" | "test";
  family: Row;
  profile: Row;
};

const { resolveProfileDeletionAuthority } = await vi.importActual<{
  resolveProfileDeletionAuthority: (
    ctx: TestContext,
    profileId: string,
    mode: Mode,
  ) => Promise<Authority | null>;
}>("../../../convex/lib/profileDeletionAuthority");

const issuer = "https://synthetic.example";
const ownerSession = "sess_Owner";
const guardianSession = "sess_Guardian";
const otherSession = "sess_Other";

function sessionHash(sid: string) {
  return createHash("sha256")
    .update(JSON.stringify([issuer, sid]))
    .digest("hex");
}

function device(adultUserId: string, sid: string): Row {
  return {
    _id: `device-${adultUserId}`,
    adultUserId,
    environment: "test",
    sessionBindingHash: sessionHash(sid),
    status: "active",
  };
}

function setup() {
  const fixture = createInvitationFixture({
    trustedDevices: [
      device(OWNER_ID, ownerSession),
      device(GUARDIAN_ID, guardianSession),
      device(OTHER_ID, otherSession),
    ],
  });
  fixture.tables.familyMembers[1].canInviteApprovedAdults = false;
  return fixture;
}

function resolve(fixture: Fixture, mode: Mode, profileId = PROFILE_ID, adultId = GUARDIAN_ID) {
  const sid =
    adultId === OWNER_ID ? ownerSession : adultId === GUARDIAN_ID ? guardianSession : otherSession;
  return resolveProfileDeletionAuthority(
    fixture.asAdult(adultId, { issuer, sid }),
    profileId,
    mode,
  );
}

beforeEach(() => vi.stubEnv("APP_ENV", "test"));
afterEach(() => vi.unstubAllEnvs());

describe.each(["request", "receipt"] as const)("profile deletion %s authority", (mode) => {
  let fixture: Fixture;

  beforeEach(() => {
    fixture = setup();
    if (mode === "receipt") {
      for (const profile of fixture.tables.profiles) profile.status = "archived";
    }
  });

  it("denies a guardian without an assignment and leaves the sibling inaccessible", async () => {
    await expect(resolve(fixture, mode, SECOND_PROFILE_ID)).resolves.toBeNull();
    fixture.tables.familyProfileAssignments = [];
    await expect(resolve(fixture, mode)).resolves.toBeNull();
  });

  it.each([
    ["revoked guardian", "familyMembers", 1, { status: "revoked" }],
    ["revoked assignment", "familyProfileAssignments", 0, { status: "revoked" }],
    [
      "assigned approved adult with replay permission",
      "familyMembers",
      1,
      { role: "approved_adult" },
    ],
    ["disabled guardian", "users", 1, { identityStatus: "disabled" }],
    ["disabled owner", "users", 0, { status: "disabled" }],
    ["revoked device", "trustedDevices", 1, { status: "revoked" }],
    ["inactive family", "families", 0, { status: "archived" }],
    ["mismatched owner", "profiles", 0, { ownerUserId: OTHER_ID }],
    ["mismatched assignment tenant", "familyProfileAssignments", 0, { familyId: "foreign-family" }],
    ["missing tenant", "profiles", 0, { familyId: undefined }],
    ["legacy profile", "profiles", 0, { tenantMigrationVersion: undefined }],
    ["unknown membership version", "familyMembers", 1, { policyVersion: 2 }],
    ["unknown assignment version", "familyProfileAssignments", 0, { schemaVersion: 2 }],
    ["deleted profile", "profiles", 0, { status: "deleted" }],
  ] as const)("denies %s", async (_case, table, index, changes) => {
    fixture.tables.familyProfileAssignments[0].replayPermitted = true;
    Object.assign(fixture.tables[table][index], changes);
    await expect(resolve(fixture, mode)).resolves.toBeNull();
  });

  it("denies child mode on the bound device before reading the profile", async () => {
    fixture.tables.childModeLocks = [
      { _id: "locked-child-mode", userId: GUARDIAN_ID, sessionHash: sessionHash(guardianSession) },
    ];
    await expect(resolve(fixture, mode)).resolves.toBeNull();
    expect(fixture.db.calls.get).not.toContain(PROFILE_ID);
  });

  it("denies ambiguous owner and profile-assignment records", async () => {
    const [owner] = fixture.tables.familyMembers;
    fixture.tables.familyMembers.push({ ...owner, _id: "duplicate-owner" });
    await expect(resolve(fixture, mode)).resolves.toBeNull();
    fixture.tables.familyMembers.pop();
    const [assignment] = fixture.tables.familyProfileAssignments;
    fixture.tables.familyProfileAssignments.push({ ...assignment, _id: "duplicate-assignment" });
    await expect(resolve(fixture, mode)).resolves.toBeNull();
  });

  it("denies an unauthenticated session and a legacy-only guardian", async () => {
    await expect(
      resolveProfileDeletionAuthority(fixture.asAdult(null), PROFILE_ID, mode),
    ).resolves.toBeNull();
    await expect(resolve(fixture, mode, PROFILE_ID, OTHER_ID)).resolves.toBeNull();
  });

  it("denies a missing profile and the opposite mode's lifecycle state", async () => {
    await expect(resolve(fixture, mode, "missing-profile")).resolves.toBeNull();
    fixture.tables.profiles[0].status = mode === "request" ? "archived" : "active";
    await expect(resolve(fixture, mode)).resolves.toBeNull();
  });

  it("resolves exact authority for the assigned guardian without delegation or stored proof", async () => {
    const before = fixture.snapshot();
    await expect(resolve(fixture, mode)).resolves.toStrictEqual({
      adult: fixture.tables.users[1],
      device: fixture.tables.trustedDevices[1],
      environment: "test",
      family: fixture.tables.families[0],
      profile: fixture.tables.profiles[0],
    });
    expect(fixture.snapshot()).toStrictEqual(before);
    const { insert, patch, replace, delete: removed } = fixture.db.calls;
    expect([...insert, ...patch, ...replace, ...removed]).toEqual([]);
  });

  it("resolves the canonical owner for either sibling without an assignment", async () => {
    for (const profileId of [PROFILE_ID, SECOND_PROFILE_ID]) {
      await expect(resolve(fixture, mode, profileId, OWNER_ID)).resolves.toMatchObject({
        adult: { _id: OWNER_ID },
        family: { _id: FAMILY_ID },
        profile: { _id: profileId },
      });
    }
  });
});
