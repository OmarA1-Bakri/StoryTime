import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  FAMILY_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  profile,
  type Row,
  type Tables,
  type TestContext,
} from "./fixtures/invitationDb";

type Page = { nextCursor: string | null; conflict: boolean };
const { campaignPage, legacyPage, ProfileCampaignCursorError } = vi.hoisted(() => ({
  campaignPage: vi.fn<(ctx: TestContext, job: Row, cursor: string | null) => Promise<Page>>(),
  legacyPage:
    vi.fn<
      (
        ctx: TestContext,
        job: Row,
        stage: "storyChoices" | "presence",
        cursor: string | null,
      ) => Promise<Page>
    >(),
  ProfileCampaignCursorError: class ProfileCampaignCursorError extends Error {},
}));

vi.mock("../../../convex/lib/profileCampaignCleanup", () => ({
  minimizeProfileCampaignPage: campaignPage,
  ProfileCampaignCursorError,
}));
vi.mock("../../../convex/lib/profileLegacyCleanup", () => ({
  removeProfileLegacyPage: legacyPage,
}));
vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internalMutation: convex.internalMutationGeneric };
});

type CronContext = TestContext & { scheduler: { runAfter: ReturnType<typeof vi.fn> } };
const { recoverDue } = await vi.importActual<{
  recoverDue: { _handler: (ctx: CronContext, args: Record<string, never>) => Promise<null> };
}>("../../../convex/profileDeletionJobs");

const restoreBinding = {
  environment: "test",
  originDeployment: "synthetic-origin",
  snapshotId: "synthetic-snapshot",
} as const;
const { readRestoreDecisionSource } = await vi.importActual<{
  readRestoreDecisionSource: (
    ctx: Pick<TestContext, "db">,
    binding: typeof restoreBinding,
  ) => Promise<{ decisions: unknown[] }>;
}>("../../../convex/lib/restoreDecisionSource");

const minimizedAt = ISSUED_AT + 3;
const tick = minimizedAt + 1;
const device = {
  _id: "synthetic-device",
  adultUserId: OWNER_ID,
  environment: "test",
  schemaVersion: 1,
  createdAt: ISSUED_AT - 1,
  status: "active",
};

function minimizedRows(profileId = PROFILE_ID, verified = true) {
  const job = {
    _id: `job-${profileId}`,
    schemaVersion: 1,
    environment: "test",
    familyId: FAMILY_ID,
    profileId,
    requestedByUserId: OWNER_ID,
    deviceId: device._id,
    requestId: `2768df68-c3ee-4db0-923f-f7dca9c0eb6${profileId === PROFILE_ID ? "6" : "7"}`,
    removalRequestId: `removal-${profileId}`,
    createdAt: ISSUED_AT,
    updatedAt: minimizedAt,
    version: 7,
    status: "further_inventory_pending",
    attempt: 0,
    notBefore: minimizedAt,
    chaptersVerifiedAt: ISSUED_AT + 1,
    invitationsVerifiedAt: ISSUED_AT + 2,
    profileMinimizedAt: minimizedAt,
    ...(verified
      ? { legacyCleanup: { version: 2, stage: "verified" }, legacyCleanupDueAt: null }
      : {}),
  };
  const archived = {
    ...profile(profileId),
    status: "archived",
    displayName: "",
    ageBand: null,
    replayAllowedForProfile: false,
    updatedAt: ISSUED_AT,
  };
  const removal = {
    _id: job.removalRequestId,
    scope: "profile",
    profileId,
    requestedByUserId: OWNER_ID,
    requestedAt: ISSUED_AT,
    status: "requested",
  };
  const audits = [
    {
      _id: `quarantine-${profileId}`,
      targetType: "profile",
      targetId: profileId,
      actorUserId: OWNER_ID,
      action: "profile.deletion.quarantined",
      createdAt: ISSUED_AT,
    },
    {
      _id: `minimized-${profileId}`,
      targetType: "profile",
      targetId: profileId,
      actorUserId: OWNER_ID,
      action: "profile.deletion.minimized",
      createdAt: minimizedAt,
    },
  ];
  return { job, archived, removal, audits };
}

const { job, archived, removal, audits } = minimizedRows();
const campaigns = [
  { _id: "target-campaign", profileId: PROFILE_ID, title: "Synthetic title" },
  { _id: "sibling-campaign", profileId: SECOND_PROFILE_ID, title: "Other synthetic title" },
];

function setup(overrides: Partial<Tables> = {}) {
  const fixture = createInvitationFixture({
    profiles: [archived, profile(SECOND_PROFILE_ID)],
    profileDeletionJobs: [job],
    dataRemovalRequests: [removal],
    auditLogs: audits,
    trustedDevices: [device],
    campaigns,
    sessions: [{ _id: "session-anchor", profileId: PROFILE_ID }],
    ...overrides,
  });
  const runAfter = vi.fn();
  const ctx = { ...fixture.asAdult(null), scheduler: { runAfter } };
  return {
    ...fixture,
    runAfter,
    recover: () =>
      fixture.runMutation(() => {
        // The shared fixture reads flat index keys. Convex indexes this nested field directly.
        for (const row of fixture.tables.profileDeletionJobs) {
          Object.defineProperty(row, "legacyCleanup.stage", {
            configurable: true,
            get: () => (row.legacyCleanup as { stage?: string } | undefined)?.stage,
          });
        }
        return recoverDue._handler(ctx, {});
      }),
  };
}

function campaignReads() {
  return campaignPage.mock.calls.map(([, saved, cursor]) => [saved._id, cursor]);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(tick);
  vi.stubEnv("APP_ENV", "test");
  campaignPage.mockReset().mockResolvedValue({ nextCursor: null, conflict: false });
  legacyPage.mockReset().mockResolvedValue({ nextCursor: null, conflict: false });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it("resumes an older verified job once and preserves signed restore inputs and ownership anchors", async () => {
  const fixture = setup();
  const before = fixture.snapshot();
  const restoreBefore = await readRestoreDecisionSource(fixture, restoreBinding);
  expect(restoreBefore.decisions).toHaveLength(1);
  campaignPage.mockImplementation(async (ctx) => {
    await ctx.db.patch(campaigns[0]._id, { title: undefined });
    return { nextCursor: null, conflict: false };
  });

  await Promise.all([fixture.recover(), fixture.recover()]);
  vi.setSystemTime(tick + 1);
  await fixture.recover();

  expect(campaignReads()).toEqual([[job._id, null]]);
  expect(fixture.snapshot()).toEqual({
    ...before,
    campaigns: [{ _id: campaigns[0]._id, profileId: PROFILE_ID }, campaigns[1]],
    profileDeletionJobs: [
      { ...job, campaignCleanup: { version: 1, stage: "verified" }, campaignCleanupDueAt: null },
    ],
  });
  await expect(readRestoreDecisionSource(fixture, restoreBinding)).resolves.toEqual(restoreBefore);
  expect(legacyPage).not.toHaveBeenCalled();
  expect(fixture.runAfter).not.toHaveBeenCalled();
});

it("runs the real campaign helper through the cron for a saved verified job", async () => {
  const { minimizeProfileCampaignPage } = await vi.importActual<{
    minimizeProfileCampaignPage: typeof campaignPage;
  }>("../../../convex/lib/profileCampaignCleanup");
  campaignPage.mockImplementation(minimizeProfileCampaignPage);
  const eligible = {
    ...campaigns[0],
    ownerUserId: OWNER_ID,
    status: "completed",
    createdAt: ISSUED_AT - 2,
    updatedAt: ISSUED_AT - 1,
    lastPlayedAt: ISSUED_AT - 1,
    campaignSummary: "Synthetic summary",
  };
  const fixture = setup({ campaigns: [eligible, campaigns[1]] });
  await fixture.recover();

  expect(fixture.tables.campaigns).toEqual([
    {
      _id: eligible._id,
      title: "",
      profileId: eligible.profileId,
      ownerUserId: eligible.ownerUserId,
      status: eligible.status,
      createdAt: eligible.createdAt,
      updatedAt: eligible.updatedAt,
      lastPlayedAt: eligible.lastPlayedAt,
    },
    campaigns[1],
  ]);
  expect(fixture.tables.profileDeletionJobs).toEqual([
    { ...job, campaignCleanup: { version: 1, stage: "verified" }, campaignCleanupDueAt: null },
  ]);
});

it("persists a first-page conflict through a restart and a clean terminal page", async () => {
  const fixture = setup();
  campaignPage.mockResolvedValueOnce({ nextCursor: "next-campaign-page", conflict: true });
  await Promise.all([fixture.recover(), fixture.recover()]);
  expect(campaignReads()).toEqual([[job._id, null]]);
  expect(fixture.tables.profileDeletionJobs).toEqual([
    {
      ...job,
      campaignCleanup: {
        version: 1,
        stage: "campaigns",
        cursor: "next-campaign-page",
        conflict: true,
      },
      campaignCleanupDueAt: tick + 1,
    },
  ]);

  const restarted = setup(fixture.snapshot());
  vi.setSystemTime(tick + 1);
  await restarted.recover();
  vi.setSystemTime(tick + 2);
  await restarted.recover();
  expect(campaignReads()).toEqual([
    [job._id, null],
    [job._id, "next-campaign-page"],
  ]);
  expect(restarted.tables.profileDeletionJobs).toEqual([
    {
      ...job,
      campaignCleanup: { version: 2, stage: "review", reason: "row_conflict" },
      campaignCleanupDueAt: null,
    },
  ]);
});

it("shares ticks with the older queue and starts the newly verified job on a later tick", async () => {
  const sibling = minimizedRows(SECOND_PROFILE_ID, false);
  const fixture = setup({
    profiles: [archived, sibling.archived],
    profileDeletionJobs: [sibling.job, job],
    dataRemovalRequests: [removal, sibling.removal],
    auditLogs: [...audits, ...sibling.audits],
  });
  await fixture.recover();
  expect(legacyPage.mock.calls.map(([, saved, stage]) => [saved._id, stage])).toEqual([
    [sibling.job._id, "storyChoices"],
  ]);
  expect(campaignPage).not.toHaveBeenCalled();

  vi.setSystemTime(tick + 1);
  await fixture.recover();
  expect(campaignReads()).toEqual([[job._id, null]]);
  expect(legacyPage).toHaveBeenCalledTimes(1);

  vi.setSystemTime(tick + 2);
  await Promise.all([fixture.recover(), fixture.recover()]);
  expect(legacyPage.mock.calls.map(([, saved, stage]) => [saved._id, stage])).toEqual([
    [sibling.job._id, "storyChoices"],
    [sibling.job._id, "presence"],
  ]);
  expect(campaignPage).toHaveBeenCalledTimes(1);
  expect(fixture.tables.profileDeletionJobs[0]).toMatchObject({
    legacyCleanup: { version: 2, stage: "verified" },
    legacyCleanupDueAt: null,
    campaignCleanupDueAt: tick + 3,
  });

  vi.setSystemTime(tick + 3);
  await fixture.recover();
  expect(campaignReads()).toEqual([
    [job._id, null],
    [sibling.job._id, null],
  ]);
});

it.each([
  ["legacy version", { legacyCleanup: { version: 1, stage: "verified" } }, "binding_mismatch"],
  [
    "legacy stage",
    { legacyCleanup: { version: 2, stage: "review", reason: "row_conflict" } },
    "binding_mismatch",
  ],
  [
    "empty cursor",
    { campaignCleanup: { version: 1, stage: "campaigns", cursor: "", conflict: false } },
    "progress_mismatch",
  ],
  [
    "invalid version",
    { campaignCleanup: { version: 0, stage: "campaigns", cursor: "next", conflict: false } },
    "progress_mismatch",
  ],
  ["invalid due timestamp", { campaignCleanupDueAt: minimizedAt }, "progress_mismatch"],
])("stops before campaign access on a mismatched %s", async (_label, changes, reason) => {
  const saved = {
    ...job,
    campaignCleanup: { version: 1, stage: "campaigns", cursor: "next", conflict: false },
    campaignCleanupDueAt: tick,
    ...changes,
  };
  const fixture = setup({ profileDeletionJobs: [saved] });
  await fixture.recover();
  expect(campaignPage).not.toHaveBeenCalled();
  expect(fixture.tables.profileDeletionJobs).toEqual([
    {
      ...saved,
      campaignCleanup: { version: saved.campaignCleanup.version + 1, stage: "review", reason },
      campaignCleanupDueAt: null,
    },
  ]);
});

it("rechecks minimization evidence before a resumed page", async () => {
  const fixture = setup();
  campaignPage.mockResolvedValueOnce({ nextCursor: "next", conflict: false });
  await fixture.recover();
  const restarted = setup(fixture.snapshot());
  await restarted.db.patch(audits[1]._id, { createdAt: tick });
  vi.setSystemTime(tick + 1);
  await restarted.recover();
  expect(campaignReads()).toEqual([[job._id, null]]);
  expect(restarted.tables.profileDeletionJobs).toEqual([
    {
      ...job,
      campaignCleanup: { version: 2, stage: "review", reason: "binding_mismatch" },
      campaignCleanupDueAt: null,
    },
  ]);
});

it("fences an invalid saved pagination cursor for review", async () => {
  const fixture = setup();
  campaignPage.mockResolvedValueOnce({ nextCursor: "next", conflict: false });
  await fixture.recover();
  campaignPage.mockRejectedValueOnce(new ProfileCampaignCursorError());
  vi.setSystemTime(tick + 1);
  await fixture.recover();
  expect(fixture.tables.profileDeletionJobs).toEqual([
    {
      ...job,
      campaignCleanup: { version: 2, stage: "review", reason: "progress_mismatch" },
      campaignCleanupDueAt: null,
    },
  ]);
  expect(fixture.tables.campaigns).toEqual(campaigns);
});

it.each(["campaign helper", "progress write"])(
  "rolls back after an unexpected %s failure and retries from the same cursor",
  async (failure) => {
    const fixture = setup();
    const before = fixture.snapshot();
    const error = new Error("synthetic_campaign_transaction_failure");
    campaignPage.mockImplementation(async (ctx) => {
      await ctx.db.patch(campaigns[0]._id, { title: "" });
      return { nextCursor: "next", conflict: false };
    });
    if (failure === "campaign helper") {
      campaignPage.mockImplementationOnce(async (ctx) => {
        await ctx.db.patch(campaigns[0]._id, { title: "" });
        throw error;
      });
    } else {
      const patch = fixture.db.patch;
      fixture.db.patch = (id, changes) => {
        if (id === job._id) return Promise.reject(error);
        return patch(id, changes);
      };
    }
    await expect(fixture.recover()).rejects.toThrow(error);
    expect(fixture.snapshot()).toEqual(before);

    const restarted = setup(fixture.snapshot());
    await restarted.recover();
    expect(campaignReads()).toEqual([
      [job._id, null],
      [job._id, null],
    ]);
    expect(restarted.tables.campaigns[0].title).toBe("");
    expect(restarted.tables.profileDeletionJobs).toEqual([
      {
        ...job,
        campaignCleanup: { version: 1, stage: "campaigns", cursor: "next", conflict: false },
        campaignCleanupDueAt: tick + 1,
      },
    ]);
  },
);

it.each(["production", "preview", "development", undefined])(
  "excludes test campaign jobs under environment %s",
  async (environment) => {
    vi.stubEnv("APP_ENV", environment);
    const fixture = setup();
    const before = fixture.snapshot();
    await fixture.recover();
    expect(fixture.snapshot()).toEqual(before);
    expect(campaignPage).not.toHaveBeenCalled();
    expect(legacyPage).not.toHaveBeenCalled();
  },
);
