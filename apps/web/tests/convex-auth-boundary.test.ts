import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createCallFixture } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  OWNER_ID,
  PROFILE_ID,
  type Database,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: convex.internalMutationGeneric,
    internalQuery: convex.internalQueryGeneric,
  };
});

const { reserveRecordedChapter } = await vi.importActual<{
  reserveRecordedChapter: {
    isInternal?: boolean;
    _handler: (ctx: { db: Database }, args: { callId: string }) => Promise<boolean>;
  };
}>("../../../convex/chapterCredits");

const repositoryRoot = new URL("../../../", import.meta.url);
const publicActorBoundaries = [
  "convex/profileInvites.ts",
  "convex/profileMembers.ts",
  "convex/profiles.ts",
  "convex/joinInfo.ts",
  "convex/sessionOps.ts",
];

function source(relativePath: string) {
  return readFileSync(new URL(relativePath, repositoryRoot), "utf8");
}

describe("Convex authenticated-actor boundary", () => {
  it.each(publicActorBoundaries)("%s does not accept a caller-selected acting user", (file) => {
    expect(source(file)).not.toMatch(
      /\b(requesterUserId|requestedByUserId|ownerUserId|userId)\s*:\s*v\.id\("users"\)/,
    );
  });

  it("does not retain the legacy caller-selected grant guard", () => {
    expect(source("convex/guards.ts")).not.toContain("requireGrant");
    expect(source("convex/guards.ts")).not.toContain("isImplicitOwner");
  });

  it("does not infer parental consent from the acting adult", () => {
    const guards = source("convex/guards.ts");
    expect(guards).not.toContain('.query("consentRecords")');
    expect(guards).not.toContain("hasVerifiedRecordForUser");
    expect(guards).toContain("consentVerified: gates.consentVerified");
  });

  it("requires an active, current-version profile tenant", () => {
    const guards = source("convex/guards.ts");
    expect(guards).toContain("familyTenantMetadataSchema.parse(family)");
    expect(guards).toContain('profile.status === "active"');
    expect(guards).toContain("profile.tenantMigrationVersion === FAMILY_TENANT_MIGRATION_VERSION");
  });

  it("keeps compatibility profile creation family-linked and production-closed", () => {
    const profiles = source("convex/profiles.ts");
    expect(profiles).toMatch(/requireFamilyCapability\(\s*ctx,\s*family\._id,\s*"profiles:create"/);
    expect(profiles).toContain("familyId: family._id");
    expect(profiles).toContain("tenantMigrationVersion: FAMILY_TENANT_MIGRATION_VERSION");
    expect(profiles).toContain('process.env.APP_ENV !== "development"');
    expect(profiles).toContain('process.env.APP_ENV !== "test"');
    expect(profiles).toContain("resolveFamilyTenantConfig");
    expect(profiles).toContain("consent_first_profile_creation_not_implemented");
  });

  it("reserves the family owner's chapter credit when a guardian started the call", async () => {
    vi.stubEnv("APP_ENV", "test");
    try {
      const { db, tables, runMutation } = createCallFixture();
      const callId = await db.insert("callSessions", {
        familyId: FAMILY_ID,
        profileId: PROFILE_ID,
        environment: "test",
        callerAdultId: GUARDIAN_ID,
        recipientAdultId: OWNER_ID,
        status: "ACTIVE",
        open: true,
        version: 5,
        authorityRevision: 1,
      });
      const chapterId = await db.insert("chapters", {
        familyId: FAMILY_ID,
        profileId: PROFILE_ID,
        status: "RECORDING_STARTING",
        version: 2,
      });
      await db.patch(callId, { chapterId });
      const actorEntitlementId = await db.insert("entitlements", {
        userId: GUARDIAN_ID,
        active: true,
        remainingAdventureCredits: 3,
      });

      // Recovery calls the same reservation helper as the recording-start mutation.
      expect(reserveRecordedChapter.isInternal).toBe(true);
      expect(await runMutation(() => reserveRecordedChapter._handler({ db }, { callId }))).toBe(
        true,
      );
      expect(tables.chapterCreditLedger).toEqual([
        expect.objectContaining({
          ownerUserId: OWNER_ID,
          familyId: FAMILY_ID,
          profileId: PROFILE_ID,
          callId,
          chapterId,
          kind: "RESERVE",
          quantity: 1,
        }),
      ]);
      expect(tables.chapterCreditAccounts).toEqual([
        expect.objectContaining({ ownerUserId: OWNER_ID, reserved: 1, consumed: 0 }),
      ]);
      expect(await db.get(actorEntitlementId)).toMatchObject({
        userId: GUARDIAN_ID,
        remainingAdventureCredits: 3,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("returns a bounded family projection to non-owner members", () => {
    const families = source("convex/families.ts");
    expect(families).toContain("familyId: family._id");
    expect(families).toContain("status: family.status");
    expect(families).not.toMatch(/getMine[\s\S]*?return family;/);
  });
});
