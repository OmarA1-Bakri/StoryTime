import { issueRecentAuthProof } from "@storytime/validators";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  FAMILY_ID,
  GUARDIAN_ID,
  identityFor,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  type Tables,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: convex.internalMutationGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

type Handler<Args> = { _handler: (ctx: TestContext, args: Args) => Promise<unknown> };
type Claim = { jobId: string; version: number };
const binding = {
  environment: "test",
  originDeployment: "synthetic-origin",
  snapshotId: "synthetic-snapshot",
} as const;
const issuer = "https://restore-profile.test.example";
const key = "synthetic-restore-profile-source-proof-key";
const sid = "sess_RestoringGuardian";
const command = { profileId: PROFILE_ID, requestId: "2768df68-c3ee-4db0-923f-f7dca9c0eb66" };
const fetchAttempt = vi.fn(() => {
  throw new Error("Network blocked in restore source test");
});

const { request } = await vi.importActual<{
  request: Handler<typeof command & { recentAuthProof: string }>;
}>("../../../convex/profileDeletion");
const { register } = await vi.importActual<{
  register: Handler<{ environment: "test"; platform: "web" }>;
}>("../../../convex/devices");
const jobs = await vi.importActual<{
  recoverDue: Handler<Record<string, never>>;
  reconcileChapters: Handler<Claim>;
  reconcileInvitations: Handler<Claim>;
  minimizeProfile: Handler<Claim>;
}>("../../../convex/profileDeletionJobs");
const { readRestoreDecisionSource } = await vi.importActual<{
  readRestoreDecisionSource: (
    ctx: Pick<TestContext, "db">,
    source: typeof binding,
  ) => Promise<unknown>;
}>("../../../convex/lib/restoreDecisionSource");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
  vi.stubEnv("STORYTIME_REAUTH_SECRET", key);
  fetchAttempt.mockClear();
  vi.stubGlobal("fetch", fetchAttempt);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  expect(fetchAttempt).not.toHaveBeenCalled();
});

async function committedProfile() {
  const source = createInvitationFixture();
  const guardian = source.asAdult(GUARDIAN_ID, { issuer, sid });
  await source.runMutation(() =>
    register._handler(guardian, { environment: "test", platform: "web" }),
  );
  const recentAuthProof = await issueRecentAuthProof({
    key,
    identity: { issuer, subject: identityFor(GUARDIAN_ID).subject, sid },
    environment: "test",
    action: "profileDeletion:request",
    payload: command,
    claims: { fva: [0, -1], iat: ISSUED_AT / 1_000 - 1, exp: ISSUED_AT / 1_000 + 120 },
    nowMs: ISSUED_AT,
  });
  if (!recentAuthProof) throw new Error("Expected synthetic profile proof");
  await expect(
    source.runMutation(() => request._handler(guardian, { ...command, recentAuthProof })),
  ).resolves.toEqual({ status: "quarantined", updatedAt: ISSUED_AT });
  return source;
}

async function minimizedProfile() {
  const source = await committedProfile();
  const internal = {
    ...source.asAdult(null),
    scheduler: { runAfter: vi.fn().mockResolvedValue("scheduled-profile-job") },
  };
  for (const [offset, stage] of [
    [1, jobs.reconcileChapters],
    [2, jobs.reconcileInvitations],
    [3, jobs.minimizeProfile],
  ] as const) {
    vi.setSystemTime(ISSUED_AT + offset);
    await source.runMutation(() => jobs.recoverDue._handler(internal, {}));
    const job = source.tables.profileDeletionJobs[0];
    await source.runMutation(() =>
      stage._handler(internal, { jobId: job._id, version: Number(job.version) }),
    );
  }
  expect(source.tables.profileDeletionJobs[0]).toMatchObject({
    status: "further_inventory_pending",
    chaptersVerifiedAt: ISSUED_AT + 1,
    invitationsVerifiedAt: ISSUED_AT + 2,
    profileMinimizedAt: ISSUED_AT + 3,
  });
  return source;
}

it.each([false, true])(
  "extracts the committed guardian request with minimized=%s",
  async (minimized) => {
    const source = await (minimized ? minimizedProfile() : committedProfile());
    const before = source.snapshot();
    await expect(readRestoreDecisionSource(source, binding)).resolves.toEqual({
      ...binding,
      schemaVersion: 1,
      through: 1,
      decisions: [
        {
          scope: "profile",
          sequence: 1,
          ...command,
          familyId: FAMILY_ID,
          ownerUserId: OWNER_ID,
          requestedByUserId: GUARDIAN_ID,
          deviceId: source.tables.trustedDevices[0]._id,
          profileCreatedAt: ISSUED_AT - 10_000,
          decidedAt: ISSUED_AT,
          minimizedAt: minimized ? ISSUED_AT + 3 : null,
        },
      ],
    });
    expect(source.snapshot()).toEqual(before);
    expect(source.db.calls.take).toContainEqual(
      expect.objectContaining({
        table: "profileDeletionJobs",
        index: "by_environment_status_minimization_due",
        limit: 33,
      }),
    );
  },
);

it.each(["running", "retry_wait", "partial", "further_inventory_pending"])(
  "keeps the committed decision while the job is %s and ignores an unrelated environment",
  async (status) => {
    const source = await committedProfile();
    const [job] = source.tables.profileDeletionJobs;
    const [device] = source.tables.trustedDevices;
    Object.assign(job, { status, updatedAt: ISSUED_AT + 1 });
    Object.assign(device, { status: "revoked", revokedAt: ISSUED_AT + 1 });
    source.tables.profileDeletionJobs.push({
      ...job,
      _id: "foreign-job",
      environment: "development",
      profileId: "foreign-profile",
      requestId: "2768df68-c3ee-4db0-923f-f7dca9c0eb67",
    });

    await expect(readRestoreDecisionSource(source, binding)).resolves.toMatchObject({
      through: 1,
      decisions: [{ scope: "profile", ...command, decidedAt: ISSUED_AT, minimizedAt: null }],
    });
  },
);

it.each([
  ["missing request", (t) => (t.dataRemovalRequests.length = 0)],
  [
    "duplicate request",
    (t) => t.dataRemovalRequests.push({ ...t.dataRemovalRequests[0], _id: "other-removal" }),
  ],
  ["wrong request actor", (t) => (t.dataRemovalRequests[0].requestedByUserId = OWNER_ID)],
  ["recording-scoped request", (t) => (t.dataRemovalRequests[0].recordingId = "recording")],
  ["foreign device", (t) => (t.trustedDevices[0].environment = "development")],
  ["wrong device owner", (t) => (t.trustedDevices[0].adultUserId = OWNER_ID)],
  ["wrong tenant", (t) => (t.profiles[0].familyId = "other-family")],
  ["wrong family owner", (t) => (t.families[0].ownerUserId = GUARDIAN_ID)],
  ["active target", (t) => (t.profiles[0].status = "active")],
  ["malformed request id", (t) => (t.profileDeletionJobs[0].requestId = "not-a-uuid")],
  ["invalid creation time", (t) => (t.profiles[0].createdAt = ISSUED_AT + 1)],
  [
    "wrong audit actor",
    (t) => {
      const audit = t.auditLogs.find((row) => row.action === "profile.deletion.quarantined");
      Object.assign(audit!, { actorUserId: OWNER_ID });
    },
  ],
  [
    "reused command in another environment",
    (t) =>
      t.profileDeletionJobs.push({
        ...t.profileDeletionJobs[0],
        _id: "other-job",
        profileId: "other-profile",
        environment: "development",
      }),
  ],
] satisfies [string, (tables: Tables) => unknown][])("blocks %s", async (_name, corrupt) => {
  const source = await committedProfile();
  corrupt(source.tables);
  const before = source.snapshot();
  await expect(readRestoreDecisionSource(source, binding)).rejects.toThrow(
    "restore_decision_source_evidence",
  );
  expect(source.snapshot()).toEqual(before);
});

it.each([
  [
    "missing minimized audit",
    (t) => {
      t.auditLogs = t.auditLogs.filter((row) => row.action !== "profile.deletion.minimized");
    },
  ],
  ["unmarked minimization", (t) => delete t.profileDeletionJobs[0].profileMinimizedAt],
  ["retained avatar", (t) => (t.profiles[0].avatarKey = "synthetic-avatar")],
  ["missing invitation proof", (t) => delete t.profileDeletionJobs[0].invitationsVerifiedAt],
  ["reversed stage order", (t) => (t.profileDeletionJobs[0].chaptersVerifiedAt = ISSUED_AT + 3)],
] satisfies [string, (tables: Tables) => unknown][])("blocks %s", async (_name, corrupt) => {
  const source = await minimizedProfile();
  corrupt(source.tables);
  await expect(readRestoreDecisionSource(source, binding)).rejects.toThrow(
    "restore_decision_source_evidence",
  );
});
