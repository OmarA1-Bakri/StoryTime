import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCallFixture, LEGACY_SESSION_ID } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  GUARDIAN_MEMBERSHIP_ID,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const { mutationGeneric, queryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return { mutation: mutationGeneric, query: queryGeneric };
});

type Handler<Args> = { _handler: (ctx: TestContext, args: Args) => Promise<unknown> };

const baton = await vi.importActual<{
  passBaton: Handler<{ sessionId: string; fromParticipantId: string; toParticipantId: string }>;
}>("../../../convex/baton");
const turns = await vi.importActual<{
  listForSession: Handler<{ sessionId: string }>;
  addTurn: Handler<{ sessionId: string; participantId: string; role: "young_participant" }>;
  finishTurn: Handler<{
    turnId: string;
    transcript: string;
    storyBeat: string;
    caption: string;
    nextTurnPrompt: string;
  }>;
}>("../../../convex/turnOps");
const choices = await vi.importActual<{
  listForSession: Handler<{ sessionId: string }>;
  addChoiceSet: Handler<{ sessionId: string; category: "character"; options: string[] }>;
  selectChoice: Handler<{
    choiceId: string;
    selectedValue: string;
    selectedByParticipantId: string;
  }>;
}>("../../../convex/choiceOps");

const campaignId = "synthetic-campaign";
const choiceId = "synthetic-choice";
const turnId = "synthetic-turn";
const participant = "synthetic-child-participant";
const privateContent = "synthetic-private-marker";
const sessionId = LEGACY_SESSION_ID;

const operations = [
  {
    name: "passBaton",
    run: (ctx: TestContext) =>
      baton.passBaton._handler(ctx, {
        sessionId,
        fromParticipantId: participant,
        toParticipantId: "synthetic-remote-participant",
      }),
  },
  {
    name: "listTurns",
    run: (ctx: TestContext) => turns.listForSession._handler(ctx, { sessionId }),
  },
  {
    name: "addTurn",
    run: (ctx: TestContext) =>
      turns.addTurn._handler(ctx, {
        sessionId,
        participantId: participant,
        role: "young_participant",
      }),
  },
  {
    name: "listChoices",
    run: (ctx: TestContext) => choices.listForSession._handler(ctx, { sessionId }),
  },
  {
    name: "addChoiceSet",
    run: (ctx: TestContext) =>
      choices.addChoiceSet._handler(ctx, {
        sessionId,
        category: "character",
        options: [privateContent],
      }),
  },
  {
    name: "selectChoice",
    run: (ctx: TestContext) =>
      choices.selectChoice._handler(ctx, {
        choiceId,
        selectedValue: privateContent,
        selectedByParticipantId: participant,
      }),
  },
];

function fixture() {
  const db = createCallFixture();
  Object.assign(db.tables.sessions[0], {
    campaignId,
    startedByUserId: OWNER_ID,
    nearbyAdultUserId: GUARDIAN_ID,
    status: "active",
    currentPhase: "story",
    batonHolderParticipantId: participant,
  });
  db.tables.campaigns = [
    { _id: campaignId, ownerUserId: OWNER_ID, profileId: PROFILE_ID, status: "active" },
  ];
  db.tables.turns = [
    { _id: turnId, sessionId, campaignId, transcript: privateContent, safetyStatus: "pending" },
  ];
  db.tables.storyChoices = [
    { _id: choiceId, sessionId, campaignId, profileId: PROFILE_ID, options: [privateContent] },
  ];
  db.tables.compositionEvents = [];
  return db;
}

type StoryFixture = ReturnType<typeof fixture>;

async function expectDenied(db: StoryFixture, run: () => Promise<unknown>, code: string) {
  const before = db.snapshot();
  const query = vi.spyOn(db.db, "query");
  const error: unknown = await run().then(
    () => {
      throw new Error("Legacy handler unexpectedly resolved");
    },
    (reason: unknown) => reason,
  );
  expect(error).toMatchObject({ data: { code } });
  expect(String(error)).not.toContain(privateContent);
  expect(query).not.toHaveBeenCalledWith("turns");
  expect(query).not.toHaveBeenCalledWith("storyChoices");
  const { insert, patch, replace, delete: deleted } = db.db.calls;
  expect([insert, patch, replace, deleted]).toEqual([[], [], [], []]);
  expect(db.snapshot()).toEqual(before);
  const queriedTables = query.mock.calls.map(([table]) => table);
  query.mockRestore();
  return queriedTables;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("VPC_PROVIDER", "mock");
  vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", "notice-call");
  vi.stubEnv("STORYTIME_CONSENT_TERMS_VERSION", "terms-call");
  vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", "privacy-call");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe.each(operations)("legacy $name", ({ run }) => {
  it.each([
    { label: "anonymous", adult: null },
    { label: "unrelated adult with a legacy grant", adult: OTHER_ID },
    { label: "revoked nearby guardian", adult: GUARDIAN_ID },
    { label: "owner with no current consent", adult: OWNER_ID },
  ])("denies $label without writes or story disclosure", async ({ adult }) => {
    const db = fixture();
    if (adult === GUARDIAN_ID) {
      const member = db.tables.familyMembers.find(({ _id }) => _id === GUARDIAN_MEMBERSHIP_ID);
      expect(member).toBeDefined();
      Object.assign(member!, { status: "revoked", revokedAt: ISSUED_AT });
    }
    if (adult === OWNER_ID) db.tables.consentGrants = [];

    await expectDenied(db, () => run(db.asAdult(adult)), "story_access_unavailable");
    if (adult === null) expect(db.db.calls.get).toEqual([]);
  });

  it("denies an authorized owner even with a same-profile active chapter and verified consent", async () => {
    const db = fixture();
    db.tables.chapters.push({
      _id: "synthetic-unbound-chapter",
      familyId: FAMILY_ID,
      profileId: PROFILE_ID,
      schemaVersion: 1,
      version: 2,
      status: "STORY_ACTIVE",
      createdAt: ISSUED_AT,
      updatedAt: ISSUED_AT,
    });
    const queriedTables = await expectDenied(db, () => run(db.caller), "story_access_unavailable");
    expect(queriedTables).toContain("consentGrants");
  });
});

it("denies a choice whose profile does not match its session", async () => {
  const db = fixture();
  db.tables.storyChoices[0].profileId = SECOND_PROFILE_ID;
  await expectDenied(db, () => operations[5].run(db.caller), "story_access_unavailable");
  expect(db.db.calls.get).toEqual([choiceId, sessionId]);
});

it.each([null, OWNER_ID, GUARDIAN_ID, OTHER_ID])(
  "never accepts caller-authored approved turn output from %s",
  async (adult) => {
    const db = fixture();
    await expectDenied(
      db,
      () =>
        turns.finishTurn._handler(db.asAdult(adult), {
          turnId,
          transcript: "forged transcript",
          storyBeat: "forged beat",
          caption: "forged caption",
          nextTurnPrompt: "forged prompt",
        }),
      "story_output_unavailable",
    );
    expect(db.db.calls.get).toEqual([]);
  },
);
