import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  FAMILY_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  profile,
  SECOND_PROFILE_ID,
  STRANGER_ID,
  type Fixture,
  type Row,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internalMutation: convex.internalMutationGeneric, mutation: convex.mutationGeneric };
});

const storySeed = {
  character: "Synthetic character",
  setting: "Synthetic setting",
  problem: "Synthetic problem",
  tone: "Synthetic tone",
  visualFormat: "Synthetic format",
};

const { lockSeed } = await vi.importActual<{
  lockSeed: {
    isInternal?: boolean;
    isPublic?: boolean;
    exportArgs: () => string;
    _handler: (
      ctx: TestContext,
      args: { campaignId: string; storySeed: typeof storySeed },
    ) => Promise<unknown>;
  };
}>("../../../convex/seedOps");

const { minimizeProfileCampaignPage } = await vi.importActual<{
  minimizeProfileCampaignPage: (
    ctx: TestContext,
    job: Row,
    cursor: string | null,
  ) => Promise<{ nextCursor: string | null; conflict: boolean }>;
}>("../../../convex/lib/profileCampaignCleanup");

const completedCampaign = {
  _id: "completed-campaign",
  profileId: PROFILE_ID,
  ownerUserId: OWNER_ID,
  title: "Synthetic campaign",
  status: "completed",
  createdAt: ISSUED_AT - 2,
  updatedAt: ISSUED_AT - 1,
};
const activeSibling = {
  ...completedCampaign,
  _id: "active-sibling-campaign",
  profileId: SECOND_PROFILE_ID,
  status: "active",
};

function observeDenial(fixture: Fixture) {
  return {
    snapshot: fixture.snapshot(),
    calls: structuredClone(fixture.db.calls),
    query: vi.spyOn(fixture.db, "query"),
  };
}

function expectNoDatabaseActivity(fixture: Fixture, before: ReturnType<typeof observeDenial>) {
  expect(fixture.snapshot()).toStrictEqual(before.snapshot);
  expect(fixture.db.calls).toStrictEqual(before.calls);
  expect(before.query).not.toHaveBeenCalled();
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("retired legacy campaign seed locking", () => {
  it("keeps the stale command internal and preserves its argument validators", () => {
    expect(lockSeed.isInternal).toBe(true);
    expect(lockSeed.isPublic).toBeUndefined();
    expect(JSON.parse(lockSeed.exportArgs())).toEqual({
      type: "object",
      value: {
        campaignId: { fieldType: { type: "id", tableName: "campaigns" }, optional: false },
        storySeed: {
          optional: false,
          fieldType: {
            type: "object",
            value: Object.fromEntries(
              Object.keys(storySeed).map((field) => [
                field,
                { fieldType: { type: "string" }, optional: false },
              ]),
            ),
          },
        },
      },
    });
  });

  it("rejects a stale command and its duplicate after the campaign cleanup clears the seed", async () => {
    vi.stubEnv("APP_ENV", "test");
    const job = {
      _id: "profile-deletion-job",
      schemaVersion: 1,
      environment: "test",
      familyId: FAMILY_ID,
      profileId: PROFILE_ID,
      removalRequestId: "profile-removal",
      status: "further_inventory_pending",
      version: 7,
      createdAt: ISSUED_AT,
      chaptersVerifiedAt: ISSUED_AT + 1,
      invitationsVerifiedAt: ISSUED_AT + 2,
      profileMinimizedAt: ISSUED_AT + 3,
      updatedAt: ISSUED_AT + 3,
      legacyCleanup: { stage: "verified", version: 3 },
      legacyCleanupDueAt: null,
    };
    const fixture = createInvitationFixture({
      profiles: [
        {
          ...profile(),
          status: "archived",
          displayName: "",
          ageBand: null,
          replayAllowedForProfile: false,
          updatedAt: ISSUED_AT,
        },
        profile(SECOND_PROFILE_ID),
      ],
      campaigns: [{ ...completedCampaign, storySeed }, activeSibling],
      profileDeletionJobs: [job],
    });
    await expect(
      fixture.runMutation(() => minimizeProfileCampaignPage(fixture.asAdult(null), job, null)),
    ).resolves.toEqual({ nextCursor: null, conflict: false });
    expect(fixture.snapshot().campaigns).toStrictEqual([
      { ...completedCampaign, title: "" },
      activeSibling,
    ]);

    const before = observeDenial(fixture);
    const command = { campaignId: completedCampaign._id, storySeed };
    const call = () => lockSeed._handler(fixture.asAdult(OWNER_ID), command);
    await expect(call()).rejects.toMatchObject({ code: "legacy_seed_disabled" });
    await expect(call()).rejects.toMatchObject({ code: "legacy_seed_disabled" });
    expectNoDatabaseActivity(fixture, before);
  });

  it.each([
    ["the owner", OWNER_ID, activeSibling._id],
    ["an unrelated adult", STRANGER_ID, activeSibling._id],
    ["an anonymous caller", null, activeSibling._id],
    ["the owner targeting a missing campaign", OWNER_ID, "missing-campaign"],
  ] as const)("denies %s without any database activity", async (_, actor, campaignId) => {
    const fixture = createInvitationFixture({ campaigns: [activeSibling] });
    const before = observeDenial(fixture);

    await expect(
      lockSeed._handler(fixture.asAdult(actor), { campaignId, storySeed }),
    ).rejects.toMatchObject({ code: "legacy_seed_disabled" });
    expectNoDatabaseActivity(fixture, before);
  });
});
