import { issueRecentAuthProof } from "@storytime/validators";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CALLER_SESSION, createCallFixture } from "./fixtures/callDb";
import {
  FAMILY_ID,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  OWNER_MEMBERSHIP_ID,
  identityFor,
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

type Handler<Args> = { _handler: (ctx: TestContext, args: Args) => Promise<unknown> };
type Target = { familyId: string; requestId: string };
type Fence = { jobId: string; version: number };
type Expiry = { exportRequestId: string };
type JobOperations = Record<"claim" | "heartbeat" | "publish" | "recover", Handler<Fence>> & {
  expire: Handler<Expiry>;
};
const operations = await vi.importActual<JobOperations>("../../../convex/privacyExportJobs");
const { request, status, latest } = await vi.importActual<{
  request: Handler<Target & { recentAuthProof: string }>;
  status: Handler<Target>;
  latest: Handler<{ familyId: string }>;
}>("../../../convex/privacyExport");
const { readPrivacyExportSnapshot } = await vi.importActual<{
  readPrivacyExportSnapshot: (ctx: TestContext, target: Target, now: number) => Promise<unknown>;
}>("../../../convex/lib/privacyExport");
const { removeAccountExportPage } = await vi.importActual<{
  removeAccountExportPage: (
    ctx: TestContext,
    scope: { userId: string; environment: "test" },
    now: number,
    cursor: string | null,
  ) => Promise<{ state: "pending"; cursor: string } | { state: "verified" | "blocked" }>;
}>("../../../convex/lib/accountExportCleanup");

const issuer = "https://synthetic.example";
const key = "synthetic-privacy-export-job-reverification-secret";
const target = { familyId: FAMILY_ID, requestId: "413698de-5e71-4342-8df1-8a38a01ffe98" };
const otherTarget = { familyId: "other-family", requestId: "345e65a4-a53f-4857-b12a-eb22d27635c2" };
const otherSession = "sess_Other";
const otherMembershipId = "other-owner-membership";
const canary = "synthetic-private-content-canary";

let fixture: ReturnType<typeof createCallFixture>;

type Delivery =
  | { name: "expire"; args: Expiry; timestamp: number }
  | { name: Exclude<keyof JobOperations, "expire">; args: Fence; timestamp: number };

function delivery(
  name: Delivery["name"],
  exportRequestId = fixture.tables.privacyExportRequests[0]._id,
) {
  const job = fixture.tables.jobs.find(
    (row) => (row.payload as { requestId: string }).requestId === exportRequestId,
  );
  const row = [...fixture.tables.scheduledCallJobs].reverse().find((item) => {
    if (item.functionName !== `privacyExportJobs:${name}`) return false;
    const args = item.args as Partial<Expiry & Fence>;
    return name === "expire" ? args.exportRequestId === exportRequestId : args.jobId === job?._id;
  });
  if (!row) throw new Error(`Missing synthetic scheduled ${name} delivery`);
  return { name, args: row.args, timestamp: row.timestamp } as Delivery;
}

function deliver(item: Delivery, now = Math.max(Date.now(), item.timestamp)) {
  vi.setSystemTime(now);
  return fixture.runMutation(() => {
    const { name, args } = item;
    return name === "expire"
      ? operations.expire._handler(fixture.asAdult(null), args)
      : operations[name]._handler(fixture.asAdult(null), args);
  });
}

async function submit(args = target, adultId = OWNER_ID, sid = CALLER_SESSION) {
  const proof = await issueRecentAuthProof({
    key,
    identity: { issuer, subject: identityFor(adultId).subject, sid },
    environment: "test",
    action: "privacyExport:request",
    payload: args,
    claims: { iat: ISSUED_AT / 1_000 - 1, exp: ISSUED_AT / 1_000 + 120, fva: [0, -1] },
    nowMs: Date.now(),
  });
  if (!proof) throw new Error("Could not issue synthetic recent-auth proof");
  return fixture.runMutation(() =>
    request._handler(fixture.bind(adultId, sid), { ...args, recentAuthProof: proof }),
  );
}

async function bindDevice(adultUserId: string, sid: string) {
  const binding = new TextEncoder().encode(JSON.stringify([issuer, sid]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", binding));
  return fixture.db.insert("trustedDevices", {
    adultUserId,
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
}

function readSnapshot(args = target, ctx: TestContext = fixture.caller) {
  return readPrivacyExportSnapshot(ctx, args, Date.now());
}

async function advanceToPublish(exportRequestId?: string) {
  await deliver(delivery("claim", exportRequestId));
  await deliver(delivery("heartbeat", exportRequestId));
  return delivery("publish", exportRequestId);
}

async function seedSnapshots(exportRequestId: string, count: number) {
  for (let index = 0; index < count; index += 1) {
    await fixture.db.insert("privacyExportArchives", {
      exportRequestId,
      expiresAt: ISSUED_AT + 900_000,
      snapshot: {
        schemaVersion: 1,
        policy: "synthetic_v1",
        requestedAt: ISSUED_AT,
        ownerMembership: { role: "owner", createdAt: ISSUED_AT },
      },
    });
  }
}

function snapshotsFor(exportRequestId: string) {
  return fixture.tables.privacyExportArchives.filter(
    (row) => row.exportRequestId === exportRequestId,
  );
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("STORYTIME_PRIVACY_EXPORT_POLICY", "synthetic_v1");
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
  vi.stubEnv("STORYTIME_REAUTH_SECRET", key);
  fixture = createCallFixture();
  fixture.tables.entitlements = [];
  await bindDevice(OWNER_ID, CALLER_SESSION);
  await bindDevice(OTHER_ID, otherSession);
  await fixture.db.patch(FAMILY_ID, { name: `${canary}-family` });
  await fixture.db.patch(OWNER_ID, { email: `${canary}@example.test` });
  fixture.tables.families.push({
    ...fixture.tables.families[0],
    _id: otherTarget.familyId,
    ownerUserId: OTHER_ID,
  });
  fixture.tables.familyMembers.push({
    ...membership({ id: otherMembershipId, adultUserId: OTHER_ID, role: "owner" }),
    familyId: otherTarget.familyId,
    createdAt: ISSUED_AT - 42,
  });
  fixture.tables.chapters.push({
    _id: "synthetic-chapter",
    familyId: FAMILY_ID,
    title: `${canary}-chapter`,
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("scheduled privacy export", () => {
  it.each([
    { operation: "claim", status: "QUEUED" },
    { operation: "heartbeat", status: "CLAIMED", phase: "starting", leaseOffset: 1 },
    { operation: "publish", status: "CLAIMED", phase: "publishing", leaseOffset: 1 },
    { operation: "recover", status: "CLAIMED", phase: "publishing", leaseOffset: 0 },
  ] as const)("ignores a storage job passed to $operation", async (testCase) => {
    await submit();
    const job = fixture.tables.jobs[0];
    await fixture.db.patch(job._id, {
      kind: "RECONCILE_STORAGE",
      payload: { familyId: FAMILY_ID },
      status: testCase.status,
      ...(testCase.status === "CLAIMED" && {
        attempt: 1,
        lease: {
          workerId: "storage-worker",
          expiresAt: ISSUED_AT + testCase.leaseOffset,
          heartbeatAt: ISSUED_AT - 1,
          phase: testCase.phase,
        },
      }),
    });
    const before = fixture.snapshot();
    const get = vi.spyOn(fixture.db, "get");

    await deliver({
      name: testCase.operation,
      args: { jobId: job._id, version: 1 },
      timestamp: ISSUED_AT,
    });

    expect(get.mock.calls).toEqual([[job._id]]);
    expect(fixture.snapshot()).toEqual(before);
  });

  it.each([true, false])(
    "expires the request and ignores a colliding storage job (export job exists: %s)",
    async (hasExportJob) => {
      await submit();
      const { _id, _creationTime, ...exportJob } = fixture.tables.jobs[0];
      const storageId = await fixture.db.insert("jobs", {
        ...exportJob,
        kind: "RECONCILE_STORAGE",
        payload: { familyId: FAMILY_ID },
      });
      const storageJob = await fixture.db.get(storageId);
      if (!hasExportJob) await fixture.db.delete(_id);

      await deliver(delivery("expire"));

      await expect(fixture.db.get(storageId)).resolves.toEqual(storageJob);
      expect(fixture.tables.privacyExportRequests[0]).toMatchObject({ status: "expired" });
      if (hasExportJob) {
        await expect(fixture.db.get(_id)).resolves.toMatchObject({ status: "CANCELLED" });
      }
    },
  );

  it.each([
    "mismatched payload",
    "mismatched environment",
    "duplicate export jobs",
    "missing export job",
    "COMPLETE",
    "CANCELLED",
    "DEAD_LETTER",
  ] as const)("expires only the request and its snapshot with %s", async (issue) => {
    await submit();
    await submit(otherTarget, OTHER_ID, otherSession);
    const [dueRequest, otherRequest] = fixture.tables.privacyExportRequests;
    const [dueJob] = fixture.tables.jobs;
    const latePublish = await advanceToPublish(dueRequest._id);
    await deliver(latePublish);
    await deliver(await advanceToPublish(otherRequest._id));
    await seedSnapshots(dueRequest._id, 8);
    // A snapshot can already exist on an inconsistent pending request.
    await fixture.db.patch(dueRequest._id, { status: "processing" });
    await fixture.db.patch(dueJob._id, {
      status: "QUEUED",
      lease: undefined,
      completedAt: undefined,
    });
    if (issue === "mismatched payload") {
      await fixture.db.patch(dueJob._id, { payload: { requestId: otherRequest._id } });
    } else if (issue === "mismatched environment") {
      await fixture.db.patch(dueJob._id, { environment: "development" });
    } else if (issue === "duplicate export jobs") {
      const { _id, _creationTime, ...duplicate } = fixture.tables.jobs[0];
      await fixture.db.insert("jobs", duplicate);
    } else if (issue === "missing export job") {
      await fixture.db.delete(dueJob._id);
    } else {
      await fixture.db.patch(dueJob._id, { status: issue, completedAt: ISSUED_AT });
    }

    const expiry = delivery("expire", dueRequest._id);
    const before = fixture.snapshot();
    await deliver(expiry, expiry.timestamp - 1);
    expect(fixture.snapshot()).toEqual(before);

    await deliver(expiry);
    const expired = fixture.snapshot();
    expect(expired.jobs).toEqual(before.jobs);
    expect(snapshotsFor(dueRequest._id)).toHaveLength(1);
    const foreign = before.privacyExportArchives.filter(
      (row) => row.exportRequestId === otherRequest._id,
    );
    expect(snapshotsFor(otherRequest._id)).toEqual(foreign);
    expect(expired.privacyExportRequests).toEqual([
      {
        ...before.privacyExportRequests[0],
        status: "expired",
        updatedAt: expiry.timestamp,
        version: Number(before.privacyExportRequests[0].version) + 1,
      },
      before.privacyExportRequests[1],
    ]);
    expect(expired.auditLogs).toEqual([
      ...before.auditLogs,
      expect.objectContaining({
        action: "privacy.export.expired",
        targetId: dueRequest._id,
        createdAt: expiry.timestamp,
      }),
    ]);

    expect(expired.scheduledCallJobs).toHaveLength(before.scheduledCallJobs.length + 1);
    await deliver(delivery("expire", dueRequest._id));
    expect(fixture.snapshot()).toEqual({ ...expired, privacyExportArchives: foreign });
    await deliver(latePublish);
    await deliver(expiry);
    expect(fixture.snapshot()).toEqual({ ...expired, privacyExportArchives: foreign });
  });

  it("rejects duplicate snapshots on retrieval and drains seventeen across due and duplicate deliveries", async () => {
    await submit();
    await submit(otherTarget, OTHER_ID, otherSession);
    const [dueRequest, otherRequest] = fixture.tables.privacyExportRequests;
    await deliver(await advanceToPublish(dueRequest._id));
    await deliver(await advanceToPublish(otherRequest._id));
    const foreign = fixture
      .snapshot()
      .privacyExportArchives.filter((row) => row.exportRequestId === otherRequest._id);
    await seedSnapshots(dueRequest._id, 16);
    const expiry = delivery("expire", dueRequest._id);
    await expect(readSnapshot()).rejects.toThrow("expected at most one privacyExportArchives row");
    vi.setSystemTime(expiry.timestamp);
    await expect(readSnapshot()).resolves.toBeNull();

    const ready = fixture.snapshot().privacyExportRequests[0];
    await deliver(expiry);
    expect(snapshotsFor(dueRequest._id)).toHaveLength(9);
    const firstContinuation = delivery("expire", dueRequest._id);
    expect(fixture.tables.privacyExportRequests[0]).toMatchObject({
      status: "expired",
      version: Number(ready.version) + 1,
    });
    await expect(readSnapshot()).resolves.toBeNull();
    const expired = fixture.snapshot();
    await deliver(expiry, expiry.timestamp + 1);
    expect(snapshotsFor(dueRequest._id)).toHaveLength(1);
    const secondContinuation = delivery("expire", dueRequest._id);
    expect(secondContinuation.timestamp).toBe(expiry.timestamp + 1);
    await deliver(firstContinuation);
    await deliver(secondContinuation);
    expect(fixture.snapshot()).toEqual({
      ...expired,
      privacyExportArchives: foreign,
      scheduledCallJobs: [
        ...expired.scheduledCallJobs,
        expect.objectContaining({
          functionName: "privacyExportJobs:expire",
          args: expiry.args,
          timestamp: secondContinuation.timestamp,
        }),
      ],
    });
  });

  it("rolls back expiry, job cancellation and deletion when scheduling fails, then retries", async () => {
    await submit();
    const publish = await advanceToPublish();
    const dueRequest = fixture.tables.privacyExportRequests[0];
    await seedSnapshots(dueRequest._id, 9);
    const expiry = delivery("expire");
    const before = fixture.snapshot();
    const insert = fixture.db.insert;
    const failure = vi.spyOn(fixture.db, "insert").mockImplementation((table, value) => {
      if (table === "scheduledCallJobs")
        throw new Error("synthetic expiry scheduling interruption");
      return insert(table, value);
    });
    await expect(deliver(expiry)).rejects.toThrow("synthetic expiry scheduling interruption");
    expect(fixture.snapshot()).toEqual(before);
    failure.mockRestore();

    await deliver(expiry);
    expect(snapshotsFor(dueRequest._id)).toHaveLength(1);
    const expired = fixture.snapshot();
    expect(expired.jobs[0]).toMatchObject({
      status: "CANCELLED",
      version: Number(before.jobs[0].version) + 1,
    });
    expect(expired.jobs[0].lease).toBeUndefined();
    expect(expired.privacyExportRequests[0]).toMatchObject({
      status: "expired",
      version: Number(before.privacyExportRequests[0].version) + 1,
    });
    await deliver(publish);
    expect(fixture.snapshot()).toEqual(expired);
    await deliver(delivery("expire"));
    expect(fixture.snapshot()).toEqual({ ...expired, privacyExportArchives: [] });
  });

  it.each(["expired", "failed"] as const)(
    "interleaves account cleanup and expiry on a %s request",
    async (terminal) => {
      await submit();
      await submit(otherTarget, OTHER_ID, otherSession);
      const [dueRequest, otherRequest] = fixture.tables.privacyExportRequests;
      // Account cleanup also looks up the job by its nested payload field. The fixture uses flat index keys.
      await fixture.db.patch(fixture.tables.jobs[0]._id, {
        "payload.requestId": dueRequest._id,
        status: "DEAD_LETTER",
      });
      if (terminal === "failed") await fixture.db.patch(dueRequest._id, { status: "failed" });
      await seedSnapshots(dueRequest._id, 17);
      await seedSnapshots(otherRequest._id, 1);
      const foreign = fixture
        .snapshot()
        .privacyExportArchives.filter((row) => row.exportRequestId === otherRequest._id);
      const expiry = delivery("expire", dueRequest._id);
      const cleanup = (cursor: string | null) =>
        fixture.runMutation(() =>
          removeAccountExportPage(
            fixture.asAdult(null),
            { userId: OWNER_ID, environment: "test" },
            expiry.timestamp - 1,
            cursor,
          ),
        );

      await expect(cleanup(null)).resolves.toEqual({ state: "pending", cursor: "" });
      expect(snapshotsFor(dueRequest._id)).toHaveLength(9);
      const cleaned = fixture.snapshot();
      expect(cleaned.privacyExportRequests[0].status).toBe(terminal);
      await deliver(expiry);
      expect(snapshotsFor(dueRequest._id)).toHaveLength(1);
      const continuation = delivery("expire", dueRequest._id);
      await expect(cleanup("")).resolves.toEqual({ state: "verified" });
      const drained = fixture.snapshot();
      expect(drained).toEqual({
        ...cleaned,
        privacyExportArchives: foreign,
        scheduledCallJobs: [
          ...cleaned.scheduledCallJobs,
          expect.objectContaining({
            functionName: "privacyExportJobs:expire",
            args: expiry.args,
            timestamp: expiry.timestamp,
          }),
        ],
      });
      await deliver(continuation);
      expect(fixture.snapshot()).toEqual(drained);
    },
  );

  it("publishes one strictly allowlisted archive per family and returns only redacted receipts", async () => {
    await submit();
    await submit(otherTarget, OTHER_ID, otherSession);
    const firstId = fixture.tables.privacyExportRequests[0]._id;
    const otherId = fixture.tables.privacyExportRequests[1]._id;
    const claim = delivery("claim");
    await deliver(claim);
    await deliver(claim);
    await expect(status._handler(fixture.caller, target)).resolves.toEqual({
      requestId: target.requestId,
      status: "processing",
      updatedAt: ISSUED_AT,
    });
    await expect(readSnapshot()).resolves.toBeNull();
    if (claim.name !== "claim") throw new Error("Unexpected delivery");
    await deliver({ ...claim, name: "publish", args: { ...claim.args, version: 2 } });
    expect(fixture.tables.privacyExportArchives ?? []).toHaveLength(0);

    const heartbeat = delivery("heartbeat");
    await deliver(heartbeat);
    await deliver(heartbeat);
    const publish = delivery("publish");
    await deliver(publish);
    await deliver(publish);
    await deliver(await advanceToPublish(otherId));

    const archive = {
      schemaVersion: 1,
      policy: "synthetic_v1",
      requestedAt: ISSUED_AT,
      ownerMembership: {
        role: "owner",
        createdAt: fixture.tables.familyMembers.find((row) => row._id === OWNER_MEMBERSHIP_ID)
          ?.createdAt,
      },
    };
    expect(fixture.tables.privacyExportArchives).toHaveLength(2);
    await expect(readSnapshot()).resolves.toEqual(archive);
    await expect(readSnapshot(otherTarget, fixture.bind(OTHER_ID, otherSession))).resolves.toEqual({
      ...archive,
      ownerMembership: { role: "owner", createdAt: ISSUED_AT - 42 },
    });
    await expect(readSnapshot(otherTarget)).resolves.toBeNull();
    await expect(readSnapshot(target, fixture.bind(OTHER_ID, otherSession))).resolves.toBeNull();
    const receipt = { requestId: target.requestId, status: "ready", updatedAt: ISSUED_AT };
    await expect(status._handler(fixture.caller, target)).resolves.toEqual(receipt);
    await expect(latest._handler(fixture.caller, { familyId: FAMILY_ID })).resolves.toEqual(
      receipt,
    );
    expect(fixture.tables.jobs).toEqual([
      expect.objectContaining({ status: "COMPLETE", attempt: 1, version: 4 }),
      expect.objectContaining({ status: "COMPLETE", attempt: 1, version: 4 }),
    ]);
    expect(fixture.tables.auditLogs.filter((row) => row.targetId === firstId)).toEqual([
      expect.objectContaining({ action: "privacy.export.queued" }),
      expect.objectContaining({ action: "privacy.export.ready" }),
    ]);
    expect(
      JSON.stringify([fixture.tables.privacyExportArchives, fixture.tables.auditLogs]),
    ).not.toContain(canary);
  });

  it("renews the lease and recovers a failed publication without accepting an older delivery", async () => {
    await submit();
    await deliver(delivery("claim"));
    const originalWatchdog = delivery("recover");
    await deliver(delivery("heartbeat"), ISSUED_AT + 5_000);
    const watchdog = delivery("recover");
    expect(watchdog.timestamp).toBe(originalWatchdog.timestamp + 5_000);
    expect(fixture.tables.jobs[0].lease).toMatchObject({ heartbeatAt: ISSUED_AT + 5_000 });
    const originalPublish = delivery("publish");
    const insert = fixture.db.insert;
    const failure = vi.spyOn(fixture.db, "insert").mockImplementation((table, value) => {
      if (table === "auditLogs") throw new Error("synthetic publish interruption");
      return insert(table, value);
    });
    const before = fixture.snapshot();
    await expect(deliver(originalPublish)).rejects.toThrow("synthetic publish interruption");
    expect(fixture.snapshot()).toEqual(before);
    await expect(readSnapshot()).resolves.toBeNull();
    failure.mockRestore();

    await deliver(originalWatchdog);
    expect(fixture.tables.jobs[0]).toMatchObject({ status: "CLAIMED", attempt: 1 });
    await deliver(watchdog);
    const retry = delivery("claim");
    expect(retry.timestamp).toBe(watchdog.timestamp + 5_000);
    await deliver(retry, retry.timestamp - 1);
    expect(fixture.tables.jobs[0]).toMatchObject({ status: "RETRY_WAIT", attempt: 1 });
    await deliver(retry);
    await deliver(originalPublish);
    await expect(readSnapshot()).resolves.toBeNull();
    await deliver(delivery("heartbeat"));
    await deliver(delivery("publish"));
    expect(fixture.tables.privacyExportArchives).toHaveLength(1);
    expect(fixture.tables.jobs[0]).toMatchObject({ status: "COMPLETE", attempt: 2 });
  });

  it("dead-letters after three abandoned attempts and ignores late handlers", async () => {
    await submit();
    const late: Delivery[] = [];
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await deliver(delivery("claim"));
      late.push(delivery("heartbeat"));
      await deliver(delivery("recover"));
    }
    expect(fixture.tables.jobs[0]).toMatchObject({ status: "DEAD_LETTER", attempt: 3 });
    await expect(status._handler(fixture.caller, target)).resolves.toMatchObject({
      status: "failed",
    });
    for (const item of late) await deliver(item);
    await deliver(delivery("expire"));
    await expect(status._handler(fixture.caller, target)).resolves.toMatchObject({
      status: "failed",
    });
    await expect(readSnapshot()).resolves.toBeNull();
    expect(fixture.tables.privacyExportArchives ?? []).toHaveLength(0);
    expect(fixture.tables.auditLogs.map((row) => row.action)).toEqual([
      "privacy.export.queued",
      "privacy.export.failed",
    ]);
  });

  it.each(["membership revocation", "family deletion", "account deletion", "policy withdrawal"])(
    "cancels publication after %s",
    async (loss) => {
      await submit();
      const publish = await advanceToPublish();
      if (loss === "membership revocation") {
        await fixture.db.patch(OWNER_MEMBERSHIP_ID, { status: "revoked" });
      } else if (loss === "family deletion") {
        await fixture.db.patch(FAMILY_ID, { status: "deleting" });
      } else if (loss === "account deletion") {
        await fixture.db.insert("dataRemovalRequests", {
          requestedByUserId: OWNER_ID,
          scope: "account",
          status: "requested",
          requestedAt: ISSUED_AT,
        });
      } else {
        vi.stubEnv("STORYTIME_PRIVACY_EXPORT_POLICY", "");
      }

      await deliver(publish);
      await deliver(publish);
      expect(fixture.tables.jobs[0]).toMatchObject({ status: "CANCELLED" });
      expect(fixture.tables.privacyExportRequests[0]).toMatchObject({ status: "failed" });
      await expect(status._handler(fixture.caller, target)).resolves.toBeNull();
      await expect(readSnapshot()).resolves.toBeNull();
      expect(fixture.tables.privacyExportArchives ?? []).toHaveLength(0);
      expect(fixture.tables.auditLogs.map((row) => row.action)).toEqual([
        "privacy.export.queued",
        "privacy.export.failed",
      ]);
    },
  );

  it("denies ready archive reads immediately on authority loss and purges at expiry even with policy disabled", async () => {
    await submit();
    await deliver(await advanceToPublish());
    const expiry = delivery("expire");
    await deliver(expiry, expiry.timestamp - 1);
    await expect(readSnapshot()).resolves.toBeTruthy();
    await fixture.db.patch(OWNER_MEMBERSHIP_ID, { status: "revoked" });
    await expect(readSnapshot()).resolves.toBeNull();
    vi.stubEnv("STORYTIME_PRIVACY_EXPORT_POLICY", "");
    await deliver(expiry);
    await deliver(expiry);
    expect(fixture.tables.privacyExportArchives).toEqual([]);
    expect(fixture.tables.privacyExportRequests[0]).toMatchObject({ status: "expired" });
    expect(fixture.tables.auditLogs.map((row) => row.action)).toEqual([
      "privacy.export.queued",
      "privacy.export.ready",
      "privacy.export.expired",
    ]);
  });

  it("rejects archive reads at the deadline while cleanup is still pending", async () => {
    await submit();
    await deliver(await advanceToPublish());
    const expiry = delivery("expire");
    vi.setSystemTime(expiry.timestamp);
    await expect(readSnapshot()).resolves.toBeNull();
    await expect(status._handler(fixture.caller, target)).resolves.toEqual({
      requestId: target.requestId,
      status: "expired",
      updatedAt: expiry.timestamp,
    });
    expect(fixture.tables.privacyExportArchives).toHaveLength(1);
    await deliver(expiry);
    expect(fixture.tables.privacyExportArchives).toEqual([]);
  });

  it("denies a revoked device access to a ready snapshot and permits a newly trusted session", async () => {
    await submit();
    await deliver(await advanceToPublish());
    const originalDevice = fixture.tables.trustedDevices[0];
    await fixture.db.patch(originalDevice._id, { status: "revoked" });
    await expect(readSnapshot()).resolves.toBeNull();
    await expect(latest._handler(fixture.caller, { familyId: FAMILY_ID })).resolves.toBeNull();
    const replacement = "sess_Replacement";
    await bindDevice(OWNER_ID, replacement);
    await expect(readSnapshot(target, fixture.bind(OWNER_ID, replacement))).resolves.toBeTruthy();
  });

  it.each(["CLAIMED", "RETRY_WAIT"])(
    "cancels %s work at expiry and does not recreate an archive",
    async (jobStatus) => {
      await submit();
      const publish = await advanceToPublish();
      const recovery = delivery("recover");
      if (jobStatus === "RETRY_WAIT") await deliver(recovery);
      const expiry = delivery("expire");
      const before = fixture.snapshot().jobs[0];
      expect(before.status).toBe(jobStatus);
      await deliver(publish, expiry.timestamp);
      await deliver(expiry);
      await deliver(publish);
      await deliver(recovery);
      expect(fixture.tables.jobs[0]).toMatchObject({
        status: "CANCELLED",
        completedAt: expiry.timestamp,
        version: Number(before.version) + 1,
      });
      expect(fixture.tables.jobs[0].lease).toBeUndefined();
      await expect(status._handler(fixture.caller, target)).resolves.toMatchObject({
        status: "expired",
      });
      expect(fixture.tables.privacyExportArchives ?? []).toHaveLength(0);
    },
  );
});
