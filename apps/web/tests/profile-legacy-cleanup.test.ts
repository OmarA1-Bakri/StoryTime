import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  FAMILY_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  profile,
  type Row,
  type TestContext,
} from "./fixtures/invitationDb";

type Stage = "storyChoices" | "presence";
type Page = { nextCursor: string | null; conflict: boolean };

const { removeProfileLegacyPage } = await vi.importActual<{
  removeProfileLegacyPage: (
    ctx: TestContext,
    job: Row,
    stage: Stage,
    cursor: string | null,
  ) => Promise<Page>;
}>("../../../convex/lib/profileLegacyCleanup");

const job: Row = {
  _id: "job",
  schemaVersion: 1,
  environment: "test",
  profileId: PROFILE_ID,
  familyId: FAMILY_ID,
  createdAt: ISSUED_AT,
  chaptersVerifiedAt: ISSUED_AT + 1,
  invitationsVerifiedAt: ISSUED_AT + 2,
  profileMinimizedAt: ISSUED_AT + 3,
  updatedAt: ISSUED_AT + 4,
};
const session: Row = {
  _id: "session",
  profileId: PROFILE_ID,
  campaignId: "campaign",
  startedByUserId: OWNER_ID,
  nearbyAdultUserId: "nearby",
  status: "completed",
  currentPhase: "done",
  createdAt: ISSUED_AT - 100,
  endedAt: ISSUED_AT - 10,
  updatedAt: ISSUED_AT - 10,
};
const campaign: Row = {
  _id: "campaign",
  profileId: PROFILE_ID,
  ownerUserId: OWNER_ID,
  status: "completed",
};
const finishedRow = { nextCursor: null, conflict: false };
const conflictRow = { nextCursor: null, conflict: true };

function entry(stage: Stage, ordinal: number, overrides: Partial<Row> = {}): Row {
  return {
    _id: `${stage}-${ordinal}`,
    _creationTime: ordinal,
    profileId: PROFILE_ID,
    sessionId: session._id,
    ...(stage === "storyChoices"
      ? { campaignId: campaign._id, createdAt: ISSUED_AT - 50 }
      : {
          participantId: `participant-${ordinal}`,
          participantType: "young_participant",
          lastSeenAt: ISSUED_AT - 20,
          status: "left",
        }),
    ...overrides,
  };
}

function setup(overrides: Record<string, Row[]> = {}) {
  vi.stubEnv("APP_ENV", "test");
  const fixture = createInvitationFixture({
    profiles: [
      {
        ...profile(),
        displayName: "",
        ageBand: null,
        replayAllowedForProfile: false,
        status: "archived",
        updatedAt: ISSUED_AT,
      },
      profile(SECOND_PROFILE_ID),
    ],
    sessions: [session],
    campaigns: [campaign],
    recordings: [],
    storyChoices: [],
    presence: [],
    ...overrides,
  });
  const query = fixture.db.query;
  const pages: Array<{ table: Stage; cursor: string | null; size: number }> = [];
  vi.spyOn(fixture.db, "query").mockImplementation((table) => {
    const base = query(table);
    if (table !== "storyChoices" && table !== "presence") return base;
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
            expect(numItems).toBe(16);
            expect(maximumRowsRead).toBe(16);
            pages.push({ table, cursor, size: numItems });
            // Convex cursors keep an index boundary when the previous rows are gone.
            const rows = (await indexed.collect())
              .filter((row) => row._creationTime! > Number(cursor ?? -1))
              .sort((a, b) => a._creationTime! - b._creationTime!);
            const page = rows.slice(0, numItems);
            return {
              page,
              isDone: rows.length <= numItems,
              continueCursor: String(page.at(-1)?._creationTime ?? cursor ?? -1),
            };
          },
        };
      },
    };
  });
  return {
    ...fixture,
    pages,
    remove(stage: Stage, cursor: string | null = null, overrides: Partial<Row> = {}) {
      return fixture.runMutation(() =>
        removeProfileLegacyPage(fixture.asAdult(null), { ...job, ...overrides }, stage, cursor),
      );
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe.each(["storyChoices", "presence"] as const)("%s", (stage) => {
  it("pages past retained conflicts and deleted cursor rows without touching sibling data", async () => {
    const conflict = entry(stage, 1, { sessionId: "dangling" });
    const owned = Array.from({ length: 20 }, (_, index) => entry(stage, index + 2));
    const sibling = entry(stage, 40, { profileId: SECOND_PROFILE_ID });
    const otherStage = stage === "storyChoices" ? "presence" : "storyChoices";
    const fixture = setup({
      [stage]: [conflict, ...owned, sibling],
      [otherStage]: [entry(otherStage, 1)],
    });
    const expected = fixture.snapshot();
    expected[stage] = [conflict, sibling];

    const first = await fixture.remove(stage);
    expect(first).toEqual({ nextCursor: "16", conflict: true });
    expect(fixture.db.calls.delete).toEqual(owned.slice(0, 15).map(({ _id }) => _id));
    expect(await fixture.remove(stage, first.nextCursor)).toEqual(finishedRow);
    expect(fixture.snapshot()).toStrictEqual(expected);
    expect(fixture.pages).toEqual([
      { table: stage, cursor: null, size: 16 },
      { table: stage, cursor: "16", size: 16 },
    ]);
  });

  it("rolls back interrupted writes and tolerates a lost reply and duplicate deliveries", async () => {
    const rows = Array.from({ length: 20 }, (_, index) => entry(stage, index + 1));
    const fixture = setup({ [stage]: rows });
    const before = fixture.snapshot();
    const remove = fixture.db.delete;
    const failure = vi.spyOn(fixture.db, "delete").mockImplementation(async (id) => {
      if (id === rows[1]._id) throw new Error("simulated transaction interruption");
      await remove(id);
    });
    await expect(fixture.remove(stage)).rejects.toThrow("simulated transaction interruption");
    expect(fixture.snapshot()).toStrictEqual(before);
    failure.mockRestore();

    const first = await fixture.remove(stage);
    expect(first).toEqual({ nextCursor: "16", conflict: false });
    const afterFirst = fixture.snapshot();
    const lostReply = async () => {
      await fixture.remove(stage, first.nextCursor);
      throw new Error("simulated lost reply after commit");
    };
    await expect(lostReply()).rejects.toThrow("simulated lost reply after commit");
    expect(afterFirst[stage]).toEqual(rows.slice(16));
    const committed = fixture.snapshot();
    expect(committed[stage]).toEqual([]);
    expect(await fixture.remove(stage, first.nextCursor)).toEqual(finishedRow);
    expect(await fixture.remove(stage)).toEqual(finishedRow);
    expect(fixture.snapshot()).toStrictEqual(committed);
  });

  it.each([
    ["session profile", { sessions: [{ ...session, profileId: SECOND_PROFILE_ID }] }],
    ["session phase", { sessions: [{ ...session, currentPhase: "story" }] }],
    ["session status", { sessions: [{ ...session, status: "paused" }] }],
    ["session end", { sessions: [{ ...session, endedAt: undefined }] }],
    ["post-quarantine end", { sessions: [{ ...session, endedAt: ISSUED_AT + 1 }] }],
    ["missing campaign", { campaigns: [] }],
    ["campaign profile", { campaigns: [{ ...campaign, profileId: SECOND_PROFILE_ID }] }],
    ["campaign owner", { campaigns: [{ ...campaign, ownerUserId: "other-owner" }] }],
    ["retained recording", { recordings: [{ _id: "recording", sessionId: session._id }] }],
  ] satisfies Array<[string, Record<string, Row[]>]>)(
    "preserves a target with uncertain %s",
    async (_, evidence) => {
      const fixture = setup({ ...evidence, [stage]: [entry(stage, 1)] });
      const before = fixture.snapshot();
      expect(await fixture.remove(stage)).toEqual(conflictRow);
      expect(fixture.snapshot()).toStrictEqual(before);
      expect(fixture.db.calls.delete).toEqual([]);
    },
  );

  it.each(["failed", "abandoned"])(
    "accepts an exact %s session without a retained recording",
    async (status) => {
      const fixture = setup({
        sessions: [{ ...session, status }],
        recordings: [{ _id: "sibling-recording", sessionId: "sibling-session" }],
        [stage]: [entry(stage, 1)],
      });
      const expected = fixture.snapshot();
      expected[stage] = [];
      expect(await fixture.remove(stage)).toEqual(finishedRow);
      expect(fixture.snapshot()).toStrictEqual(expected);
    },
  );
});

it("retains unscoped presence and reports explicit rows with conflicting attribution", async () => {
  const rows = [
    entry("presence", 1, { profileId: undefined }),
    entry("presence", 2, { participantType: "remote_adult", userId: "wrong-adult" }),
    entry("presence", 3, { participantType: "remote_adult", userId: OWNER_ID }),
    entry("presence", 4, { participantType: "nearby_adult" }),
    entry("presence", 5, { status: "connected" }),
    entry("presence", 6, { participantType: "egress" }),
    entry("presence", 7, { lastSeenAt: ISSUED_AT + 1 }),
    entry("presence", 8, { userId: OWNER_ID }),
    entry("presence", 9),
  ];
  const fixture = setup({ presence: rows });
  expect(await fixture.remove("presence")).toEqual(conflictRow);
  expect(fixture.tables.presence).toEqual(rows.filter((_, index) => index !== 2 && index !== 8));
});

it("retains choices whose campaign differs from the session or whose timestamps conflict", async () => {
  const rows = [
    entry("storyChoices", 1, { campaignId: "different-campaign" }),
    entry("storyChoices", 2, { lockedAt: ISSUED_AT }),
    entry("storyChoices", 3),
  ];
  const fixture = setup({ storyChoices: rows });
  expect(await fixture.remove("storyChoices")).toEqual(conflictRow);
  expect(fixture.tables.storyChoices).toEqual(rows.slice(0, 2));
});

it.each([
  { profileMinimizedAt: undefined },
  { profileMinimizedAt: ISSUED_AT - 1 },
  { familyId: "wrong-family" },
  { environment: "development" },
])("refuses a page without exact archived binding %j", async (overrides) => {
  const fixture = setup({ storyChoices: [entry("storyChoices", 1)] });
  const before = fixture.snapshot();
  expect(await fixture.remove("storyChoices", null, overrides)).toEqual(conflictRow);
  expect(fixture.pages).toEqual([]);
  expect(fixture.snapshot()).toStrictEqual(before);
});
