import { createHash } from "node:crypto";
import { issueRecentAuthProof } from "@storytime/validators";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  FAMILY_ID,
  GUARDIAN_ID,
  identityFor,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  type Fixture,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const { mutationGeneric, queryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return { mutation: mutationGeneric, query: queryGeneric };
});

type Handler<Args, Result> = { _handler: (ctx: TestContext, args: Args) => Promise<Result> };
type Command = { profileId: string; requestId: string };
type Receipt = { status: "quarantined" | "partial"; updatedAt: number };
type Options = {
  profiles: Array<{
    profileId: string;
    familyId: string;
    displayName: string;
    role: "owner" | "guardian";
  }>;
  receipts: Array<Receipt & { profileId: string; familyId: string }>;
};

const { request, status } = await vi.importActual<{
  request: Handler<Command & { recentAuthProof: string }, Receipt>;
  status: Handler<{ profileId: string }, Receipt | null>;
}>("../../../convex/profileDeletion");
const { list } = await vi.importActual<{
  list: Handler<Record<string, never>, Options | null>;
}>("../../../convex/profileDeletionOptions");

const issuer = "https://profile-minimized.test.example";
const secret = "synthetic-minimized-profile-proof-key";
const sessions = {
  [OWNER_ID]: "sess_Owner",
  [GUARDIAN_ID]: "sess_Guardian",
  [OTHER_ID]: "sess_Other",
};
type AdultId = keyof typeof sessions;

const command = { profileId: PROFILE_ID, requestId: "b8b1f16b-54ec-49d2-916b-ad159ec053e1" };
const newCommand = { ...command, requestId: "b8b1f16b-54ec-49d2-916b-ad159ec053e2" };
const minimizedAt = ISSUED_AT + 3_000;
const receipt = { status: "quarantined", updatedAt: minimizedAt };
const partialReceipt = { ...receipt, status: "partial" };
const reviewReasons = ["binding_mismatch", "row_conflict", "progress_mismatch"] as const;
const legacyVerified = {
  legacyCleanup: { version: 3, stage: "verified" },
  legacyCleanupDueAt: null,
};
const siblingOption = {
  profileId: SECOND_PROFILE_ID,
  familyId: FAMILY_ID,
  displayName: "Bea",
  role: "owner",
};
const denied = { data: { code: "profile_deletion_denied" } };

const adult = (fixture: Fixture, id: AdultId) => fixture.asAdult(id, { issuer, sid: sessions[id] });
const options = (fixture: Fixture, id: AdultId) => list._handler(adult(fixture, id), {});
const read = (fixture: Fixture, id: AdultId, profileId = PROFILE_ID) =>
  status._handler(adult(fixture, id), { profileId });
const submit = (fixture: Fixture, id: AdultId, recentAuthProof: string, payload = command) =>
  fixture.runMutation(() => request._handler(adult(fixture, id), { ...payload, recentAuthProof }));

async function proofFor(id: AdultId, payload = command, now = ISSUED_AT) {
  const proof = await issueRecentAuthProof({
    key: secret,
    identity: { issuer, subject: identityFor(id).subject, sid: sessions[id] },
    environment: "test",
    action: "profileDeletion:request",
    payload,
    claims: { fva: [0, -1], iat: now / 1000 - 10, exp: now / 1000 + 120 },
    nowMs: now,
  });
  if (!proof) throw new Error("Synthetic profile removal proof was not issued");
  return proof;
}

async function reloadMinimizedProfile(requester: AdultId, savedProgress = {}) {
  const fixture = createInvitationFixture({
    trustedDevices: Object.entries(sessions).map(([adultUserId, sid]) => ({
      _id: `device-${adultUserId}`,
      adultUserId,
      environment: "test",
      sessionBindingHash: createHash("sha256")
        .update(JSON.stringify([issuer, sid]))
        .digest("hex"),
      status: "active",
    })),
  });
  fixture.tables.familyMembers[1].canInviteApprovedAdults = false;
  fixture.tables.profiles[0].avatarKey = "synthetic-target-avatar";
  const sibling = structuredClone(fixture.tables.profiles[1]);
  const proof = await proofFor(requester);
  await expect(submit(fixture, requester, proof)).resolves.toStrictEqual({
    status: "quarantined",
    updatedAt: ISSUED_AT,
  });

  // Simulate the worker's saved result and reload it into a new fixture for receipt recovery.
  const saved = fixture.snapshot();
  const [archived] = saved.profiles;
  delete archived.avatarKey;
  Object.assign(archived, { displayName: "", ageBand: null, replayAllowedForProfile: false });
  Object.assign(saved.profileDeletionJobs[0], {
    status: "further_inventory_pending",
    attempt: 3,
    version: 7,
    chaptersVerifiedAt: ISSUED_AT + 1_000,
    invitationsVerifiedAt: ISSUED_AT + 2_000,
    profileMinimizedAt: minimizedAt,
    updatedAt: minimizedAt,
    ...savedProgress,
  });
  vi.setSystemTime(ISSUED_AT + 61_000);
  return { fixture: createInvitationFixture(saved), proof, sibling };
}

beforeEach(() => {
  vi.useFakeTimers({ now: ISSUED_AT });
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
  vi.stubEnv("STORYTIME_REAUTH_SECRET", secret);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe.each([
  { label: "waiting", savedProgress: {}, expected: receipt },
  {
    label: "choice cleanup in progress",
    savedProgress: {
      legacyCleanup: { version: 1, stage: "storyChoices", cursor: "next", conflict: true },
      legacyCleanupDueAt: minimizedAt + 1,
    },
    expected: receipt,
  },
  {
    label: "presence cleanup in progress",
    savedProgress: {
      legacyCleanup: { version: 2, stage: "presence", cursor: null, conflict: false },
      legacyCleanupDueAt: minimizedAt + 2,
    },
    expected: receipt,
  },
  {
    label: "verified cleanup",
    savedProgress: legacyVerified,
    expected: receipt,
  },
  { label: "existing partial job", savedProgress: { status: "partial" }, expected: partialReceipt },
  ...reviewReasons.map((reason) => ({
    label: `legacy review (${reason})`,
    savedProgress: {
      legacyCleanup: { version: 3, stage: "review", reason },
      legacyCleanupDueAt: null,
    },
    expected: partialReceipt,
  })),
  {
    label: "campaign cleanup in progress",
    savedProgress: {
      ...legacyVerified,
      campaignCleanup: { version: 1, stage: "campaigns", cursor: "next", conflict: true },
      campaignCleanupDueAt: minimizedAt + 3,
    },
    expected: receipt,
  },
  {
    label: "verified campaign cleanup",
    savedProgress: {
      ...legacyVerified,
      campaignCleanup: { version: 2, stage: "verified" },
      campaignCleanupDueAt: null,
    },
    expected: receipt,
  },
  ...reviewReasons.map((reason) => ({
    label: `campaign review (${reason})`,
    savedProgress: {
      ...legacyVerified,
      campaignCleanup: { version: 2, stage: "review", reason },
      campaignCleanupDueAt: null,
    },
    expected: partialReceipt,
  })),
])(
  "profile removal receipts after archived profile minimization ($label)",
  ({ savedProgress, expected }) => {
    it.each([OWNER_ID, GUARDIAN_ID] as const)(
      "preserves current receipt access after reload and permits an expired proof retry by %s",
      async (requester) => {
        const { fixture, proof, sibling } = await reloadMinimizedProfile(requester, savedProgress);
        const saved = fixture.snapshot();
        const listedReceipt = { ...expected, profileId: PROFILE_ID, familyId: FAMILY_ID };
        await expect(read(fixture, OWNER_ID)).resolves.toStrictEqual(expected);
        await expect(read(fixture, GUARDIAN_ID)).resolves.toStrictEqual(expected);
        await expect(options(fixture, OWNER_ID)).resolves.toStrictEqual({
          profiles: [siblingOption],
          receipts: [listedReceipt],
        });
        await expect(options(fixture, GUARDIAN_ID)).resolves.toStrictEqual({
          profiles: [],
          receipts: [listedReceipt],
        });
        await expect(read(fixture, OWNER_ID, SECOND_PROFILE_ID)).resolves.toBeNull();
        await expect(submit(fixture, requester, proof)).resolves.toStrictEqual(expected);
        const other = requester === OWNER_ID ? GUARDIAN_ID : OWNER_ID;
        await expect(
          submit(fixture, other, await proofFor(other, command, Date.now())),
        ).rejects.toMatchObject(denied);
        await expect(
          submit(fixture, requester, await proofFor(requester, newCommand, Date.now()), newCommand),
        ).rejects.toMatchObject(denied);
        const siblingCommand = { ...command, profileId: SECOND_PROFILE_ID };
        await expect(submit(fixture, requester, proof, siblingCommand)).rejects.toMatchObject(
          denied,
        );
        expect(fixture.tables.profiles[1]).toStrictEqual(sibling);
        expect(fixture.snapshot()).toStrictEqual(saved);
        const { insert, patch, replace, delete: deletes } = fixture.db.calls;
        expect([...insert, ...patch, ...replace, ...deletes]).toStrictEqual([]);
      },
    );

    it.each(["familyMembers", "familyProfileAssignments"] as const)(
      "denies receipt discovery, lookup and stale retry when the guardian loses %s authority",
      async (table) => {
        const { fixture, proof } = await reloadMinimizedProfile(GUARDIAN_ID, savedProgress);
        fixture.tables[table][table === "familyMembers" ? 1 : 0].status = "revoked";
        const saved = fixture.snapshot();
        await expect(read(fixture, GUARDIAN_ID)).resolves.toBeNull();
        await expect(options(fixture, GUARDIAN_ID)).resolves.toStrictEqual({
          profiles: [],
          receipts: [],
        });
        await expect(submit(fixture, GUARDIAN_ID, proof)).rejects.toMatchObject(denied);
        await expect(read(fixture, OWNER_ID)).resolves.toStrictEqual(expected);
        expect(fixture.snapshot()).toStrictEqual(saved);
      },
    );

    it("denies an adult with only a legacy grant even when they have a valid proof", async () => {
      const { fixture } = await reloadMinimizedProfile(OWNER_ID, savedProgress);
      const saved = fixture.snapshot();
      await expect(read(fixture, OTHER_ID)).resolves.toBeNull();
      await expect(options(fixture, OTHER_ID)).resolves.toStrictEqual({
        profiles: [],
        receipts: [],
      });
      await expect(
        submit(fixture, OTHER_ID, await proofFor(OTHER_ID, command, Date.now())),
      ).rejects.toMatchObject(denied);
      expect(fixture.snapshot()).toStrictEqual(saved);
    });
  },
);
