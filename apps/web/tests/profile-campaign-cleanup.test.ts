import { ConvexError } from "convex/values";
import { afterEach, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  FAMILY_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  profile,
  SECOND_PROFILE_ID,
  type Row,
  type Tables,
  type TestContext,
} from "./fixtures/invitationDb";

type Page = { nextCursor: string | null; conflict: boolean };
const { minimizeProfileCampaignPage, ProfileCampaignCursorError } = await vi.importActual<{
  minimizeProfileCampaignPage: (ctx: TestContext, job: Row, cursor: string | null) => Promise<Page>;
  ProfileCampaignCursorError: new () => Error;
}>("../../../convex/lib/profileCampaignCleanup");
const { recoverDueProfileDeletionJobs } = await vi.importActual<{
  recoverDueProfileDeletionJobs: (
    ctx: TestContext & { scheduler: { runAfter: ReturnType<typeof vi.fn> } },
    now: number,
  ) => Promise<void>;
}>("../../../convex/lib/profileDeletionJobs");

const minimizedAt = ISSUED_AT + 3;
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
  status: "further_inventory_pending",
  attempt: 0,
  version: 7,
  createdAt: ISSUED_AT,
  chaptersVerifiedAt: ISSUED_AT + 1,
  invitationsVerifiedAt: ISSUED_AT + 2,
  profileMinimizedAt: minimizedAt,
  updatedAt: minimizedAt,
  notBefore: minimizedAt,
  legacyCleanup: { stage: "verified", version: 3 },
  legacyCleanupDueAt: null,
};
const profileAnchor = {
  ...profile(),
  status: "archived",
  displayName: "",
  ageBand: null,
  replayAllowedForProfile: false,
  updatedAt: ISSUED_AT,
};
const campaign = {
  _id: "campaign",
  profileId: PROFILE_ID,
  ownerUserId: OWNER_ID,
  status: "completed",
  title: "Synthetic title",
  storySeed: {
    character: "Synthetic character",
    setting: "Synthetic setting",
    problem: "Synthetic problem",
    tone: "Synthetic tone",
    visualFormat: "Synthetic format",
  },
  campaignSummary: "Synthetic summary",
  visualContinuityNotes: "Synthetic notes",
  _creationTime: 1,
  createdAt: ISSUED_AT - 100,
  lastPlayedAt: ISSUED_AT - 20,
  updatedAt: ISSUED_AT - 10,
};
const session = {
  _id: "session",
  profileId: PROFILE_ID,
  campaignId: campaign._id,
  status: "completed",
  currentPhase: "done",
  createdAt: ISSUED_AT - 90,
  endedAt: ISSUED_AT - 11,
  updatedAt: ISSUED_AT - 11,
};
const done = { nextCursor: null, conflict: false };
const blocked = { nextCursor: null, conflict: true };

function minimized(row: Row): Row {
  const anchor = { ...row, title: "" } as Row;
  delete anchor.storySeed;
  delete anchor.campaignSummary;
  delete anchor.visualContinuityNotes;
  return anchor;
}

function setup(overrides: Partial<Tables> = {}) {
  vi.stubEnv("APP_ENV", "test");
  const fixture = createInvitationFixture({
    profiles: [profileAnchor, profile(SECOND_PROFILE_ID)],
    campaigns: [campaign],
    sessions: [],
    profileDeletionJobs: [job],
    dataRemovalRequests: [
      {
        _id: job.removalRequestId,
        scope: "profile",
        profileId: PROFILE_ID,
        requestedByUserId: OWNER_ID,
        requestedAt: ISSUED_AT,
        status: "requested",
      },
    ],
    auditLogs: [
      {
        _id: "quarantine-audit",
        targetType: "profile",
        targetId: PROFILE_ID,
        actorUserId: OWNER_ID,
        action: "profile.deletion.quarantined",
        createdAt: ISSUED_AT,
      },
      {
        _id: "minimization-audit",
        targetType: "profile",
        targetId: PROFILE_ID,
        actorUserId: OWNER_ID,
        action: "profile.deletion.minimized",
        createdAt: minimizedAt,
      },
    ],
    trustedDevices: [
      {
        _id: job.deviceId,
        adultUserId: OWNER_ID,
        environment: "test",
        schemaVersion: 1,
        status: "active",
        createdAt: ISSUED_AT - 1,
      },
    ],
    ...overrides,
  });
  const query = fixture.db.query;
  const pages: Array<string | null> = [];
  const paginate = vi.fn(
    async (
      base: ReturnType<typeof query>,
      options: {
        numItems: number;
        cursor?: string | null;
        maximumRowsRead?: number;
      },
    ) => base.paginate(options),
  );
  vi.spyOn(fixture.db, "query").mockImplementation((table) => {
    const base = query(table);
    if (table !== "campaigns") return base;
    return {
      ...base,
      withIndex(index, build) {
        expect(index).toBe("by_profile");
        const indexed = base.withIndex(index, build);
        return {
          ...indexed,
          async paginate(options: {
            numItems: number;
            cursor?: string | null;
            maximumRowsRead?: number;
          }) {
            const { cursor = null, numItems, maximumRowsRead } = options;
            expect(numItems).toBe(4);
            expect(maximumRowsRead).toBe(4);
            pages.push(cursor);
            return paginate(indexed, options);
          },
        };
      },
    };
  });
  return {
    ...fixture,
    pages,
    paginate,
    minimize(cursor: string | null = null, saved: Row = job) {
      return fixture.runMutation(() =>
        minimizeProfileCampaignPage(fixture.asAdult(null), saved, cursor),
      );
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("returns a clean terminal page when no campaigns are associated with the profile", async () => {
  const fixture = setup({ campaigns: [{ ...campaign, profileId: SECOND_PROFILE_ID }] });
  const before = fixture.snapshot();
  expect(await fixture.minimize()).toEqual(done);
  expect(fixture.snapshot()).toStrictEqual(before);
  expect(fixture.db.calls.patch).toEqual([]);
});

it.each(["completed", "archived", "deleted"])(
  "clears only four story fields on an exact %s campaign with closed sessions",
  async (status) => {
    const target = { ...campaign, status };
    const fixture = setup({
      campaigns: [target],
      sessions: [
        session,
        { ...session, _id: "failed-session", status: "failed" },
        { ...session, _id: "abandoned-session", status: "abandoned" },
      ],
    });
    const expected = fixture.snapshot();
    expected.campaigns[0] = minimized(target);
    expect(await fixture.minimize()).toEqual(done);
    expect(fixture.snapshot()).toStrictEqual(expected);
    expect(fixture.db.calls.patch.map(({ id }) => id)).toEqual([campaign._id]);
    expect(await fixture.minimize()).toEqual(done);
    expect(fixture.db.calls.patch).toHaveLength(1);
    expect(fixture.db.calls.delete).toEqual([]);
  },
);

it("commits at most four campaigns per page and preserves a sibling's whole graph", async () => {
  const owned = Array.from({ length: 5 }, (_, i) => ({ ...campaign, _id: `owned-${i}` }));
  const sibling = { ...campaign, _id: "sibling", profileId: SECOND_PROFILE_ID };
  const fixture = setup({
    campaigns: [sibling, ...owned],
    sessions: [{ ...session, campaignId: sibling._id, profileId: SECOND_PROFILE_ID }],
    recordings: [{ _id: "sibling-recording", campaignId: sibling._id, sessionId: session._id }],
  });
  const expected = fixture.snapshot();
  const first = await fixture.minimize();
  expect(first).toEqual({ nextCursor: "4", conflict: false });
  expect(fixture.db.calls.patch.map(({ id }) => id)).toEqual(
    owned.slice(0, 4).map(({ _id }) => _id),
  );
  const continuedJob = {
    ...job,
    campaignCleanup: { stage: "campaigns", cursor: first.nextCursor, version: 1, conflict: false },
    campaignCleanupDueAt: minimizedAt + 2,
  };
  await fixture.db.patch(job._id, {
    campaignCleanup: continuedJob.campaignCleanup,
    campaignCleanupDueAt: continuedJob.campaignCleanupDueAt,
  });
  expected.profileDeletionJobs = [continuedJob];
  expect(await fixture.minimize()).toEqual(blocked);
  expect(await fixture.minimize(first.nextCursor, continuedJob)).toEqual(done);
  expected.campaigns = [sibling, ...owned.map(minimized)];
  expect(fixture.snapshot()).toStrictEqual(expected);
  expect(fixture.pages).toEqual([null, "4"]);
});

it("rolls back attempted patches and retries the same page after an interruption", async () => {
  const second = { ...campaign, _id: "second" };
  const fixture = setup({ campaigns: [campaign, second] });
  const before = fixture.snapshot();
  const patch = fixture.db.patch;
  const interruption = vi.spyOn(fixture.db, "patch").mockImplementation(async (id, fields) => {
    if (id === second._id) throw new Error("synthetic mutation interruption");
    await patch(id, fields);
  });
  await expect(fixture.minimize()).rejects.toThrow("synthetic mutation interruption");
  expect(fixture.snapshot()).toStrictEqual(before);
  interruption.mockRestore();

  expect(await fixture.minimize()).toEqual(done);
  before.campaigns = [campaign, second].map(minimized);
  expect(fixture.snapshot()).toStrictEqual(before);
});

it.each([
  ["unknown campaign owner", { campaigns: [{ ...campaign, ownerUserId: "other-owner" }] }],
  ["active campaign", { campaigns: [{ ...campaign, status: "active" }] }],
  ["paused campaign", { campaigns: [{ ...campaign, status: "paused" }] }],
  ["campaign changed after quarantine", { campaigns: [{ ...campaign, updatedAt: ISSUED_AT + 1 }] }],
  ["invalid chronology", { campaigns: [{ ...campaign, lastPlayedAt: campaign.createdAt - 1 }] }],
  ["nonterminal session", { sessions: [{ ...session, status: "paused" }] }],
  ["unknown session status", { sessions: [{ ...session, status: "unexpected" }] }],
  ["nonterminal session phase", { sessions: [{ ...session, currentPhase: "ending" }] }],
  ["missing session end", { sessions: [{ ...session, endedAt: undefined }] }],
  ["session preceding campaign", { sessions: [{ ...session, createdAt: campaign.createdAt - 1 }] }],
  ["session updated after quarantine", { sessions: [{ ...session, updatedAt: ISSUED_AT + 1 }] }],
  ["cross-profile session", { sessions: [{ ...session, profileId: SECOND_PROFILE_ID }] }],
  [
    "too many sessions to verify",
    { sessions: Array.from({ length: 64 }, (_, i) => ({ ...session, _id: `session-${i}` })) },
  ],
  ["dangling turn", { turns: [{ _id: "turn", campaignId: campaign._id, sessionId: "missing" }] }],
  [
    "cross-profile choice",
    { storyChoices: [{ _id: "choice", campaignId: campaign._id, profileId: SECOND_PROFILE_ID }] },
  ],
  [
    "stale choice campaign pointer",
    {
      sessions: [session],
      storyChoices: [{ _id: "choice", campaignId: "other", sessionId: session._id }],
    },
  ],
  [
    "stale turn campaign pointer",
    { sessions: [session], turns: [{ _id: "turn", campaignId: "other", sessionId: session._id }] },
  ],
  [
    "recording with dangling session and wrong profile",
    {
      recordings: [
        {
          _id: "recording",
          campaignId: campaign._id,
          sessionId: "missing",
          profileId: SECOND_PROFILE_ID,
        },
      ],
    },
  ],
  [
    "session recording hold with a different campaign pointer",
    {
      sessions: [session],
      recordings: [{ _id: "recording", campaignId: "other", sessionId: session._id }],
    },
  ],
  [
    "retained presence",
    { sessions: [session], presence: [{ _id: "presence", sessionId: session._id }] },
  ],
] satisfies Array<[string, Partial<Tables>]>)("retains a campaign with %s", async (_, evidence) => {
  const fixture = setup(evidence);
  const before = fixture.snapshot();
  expect(await fixture.minimize()).toEqual(blocked);
  expect(fixture.snapshot()).toStrictEqual(before);
  expect(fixture.db.calls.patch).toEqual([]);
});

it("reports a retained conflict while still minimizing a separate eligible campaign", async () => {
  const ambiguous = { ...campaign, _id: "ambiguous" };
  const fixture = setup({
    campaigns: [ambiguous, campaign],
    recordings: [{ _id: "recording", campaignId: ambiguous._id }],
  });
  const expected = fixture.snapshot();
  expected.campaigns[1] = minimized(campaign);
  expect(await fixture.minimize()).toEqual(blocked);
  expect(fixture.snapshot()).toStrictEqual(expected);
});

it("persists an earlier conflict across clean pages while preserving the original deletion proof", async () => {
  const tick = minimizedAt + 1;
  const held = { ...campaign, _id: "held" };
  const eligible = Array.from({ length: 4 }, (_, i) => ({ ...campaign, _id: `eligible-${i}` }));
  const fixture = setup({
    campaigns: [held, ...eligible],
    recordings: [{ _id: "hold", campaignId: held._id }],
    profileDeletionJobs: [{ ...job, campaignCleanupDueAt: tick }],
  });
  const expected = fixture.snapshot();
  const runAfter = vi.fn();
  const recover = (now: number) =>
    fixture.runMutation(() =>
      recoverDueProfileDeletionJobs({ ...fixture.asAdult(null), scheduler: { runAfter } }, now),
    );
  await recover(tick);
  expect(fixture.tables.campaigns).toStrictEqual([
    held,
    ...eligible.slice(0, 3).map(minimized),
    eligible[3],
  ]);
  expect(fixture.tables.profileDeletionJobs).toStrictEqual([
    {
      ...job,
      campaignCleanup: { stage: "campaigns", version: 1, cursor: "4", conflict: true },
      campaignCleanupDueAt: tick + 1,
    },
  ]);
  await recover(tick);
  expect(fixture.pages).toEqual([null]);

  await recover(tick + 1);
  await recover(tick + 2);
  expected.campaigns = [held, ...eligible.map(minimized)];
  expected.profileDeletionJobs = [
    {
      ...job,
      campaignCleanup: { stage: "review", version: 2, reason: "row_conflict" },
      campaignCleanupDueAt: null,
    },
  ];
  expect(fixture.snapshot()).toStrictEqual(expected);
  expect(fixture.pages).toEqual([null, "4"]);
  expect(runAfter).not.toHaveBeenCalled();
});

it("denies stale, terminal and unbound jobs before reading a campaign page", async () => {
  const fixture = setup();
  const before = fixture.snapshot();
  expect(await fixture.minimize("4")).toEqual(blocked);
  expect(await fixture.minimize(null, { ...job, version: job.version - 1 })).toEqual(blocked);
  expect(await fixture.minimize(null, { ...job, familyId: "other-family" })).toEqual(blocked);
  expect(await fixture.minimize(null, { ...job, profileMinimizedAt: undefined })).toEqual(blocked);
  vi.stubEnv("APP_ENV", "production");
  expect(await fixture.minimize()).toEqual(blocked);
  expect(fixture.snapshot()).toStrictEqual(before);
  expect(fixture.pages).toEqual([]);

  vi.stubEnv("APP_ENV", "test");
  for (const stage of ["verified", "review"]) {
    const terminal = { ...job, campaignCleanup: { stage, version: 4 }, campaignCleanupDueAt: null };
    await fixture.db.patch(job._id, {
      campaignCleanup: terminal.campaignCleanup,
      campaignCleanupDueAt: null,
    });
    expect(await fixture.minimize()).toEqual(blocked);
    expect(await fixture.minimize(null, terminal)).toEqual(blocked);
  }
  expect(fixture.pages).toEqual([]);
  expect(fixture.tables.campaigns).toStrictEqual([campaign]);
});

it("accepts a campaign fence on the initial page only after saved legacy verification", async () => {
  const ready = { ...job, campaignCleanupDueAt: minimizedAt + 1 };
  const awaiting = { ...ready, legacyCleanup: { stage: "presence", version: 2 } };
  const fixture = setup({ profileDeletionJobs: [awaiting] });
  expect(await fixture.minimize(null, awaiting)).toEqual(blocked);
  expect(fixture.pages).toEqual([]);

  await fixture.db.patch(job._id, { legacyCleanup: ready.legacyCleanup });
  expect(await fixture.minimize(null, ready)).toEqual(done);
  expect(fixture.tables.profileDeletionJobs).toStrictEqual([ready]);
  expect(fixture.tables.campaigns).toStrictEqual([minimized(campaign)]);
});

it.each(["", "  ", "same-page"])(
  "rejects continuation cursor %j before writing a campaign page",
  async (continueCursor) => {
    const saved = {
      ...job,
      campaignCleanup: { stage: "campaigns", cursor: "same-page", version: 1, conflict: false },
      campaignCleanupDueAt: minimizedAt + 2,
    };
    const fixture = setup({ profileDeletionJobs: [saved] });
    fixture.paginate.mockResolvedValueOnce({ page: [campaign], isDone: false, continueCursor });
    const before = fixture.snapshot();
    await expect(fixture.minimize("same-page", saved)).rejects.toBeInstanceOf(
      ProfileCampaignCursorError,
    );
    expect(fixture.snapshot()).toStrictEqual(before);
    expect(fixture.db.calls.patch).toEqual([]);
  },
);

it("normalizes Convex cursor errors and preserves unexpected transaction failures", async () => {
  const fixture = setup();
  const before = fixture.snapshot();
  for (const error of [
    new Error("InvalidCursor: synthetic decode failure"),
    new ConvexError({ paginationError: "InvalidCursor" }),
  ]) {
    fixture.paginate.mockRejectedValueOnce(error);
    await expect(fixture.minimize()).rejects.toBeInstanceOf(ProfileCampaignCursorError);
  }
  const error = new Error("Synthetic read failure");
  fixture.paginate.mockRejectedValueOnce(error);
  await expect(fixture.minimize()).rejects.toBe(error);
  expect(fixture.snapshot()).toStrictEqual(before);
  expect(fixture.db.calls.patch).toEqual([]);
});
