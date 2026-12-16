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

type Stage = "storyChoices" | "presence";
type Page = { nextCursor: string | null; conflict: boolean };
const { page } = vi.hoisted(() => ({
  page: vi.fn<(ctx: TestContext, job: Row, stage: Stage, cursor: string | null) => Promise<Page>>(),
}));

vi.mock("../../../convex/lib/profileLegacyCleanup", () => ({ removeProfileLegacyPage: page }));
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
  ) => Promise<unknown>;
}>("../../../convex/lib/restoreDecisionSource");

const minimizedAt = ISSUED_AT + 3;
const tick = minimizedAt + 1;
const job = {
  _id: "profile-job",
  schemaVersion: 1,
  environment: "test",
  familyId: FAMILY_ID,
  profileId: PROFILE_ID,
  requestedByUserId: OWNER_ID,
  deviceId: "synthetic-device",
  requestId: "2768df68-c3ee-4db0-923f-f7dca9c0eb66",
  removalRequestId: "profile-removal",
  createdAt: ISSUED_AT,
  updatedAt: minimizedAt,
  version: 7,
  status: "further_inventory_pending",
  attempt: 0,
  notBefore: minimizedAt,
  chaptersVerifiedAt: ISSUED_AT + 1,
  invitationsVerifiedAt: ISSUED_AT + 2,
  profileMinimizedAt: minimizedAt,
};
const archived = {
  ...profile(),
  status: "archived",
  displayName: "",
  ageBand: null,
  replayAllowedForProfile: false,
  updatedAt: ISSUED_AT,
};
const removal = {
  _id: job.removalRequestId,
  scope: "profile",
  profileId: PROFILE_ID,
  requestedByUserId: OWNER_ID,
  requestedAt: ISSUED_AT,
  status: "requested",
};
const audits = [
  {
    _id: "profile-quarantine",
    targetType: "profile",
    targetId: PROFILE_ID,
    actorUserId: OWNER_ID,
    action: "profile.deletion.quarantined",
    createdAt: ISSUED_AT,
  },
  {
    _id: "profile-minimization",
    targetType: "profile",
    targetId: PROFILE_ID,
    actorUserId: OWNER_ID,
    action: "profile.deletion.minimized",
    createdAt: minimizedAt,
  },
];
const device = {
  _id: job.deviceId,
  adultUserId: OWNER_ID,
  environment: "test",
  schemaVersion: 1,
  createdAt: ISSUED_AT - 1,
  status: "active",
};
const retained = {
  storyChoices: [
    { _id: "target-choice", profileId: PROFILE_ID },
    { _id: "sibling-choice", profileId: SECOND_PROFILE_ID },
  ],
  presence: [
    { _id: "target-presence", profileId: PROFILE_ID },
    { _id: "sibling-presence", profileId: SECOND_PROFILE_ID },
  ],
  consentGrants: [{ _id: "synthetic-consent", profileId: PROFILE_ID }],
};

function setup(overrides: Partial<Tables> = {}) {
  const fixture = createInvitationFixture({
    ...retained,
    profiles: [archived, profile(SECOND_PROFILE_ID)],
    profileDeletionJobs: [job],
    dataRemovalRequests: [removal],
    auditLogs: audits,
    trustedDevices: [device],
    ...overrides,
  });
  const runAfter = vi.fn();
  const ctx = { ...fixture.asAdult(null), scheduler: { runAfter } };
  return {
    ...fixture,
    runAfter,
    recover: () => fixture.runMutation(() => recoverDue._handler(ctx, {})),
  };
}

function pagesRead() {
  return page.mock.calls.map(([, saved, stage, cursor]) => [saved._id, stage, cursor]);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(tick);
  vi.stubEnv("APP_ENV", "test");
  page.mockReset().mockResolvedValue({ nextCursor: null, conflict: false });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it("continues older minimized jobs across restarts with separate stage cursors and retained conflicts", async () => {
  const fixture = setup();
  const sourceBefore = await readRestoreDecisionSource(fixture, restoreBinding);
  page.mockResolvedValueOnce({ nextCursor: "choice-cursor", conflict: true });
  await Promise.all([fixture.recover(), fixture.recover()]);
  expect(pagesRead()).toEqual([[job._id, "storyChoices", null]]);
  expect(fixture.tables.profileDeletionJobs).toEqual([
    {
      ...job,
      legacyCleanup: { version: 1, stage: "storyChoices", cursor: "choice-cursor", conflict: true },
      legacyCleanupDueAt: tick + 1,
    },
  ]);
  expect(fixture.runAfter).not.toHaveBeenCalled();

  const restarted = setup(fixture.snapshot());
  vi.setSystemTime(tick + 1);
  await restarted.recover();
  page.mockResolvedValueOnce({ nextCursor: "presence-cursor", conflict: false });
  vi.setSystemTime(tick + 2);
  await restarted.recover();
  vi.setSystemTime(tick + 3);
  await restarted.recover();
  expect(pagesRead()).toEqual([
    [job._id, "storyChoices", null],
    [job._id, "storyChoices", "choice-cursor"],
    [job._id, "presence", null],
    [job._id, "presence", "presence-cursor"],
  ]);
  const after = {
    ...fixture.snapshot(),
    profileDeletionJobs: [
      {
        ...job,
        legacyCleanup: { version: 4, stage: "review", reason: "row_conflict" },
        legacyCleanupDueAt: null,
      },
    ],
  };
  expect(restarted.snapshot()).toEqual(after);
  expect(restarted.runAfter).not.toHaveBeenCalled();
  await expect(readRestoreDecisionSource(restarted, restoreBinding)).resolves.toEqual(sourceBefore);
  vi.setSystemTime(tick + 4);
  await restarted.recover();
  expect(restarted.snapshot()).toEqual(after);
  expect(page).toHaveBeenCalledTimes(4);
});

it("excludes same-tick minimization, verified and review jobs, and lets an older due job yield", async () => {
  const finished = ["verified", "review"].flatMap((stage) =>
    Array.from({ length: 12 }, (_, i) => ({
      ...job,
      _id: `${stage}-${i}`,
      profileId: `${stage}-profile-${i}`,
      requestId: `2768df68-c3ee-4db0-923f-${String((stage === "verified" ? 100 : 200) + i).padStart(12, "0")}`,
      profileMinimizedAt: minimizedAt - 1,
      legacyCleanup: { version: 2, stage },
      legacyCleanupDueAt: null,
    })),
  );
  const fixture = setup({
    profileDeletionJobs: [
      ...finished,
      {
        ...job,
        _id: "same-tick",
        profileId: SECOND_PROFILE_ID,
        profileMinimizedAt: tick,
        requestId: "2768df68-c3ee-4db0-923f-f7dca9c0eb67",
      },
      job,
    ],
  });
  await fixture.recover();
  expect(pagesRead()).toEqual([[job._id, "storyChoices", null]]);
  expect(fixture.tables.profileDeletionJobs.slice(0, finished.length)).toEqual(finished);
  expect(fixture.tables.profileDeletionJobs.at(-2)).not.toHaveProperty("legacyCleanup");
  vi.setSystemTime(tick + 1);
  await fixture.recover();
  expect(page).toHaveBeenCalledTimes(1);
  expect(fixture.tables.profileDeletionJobs.at(-2)).toMatchObject({
    legacyCleanup: { version: 1, stage: "review", reason: "binding_mismatch" },
    legacyCleanupDueAt: null,
  });
  await fixture.recover();
  expect(pagesRead()).toEqual([
    [job._id, "storyChoices", null],
    [job._id, "presence", null],
  ]);
  expect(fixture.tables.profileDeletionJobs.at(-1)).toEqual({
    ...job,
    legacyCleanup: { version: 2, stage: "verified" },
    legacyCleanupDueAt: null,
    campaignCleanupDueAt: tick + 2,
  });
});

it("keeps the row and cursor atomic when a write fails after the helper deletes a row", async () => {
  const fixture = setup();
  const before = fixture.snapshot();
  page.mockImplementation(async (ctx) => {
    await ctx.db.delete("target-choice");
    return { nextCursor: null, conflict: false };
  });
  fixture.db.patch = vi.fn().mockRejectedValueOnce(new Error("synthetic_write_failure"));
  await expect(fixture.recover()).rejects.toThrow("synthetic_write_failure");
  expect(fixture.snapshot()).toEqual(before);

  const restarted = setup(fixture.snapshot());
  await restarted.recover();
  expect(pagesRead()).toEqual([
    [job._id, "storyChoices", null],
    [job._id, "storyChoices", null],
  ]);
  expect(restarted.tables.storyChoices).toEqual([retained.storyChoices[1]]);
  expect(restarted.tables.presence).toEqual(retained.presence);
  expect(restarted.tables.consentGrants).toEqual(retained.consentGrants);
  expect(restarted.tables.dataRemovalRequests).toEqual([removal]);
});

it("revalidates the saved evidence before advancing a resumed stage", async () => {
  const fixture = setup();
  await fixture.recover();
  await fixture.db.patch(audits[1]._id, { createdAt: tick });
  vi.setSystemTime(tick + 1);
  await fixture.recover();
  expect(pagesRead()).toEqual([[job._id, "storyChoices", null]]);
  expect(fixture.tables.profileDeletionJobs).toEqual([
    {
      ...job,
      legacyCleanup: { version: 2, stage: "review", reason: "binding_mismatch" },
      legacyCleanupDueAt: null,
    },
  ]);
});

it("stops a repeated continuation cursor for review", async () => {
  const fixture = setup();
  page.mockResolvedValue({ nextCursor: "choice-cursor", conflict: false });
  await fixture.recover();
  vi.setSystemTime(tick + 1);
  await fixture.recover();
  vi.setSystemTime(tick + 2);
  await fixture.recover();
  expect(pagesRead()).toEqual([
    [job._id, "storyChoices", null],
    [job._id, "storyChoices", "choice-cursor"],
  ]);
  expect(fixture.tables.profileDeletionJobs).toEqual([
    {
      ...job,
      legacyCleanup: { version: 2, stage: "review", reason: "progress_mismatch" },
      legacyCleanupDueAt: null,
    },
  ]);
});

it("uses the real cleanup to remove only safe target rows and preserve conflicting evidence", async () => {
  const { removeProfileLegacyPage } = await vi.importActual<{
    removeProfileLegacyPage: typeof page;
  }>("../../../convex/lib/profileLegacyCleanup");
  page.mockImplementation(removeProfileLegacyPage);
  const session = {
    _id: "session",
    profileId: PROFILE_ID,
    campaignId: "campaign",
    status: "completed",
    currentPhase: "done",
    createdAt: ISSUED_AT - 100,
    endedAt: ISSUED_AT - 10,
    updatedAt: ISSUED_AT - 10,
  };
  const conflictingChoice = {
    ...retained.storyChoices[0],
    _id: "conflicting-choice",
    sessionId: "sibling-session",
    campaignId: session.campaignId,
    createdAt: ISSUED_AT - 50,
  };
  const danglingPresence = {
    ...retained.presence[0],
    _id: "dangling-presence",
    sessionId: "missing-session",
  };
  const fixture = setup({
    sessions: [session, { ...session, _id: "sibling-session", profileId: SECOND_PROFILE_ID }],
    campaigns: [{ _id: session.campaignId, profileId: PROFILE_ID, ownerUserId: OWNER_ID }],
    storyChoices: [
      conflictingChoice,
      { ...conflictingChoice, _id: "target-choice", sessionId: session._id },
      retained.storyChoices[1],
    ],
    presence: [
      danglingPresence,
      {
        ...retained.presence[0],
        sessionId: session._id,
        participantType: "young_participant",
        status: "left",
        lastSeenAt: ISSUED_AT - 20,
      },
      retained.presence[1],
    ],
  });
  const expected = fixture.snapshot();
  expected.storyChoices = [conflictingChoice, retained.storyChoices[1]];
  expected.presence = [danglingPresence, retained.presence[1]];
  expected.profileDeletionJobs = [
    {
      ...job,
      legacyCleanup: { version: 2, stage: "review", reason: "row_conflict" },
      legacyCleanupDueAt: null,
    },
  ];
  await fixture.recover();
  vi.setSystemTime(tick + 1);
  await fixture.recover();
  expect(fixture.snapshot()).toEqual(expected);
  expect(fixture.db.calls.delete).toEqual(["target-choice", "target-presence"]);
});

it.each<[string, Partial<Tables>]>([
  ["chapter proof missing", { profileDeletionJobs: [{ ...job, chaptersVerifiedAt: undefined }] }],
  [
    "inverted invitation proof",
    { profileDeletionJobs: [{ ...job, invitationsVerifiedAt: ISSUED_AT }] },
  ],
  ["drifted source timestamp", { profileDeletionJobs: [{ ...job, updatedAt: tick }] }],
  ["missing minimization audit", { auditLogs: [audits[0]] }],
  [
    "restore-only minimization audit",
    { auditLogs: [audits[0], { ...audits[1], action: "profile.deletion.restore_minimized" }] },
  ],
  ["duplicate quarantine", { auditLogs: [...audits, { ...audits[0], _id: "duplicate-audit" }] }],
  ["wrong audit actor", { auditLogs: [audits[0], { ...audits[1], actorUserId: "another-adult" }] }],
  ["profile avatar still stored", { profiles: [{ ...archived, avatarKey: "synthetic-key" }] }],
  ["actor missing", { users: [] }],
  ["wrong device", { trustedDevices: [{ ...device, adultUserId: "another-adult" }] }],
  [
    "duplicate scope request",
    { dataRemovalRequests: [removal, { ...removal, _id: "second-removal" }] },
  ],
  [
    "duplicate command",
    { profileDeletionJobs: [job, { ...job, _id: "second-job", profileId: SECOND_PROFILE_ID }] },
  ],
  [
    "pending invitation",
    { invitations: [{ _id: "new-invitation", profileId: PROFILE_ID, status: "pending" }] },
  ],
])("stops for review before reading legacy rows with %s", async (_reason, overrides) => {
  const fixture = setup(overrides);
  const before = fixture.snapshot();
  await fixture.recover();
  const [first, ...rest] = before.profileDeletionJobs;
  expect(fixture.snapshot()).toEqual({
    ...before,
    profileDeletionJobs: [
      {
        ...first,
        legacyCleanup: { version: 1, stage: "review", reason: "binding_mismatch" },
        legacyCleanupDueAt: null,
      },
      ...rest,
    ],
  });
  expect(page).not.toHaveBeenCalled();
});

it.each(["production", "preview", "development", undefined])(
  "does not read test jobs under environment %s",
  async (environment) => {
    vi.stubEnv("APP_ENV", environment);
    const fixture = setup();
    const before = fixture.snapshot();
    await fixture.recover();
    expect(fixture.snapshot()).toEqual(before);
    expect(page).not.toHaveBeenCalled();
    expect(fixture.db.calls.get).toEqual([]);
  },
);
