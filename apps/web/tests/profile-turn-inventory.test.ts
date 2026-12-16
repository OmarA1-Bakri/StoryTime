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

type FixtureClaim = {
  jobId: string;
  version: number;
  legacyCleanupVersion: number;
  familyId: string;
  profileId: string;
  ownerUserId: string;
  scope: { kind: "campaign"; campaignId: string } | { kind: "session"; sessionId: string };
  cursor: string | null;
  now: number;
};

type InventoryResult = { state: "hold"; reason: string } | { state: "page"; cursor: string | null };

const { inspectProfileTurnInventoryPage } = await vi.importActual<{
  inspectProfileTurnInventoryPage: (
    ctx: Pick<TestContext, "db">,
    claim: FixtureClaim,
  ) => Promise<InventoryResult>;
}>("../../../convex/lib/profileTurnInventory");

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
const campaignScope = { kind: "campaign", campaignId: campaign._id } as const;
const sessionScope = { kind: "session", sessionId: session._id } as const;
const claim: FixtureClaim = {
  jobId: job._id,
  version: job.version,
  legacyCleanupVersion: job.legacyCleanup.version,
  familyId: FAMILY_ID,
  profileId: PROFILE_ID,
  ownerUserId: OWNER_ID,
  scope: campaignScope,
  cursor: null,
  now,
};
const hold = (reason: string) => ({ state: "hold", reason });
const page = (scanned: number, provenanceReview: number, holds: Record<string, number> = {}) => ({
  state: "page",
  scanned,
  provenanceReview,
  holds,
  cursor: null,
});

type PaginationOptions = { cursor: string | null; numItems: number; maximumRowsRead: number };
type TurnPage = {
  page: Row[];
  isDone: boolean;
  continueCursor: string;
  pageStatus?: "SplitRequired";
};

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
  const db = Object.assign(fixture.db, {
    normalizeId(table: string, id: string) {
      return /^[a-z][a-z0-9-]*$/.test(id) && !id.startsWith("wrong-table-") ? id : null;
    },
  });
  const query = db.query;
  const paginate = vi.fn(
    async (
      index: string,
      field: string,
      id: string,
      options: PaginationOptions,
    ): Promise<TurnPage> => {
      expect(index).toBe(field === "campaignId" ? "by_campaign" : "by_session");
      expect(field === "campaignId" || field === "sessionId").toBe(true);
      expect(options.numItems).toBe(4);
      expect(options.maximumRowsRead).toBe(4);
      const rows = fixture.tables.turns.filter((row) => row[field] === id);
      const offset = options.cursor === null ? 0 : Number(options.cursor);
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("InvalidCursor: synthetic");
      const selected = rows.slice(offset, offset + options.numItems);
      const next = offset + selected.length;
      return { page: selected, isDone: next >= rows.length, continueCursor: String(next) };
    },
  );
  vi.spyOn(db, "query").mockImplementation((table) => {
    const root = query(table);
    if (table !== "turns") return root;
    const unexpectedRead = () => {
      throw new Error("Expected one indexed turn pagination");
    };
    return {
      ...root,
      collect: unexpectedRead,
      take: unexpectedRead,
      first: unexpectedRead,
      unique: unexpectedRead,
      order: unexpectedRead,
      paginate: unexpectedRead,
      withIndex(index, build) {
        let selected: { field: string; id: string } | undefined;
        const range = {
          eq(field: string, value: unknown) {
            expect(selected).toBeUndefined();
            expect(typeof value).toBe("string");
            selected = { field, id: String(value) };
            return range;
          },
          lt: unexpectedRead,
          lte: unexpectedRead,
          gt: unexpectedRead,
          gte: unexpectedRead,
        };
        build(range);
        const filter = selected;
        if (!filter) return unexpectedRead();
        return {
          ...root,
          collect: unexpectedRead,
          take: unexpectedRead,
          first: unexpectedRead,
          unique: unexpectedRead,
          order: unexpectedRead,
          paginate(options) {
            return paginate(index, filter.field, filter.id, options as PaginationOptions);
          },
        };
      },
    };
  });
  return {
    ...fixture,
    paginate,
    async inspect(input: Partial<FixtureClaim> = {}) {
      const before = fixture.storedJson();
      try {
        return await inspectProfileTurnInventoryPage(fixture, { ...claim, ...input });
      } finally {
        expect(fixture.storedJson()).toBe(before);
        const { insert, patch, replace, delete: deletes } = fixture.db.calls;
        expect([insert, patch, replace, deletes]).toEqual([[], [], [], []]);
      }
    },
  };
}

function continuation(result: InventoryResult) {
  if (result.state !== "page" || result.cursor === null) throw new Error("Expected continuation");
  return result.cursor;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([campaignScope, sessionScope])(
  "paginates one bounded, content-free page for $kind",
  async (scope) => {
    const fixture = setup({
      turns: Array.from({ length: 9 }, (_, i) => ({
        ...turn,
        _id: "historical-" + i,
        turnIndex: i,
      })),
    });
    const first = await fixture.inspect({ scope });
    const cursor = continuation(first);
    expect(first).toEqual({ ...page(4, 4), cursor });
    expect(fixture.paginate).toHaveBeenCalledTimes(1);
    expect(fixture.db.calls.get.filter((id) => id.startsWith("historical-"))).toEqual([]);
    expect(fixture.db.calls.get.length).toBeLessThanOrEqual(13);
    expect(fixture.db.calls.take).toHaveLength(4 + 4 * 12);
    expect(fixture.db.calls.take.filter(({ table }) => table === "safetyEvents")).toHaveLength(12);

    const second = await fixture.inspect({ scope, cursor });
    const next = continuation(second);
    expect(second).toEqual({ ...page(4, 4), cursor: next });
    expect(next).not.toEqual(cursor);
    expect(await fixture.inspect({ scope, cursor: next })).toEqual(page(1, 1));
    expect(await fixture.inspect({ scope, cursor })).toEqual(second);
    expect(fixture.paginate).toHaveBeenCalledTimes(4);
  },
);

it("holds reverse-only conflicts and safety evidence in their own scope", async () => {
  const fixture = setup({
    campaigns: [campaign, { ...campaign, _id: "other-campaign" }],
    sessions: [session, { ...session, _id: "other-session", campaignId: "other-campaign" }],
    turns: [
      turn,
      { ...turn, _id: "campaign-only", sessionId: "other-session" },
      { ...turn, _id: "session-only", campaignId: "other-campaign" },
      { ...turn, _id: "safety-held" },
    ],
    safetyEvents: [{ _id: "safety", turnId: "safety-held", profileId: SECOND_PROFILE_ID }],
  });
  const expected = page(3, 1, { turn_scope_unverified: 1, safety_dependency: 1 });
  expect(await fixture.inspect()).toEqual(expected);
  expect(await fixture.inspect({ scope: sessionScope })).toEqual(expected);
  expect(fixture.paginate.mock.calls.map(([index]) => index)).toEqual([
    "by_campaign",
    "by_session",
  ]);
});

const ambiguousScope = { ...campaignScope, sessionId: session._id };

it.each([
  ["stale job", { version: job.version - 1 }, {}, "profile_job_unverified"],
  ["foreign owner", { ownerUserId: "other-owner" }, {}, "profile_job_unverified"],
  [
    "duplicate proof",
    {},
    { auditLogs: [quarantine, minimization, { ...quarantine, _id: "duplicate" }] },
    "profile_job_unverified",
  ],
  [
    "foreign campaign",
    {},
    { campaigns: [{ ...campaign, ownerUserId: "other-owner" }] },
    "inventory_scope_unverified",
  ],
  [
    "foreign session",
    { scope: sessionScope },
    { sessions: [{ ...session, profileId: SECOND_PROFILE_ID }] },
    "inventory_scope_unverified",
  ],
  [
    "missing session parent",
    { scope: sessionScope },
    { campaigns: [] },
    "inventory_scope_unverified",
  ],
  [
    "nonhistorical session",
    { scope: sessionScope },
    { sessions: [{ ...session, currentPhase: "story" }] },
    "inventory_scope_unverified",
  ],
  ["ambiguous scope", { scope: ambiguousScope }, {}, "inventory_scope_unverified"],
  ["malformed job ID", { jobId: "?" }, {}, "profile_job_unverified"],
  [
    "wrong-table scope ID",
    { scope: { ...campaignScope, campaignId: "wrong-table-session" } },
    {},
    "inventory_scope_unverified",
  ],
  ["blank cursor", { cursor: " " }, {}, "inventory_cursor_invalid"],
  ["malformed continuation", { cursor: "arbitrary" }, {}, "inventory_cursor_invalid"],
] satisfies [string, Partial<FixtureClaim>, Partial<Tables>, string][])(
  "denies %s before enumeration, including an empty index",
  async (_, input, tables, reason) => {
    const fixture = setup({ turns: [], ...tables });
    expect(await fixture.inspect(input)).toEqual(hold(reason));
    expect(fixture.paginate).not.toHaveBeenCalled();
  },
);

it("returns a terminal zero count for an authorized empty index", async () => {
  const fixture = setup({ turns: [] });
  expect(await fixture.inspect()).toEqual(page(0, 0));
  expect(fixture.paginate).toHaveBeenCalledTimes(1);
});

it("rejects a continuation across scopes or after the job or scope changes", async () => {
  const fixture = setup({
    turns: Array.from({ length: 5 }, (_, i) => ({ ...turn, _id: "turn-" + i })),
  });
  const cursor = continuation(await fixture.inspect());
  expect(await fixture.inspect({ cursor, scope: sessionScope })).toEqual(
    hold("inventory_cursor_invalid"),
  );
  fixture.tables.campaigns[0].updatedAt = campaign.updatedAt + 1;
  expect(await fixture.inspect({ cursor })).toEqual(hold("inventory_cursor_invalid"));
  fixture.tables.profileDeletionJobs[0].version = job.version + 1;
  expect(await fixture.inspect({ cursor })).toEqual(hold("profile_job_unverified"));
  expect(await fixture.inspect({ cursor, version: job.version + 1 })).toEqual(
    hold("inventory_cursor_invalid"),
  );
  expect(fixture.paginate).toHaveBeenCalledTimes(1);
});

it.each([
  { page: [turn, turn], isDone: true, continueCursor: "2" },
  {
    page: Array.from({ length: 5 }, (_, i) => ({ ...turn, _id: String(i) })),
    isDone: true,
    continueCursor: "5",
  },
  { page: [{ ...turn, campaignId: "outside-index" }], isDone: true, continueCursor: "1" },
  { page: [turn], isDone: false, continueCursor: "" },
  { page: [], isDone: false, continueCursor: "2" },
  { page: [turn], isDone: true, continueCursor: "1", pageStatus: "SplitRequired" },
] satisfies TurnPage[])(
  "fails closed on malformed or incomplete pagination results",
  async (result) => {
    const fixture = setup();
    fixture.paginate.mockResolvedValueOnce(result);
    expect(await fixture.inspect()).toEqual(hold("inventory_cursor_invalid"));
    expect(fixture.paginate).toHaveBeenCalledTimes(1);
    expect(fixture.db.calls.take).toHaveLength(4);
  },
);

it("rejects a stalled continuation and normalizes an invalid native cursor", async () => {
  const fixture = setup({
    turns: Array.from({ length: 5 }, (_, i) => ({ ...turn, _id: "turn-" + i })),
  });
  const cursor = continuation(await fixture.inspect());
  const native = fixture.paginate.mock.calls[0][3];
  expect(native.cursor).toBeNull();
  fixture.paginate.mockResolvedValueOnce({ page: [turn], isDone: false, continueCursor: "4" });
  expect(await fixture.inspect({ cursor })).toEqual(hold("inventory_cursor_invalid"));
  fixture.paginate.mockRejectedValueOnce(new Error("InvalidCursor: synthetic internal detail"));
  expect(await fixture.inspect({ cursor })).toEqual(hold("inventory_cursor_invalid"));
  fixture.paginate.mockRejectedValueOnce(new Error("synthetic transient failure"));
  await expect(fixture.inspect({ cursor })).rejects.toThrow("synthetic transient failure");
  expect(await fixture.inspect({ cursor })).toEqual(page(1, 1));
});

function barrier() {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { reached, release };
}

it("gives simultaneous retries the same summary without recording progress", async () => {
  const fixture = setup();
  const implementation = fixture.paginate.getMockImplementation();
  if (!implementation) throw new Error("Expected mock implementation");
  let arrivals = 0;
  const bothArrived = barrier();
  const release = barrier();
  fixture.paginate.mockImplementation(async (...args) => {
    if (++arrivals === 2) bothArrived.release();
    await release.reached;
    return implementation(...args);
  });
  const first = fixture.inspect();
  const duplicate = fixture.inspect();
  await Promise.race([bothArrived.reached, Promise.all([first, duplicate])]);
  release.release();
  expect(await Promise.all([first, duplicate])).toEqual([page(1, 1), page(1, 1)]);
  expect(fixture.paginate).toHaveBeenCalledTimes(2);
});
