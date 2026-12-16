import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CALLER_SESSION, createCallFixture } from "./fixtures/callDb";
import {
  FAMILY_ID,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  OWNER_MEMBERSHIP_ID,
  membership,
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

vi.mock("./_generated/api", async () => {
  const { anyApi } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internal: anyApi };
});

type Handler<Args> = {
  _handler: (ctx: TestContext, args: Args) => Promise<unknown>;
  isInternal?: boolean;
};
type Target = { familyId: string; requestId: string };
type Fence = { jobId: string; version: number };
const { default: crons } = await vi.importActual<{
  default: { crons: Record<string, { name: string; schedule: unknown }> };
}>("../../../convex/crons");
const { recoverDue } = await vi.importActual<{ recoverDue: Handler<Record<string, never>> }>(
  "../../../convex/privacyExportRecovery",
);
const { privacyExportRecoveryBatchSize } = await vi.importActual<{
  privacyExportRecoveryBatchSize: number;
}>("../../../convex/lib/privacyExportRecovery");
const { latest, request } = await vi.importActual<{
  latest: Handler<Pick<Target, "familyId">>;
  request: Handler<Target & { recentAuthProof: string }>;
}>("../../../convex/privacyExport");
const operations = await vi.importActual<
  Record<"claim" | "heartbeat" | "publish", Handler<Fence>> & {
    expire: Handler<{ exportRequestId: string }>;
  }
>("../../../convex/privacyExportJobs");
const { syntheticPrivacyExportPolicy } = await vi.importActual<{
  syntheticPrivacyExportPolicy: { lifetimeMs: number };
}>("../../../convex/lib/privacyExportJobs");

const deadline = ISSUED_AT + syntheticPrivacyExportPolicy.lifetimeMs;
const recoveryTime = ISSUED_AT + 60_000;
let fixture: ReturnType<typeof createCallFixture>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(recoveryTime);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("STORYTIME_PRIVACY_EXPORT_POLICY", "synthetic_v1");
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", "https://synthetic.example");
  fixture = createCallFixture();
  const binding = new TextEncoder().encode(
    JSON.stringify(["https://synthetic.example", CALLER_SESSION]),
  );
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", binding));
  await fixture.db.insert("trustedDevices", {
    adultUserId: OWNER_ID,
    sessionBindingHash: Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(""),
    environment: "test",
    status: "active",
    platform: "web",
    schemaVersion: 1,
    version: 1,
    lastSeenVersion: 1,
    createdAt: ISSUED_AT,
    lastSeenAt: ISSUED_AT,
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function seedLegacy(
  number = 1,
  options: { request?: Record<string, unknown>; job?: Record<string, unknown> } = {},
) {
  const requestId = `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
  const target = { familyId: FAMILY_ID, requestId };
  const exportRequestId = await fixture.db.insert("privacyExportRequests", {
    ...target,
    requestKey: requestId,
    requestedByUserId: OWNER_ID,
    environment: "test",
    status: "queued",
    schemaVersion: 1,
    version: 1,
    createdAt: ISSUED_AT,
    updatedAt: ISSUED_AT,
    ...options.request,
  });
  const jobId = await fixture.db.insert("jobs", {
    kind: "PRIVACY_EXPORT",
    schemaVersion: 1,
    payloadVersion: 1,
    payload: { requestId: exportRequestId },
    environment: options.request?.environment ?? "test",
    idempotencyKey: `privacy-export:${exportRequestId}`,
    status: "QUEUED",
    priority: 0,
    attempt: 0,
    maxAttempts: 3,
    notBefore: ISSUED_AT,
    version: 1,
    createdAt: ISSUED_AT,
    updatedAt: ISSUED_AT,
    ...options.job,
  });
  return { target, exportRequestId, jobId };
}

function recover() {
  return fixture.runMutation(() => recoverDue._handler(fixture.asAdult(null), {}));
}

function readLatest() {
  return latest._handler(fixture.caller, { familyId: FAMILY_ID });
}

function submitDuplicate(target: Target) {
  return fixture.runMutation(() =>
    request._handler(fixture.caller, { ...target, recentAuthProof: "" }),
  );
}

function deliver(name: "claim" | "heartbeat" | "publish") {
  const delivery = fixture.tables.scheduledCallJobs.find(
    (row) => row.functionName === `privacyExportJobs:${name}`,
  );
  if (!delivery) throw new Error(`Missing scheduled ${name}`);
  return fixture.runMutation(() =>
    operations[name]._handler(fixture.asAdult(null), delivery.args as Fence),
  );
}

function barrier() {
  let resume = () => {};
  const waiting = new Promise<void>((resolve) => {
    resume = resolve;
  });
  return { waiting, resume };
}

describe("legacy privacy export cron recovery", () => {
  it("registers a one-minute internal mutation", () => {
    expect(crons.crons["recover unscheduled privacy exports"]).toMatchObject({
      name: "privacyExportRecovery:recoverDue",
      schedule: { type: "interval", minutes: 1 },
    });
    expect(recoverDue.isInternal).toBe(true);
  });

  it("recovers an export through an idempotency collision and ignores a storage-only match", async () => {
    const healthy = await seedLegacy(1);
    const missing = await seedLegacy(2, {
      job: { kind: "RECONCILE_STORAGE", payload: { familyId: FAMILY_ID } },
    });
    const healthyJob = fixture.tables.jobs.find((job) => job._id === healthy.jobId);
    if (!healthyJob) throw new Error("Missing synthetic export job");
    const { _id, _creationTime, ...exportJob } = healthyJob;
    const collisionId = await fixture.db.insert("jobs", {
      ...exportJob,
      kind: "RECONCILE_STORAGE",
      payload: { familyId: FAMILY_ID },
    });
    const storageOnly = await fixture.db.get(missing.jobId);
    const collision = await fixture.db.get(collisionId);

    await recover();

    await expect(fixture.db.get(healthy.exportRequestId)).resolves.toMatchObject({
      status: "queued",
      expiresAt: deadline,
    });
    await expect(fixture.db.get(missing.exportRequestId)).resolves.toMatchObject({
      status: "failed",
    });
    await expect(fixture.db.get(missing.jobId)).resolves.toEqual(storageOnly);
    await expect(fixture.db.get(collisionId)).resolves.toEqual(collision);
    expect(fixture.tables.scheduledCallJobs.map((job) => [job.functionName, job.args])).toEqual([
      ["privacyExportJobs:expire", { exportRequestId: healthy.exportRequestId }],
      ["privacyExportJobs:claim", { jobId: healthy.jobId, version: 1 }],
    ]);
  });

  it("takes a latest-only receipt from queued to ready and purges it at the original deadline", async () => {
    const { target, exportRequestId, jobId } = await seedLegacy();
    const receipt = { requestId: target.requestId, status: "queued", updatedAt: ISSUED_AT };
    await expect(readLatest()).resolves.toEqual(receipt);
    expect(fixture.tables.scheduledCallJobs).toEqual([]);

    await recover();
    await expect(fixture.db.get(exportRequestId)).resolves.toMatchObject({
      ownerMembershipId: OWNER_MEMBERSHIP_ID,
      expiresAt: deadline,
      version: 2,
    });
    expect(fixture.tables.scheduledCallJobs).toEqual([
      expect.objectContaining({
        functionName: "privacyExportJobs:expire",
        timestamp: deadline,
        args: { exportRequestId },
      }),
      expect.objectContaining({
        functionName: "privacyExportJobs:claim",
        timestamp: recoveryTime,
        args: { jobId, version: 1 },
      }),
    ]);
    const committed = fixture.snapshot();
    await recover();
    expect(fixture.snapshot()).toEqual(committed);
    await expect(readLatest()).resolves.toEqual(receipt);

    await deliver("claim");
    await deliver("claim");
    await deliver("heartbeat");
    await deliver("publish");
    await expect(readLatest()).resolves.toEqual({
      ...receipt,
      status: "ready",
      updatedAt: recoveryTime,
    });
    expect(fixture.tables.privacyExportArchives).toEqual([
      expect.objectContaining({ exportRequestId, expiresAt: deadline }),
    ]);
    vi.setSystemTime(deadline);
    await expect(readLatest()).resolves.toEqual({
      ...receipt,
      status: "expired",
      updatedAt: deadline,
    });
    await fixture.runMutation(() =>
      operations.expire._handler(fixture.asAdult(null), { exportRequestId }),
    );
    expect(fixture.tables.privacyExportArchives).toHaveLength(0);
    expect(fixture.tables.jobs).toHaveLength(1);
    expect(fixture.tables.auditLogs).toEqual(
      ["recovered", "ready", "expired"].map((event) => ({
        _id: expect.any(String),
        _creationTime: expect.any(Number),
        actorUserId: OWNER_ID,
        targetType: "privacyExportRequest",
        targetId: exportRequestId,
        action: `privacy.export.${event}`,
        createdAt: event === "expired" ? deadline : recoveryTime,
      })),
    );
  });

  it.each(["cron", "resubmission"] as const)(
    "schedules exactly once when %s wins the race",
    async (winner) => {
      const { target, exportRequestId, jobId } = await seedLegacy();
      const started = barrier();
      const release = barrier();
      const patch = fixture.db.patch;
      vi.spyOn(fixture.db, "patch").mockImplementationOnce(async (id, value) => {
        started.resume();
        await release.waiting;
        return patch(id, value);
      });
      const first = winner === "cron" ? recover() : submitDuplicate(target);
      await Promise.race([started.waiting, first]);
      const second = winner === "cron" ? submitDuplicate(target) : recover();
      release.resume();
      await Promise.all([first, second]);
      expect(fixture.tables.jobs).toHaveLength(1);
      await expect(fixture.db.get(jobId)).resolves.toMatchObject({ version: 1, status: "QUEUED" });
      await expect(fixture.db.get(exportRequestId)).resolves.toMatchObject({
        expiresAt: deadline,
        version: 2,
      });
      expect(fixture.tables.scheduledCallJobs.map((row) => row.functionName)).toEqual([
        "privacyExportJobs:expire",
        "privacyExportJobs:claim",
      ]);
      expect(fixture.tables.recentAuthReceipts ?? []).toHaveLength(0);
    },
  );

  it.each([0, 31_000])(
    "expires a legacy receipt %d ms after its deadline without starting work",
    async (delay) => {
      const { target, exportRequestId, jobId } = await seedLegacy();
      vi.setSystemTime(deadline + delay);
      const expired = { requestId: target.requestId, status: "expired", updatedAt: deadline };
      await expect(readLatest()).resolves.toEqual(expired);
      await recover();
      await expect(readLatest()).resolves.toEqual(expired);
      await expect(fixture.db.get(exportRequestId)).resolves.toMatchObject({
        status: "expired",
        version: 2,
      });
      await expect(fixture.db.get(jobId)).resolves.toMatchObject({
        status: "CANCELLED",
        version: 2,
      });
      expect(fixture.tables.scheduledCallJobs).toEqual([]);
      expect(fixture.tables.auditLogs).toEqual([
        expect.objectContaining({ action: "privacy.export.expired" }),
      ]);
      await recover();
      expect(fixture.tables.auditLogs).toHaveLength(1);
    },
  );

  it.each([
    "replacement",
    "bound replacement",
    "ambiguous owner",
    "account removal",
    "family deletion",
  ])("fails closed for %s", async (loss) => {
    const { exportRequestId, jobId } = await seedLegacy(1, {
      request: loss === "bound replacement" ? { ownerMembershipId: OWNER_MEMBERSHIP_ID } : {},
    });
    if (loss === "account removal") {
      await fixture.db.insert("dataRemovalRequests", {
        requestedByUserId: OWNER_ID,
        scope: "account",
        status: "requested",
        requestedAt: Date.now(),
      });
    } else if (loss === "family deletion") {
      await fixture.db.patch(FAMILY_ID, { status: "deleting" });
    } else {
      if (loss !== "ambiguous owner") await fixture.db.delete(OWNER_MEMBERSHIP_ID);
      await fixture.db.insert("familyMembers", {
        ...membership({ id: "replacement", adultUserId: OWNER_ID, role: "owner" }),
        createdAt: loss === "bound replacement" ? ISSUED_AT - 1 : ISSUED_AT + 1,
      });
    }
    await recover();
    const row = await fixture.db.get(exportRequestId);
    expect(row).toMatchObject({ status: "failed", version: 2, updatedAt: recoveryTime });
    expect(row?.ownerMembershipId).toBe(
      loss === "bound replacement" ? OWNER_MEMBERSHIP_ID : undefined,
    );
    await expect(fixture.db.get(jobId)).resolves.toMatchObject({ status: "CANCELLED", version: 2 });
    expect(fixture.tables.scheduledCallJobs).toEqual([]);
    expect(fixture.tables.auditLogs).toEqual([
      expect.objectContaining({ action: "privacy.export.failed" }),
    ]);
  });

  it("advances bounded batches past unauthorized, malformed, and ambiguous work", async () => {
    for (let index = 1; index <= privacyExportRecoveryBatchSize; index++) {
      await seedLegacy(index, { request: { requestedByUserId: OTHER_ID } });
    }
    const missing = await seedLegacy(100);
    await fixture.db.delete(missing.jobId);
    const duplicate = await seedLegacy(101);
    const job = await fixture.db.get(duplicate.jobId);
    if (!job) throw new Error("Missing synthetic legacy job");
    const { _id, _creationTime, ...duplicateJob } = job;
    await fixture.db.insert("jobs", duplicateJob);
    const malformed = await seedLegacy(102, { request: { requestKey: "wrong-key" } });
    const healthy = await seedLegacy(103);
    const foreign = await seedLegacy(104, { request: { environment: "development" } });
    const scheduled = await seedLegacy(105, { request: { expiresAt: deadline } });
    const ambiguousRequest = await seedLegacy(106);
    const ambiguousCopy = await seedLegacy(106);

    await recover();
    expect(
      fixture.tables.privacyExportRequests.filter((row) => row.status === "failed"),
    ).toHaveLength(privacyExportRecoveryBatchSize);
    expect(fixture.tables.scheduledCallJobs).toHaveLength(0);
    await recover();
    for (const row of [missing, duplicate, malformed, ambiguousRequest, ambiguousCopy]) {
      await expect(fixture.db.get(row.exportRequestId)).resolves.toMatchObject({
        status: "failed",
      });
    }
    await expect(fixture.db.get(duplicate.jobId)).resolves.toEqual(job);
    await expect(fixture.db.get(healthy.exportRequestId)).resolves.toMatchObject({
      expiresAt: deadline,
    });
    for (const row of [foreign, scheduled]) {
      await expect(fixture.db.get(row.exportRequestId)).resolves.toMatchObject({
        status: "queued",
        version: 1,
      });
    }
    expect(fixture.tables.scheduledCallJobs).toHaveLength(2);
  });

  it("preserves the existing job version and a future not-before time", async () => {
    const notBefore = recoveryTime + 10_000;
    const { jobId, target } = await seedLegacy(1, { job: { notBefore, version: 4 } });
    await recover();
    expect(fixture.tables.scheduledCallJobs).toEqual([
      expect.objectContaining({ functionName: "privacyExportJobs:expire", timestamp: deadline }),
      expect.objectContaining({
        functionName: "privacyExportJobs:claim",
        timestamp: notBefore,
        args: { jobId, version: 4 },
      }),
    ]);
    await deliver("claim");
    await expect(readLatest()).resolves.toMatchObject({
      requestId: target.requestId,
      status: "queued",
    });
    vi.setSystemTime(notBefore);
    await deliver("claim");
    await expect(fixture.db.get(jobId)).resolves.toMatchObject({ status: "CLAIMED", version: 5 });
    await expect(readLatest()).resolves.toMatchObject({
      requestId: target.requestId,
      status: "processing",
    });
  });

  it.each([
    ["production", "synthetic_v1"],
    ["test", ""],
  ])("leaves storage untouched under %s / %s", async (environment, policy) => {
    await seedLegacy();
    vi.stubEnv("APP_ENV", environment);
    vi.stubEnv("STORYTIME_PRIVACY_EXPORT_POLICY", policy);
    const queries = vi.spyOn(fixture.db, "query");
    const before = fixture.snapshot();
    await recover();
    expect(queries).not.toHaveBeenCalled();
    expect(fixture.snapshot()).toEqual(before);
  });

  it("rolls back the binding and expiry delivery when scheduling the claim fails", async () => {
    await seedLegacy();
    const insert = fixture.db.insert;
    const before = fixture.snapshot();
    const fault = vi.spyOn(fixture.db, "insert").mockImplementation((table, row) => {
      if (table === "scheduledCallJobs" && row.functionName === "privacyExportJobs:claim") {
        throw new Error("synthetic scheduler failure");
      }
      return insert(table, row);
    });
    await expect(recover()).rejects.toThrow("synthetic scheduler failure");
    expect(fixture.snapshot()).toEqual(before);
    fault.mockRestore();
    await recover();
    expect(fixture.tables.scheduledCallJobs).toHaveLength(2);
  });
});
