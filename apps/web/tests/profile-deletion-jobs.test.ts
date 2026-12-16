import { createHash } from "node:crypto";
import { getFunctionName } from "convex/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  assignment,
  createInvitationFixture,
  FAMILY_ID,
  GUARDIAN_ID,
  GUARDIAN_MEMBERSHIP_ID,
  INVITED_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  profile,
  type Row,
  type Tables,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const server = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: server.internalMutationGeneric,
    internalQuery: server.internalQueryGeneric,
    mutation: server.mutationGeneric,
    query: server.queryGeneric,
  };
});

vi.mock("./_generated/api", async () => {
  const { anyApi } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internal: anyApi };
});

type Claim = { jobId: string; version: number };
type Context = TestContext & {
  scheduler: {
    runAfter: (
      delay: number,
      ref: Parameters<typeof getFunctionName>[0],
      claim: Claim,
    ) => Promise<void>;
  };
};
type Handler<Args, Result = null> = {
  _handler: (ctx: Context, args: Args) => Promise<Result>;
  isInternal?: boolean;
};

type Stage = "reconcileChapters" | "reconcileInvitations" | "minimizeProfile";
const jobs = await vi.importActual<
  {
    recoverDue: Handler<Record<string, never>>;
    requeueStopped: Handler<Claim, boolean>;
  } & Record<Stage, Handler<Claim>>
>("../../../convex/profileDeletionJobs");
const { status: deletionStatus } = await vi.importActual<{
  status: {
    _handler: (
      ctx: TestContext,
      args: { profileId: string },
    ) => Promise<{ status: string; updatedAt: number } | null>;
  };
}>("../../../convex/profileDeletion");
const purge = await vi.importActual<{
  listReady: Handler<Record<string, never>, string[]>;
  reconcile: Handler<{ deletionId: string }, string | null>;
}>("../../../convex/chapterPurge");
const { default: crons } = await vi.importActual<{
  default: { crons: Record<string, unknown> };
}>("../../../convex/crons");
const { profileDeletionJobPolicy: policy } = await vi.importActual<{
  profileDeletionJobPolicy: {
    batchPerStatus: number;
    chapterBatch: number;
    leaseMs: number;
    maxDeliveryAttempts: number;
  };
}>("../../../convex/lib/profileDeletionJobs");

const archived = { ...profile(), status: "archived", updatedAt: ISSUED_AT };
const job = {
  _id: "profile-job",
  schemaVersion: 1,
  environment: "test",
  familyId: FAMILY_ID,
  profileId: PROFILE_ID,
  requestedByUserId: OWNER_ID,
  deviceId: "owner-device",
  requestId: "2768df68-c3ee-4db0-923f-f7dca9c0eb66",
  removalRequestId: "profile-removal",
  createdAt: ISSUED_AT,
  updatedAt: ISSUED_AT,
  version: 1,
  status: "queued",
  attempt: 0,
  notBefore: ISSUED_AT,
};
const removal = {
  _id: job.removalRequestId,
  scope: "profile",
  profileId: PROFILE_ID,
  requestedByUserId: OWNER_ID,
  requestedAt: ISSUED_AT,
  status: "requested",
};
const audit = {
  _id: "profile-audit",
  targetType: "profile",
  targetId: PROFILE_ID,
  actorUserId: OWNER_ID,
  action: "profile.deletion.quarantined",
  createdAt: ISSUED_AT,
};
const savedProofs = {
  ...job,
  status: "further_inventory_pending",
  chaptersVerifiedAt: ISSUED_AT - 2,
  invitationsVerifiedAt: ISSUED_AT - 1,
  updatedAt: ISSUED_AT - 1,
  notBefore: ISSUED_AT,
  createdAt: ISSUED_AT - 3,
};
const minimizationAudit = "profile.deletion.minimized";

function invitation(id: string, overrides: Partial<Row> = {}): Row {
  return {
    _id: id,
    environment: "test",
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    invitedUserId: INVITED_ID,
    invitedByUserId: GUARDIAN_ID,
    role: "approved_adult",
    status: "pending",
    tokenHash: "a".repeat(64),
    expiresAt: ISSUED_AT + 1_000_000,
    schemaVersion: 1,
    policyVersion: 1,
    version: 3,
    createdAt: ISSUED_AT - 100,
    updatedAt: ISSUED_AT - 100,
    ...overrides,
  };
}

function setup(overrides: Partial<Tables> = {}) {
  const fixture = createInvitationFixture({
    profiles: [archived, profile(SECOND_PROFILE_ID)],
    profileDeletionJobs: [job],
    dataRemovalRequests: [removal],
    auditLogs: [audit],
    ...overrides,
  });
  const deliveries: Claim[] = [];
  const stages = new Map<Claim, string>();
  const runAfter = vi.fn<Context["scheduler"]["runAfter"]>(async (delay, ref, claim) => {
    expect(delay).toBe(0);
    const name = getFunctionName(ref);
    expect([
      "profileDeletionJobs:reconcileChapters",
      "profileDeletionJobs:reconcileInvitations",
      "profileDeletionJobs:minimizeProfile",
    ]).toContain(name);
    stages.set(claim, name);
    deliveries.push(claim);
  });
  const ctx = { ...fixture.asAdult(null), scheduler: { runAfter } };
  return {
    ...fixture,
    deliveries,
    stages,
    runAfter,
    ctx,
    current: (): Row => fixture.tables.profileDeletionJobs[0],
    recover: () => fixture.runMutation(() => jobs.recoverDue._handler(ctx, {})),
    requeue: (version = Number(fixture.tables.profileDeletionJobs[0].version)) =>
      fixture.runMutation(() => jobs.requeueStopped._handler(ctx, { jobId: job._id, version })),
    deliver: (claim = deliveries.at(-1)!, stage?: Stage) =>
      fixture.runMutation(() => {
        const name = stage ?? (stages.get(claim)?.split(":")[1] as Stage | undefined);
        if (!name) throw new Error("Synthetic delivery has no saved stage");
        return jobs[name]._handler(ctx, claim);
      }),
  };
}

function setupMinimization(overrides: Partial<Tables> = {}) {
  return setup({
    profiles: [
      { ...archived, avatarKey: "synthetic-avatar", updatedAt: savedProofs.createdAt },
      profile(SECOND_PROFILE_ID),
    ],
    profileDeletionJobs: [savedProofs],
    dataRemovalRequests: [{ ...removal, requestedAt: savedProofs.createdAt }],
    auditLogs: [{ ...audit, createdAt: savedProofs.createdAt }],
    ...overrides,
  });
}

function chapter(id: string, status: string, profileId = PROFILE_ID): Row {
  return {
    _id: id,
    schemaVersion: 1,
    familyId: FAMILY_ID,
    profileId,
    status,
    version: 3,
    createdAt: ISSUED_AT - 10_000,
    updatedAt: ISSUED_AT - 5_000,
  };
}

function call(subject: Row, status = "CANCELLED", open = false): Row {
  return {
    _id: `call-${subject._id}`,
    schemaVersion: 1,
    environment: "test",
    familyId: FAMILY_ID,
    profileId: subject.profileId,
    chapterId: subject._id,
    callerAdultId: OWNER_ID,
    recipientAdultId: GUARDIAN_ID,
    status,
    open,
    version: 3,
    authorityRevision: 2,
    createdAt: ISSUED_AT - 10_000,
    updatedAt: ISSUED_AT - 5_000,
  };
}

function priorRemoval(subject: Row, status: string, sequence = 1): Row {
  return {
    _id: `prior-${subject._id}`,
    schemaVersion: 1,
    environment: "test",
    familyId: FAMILY_ID,
    profileId: subject.profileId,
    chapterId: subject._id,
    callId: call(subject)._id,
    requestedByUserId: GUARDIAN_ID,
    requestId: `2768df68-c3ee-4db0-923f-${String(sequence).padStart(12, "0")}`,
    status,
    version: status === "completed" ? 4 : 1,
    createdAt: ISSUED_AT - 5_000,
    updatedAt: subject.updatedAt,
  };
}

function advanceToDue(fixture: ReturnType<typeof setup>) {
  vi.setSystemTime(Number(fixture.current().notBefore));
}

beforeEach(() => {
  vi.useFakeTimers({ now: ISSUED_AT });
  vi.stubEnv("APP_ENV", "test");
});

const recoveryDevice = {
  _id: job.deviceId,
  adultUserId: OWNER_ID,
  environment: "test",
  schemaVersion: 1,
  status: "active",
  createdAt: ISSUED_AT - 5_000,
};
const stoppedAt = ISSUED_AT + 5_000;
const stopped = {
  ...job,
  status: "partial",
  failureCode: "chapter_conflict",
  version: 7,
  attempt: 1,
  updatedAt: stoppedAt,
  notBefore: stoppedAt,
};
const recoveryAction = "profile.deletion.requeued";

it.each([
  ["reconcileChapters", {}],
  ["reconcileInvitations", { chaptersVerifiedAt: ISSUED_AT }],
  ["minimizeProfile", { chaptersVerifiedAt: ISSUED_AT, invitationsVerifiedAt: ISSUED_AT }],
] satisfies [Stage, Record<string, unknown>][])(
  "requeues exhausted %s only once and preserves verified stages",
  async (stage, proofs) => {
    const fixture = setup({
      profileDeletionJobs: [{ ...job, ...proofs }],
      trustedDevices: [recoveryDevice],
      invitations: [invitation("sibling", { profileId: SECOND_PROFILE_ID })],
    });
    for (let attempt = 1; attempt <= policy.maxDeliveryAttempts; attempt++) {
      await fixture.recover();
      expect(fixture.stages.get(fixture.deliveries.at(-1)!)).toBe(`profileDeletionJobs:${stage}`);
      advanceToDue(fixture);
      await fixture.recover();
      if (attempt < policy.maxDeliveryAttempts) advanceToDue(fixture);
    }
    const before = fixture.snapshot();
    const version = Number(fixture.current().version);
    expect(fixture.current()).toMatchObject({ status: "partial", failureCode: "lease_expired" });
    expect(jobs.requeueStopped.isInternal).toBe(true);
    await expect(fixture.requeue()).resolves.toBe(false);
    advanceToDue(fixture);
    expect(await Promise.all([fixture.requeue(version), fixture.requeue(version)])).toEqual([
      true,
      false,
    ]);
    const { failureCode, ...oldJob } = before.profileDeletionJobs[0];
    expect(failureCode).toBe("lease_expired");
    const recovery = fixture.tables.auditLogs.at(-1)!;
    expect(recovery).toEqual({
      _id: recovery._id,
      _creationTime: recovery._creationTime,
      targetType: "profile_deletion_recovery",
      targetId: job._id,
      action: recoveryAction,
      createdAt: Date.now(),
    });
    expect(fixture.snapshot()).toEqual({
      ...before,
      auditLogs: [...before.auditLogs, recovery],
      profileDeletionJobs: [
        {
          ...oldJob,
          status: "queued",
          attempt: 0,
          version: version + 1,
          updatedAt: Date.now(),
          notBefore: Date.now(),
        },
      ],
    });
    expect(fixture.deliveries).toHaveLength(policy.maxDeliveryAttempts);
    await fixture.deliver(fixture.deliveries.at(-1)!, stage);
    expect(fixture.current().status).toBe("queued");
    await fixture.recover();
    expect(fixture.stages.get(fixture.deliveries.at(-1)!)).toBe(`profileDeletionJobs:${stage}`);
    await fixture.deliver();
    expect(fixture.current().status).toBe("further_inventory_pending");
  },
);

it("rolls back a failed recovery audit and restarts an incomplete chapter pass from the head", async () => {
  vi.setSystemTime(stoppedAt);
  const fixture = setup({
    profileDeletionJobs: [
      { ...stopped, cursor: "4", passHasUnreconciledChapters: true, unresolvedPasses: 2 },
    ],
    trustedDevices: [recoveryDevice],
    chapters: [chapter("conflicting-chapter", "UNKNOWN")],
    consentGrants: [{ _id: "consent", profileId: PROFILE_ID }],
    childModeLocks: [{ _id: "lock", profileId: PROFILE_ID }],
    chapterCreditLedger: [{ _id: "credit" }],
  });
  const before = fixture.snapshot();
  const insert = fixture.db.insert;
  fixture.db.insert = async (table, row) => {
    if (row.action === recoveryAction) throw new Error("synthetic audit failure");
    return insert(table, row);
  };
  await expect(fixture.requeue()).rejects.toThrow("synthetic audit failure");
  expect(fixture.snapshot()).toEqual(before);
  fixture.db.insert = insert;
  await expect(fixture.requeue()).resolves.toBe(true);
  for (const field of ["cursor", "passHasUnreconciledChapters", "unresolvedPasses"]) {
    expect(fixture.current()).not.toHaveProperty(field);
  }
  await fixture.recover();
  await fixture.deliver();
  expect(fixture.current()).toMatchObject({ status: "partial", failureCode: "chapter_conflict" });
  const retried = fixture.snapshot();
  await expect(fixture.requeue()).resolves.toBe(false);
  expect(fixture.snapshot()).toEqual(retried);
  expect(retried).toEqual({
    ...before,
    auditLogs: retried.auditLogs,
    profileDeletionJobs: retried.profileDeletionJobs,
  });
});

it.each(["reconcileInvitations", "minimizeProfile"] as const)(
  "preserves current guardian receipt authority while requeueing a repaired %s conflict",
  async (stage) => {
    const issuer = "https://profile-recovery.test.example";
    const sid = "sess_recoveryguardian";
    vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
    const fixture = setup({
      profileDeletionJobs: [
        {
          ...job,
          chaptersVerifiedAt: ISSUED_AT,
          ...(stage === "minimizeProfile" ? { invitationsVerifiedAt: ISSUED_AT } : {}),
        },
      ],
      invitations: [
        invitation("pending", { familyId: "other-family" }),
        invitation("sibling", { profileId: SECOND_PROFILE_ID }),
      ],
      trustedDevices: [
        { ...recoveryDevice, status: "revoked", revokedAt: ISSUED_AT + 1 },
        {
          ...recoveryDevice,
          _id: "guardian-device",
          adultUserId: GUARDIAN_ID,
          sessionBindingHash: createHash("sha256")
            .update(JSON.stringify([issuer, sid]))
            .digest("hex"),
        },
      ],
    });
    const receipt = () =>
      deletionStatus._handler(fixture.asAdult(GUARDIAN_ID, { issuer, sid }), {
        profileId: PROFILE_ID,
      });
    vi.setSystemTime(stoppedAt);
    await fixture.recover();
    await fixture.deliver();
    expect(fixture.current()).toMatchObject({
      status: "partial",
      failureCode: stage === "minimizeProfile" ? "minimization_conflict" : "invitation_conflict",
    });
    await expect(receipt()).resolves.toEqual({ status: "partial", updatedAt: stoppedAt });
    await fixture.db.patch("pending", {
      familyId: FAMILY_ID,
      ...(stage === "minimizeProfile" ? { status: "revoked", revokedAt: stoppedAt } : {}),
    });
    const before = fixture.snapshot();
    await expect(fixture.requeue()).resolves.toBe(true);
    await expect(receipt()).resolves.toEqual({ status: "quarantined", updatedAt: stoppedAt });
    await fixture.recover();
    expect(fixture.stages.get(fixture.deliveries.at(-1)!)).toBe(`profileDeletionJobs:${stage}`);
    await fixture.deliver();
    expect(fixture.current()).toMatchObject({
      status: "further_inventory_pending",
      chaptersVerifiedAt: ISSUED_AT,
      invitationsVerifiedAt: stage === "minimizeProfile" ? ISSUED_AT : stoppedAt,
    });
    expect(fixture.tables.dataRemovalRequests).toEqual(before.dataRemovalRequests);
    expect(fixture.tables.invitations[1]).toEqual(before.invitations[1]);
    expect(fixture.tables.profiles[1]).toEqual(before.profiles[1]);
    await fixture.db.patch(fixture.tables.familyProfileAssignments[0]._id, { status: "revoked" });
    await expect(receipt()).resolves.toBeNull();
  },
);

it.each([
  [
    "unknown job",
    (tables) => {
      tables.profileDeletionJobs.length = 0;
    },
  ],
  [
    "duplicate job",
    (tables) => {
      tables.profileDeletionJobs.push({ ...stopped, _id: "second-job" });
    },
  ],
  [
    "duplicate request",
    (tables) => {
      tables.dataRemovalRequests.push({ ...removal, _id: "second-request" });
    },
  ],
  [
    "completed request",
    (tables) => {
      tables.dataRemovalRequests[0].completedAt = stoppedAt;
    },
  ],
  [
    "cross-family target",
    (tables) => {
      tables.profiles[0].familyId = "other-family";
    },
  ],
  [
    "reactivated target",
    (tables) => {
      tables.profiles[0].status = "active";
    },
  ],
  [
    "foreign device",
    (tables) => {
      tables.trustedDevices[0].adultUserId = GUARDIAN_ID;
    },
  ],
  [
    "wrong device environment",
    (tables) => {
      tables.trustedDevices[0].environment = "development";
    },
  ],
  [
    "missing actor",
    (tables) => {
      tables.users = tables.users.filter((row) => row._id !== OWNER_ID);
    },
  ],
  [
    "wrong audit actor",
    (tables) => {
      tables.auditLogs[0].actorUserId = GUARDIAN_ID;
    },
  ],
  [
    "restored minimization audit",
    (tables) => {
      tables.auditLogs.push({
        ...audit,
        _id: "restored-minimization",
        action: "profile.deletion.restore_minimized",
      });
    },
  ],
] satisfies [string, (tables: Tables) => void][])(
  "denies recovery with a %s",
  async (_, corrupt) => {
    vi.setSystemTime(stoppedAt);
    const fixture = setup({ profileDeletionJobs: [stopped], trustedDevices: [recoveryDevice] });
    corrupt(fixture.tables);
    const before = fixture.snapshot();
    await expect(fixture.requeue(stopped.version)).resolves.toBe(false);
    expect(fixture.snapshot()).toEqual(before);
    expect(fixture.deliveries).toEqual([]);
  },
);

it.each([
  { failureCode: "binding_mismatch" },
  { status: "queued" },
  { version: Number.MAX_SAFE_INTEGER - 2 },
  { attempt: 0 },
  { failureCode: "lease_expired" },
  { heartbeatAt: stoppedAt },
  { leaseExpiresAt: stoppedAt },
  { profileMinimizedAt: stoppedAt },
  { chaptersVerifiedAt: ISSUED_AT },
  { failureCode: "invitation_conflict", chaptersVerifiedAt: ISSUED_AT - 1 },
  { failureCode: "invitation_conflict", chaptersVerifiedAt: stoppedAt + 1 },
  { failureCode: "minimization_conflict", invitationsVerifiedAt: ISSUED_AT },
  {
    failureCode: "minimization_conflict",
    chaptersVerifiedAt: ISSUED_AT + 1,
    invitationsVerifiedAt: ISSUED_AT,
  },
  { cursor: "", passHasUnreconciledChapters: false },
  { passHasUnreconciledChapters: false },
  { notBefore: stoppedAt + 1 },
])("denies inconsistent stopped evidence %j", async (details) => {
  vi.setSystemTime(stoppedAt);
  const fixture = setup({
    profileDeletionJobs: [{ ...stopped, ...details }],
    trustedDevices: [recoveryDevice],
  });
  const before = fixture.snapshot();
  await expect(fixture.requeue()).resolves.toBe(false);
  expect(fixture.snapshot()).toEqual(before);
});

it.each(["production", "preview", "development", ""])(
  "denies stopped recovery under APP_ENV=%j",
  async (environment) => {
    vi.setSystemTime(stoppedAt);
    vi.stubEnv("APP_ENV", environment);
    const fixture = setup({ profileDeletionJobs: [stopped], trustedDevices: [recoveryDevice] });
    const before = fixture.snapshot();
    await expect(fixture.requeue()).resolves.toBe(false);
    expect(fixture.snapshot()).toEqual(before);
  },
);

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it("registers an internal one-minute recovery cron and internal delivery", () => {
  expect(crons.crons["recover due profile deletion chapters"]).toMatchObject({
    name: "profileDeletionJobs:recoverDue",
    schedule: { type: "interval", minutes: 1 },
  });
  expect(jobs.recoverDue.isInternal).toBe(true);
  expect(jobs.reconcileChapters.isInternal).toBe(true);
  expect(jobs.reconcileInvitations.isInternal).toBe(true);
  expect(jobs.minimizeProfile.isInternal).toBe(true);
});

it.each([
  ["reactivated profile", { profiles: [profile()] }],
  ["moved profile", { profiles: [{ ...archived, familyId: "another-family" }] }],
  ["duplicate saved job", { profileDeletionJobs: [job, { ...job, _id: "duplicate" }] }],
  ["duplicate request", { dataRemovalRequests: [removal, { ...removal, _id: "duplicate" }] }],
  [
    "changed removal requester",
    { dataRemovalRequests: [{ ...removal, requestedByUserId: "other" }] },
  ],
  ["wrong removal scope", { dataRemovalRequests: [{ ...removal, scope: "account" }] }],
  ["completed removal", { dataRemovalRequests: [{ ...removal, status: "completed" }] }],
  ["missing quarantine evidence", { auditLogs: [] }],
] satisfies [string, Partial<Tables>][])(
  "stops %s even on an empty inventory",
  async (_, overrides: Partial<Tables>) => {
    const { profileDeletionJobs, ...lateRows } = overrides;
    const fixture = setup(profileDeletionJobs ? { profileDeletionJobs } : {});
    await fixture.recover();
    Object.assign(fixture.tables, structuredClone(lateRows));
    await fixture.deliver(fixture.deliveries[0]);
    expect(fixture.current()).toMatchObject({ status: "partial", failureCode: "binding_mismatch" });
    expect(fixture.tables.dataRemovalRequests).toEqual(overrides.dataRemovalRequests ?? [removal]);
  },
);

it("recovers an unscheduled job after rollback and fences duplicate claims on an empty inventory", async () => {
  const fixture = setup();
  const before = fixture.snapshot();
  fixture.runAfter.mockRejectedValueOnce(new Error("synthetic scheduling failure"));
  await expect(fixture.recover()).rejects.toThrow("synthetic scheduling failure");
  expect(fixture.snapshot()).toEqual(before);
  await Promise.all([fixture.recover(), fixture.recover()]);
  expect(fixture.deliveries).toEqual([{ jobId: job._id, version: 2 }]);
  await Promise.all([fixture.deliver(), fixture.deliver()]);
  expect(fixture.current()).toMatchObject({ status: "further_inventory_pending", version: 3 });
  expect(fixture.tables.dataRemovalRequests).toEqual([removal]);
  vi.setSystemTime(ISSUED_AT + 60_000);
  await fixture.recover();
  await fixture.deliver();
  expect(fixture.current()).toMatchObject({
    status: "further_inventory_pending",
    invitationsVerifiedAt: ISSUED_AT + 60_000,
  });
  expect(fixture.current()).not.toHaveProperty("profileMinimizedAt");
  expect(fixture.tables.profiles[0]).toEqual(archived);
  await fixture.recover();
  expect(fixture.stages.get(fixture.deliveries.at(-1)!)).toBe(
    "profileDeletionJobs:minimizeProfile",
  );
  await fixture.deliver();
  expect(fixture.current()).toMatchObject({ profileMinimizedAt: ISSUED_AT + 60_000 });
  await fixture.recover();
  expect(fixture.deliveries).toHaveLength(3);
});

it("rechecks legacy chapter evidence before scheduling invitation cleanup", async () => {
  const target = chapter("legacy-live", "RECOVERING");
  const invited = invitation("target-invitation");
  const fixture = setup({
    profileDeletionJobs: [{ ...job, status: "further_inventory_pending" }],
    chapters: [target],
    callSessions: [call(target, "ENDING", true)],
    invitations: [invited],
  });
  await fixture.recover();
  expect([...fixture.stages.values()]).toEqual(["profileDeletionJobs:reconcileChapters"]);
  await fixture.deliver();
  expect(fixture.current()).toMatchObject({ status: "retry_wait" });
  expect(fixture.current()).not.toHaveProperty("chaptersVerifiedAt");
  expect(fixture.tables.invitations).toEqual([invited]);
});

it("reserves a bounded saved-job quota and skips earlier jobs with minimization proof", async () => {
  const finished = Array.from({ length: policy.batchPerStatus * 2 }, (_, i) => ({
    ...job,
    _id: `finished-${i}`,
    status: "further_inventory_pending",
    chaptersVerifiedAt: ISSUED_AT,
    invitationsVerifiedAt: ISSUED_AT,
    profileMinimizedAt: ISSUED_AT,
  }));
  const fixture = setup({
    profileDeletionJobs: [
      ...finished,
      { ...finished[0], _id: "finished-with-queued-status", status: "queued" },
      ...finished.map((row) => ({ ...job, _id: `queued-${row._id}` })),
      { ...job, status: "further_inventory_pending" },
      ...Array.from({ length: policy.batchPerStatus }, (_, i) => ({
        ...savedProofs,
        _id: `awaiting-minimization-${i}`,
        notBefore: ISSUED_AT + i,
      })),
    ],
  });
  await fixture.recover();
  expect(fixture.deliveries).toHaveLength(policy.batchPerStatus + 2);
  expect(fixture.deliveries.filter(({ jobId }) => jobId === job._id)).toHaveLength(1);
  expect(fixture.deliveries.some(({ jobId }) => jobId.startsWith("finished-"))).toBe(false);
  expect(fixture.db.calls.take).toContainEqual({
    table: "profileDeletionJobs",
    index: "by_environment_status_minimization_due",
    filters: [
      { field: "environment", op: "eq", value: "test" },
      { field: "status", op: "eq", value: "further_inventory_pending" },
      { field: "profileMinimizedAt", op: "eq", value: undefined },
      { field: "notBefore", op: "lte", value: ISSUED_AT },
    ],
    limit: policy.batchPerStatus,
  });
});

it("revalidates the quarantine binding after the chapter pass", async () => {
  const invited = invitation("target-invitation");
  const fixture = setup({ invitations: [invited] });
  await fixture.recover();
  await fixture.deliver();
  expect(fixture.current()).toMatchObject({ chaptersVerifiedAt: ISSUED_AT });
  await fixture.recover();
  await fixture.db.patch(PROFILE_ID, { status: "active" });
  await fixture.deliver();
  expect(fixture.current()).toMatchObject({ status: "partial", failureCode: "binding_mismatch" });
  expect(fixture.current()).not.toHaveProperty("invitationsVerifiedAt");
  expect(fixture.tables.invitations).toEqual([invited]);
});

it("rejects an invitation delivery without chapter proof or with an unfinished chapter cursor", async () => {
  const invited = invitation("target-invitation");
  const fixture = setup({ invitations: [invited] });
  await fixture.recover();
  const chapterClaim = fixture.deliveries.at(-1)!;
  const before = fixture.snapshot();
  await fixture.runMutation(() => jobs.reconcileInvitations._handler(fixture.ctx, chapterClaim));
  await fixture.deliver(chapterClaim, "minimizeProfile");
  expect(fixture.snapshot()).toEqual(before);
  await fixture.deliver();
  await fixture.db.patch(job._id, { cursor: "unfinished" });
  await fixture.recover();
  await fixture.deliver();
  expect(fixture.current()).toMatchObject({ status: "partial", failureCode: "chapter_conflict" });
  expect(fixture.tables.invitations).toEqual([invited]);
});

it("stops on contradictory pending invitations without proving the stage", async () => {
  const invitations = [
    invitation("valid-first"),
    invitation("invalid-second", { version: Number.MAX_SAFE_INTEGER }),
  ];
  const fixture = setup({ invitations });
  await fixture.recover();
  await fixture.deliver();
  await fixture.recover();
  await fixture.deliver();
  expect(fixture.current()).toMatchObject({
    status: "partial",
    failureCode: "invitation_conflict",
  });
  expect(fixture.current()).not.toHaveProperty("invitationsVerifiedAt");
  expect(fixture.tables.invitations).toEqual(invitations);
  expect(fixture.tables.auditLogs).toEqual([audit]);
  expect(fixture.tables.dataRemovalRequests).toEqual([removal]);
});

it("caps expired invitation deliveries while retaining the chapter pass and pending invitation", async () => {
  const invited = invitation("target-invitation");
  const fixture = setup({ invitations: [invited] });
  await fixture.recover();
  await fixture.deliver();

  for (let attempt = 1; attempt <= policy.maxDeliveryAttempts; attempt++) {
    await fixture.recover();
    expect(fixture.current()).toMatchObject({ status: "running", attempt });
    advanceToDue(fixture);
    await fixture.recover();
    await fixture.deliver();
    advanceToDue(fixture);
  }

  expect(fixture.current()).toMatchObject({
    status: "partial",
    failureCode: "lease_expired",
    chaptersVerifiedAt: ISSUED_AT,
    attempt: policy.maxDeliveryAttempts,
  });
  expect(fixture.current()).not.toHaveProperty("invitationsVerifiedAt");
  expect(fixture.tables.invitations).toEqual([invited]);
  await fixture.recover();
  expect(fixture.deliveries).toHaveLength(policy.maxDeliveryAttempts + 1);
});

it("resumes a legacy job across invitation pages, rolls back a failed delivery, and preserves sibling grants", async () => {
  const targets = Array.from({ length: 33 }, (_, i) => invitation(`target-${i}`));
  const expired = invitation("deadline", { expiresAt: ISSUED_AT });
  const sibling = invitation("sibling", { profileId: SECOND_PROFILE_ID });
  const accepted = invitation("accepted", {
    status: "accepted",
    acceptedAt: ISSUED_AT - 50,
    acceptedMembershipId: "membership-guardian",
    acceptedAssignmentId: "assignment-guardian",
  });
  const terminal = invitation("declined", { status: "declined", declinedAt: ISSUED_AT - 50 });
  const fixture = setup({
    profileDeletionJobs: [{ ...job, status: "further_inventory_pending" }],
    invitations: [expired, ...targets, sibling, accepted, terminal],
  });
  fixture.tables.familyProfileAssignments.push(
    assignment({
      id: "sibling-assignment",
      profileId: SECOND_PROFILE_ID,
      memberId: GUARDIAN_MEMBERSHIP_ID,
    }),
  );
  const memberships = structuredClone(fixture.tables.familyMembers);
  const assignments = structuredClone(fixture.tables.familyProfileAssignments);
  await fixture.recover();
  await fixture.deliver();
  expect(fixture.current()).toMatchObject({ chaptersVerifiedAt: ISSUED_AT });
  expect(fixture.tables.invitations).toEqual([expired, ...targets, sibling, accepted, terminal]);

  await fixture.recover();
  await fixture.deliver();
  expect(fixture.current()).toMatchObject({ status: "further_inventory_pending", attempt: 0 });
  expect(fixture.current()).not.toHaveProperty("invitationsVerifiedAt");
  expect(fixture.tables.invitations.find((row) => row._id === expired._id)).toMatchObject({
    status: "expired",
    version: 4,
  });
  expect(
    fixture.tables.invitations.filter((row) => row.status === "revoked").length,
  ).toBeGreaterThan(0);

  advanceToDue(fixture);
  await fixture.recover();
  const failed = fixture.deliveries.at(-1)!;
  const beforeFailure = fixture.snapshot();
  const insert = fixture.db.insert;
  fixture.db.insert = async (table, row) => {
    if (table === "auditLogs" && row.targetType === "invitation") {
      throw new Error("synthetic invitation audit failure");
    }
    return insert(table, row);
  };
  await expect(fixture.deliver()).rejects.toThrow("synthetic invitation audit failure");
  expect(fixture.snapshot()).toEqual(beforeFailure);
  fixture.db.insert = insert;
  advanceToDue(fixture);
  await fixture.recover();
  expect(fixture.current()).toMatchObject({ status: "retry_wait", failureCode: "lease_expired" });
  advanceToDue(fixture);
  await fixture.recover();
  const afterRetryClaim = fixture.snapshot();
  await fixture.deliver(failed);
  expect(fixture.snapshot()).toEqual(afterRetryClaim);

  for (let page = 0; page < targets.length; page++) {
    await Promise.all([fixture.deliver(), fixture.deliver()]);
    if (fixture.current().invitationsVerifiedAt !== undefined) break;
    advanceToDue(fixture);
    await fixture.recover();
  }
  expect(fixture.current()).toMatchObject({
    status: "further_inventory_pending",
    chaptersVerifiedAt: ISSUED_AT,
    invitationsVerifiedAt: expect.any(Number),
    attempt: 0,
  });
  expect(fixture.tables.invitations.slice(1, targets.length + 1)).toEqual(
    targets.map((row) => expect.objectContaining({ _id: row._id, status: "revoked", version: 4 })),
  );
  expect(fixture.tables.invitations.slice(-3)).toEqual([sibling, accepted, terminal]);
  expect(fixture.tables.familyMembers).toEqual(memberships);
  expect(fixture.tables.familyProfileAssignments).toEqual(assignments);
  const invitationAudits = fixture.tables.auditLogs.filter(
    (row) => row.targetType === "invitation",
  );
  expect(invitationAudits.map((row) => row.targetId).sort()).toEqual(
    [expired, ...targets].map((row) => row._id).sort(),
  );
  expect(fixture.tables.dataRemovalRequests).toEqual([removal]);
  const deliveries = fixture.deliveries.length;
  expect(fixture.current()).not.toHaveProperty("profileMinimizedAt");
  expect(fixture.tables.profiles[0]).toEqual(archived);
  await fixture.recover();
  await fixture.deliver();
  expect(fixture.current()).toHaveProperty("profileMinimizedAt");
  const proof = fixture.snapshot();
  await fixture.recover();
  await fixture.deliver();
  expect(fixture.snapshot()).toEqual(proof);
  expect(fixture.deliveries).toHaveLength(deliveries + 1);
});

it("reclaims a lost delivery after its lease expires and rejects stale deliveries", async () => {
  const fixture = setup();
  await fixture.recover();
  const lost = fixture.deliveries[0];
  vi.setSystemTime(ISSUED_AT + 60_000);
  const before = fixture.snapshot();
  await fixture.deliver(lost);
  expect(fixture.snapshot()).toEqual(before);
  await fixture.recover();
  expect(fixture.current()).toMatchObject({ status: "retry_wait", failureCode: "lease_expired" });
  expect(fixture.deliveries).toHaveLength(1);
  vi.setSystemTime(Number(fixture.current().notBefore));
  await fixture.recover();
  expect(fixture.deliveries).toHaveLength(2);
  await fixture.deliver(lost);
  expect(fixture.current()).toMatchObject({ status: "running", version: 4 });
  await fixture.deliver();
  expect(fixture.current()).toMatchObject({ status: "further_inventory_pending", version: 5 });
});

it("atomically minimizes only the archived profile, survives restart, and keeps current receipt authority", async () => {
  const issuer = "https://profile-deletion.test.example";
  const actors = [OWNER_ID, GUARDIAN_ID, INVITED_ID];
  const fixture = setupMinimization({
    trustedDevices: actors.map((adultUserId, i) => ({
      _id: `test-device-${i}`,
      adultUserId,
      environment: "test",
      sessionBindingHash: createHash("sha256")
        .update(JSON.stringify([issuer, `sess_profiletest${i}`]))
        .digest("hex"),
      status: "active",
    })),
    invitations: [invitation("sibling", { profileId: SECOND_PROFILE_ID })],
    consentGrants: [{ _id: "synthetic-consent", profileId: PROFILE_ID }],
    childModeLocks: [{ _id: "synthetic-lock", profileId: PROFILE_ID, endedAt: ISSUED_AT }],
    chapterCreditLedger: [{ _id: "synthetic-credit", kind: "RESERVE" }],
  });
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
  await fixture.recover();
  const claim = fixture.deliveries[0];
  expect(fixture.stages.get(claim)).toBe("profileDeletionJobs:minimizeProfile");
  const before = fixture.snapshot();
  const patch = fixture.db.patch;
  fixture.db.patch = async (id, update) => {
    if (update.profileMinimizedAt !== undefined) {
      expect(fixture.tables.profiles[0]).toMatchObject({ displayName: "", ageBand: null });
      expect(fixture.tables.auditLogs.at(-1)?.action).toBe(minimizationAudit);
      throw new Error("synthetic minimization proof failure");
    }
    return patch(id, update);
  };
  await expect(fixture.deliver()).rejects.toThrow("synthetic minimization proof failure");
  expect(fixture.snapshot()).toEqual(before);

  const restarted = setupMinimization(fixture.snapshot());
  advanceToDue(restarted);
  await restarted.deliver(claim, "minimizeProfile");
  expect(restarted.snapshot()).toEqual(before);
  await restarted.recover();
  expect(restarted.current()).toMatchObject({ status: "retry_wait", failureCode: "lease_expired" });
  advanceToDue(restarted);
  await restarted.recover();
  const claimed = restarted.snapshot();
  await restarted.deliver(claim, "minimizeProfile");
  await restarted.deliver(undefined, "reconcileChapters");
  await restarted.deliver(undefined, "reconcileInvitations");
  expect(restarted.snapshot()).toEqual(claimed);
  const deliveredAt = Date.now() + 1;
  vi.setSystemTime(deliveredAt);
  await Promise.all([restarted.deliver(), restarted.deliver()]);

  const after = restarted.snapshot();
  const { avatarKey, ...boundProfile } = before.profiles[0];
  expect(avatarKey).toBe("synthetic-avatar");
  expect(after.profiles).toEqual([
    { ...boundProfile, displayName: "", ageBand: null, replayAllowedForProfile: false },
    before.profiles[1],
  ]);
  expect(after.profileDeletionJobs).toEqual([
    {
      ...savedProofs,
      status: "further_inventory_pending",
      version: Number(claimed.profileDeletionJobs[0].version) + 1,
      updatedAt: deliveredAt,
      notBefore: deliveredAt,
      profileMinimizedAt: deliveredAt,
    },
  ]);
  const newAudit = after.auditLogs[1];
  expect(after.auditLogs).toEqual([
    before.auditLogs[0],
    {
      _id: newAudit._id,
      _creationTime: newAudit._creationTime,
      actorUserId: OWNER_ID,
      action: minimizationAudit,
      targetType: "profile",
      targetId: PROFILE_ID,
      createdAt: deliveredAt,
    },
  ]);
  expect(after).toEqual({
    ...before,
    profiles: after.profiles,
    profileDeletionJobs: after.profileDeletionJobs,
    auditLogs: after.auditLogs,
  });

  const recovered = setupMinimization(after);
  await recovered.recover();
  await recovered.deliver(restarted.deliveries[0], "minimizeProfile");
  expect(recovered.deliveries).toEqual([]);
  expect(recovered.snapshot()).toEqual(after);
  const read = (actor: number, profileId = PROFILE_ID) =>
    deletionStatus._handler(
      recovered.asAdult(actors[actor], { issuer, sid: `sess_profiletest${actor}` }),
      { profileId },
    );
  const receipt = { status: "quarantined", updatedAt: deliveredAt };
  await expect(read(0)).resolves.toEqual(receipt);
  await expect(read(1)).resolves.toEqual(receipt);
  await expect(read(2)).resolves.toBeNull();
  await expect(read(0, SECOND_PROFILE_ID)).resolves.toBeNull();
  await recovered.db.patch(recovered.tables.familyProfileAssignments[0]._id, { status: "revoked" });
  await expect(read(1)).resolves.toBeNull();
  await expect(read(0)).resolves.toEqual(receipt);
});

it.each([
  ["missing chapter proof", { chaptersVerifiedAt: undefined }],
  ["reversed proofs", { chaptersVerifiedAt: ISSUED_AT }],
  ["proof before quarantine", { chaptersVerifiedAt: ISSUED_AT - 4 }],
  ["proof after claim", { invitationsVerifiedAt: ISSUED_AT + 1 }],
  ["non-integer proof", { invitationsVerifiedAt: ISSUED_AT - 0.5 }],
  ["unfinished cursor", { cursor: "unfinished" }],
  ["unfinished pass marker", { passHasUnreconciledChapters: false }],
  ["unfinished retry marker", { unresolvedPasses: 1 }],
] satisfies [string, Record<string, unknown>][])(
  "blocks minimization with %s",
  async (_, details) => {
    const fixture = setupMinimization({ profileDeletionJobs: [{ ...savedProofs, ...details }] });
    const before = fixture.snapshot();
    await fixture.recover();
    await fixture.deliver();
    expect(fixture.current()).toMatchObject({
      status: "partial",
      failureCode: "minimization_conflict",
    });
    expect(fixture.current()).not.toHaveProperty("profileMinimizedAt");
    expect(fixture.snapshot()).toEqual({ ...before, profileDeletionJobs: [fixture.current()] });
  },
);

it.each([
  ["replaced migration version", { tenantMigrationVersion: undefined }],
  ["changed quarantine timestamp", { updatedAt: ISSUED_AT }],
  ["reactivated subject", { status: "active" }],
  ["different tenant", { familyId: "different-family" }],
] satisfies [string, Record<string, unknown>][])(
  "rechecks the archived binding with %s",
  async (_, change) => {
    const fixture = setupMinimization();
    await fixture.recover();
    await fixture.db.patch(PROFILE_ID, change);
    const before = fixture.snapshot();
    await fixture.deliver();
    expect(fixture.current()).toMatchObject({ status: "partial", failureCode: "binding_mismatch" });
    expect(fixture.snapshot()).toEqual({ ...before, profileDeletionJobs: [fixture.current()] });
  },
);

it.each([
  "duplicate quarantine",
  "unbound sibling",
  "unproven prior minimization",
  "new pending invitation",
])("leaves identifiers untouched on %s", async (contradiction) => {
  const fixture = setupMinimization();
  await fixture.recover();
  if (contradiction === "duplicate quarantine") {
    fixture.tables.auditLogs.push({ ...fixture.tables.auditLogs[0], _id: "duplicate-audit" });
  } else if (contradiction === "unbound sibling") {
    await fixture.db.patch(job._id, { profileId: SECOND_PROFILE_ID });
  } else if (contradiction === "unproven prior minimization") {
    fixture.tables.auditLogs.push({
      ...audit,
      _id: "prior-minimization",
      action: minimizationAudit,
    });
  } else {
    fixture.tables.invitations.push(invitation("late-pending"));
  }
  const before = fixture.snapshot();
  await fixture.deliver();
  expect(fixture.current()).toMatchObject({ status: "partial" });
  expect(fixture.snapshot()).toEqual({ ...before, profileDeletionJobs: [fixture.current()] });
});

it("leaves identifiers and job untouched if the saved lease is malformed", async () => {
  const fixture = setupMinimization();
  await fixture.recover();
  await fixture.db.patch(job._id, { leaseExpiresAt: Infinity, notBefore: Infinity });
  const before = fixture.snapshot();
  await fixture.deliver();
  expect(fixture.snapshot()).toEqual(before);
});

it("caps lost minimization deliveries while preserving both proofs and the archived row", async () => {
  const fixture = setupMinimization();
  const before = fixture.snapshot();
  for (let attempt = 1; attempt <= policy.maxDeliveryAttempts; attempt++) {
    await fixture.recover();
    expect(fixture.current()).toMatchObject({ status: "running", attempt });
    advanceToDue(fixture);
    await fixture.deliver();
    await fixture.recover();
    advanceToDue(fixture);
  }
  await fixture.recover();
  expect(fixture.deliveries).toHaveLength(policy.maxDeliveryAttempts);
  expect(fixture.current()).toMatchObject({
    status: "partial",
    failureCode: "lease_expired",
    chaptersVerifiedAt: savedProofs.chaptersVerifiedAt,
    invitationsVerifiedAt: savedProofs.invitationsVerifiedAt,
  });
  expect(fixture.current()).not.toHaveProperty("profileMinimizedAt");
  expect(fixture.snapshot()).toEqual({ ...before, profileDeletionJobs: [fixture.current()] });
});

it.each(["production", "preview", "development", ""])("fences a test claim in %j", async (env) => {
  const fixture = setupMinimization();
  await fixture.recover();
  const before = fixture.snapshot();
  vi.stubEnv("APP_ENV", env);
  await fixture.deliver();
  vi.setSystemTime(ISSUED_AT + 60_000);
  await fixture.recover();
  expect(fixture.snapshot()).toEqual(before);
  expect(fixture.deliveries).toHaveLength(1);
});

it("bounds discarded deliveries and gives due retries a quota alongside a queued backlog", async () => {
  const backlog = Array.from({ length: policy.batchPerStatus + 2 }, (_, i) => ({
    ...job,
    _id: `job-backlog-${i}`,
  }));
  const fixture = setup({ profileDeletionJobs: [{ ...job, status: "retry_wait" }, ...backlog] });
  await fixture.recover();
  expect(fixture.deliveries).toHaveLength(policy.batchPerStatus + 1);
  expect(fixture.deliveries[0].jobId).toBe(job._id);
  for (let attempt = 1; attempt <= policy.maxDeliveryAttempts; attempt++) {
    advanceToDue(fixture);
    await fixture.recover();
    if (attempt === policy.maxDeliveryAttempts) break;
    expect(fixture.current().status).toBe("retry_wait");
    advanceToDue(fixture);
    await fixture.recover();
    expect(fixture.current()).toMatchObject({ status: "running", attempt: attempt + 1 });
  }
  expect(fixture.current()).toMatchObject({
    status: "partial",
    failureCode: "lease_expired",
    attempt: policy.maxDeliveryAttempts,
  });
  expect(fixture.deliveries.filter(({ jobId }) => jobId === job._id)).toHaveLength(
    policy.maxDeliveryAttempts,
  );
});

it("resumes indexed pages, carries pending work across a restart, and rescans a mixed inventory", async () => {
  const active = chapter("chapter-active-request", "DELETING");
  const completed = Array.from({ length: policy.chapterBatch }, (_, i) =>
    chapter(`chapter-tombstone-${i}`, "DELETED"),
  );
  const sibling = chapter("chapter-sibling", "READY", SECOND_PROFILE_ID);
  const siblingCall = call(sibling, "ENDED");
  const existing = priorRemoval(active, "purging");
  const fixture = setup({
    chapters: [active, ...completed, sibling],
    callSessions: [call(active, "ENDED"), siblingCall],
    chapterDeletionRequests: [
      existing,
      ...completed.map((row, i) => priorRemoval(row, "completed", i + 2)),
    ],
  });
  const query = fixture.db.query;
  const pages: unknown[] = [];
  fixture.db.query = (table) => {
    const result = query(table);
    if (table !== "chapters") return result;
    const indexed = result.withIndex;
    result.withIndex = (index, range) => {
      const next = indexed(index, range);
      const paginate = next.paginate;
      next.paginate = (options) => {
        pages.push({ index, ...options });
        return paginate(options);
      };
      return next;
    };
    return result;
  };

  await fixture.recover();
  await fixture.deliver();
  expect(pages).toEqual([
    {
      index: "by_family_profile",
      cursor: null,
      numItems: policy.chapterBatch,
      maximumRowsRead: policy.chapterBatch,
    },
  ]);
  expect(fixture.current()).toMatchObject({
    status: "queued",
    cursor: String(policy.chapterBatch),
    passHasUnreconciledChapters: true,
  });
  advanceToDue(fixture);
  await fixture.recover();
  const lost = fixture.deliveries.at(-1)!;
  advanceToDue(fixture);
  await fixture.recover();
  advanceToDue(fixture);
  await fixture.recover();
  await fixture.deliver(lost);
  expect(pages).toHaveLength(1);
  await fixture.deliver();
  expect(pages[1]).toMatchObject({ cursor: String(policy.chapterBatch) });
  expect(fixture.current()).toMatchObject({ status: "retry_wait", unresolvedPasses: 1 });
  expect(fixture.current()).not.toHaveProperty("cursor");
  expect(fixture.tables.chapterDeletionRequests[0]).toEqual(existing);

  // Enter the persisted result of the chapter purge, whose worker owns these writes.
  await fixture.db.patch(active._id, { status: "DELETED", version: 4 });
  await fixture.db.patch(existing._id, { status: "completed", version: 4 });
  await fixture.db.delete(call(active)._id);
  for (let page = 0; page < 2; page++) {
    advanceToDue(fixture);
    await fixture.recover();
    await fixture.deliver();
  }
  expect(pages.slice(2)).toMatchObject([{ cursor: null }, { cursor: String(policy.chapterBatch) }]);
  expect(fixture.current().status).toBe("further_inventory_pending");
  expect(fixture.tables.chapterDeletionRequests).toHaveLength(policy.chapterBatch + 1);
  expect(fixture.tables.chapters.at(-1)).toEqual(sibling);
  expect(fixture.tables.callSessions).toEqual([siblingCall]);
  expect(fixture.tables.dataRemovalRequests).toEqual([removal]);
});

it("marks contradictory chapter evidence partial instead of claiming a reconciled pass", async () => {
  const target = chapter("mismatched-tombstone", "DELETED");
  const fixture = setup({
    chapters: [target],
    chapterDeletionRequests: [
      { ...priorRemoval(target, "completed"), profileId: SECOND_PROFILE_ID },
    ],
  });
  await fixture.recover();
  await fixture.deliver();
  expect(fixture.current()).toMatchObject({ status: "partial", failureCode: "chapter_conflict" });
  expect(fixture.tables.chapters).toEqual([target]);
  expect(fixture.tables.dataRemovalRequests).toEqual([removal]);
});

it("admits a safely closed chapter while another waits for shutdown, then observes real purge completion", async () => {
  const blocked = chapter("recorded-waiting-for-shutdown", "RECOVERING");
  const safe = chapter("closed-before-capture", "CANCELLED");
  const sibling = chapter("sibling-replay", "READY", SECOND_PROFILE_ID);
  const blockedCall = call(blocked, "ENDING", true);
  const siblingCall = call(sibling, "ENDED");
  const fixture = setup({
    chapters: [blocked, safe, sibling],
    callSessions: [blockedCall, call(safe), siblingCall],
    chapterDeletionRequests: [],
    chapterCreditLedger: [{ _id: "synthetic-reserve", chapterId: blocked._id, kind: "RESERVE" }],
  });
  const credit = structuredClone(fixture.tables.chapterCreditLedger);
  expect(await purge.listReady._handler(fixture.ctx, {})).toEqual([]);
  await fixture.recover();
  await fixture.deliver();
  await fixture.deliver();
  expect(fixture.current()).toMatchObject({ status: "retry_wait", unresolvedPasses: 1 });
  expect(fixture.tables.chapterDeletionRequests).toHaveLength(1);
  const [admitted] = fixture.tables.chapterDeletionRequests;
  expect(admitted).toMatchObject({
    chapterId: safe._id,
    requestedByUserId: OWNER_ID,
    status: "quarantined",
  });
  expect(await purge.listReady._handler(fixture.ctx, {})).toEqual([admitted._id]);
  let result;
  for (let pass = 0; pass < 32 && result !== "completed"; pass++) {
    result = await fixture.runMutation(() =>
      purge.reconcile._handler(fixture.ctx, { deletionId: admitted._id }),
    );
  }
  expect(result).toBe("completed");
  expect(await fixture.db.get(safe._id)).toMatchObject({ status: "DELETED" });
  advanceToDue(fixture);
  await fixture.recover();
  await fixture.deliver();
  expect(fixture.current()).toMatchObject({ status: "retry_wait", unresolvedPasses: 2 });
  expect(fixture.tables.chapterDeletionRequests).toHaveLength(1);
  expect(await fixture.db.get(blockedCall._id)).toEqual(blockedCall);
  expect(await fixture.db.get(sibling._id)).toEqual(sibling);
  expect(await fixture.db.get(siblingCall._id)).toEqual(siblingCall);
  expect(fixture.tables.chapterCreditLedger).toEqual(credit);
  expect(fixture.tables.dataRemovalRequests).toEqual([removal]);
});

it("rolls back writes for the entire page on an unexpected admission failure and safely replays it", async () => {
  const chapters = [chapter("first-closed", "CANCELLED"), chapter("second-closed", "CANCELLED")];
  const fixture = setup({
    chapters,
    callSessions: chapters.map((subject) => call(subject)),
    chapterDeletionRequests: [],
  });
  await fixture.recover();
  const first = fixture.deliveries[0];
  const before = fixture.snapshot();
  const insert = fixture.db.insert;
  fixture.db.insert = async (table, row) => {
    if (table === "auditLogs" && row.targetId === chapters[1]._id) {
      throw new Error("synthetic chapter audit failure");
    }
    return insert(table, row);
  };
  await expect(fixture.deliver()).rejects.toThrow("synthetic chapter audit failure");
  expect(fixture.snapshot()).toEqual(before);
  fixture.db.insert = insert;
  advanceToDue(fixture);
  await fixture.recover();
  advanceToDue(fixture);
  await fixture.recover();
  await fixture.deliver(first);
  expect(await purge.listReady._handler(fixture.ctx, {})).toEqual([]);
  await fixture.deliver();
  expect(fixture.tables.chapterDeletionRequests.map((request) => request.chapterId)).toEqual(
    chapters.map((subject) => subject._id),
  );
  expect(fixture.tables.chapters.map((subject) => subject.status)).toEqual([
    "DELETING",
    "DELETING",
  ]);
  expect(fixture.current().status).toBe("retry_wait");
});
