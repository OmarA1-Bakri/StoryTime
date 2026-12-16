import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  OTHER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  type Database,
} from "./fixtures/invitationDb";

const jobId = "profile-deletion-job";
const removalRequestId = "profile-removal-request";
const createdAt = ISSUED_AT;
const call = {
  _id: "call",
  environment: "test",
  familyId: FAMILY_ID,
  profileId: PROFILE_ID,
  createdAt: createdAt - 1,
  status: "ADULT_LOBBY",
  version: 4,
  authorityRevision: 2,
};

const { matchesProfileDeletion } = await vi.importActual<{
  matchesProfileDeletion: (
    ctx: { db: Database },
    callDoc: typeof call,
    profileDeletionJobId: string,
    createdAt: number,
  ) => Promise<boolean>;
}>("../../../convex/lib/profileDeletionBinding");

async function setup() {
  const fixture = createInvitationFixture({
    profileDeletionJobs: [
      {
        _id: jobId,
        schemaVersion: 1,
        environment: "test",
        familyId: FAMILY_ID,
        profileId: PROFILE_ID,
        requestedByUserId: GUARDIAN_ID,
        deviceId: "guardian-device",
        requestId: "25bf9204-d48b-4baa-8b0f-3f5184906a71",
        removalRequestId,
        createdAt,
        updatedAt: createdAt,
        version: 1,
        status: "queued",
        attempt: 0,
        notBefore: createdAt,
      },
    ],
    dataRemovalRequests: [
      {
        _id: removalRequestId,
        requestedByUserId: GUARDIAN_ID,
        profileId: PROFILE_ID,
        scope: "profile",
        status: "requested",
        requestedAt: createdAt,
      },
    ],
  });
  await fixture.db.patch(PROFILE_ID, { status: "archived", updatedAt: createdAt });
  return fixture;
}

describe("durable profile deletion shutdown binding", () => {
  beforeEach(() => vi.stubEnv("APP_ENV", "test"));
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    { environment: "development" },
    { familyId: "another-family" },
    { profileId: SECOND_PROFILE_ID },
    { createdAt: createdAt + 1 },
  ])("rejects a mismatched call scope %o", async (changes) => {
    const { db } = await setup();
    await expect(
      matchesProfileDeletion({ db }, { ...call, ...changes }, jobId, createdAt),
    ).resolves.toBe(false);
  });

  it.each([undefined, "development", "production"])(
    "rejects untrusted APP_ENV %s",
    async (environment) => {
      vi.stubEnv("APP_ENV", environment);
      const { db } = await setup();
      await expect(matchesProfileDeletion({ db }, call, jobId, createdAt)).resolves.toBe(false);
    },
  );

  it.each([createdAt - 1, createdAt + 1, Number.NaN, -1])(
    "rejects a mismatched intent timestamp %s",
    async (intentCreatedAt) => {
      const { db } = await setup();
      await expect(matchesProfileDeletion({ db }, call, jobId, intentCreatedAt)).resolves.toBe(
        false,
      );
    },
  );

  it.each([
    [jobId, { schemaVersion: 2 }],
    [jobId, { environment: "development" }],
    [jobId, { familyId: "another-family" }],
    [jobId, { profileId: SECOND_PROFILE_ID }],
    [jobId, { removalRequestId: "missing-request" }],
    [jobId, { createdAt: createdAt - 1 }],
    [PROFILE_ID, { status: "active" }],
    [PROFILE_ID, { familyId: "another-family" }],
    [PROFILE_ID, { ownerUserId: OTHER_ID }],
    [FAMILY_ID, { ownerUserId: OTHER_ID }],
    [removalRequestId, { requestedByUserId: OTHER_ID }],
    [removalRequestId, { profileId: SECOND_PROFILE_ID }],
    [removalRequestId, { requestedAt: createdAt - 1 }],
    [removalRequestId, { scope: "account" }],
    [removalRequestId, { status: "completed" }],
    [removalRequestId, { status: "failed" }],
    [removalRequestId, { sessionId: "unrelated-session" }],
    [removalRequestId, { recordingId: "unrelated-recording" }],
  ] as const)("rejects inconsistent persisted evidence for %s (%o)", async (id, changes) => {
    const { db } = await setup();
    await db.patch(id, changes);
    await expect(matchesProfileDeletion({ db }, call, jobId, createdAt)).resolves.toBe(false);
  });

  it("rejects missing job, profile, family or removal-request evidence", async () => {
    for (const id of [jobId, PROFILE_ID, FAMILY_ID, removalRequestId]) {
      const { db } = await setup();
      await db.delete(id);
      await expect(matchesProfileDeletion({ db }, call, jobId, createdAt)).resolves.toBe(false);
    }
  });

  it("rejects multiple jobs for the same profile", async () => {
    const { db } = await setup();
    const job = await db.get(jobId);
    await db.insert("profileDeletionJobs", { ...job, _id: "duplicate-job" });
    await expect(matchesProfileDeletion({ db }, call, jobId, createdAt)).resolves.toBe(false);
  });

  it("rejects a mismatched profile returned by the job index", async () => {
    const { db } = await setup();
    const query = db.query("profileDeletionJobs");
    const [job] = await query.take(1);
    vi.spyOn(db, "query").mockReturnValue({
      ...query,
      withIndex: () => ({
        ...query,
        take: async () => [{ ...job, profileId: SECOND_PROFILE_ID }],
      }),
    });
    await expect(matchesProfileDeletion({ db }, call, jobId, createdAt)).resolves.toBe(false);
  });

  it.each([PROFILE_ID, FAMILY_ID, removalRequestId])(
    "rejects a mismatched row identity returned for %s",
    async (targetId) => {
      const { db } = await setup();
      const get = db.get;
      vi.spyOn(db, "get").mockImplementation(async (id) => {
        const row = await get(id);
        return row && id === targetId ? { ...row, _id: "different-row" } : row;
      });
      await expect(matchesProfileDeletion({ db }, call, jobId, createdAt)).resolves.toBe(false);
    },
  );

  it("accepts the same request after job and call progression without requester identity", async () => {
    const { db } = await setup();
    await expect(matchesProfileDeletion({ db }, call, jobId, createdAt)).resolves.toBe(true);
    await db.delete(GUARDIAN_ID);
    await db.patch(removalRequestId, { status: "processing" });
    const laterCall = { ...call, status: "ENDING", version: 5, authorityRevision: 3 };
    for (const [index, status] of ["running", "partial", "further_inventory_pending"].entries()) {
      await db.patch(jobId, {
        status,
        version: index + 2,
        attempt: index + 1,
        updatedAt: createdAt + index + 1,
      });
      await expect(matchesProfileDeletion({ db }, laterCall, jobId, createdAt)).resolves.toBe(true);
    }
    expect(db.calls.take).toContainEqual({
      table: "profileDeletionJobs",
      index: "by_profile",
      filters: [{ field: "profileId", op: "eq", value: PROFILE_ID }],
      limit: 2,
    });
  });
});
