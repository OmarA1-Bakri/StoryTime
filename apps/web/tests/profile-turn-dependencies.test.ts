import { afterEach, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  FAMILY_ID,
  ISSUED_AT,
  OWNER_ID,
  profile,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  type Row,
  type Tables,
  type TestContext,
} from "./fixtures/invitationDb";

const { inspectProfileTurnDependencies } = await vi.importActual<{
  inspectProfileTurnDependencies: (
    ctx: Pick<TestContext, "db">,
    input: typeof claim,
  ) => Promise<unknown>;
}>("../../../convex/lib/profileTurnDependencies");

const now = ISSUED_AT + 100;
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
  removalRequestId: "removal",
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
  campaignCleanup: { stage: "review", reason: "row_conflict", version: 1 },
  campaignCleanupDueAt: null,
};
const archivedProfile = {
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
const quarantine = {
  _id: "quarantine-audit",
  targetType: "profile",
  targetId: PROFILE_ID,
  actorUserId: OWNER_ID,
  action: "profile.deletion.quarantined",
  createdAt: ISSUED_AT,
};
const minimization = {
  ...quarantine,
  _id: "minimization-audit",
  action: "profile.deletion.minimized",
  createdAt: minimizedAt,
};
const campaign = {
  _id: "target-campaign",
  profileId: PROFILE_ID,
  ownerUserId: OWNER_ID,
  status: "completed",
  title: "Synthetic campaign title",
  createdAt: ISSUED_AT - 100,
  updatedAt: ISSUED_AT - 5,
};
const session = {
  _id: "target-session",
  campaignId: campaign._id,
  profileId: PROFILE_ID,
  startedByUserId: OWNER_ID,
  currentPhase: "done",
  status: "completed",
  createdAt: ISSUED_AT - 90,
  startedAt: ISSUED_AT - 85,
  storyStartedAt: ISSUED_AT - 80,
  endedAt: ISSUED_AT - 10,
  updatedAt: ISSUED_AT - 7,
};
const turn = {
  _id: "target-turn",
  sessionId: session._id,
  campaignId: campaign._id,
  turnIndex: 0,
  speakerParticipantId: "synthetic-participant",
  speakerRole: "young_participant",
  status: "completed",
  safetyStatus: "approved",
  createdAt: ISSUED_AT - 50,
  updatedAt: ISSUED_AT - 40,
  transcript: "Synthetic transcript",
  storyBeat: "Synthetic beat",
  caption: "Synthetic caption",
  nextTurnPrompt: "Synthetic prompt",
};
const claim = {
  jobId: job._id,
  version: job.version,
  legacyCleanupVersion: job.legacyCleanup.version,
  familyId: FAMILY_ID,
  profileId: PROFILE_ID,
  ownerUserId: OWNER_ID,
  turnId: turn._id,
  now,
};

const review = { state: "provenance_review" };
const hold = (reason: string) => ({ state: "hold", reason });

function setup(overrides: Partial<Tables> = {}) {
  vi.stubEnv("APP_ENV", "test");
  const fixture = createInvitationFixture({
    profiles: [archivedProfile, profile(SECOND_PROFILE_ID)],
    profileDeletionJobs: [job],
    dataRemovalRequests: [removal],
    auditLogs: [quarantine, minimization],
    campaigns: [campaign],
    sessions: [session],
    turns: [turn],
    ...overrides,
  });
  return {
    ...fixture,
    async inspect(input: Partial<typeof claim> = {}) {
      const before = fixture.storedJson();
      const result = await inspectProfileTurnDependencies(fixture, { ...claim, ...input });
      expect(fixture.storedJson()).toBe(before);
      const { insert, patch, replace, delete: deletes } = fixture.db.calls;
      expect([insert, patch, replace, deletes]).toEqual([[], [], [], []]);
      return result;
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("flags the historical four-field completed turn for provenance review", async () => {
  expect(await setup().inspect()).toEqual(review);
});

it.each([
  { version: job.version - 1 },
  { legacyCleanupVersion: job.legacyCleanup.version - 1 },
  { familyId: "sibling-family" },
  { profileId: SECOND_PROFILE_ID },
  { ownerUserId: "sibling-owner" },
  { now: minimizedAt },
])("holds a stale or mismatched claim %j before reading the turn", async (input) => {
  const fixture = setup();
  expect(await fixture.inspect(input)).toEqual(hold("profile_job_unverified"));
  expect(fixture.db.calls.get).not.toContain(turn._id);
});

it.each(["production", "preview", "development", ""])(
  "holds a test job in the %j environment before reading the turn",
  async (environment) => {
    const fixture = setup();
    vi.stubEnv("APP_ENV", environment);
    expect(await fixture.inspect()).toEqual(hold("profile_job_unverified"));
    expect(fixture.db.calls.get).not.toContain(turn._id);
  },
);

it.each<[string, Partial<Tables>]>([
  ["missing job", { profileDeletionJobs: [] }],
  ["duplicate profile job", { profileDeletionJobs: [job, { ...job, _id: "duplicate" }] }],
  [
    "duplicate command on a different profile",
    { profileDeletionJobs: [job, { ...job, _id: "duplicate", profileId: SECOND_PROFILE_ID }] },
  ],
  ["stale status", { profileDeletionJobs: [{ ...job, status: "running" }] }],
  ["missing legacy proof", { profileDeletionJobs: [{ ...job, legacyCleanup: undefined }] }],
  ["nonterminal legacy proof", { profileDeletionJobs: [{ ...job, legacyCleanupDueAt: now }] }],
  ["unordered stage times", { profileDeletionJobs: [{ ...job, chaptersVerifiedAt: now }] }],
  ["dirty profile", { profiles: [{ ...archivedProfile, avatarKey: "synthetic" }] }],
  ["owner conflict", { profiles: [{ ...archivedProfile, ownerUserId: "other-owner" }] }],
  ["missing family", { families: [] }],
  ["missing removal", { dataRemovalRequests: [] }],
  ["contradictory removal", { dataRemovalRequests: [{ ...removal, sessionId: session._id }] }],
  ["duplicate removal", { dataRemovalRequests: [removal, { ...removal, _id: "duplicate" }] }],
  ["missing quarantine audit", { auditLogs: [minimization] }],
  ["stale minimization audit", { auditLogs: [quarantine, { ...minimization, createdAt: now }] }],
  [
    "duplicate audit",
    { auditLogs: [quarantine, { ...quarantine, _id: "duplicate" }, minimization] },
  ],
  [
    "ambiguous audit history",
    {
      auditLogs: [
        quarantine,
        minimization,
        ...Array.from({ length: 15 }, (_, i) => ({
          ...quarantine,
          _id: `other-audit-${i}`,
          action: "synthetic.other",
        })),
      ],
    },
  ],
])("holds %s before reading turn content", async (_, tables) => {
  const fixture = setup(tables);
  expect(await fixture.inspect()).toEqual(hold("profile_job_unverified"));
  expect(fixture.db.calls.get).not.toContain(turn._id);
});

it.each<[string, Partial<Tables>]>([
  ["missing turn", { turns: [] }],
  ["missing campaign", { campaigns: [] }],
  ["missing session", { sessions: [] }],
  ["sibling campaign", { campaigns: [{ ...campaign, profileId: SECOND_PROFILE_ID }] }],
  ["sibling session", { sessions: [{ ...session, profileId: SECOND_PROFILE_ID }] }],
  ["foreign campaign owner", { campaigns: [{ ...campaign, ownerUserId: "other-owner" }] }],
  ["crossed joins", { sessions: [{ ...session, campaignId: "other-campaign" }] }],
])("holds %s without exposing which join failed", async (_, tables) => {
  expect(await setup(tables).inspect()).toEqual(hold("turn_scope_unverified"));
});

it.each<[string, Partial<Tables>]>([
  ["active campaign", { campaigns: [{ ...campaign, status: "active" }] }],
  ["unknown campaign state", { campaigns: [{ ...campaign, status: "unknown" }] }],
  ["open session", { sessions: [{ ...session, currentPhase: "story" }] }],
  ["unknown session state", { sessions: [{ ...session, status: "unknown" }] }],
  ["missing end timestamp", { sessions: [{ ...session, endedAt: undefined }] }],
  ["late campaign", { campaigns: [{ ...campaign, updatedAt: ISSUED_AT + 1 }] }],
  ["late session", { sessions: [{ ...session, updatedAt: ISSUED_AT + 1 }] }],
  ["before story start", { turns: [{ ...turn, createdAt: session.storyStartedAt - 1 }] }],
  ["after session end", { turns: [{ ...turn, updatedAt: session.endedAt + 1 }] }],
  [
    "turn at quarantine",
    {
      sessions: [{ ...session, updatedAt: ISSUED_AT, endedAt: ISSUED_AT }],
      turns: [{ ...turn, updatedAt: ISSUED_AT }],
    },
  ],
])("holds %s outside the closed historical window", async (_, tables) => {
  expect(await setup(tables).inspect()).toEqual(hold("turn_window_unverified"));
});

it.each([
  { status: "unknown" },
  { status: "started" },
  { safetyStatus: "modified" },
  { safetyStatus: "blocked" },
  { safetyStatus: "pending" },
  { turnIndex: -1 },
  { speakerParticipantId: "" },
  { transcript: undefined },
  { storyBeat: undefined },
  { caption: undefined },
  { nextTurnPrompt: undefined },
  { transcriptConfidence: 0 },
  { imagePrompt: "Synthetic image prompt" },
  { videoTimestampMs: 0 },
  { errorCode: "Synthetic failure" },
])("holds incomplete or unrecognized turn shape %j", async (overrides) => {
  expect(await setup({ turns: [{ ...turn, ...overrides }] }).inspect()).toEqual(
    hold("turn_provenance_unknown"),
  );
});

it.each(["rawAudioAssetId", "imageAssetId"])("holds a dangling %s", async (field) => {
  expect(await setup({ turns: [{ ...turn, [field]: "missing-asset" }] }).inspect()).toEqual(
    hold("asset_dependency"),
  );
});

it.each<[string, string, Row, string]>([
  ["session asset", "assets", { _id: "asset", sessionId: session._id }, "asset_dependency"],
  ["profile-only asset", "assets", { _id: "asset", profileId: PROFILE_ID }, "asset_dependency"],
  [
    "contradictory session recording",
    "recordings",
    { _id: "recording", sessionId: session._id, campaignId: "other", profileId: SECOND_PROFILE_ID },
    "recording_dependency",
  ],
  [
    "contradictory campaign recording",
    "recordings",
    {
      _id: "recording",
      campaignId: campaign._id,
      sessionId: "other",
      profileId: SECOND_PROFILE_ID,
    },
    "recording_dependency",
  ],
  [
    "profile-only recording association",
    "recordings",
    { _id: "recording", profileId: PROFILE_ID, sessionId: "other", campaignId: "other" },
    "recording_dependency",
  ],
  [
    "orphaned composition event",
    "compositionEvents",
    { _id: "event", sessionId: session._id, recordingId: "missing-recording" },
    "recording_dependency",
  ],
  [
    "turn-only safety event",
    "safetyEvents",
    { _id: "event", turnId: turn._id },
    "safety_dependency",
  ],
  [
    "fully contradictory safety event",
    "safetyEvents",
    { _id: "event", turnId: turn._id, sessionId: "other", profileId: SECOND_PROFILE_ID },
    "safety_dependency",
  ],
  [
    "session-only safety event",
    "safetyEvents",
    { _id: "event", sessionId: session._id },
    "safety_dependency",
  ],
  [
    "profile-only safety event",
    "safetyEvents",
    { _id: "event", profileId: PROFILE_ID },
    "safety_dependency",
  ],
  [
    "stray story choice",
    "storyChoices",
    { _id: "choice", campaignId: campaign._id },
    "ambiguous_dependency",
  ],
  [
    "stray presence",
    "presence",
    { _id: "presence", sessionId: session._id },
    "ambiguous_dependency",
  ],
])("holds %s and returns only its reason code", async (_, table, row, reason) => {
  expect(await setup({ [table]: [row] }).inspect()).toEqual(hold(reason));
});

it("uses only exact bounded indexes and keeps unrelated sibling data intact", async () => {
  const sibling = {
    profileId: SECOND_PROFILE_ID,
    sessionId: "other-session",
    campaignId: "other-campaign",
  };
  const fixture = setup({
    assets: [{ ...sibling, _id: "sibling-asset" }],
    recordings: [{ ...sibling, _id: "sibling-recording" }],
    safetyEvents: [{ ...sibling, _id: "sibling-event", turnId: "sibling-turn" }],
    storyChoices: [{ ...sibling, _id: "sibling-choice" }],
    presence: [{ ...sibling, _id: "sibling-presence" }],
    turns: [turn, { ...turn, ...sibling, _id: "sibling-turn" }],
  });
  const baseQuery = fixture.db.query;
  vi.spyOn(fixture.db, "query").mockImplementation((table) => ({
    ...baseQuery(table),
    withIndex(index, build) {
      const indexed = baseQuery(table).withIndex(index, build);
      return {
        ...indexed,
        collect: vi.fn(() => {
          throw new Error("unbounded query");
        }),
      };
    },
  }));
  expect(await fixture.inspect()).toEqual(review);
  const { take } = fixture.db.calls;
  expect(take).toContainEqual({
    table: "safetyEvents",
    index: "by_turn",
    filters: [{ op: "eq", field: "turnId", value: turn._id }],
    limit: 1,
  });
  expect(take).toHaveLength(16);
  expect(
    take.every(
      ({ index, filters, limit }) => index && filters.every(({ op }) => op === "eq") && limit <= 17,
    ),
  ).toBe(true);
  expect(fixture.db.calls.get).toEqual([
    job._id,
    PROFILE_ID,
    FAMILY_ID,
    turn._id,
    session._id,
    campaign._id,
  ]);
});

it("returns the same read-only classification for overlapping duplicate requests", async () => {
  const fixture = setup();
  const get = fixture.db.get;
  let started!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.spyOn(fixture.db, "get").mockImplementationOnce(async (id) => {
    started();
    await barrier;
    return get(id);
  });
  const first = fixture.inspect();
  await firstStarted;
  try {
    expect(await fixture.inspect()).toEqual(review);
  } finally {
    release();
    await expect(first).resolves.toEqual(review);
  }
});
