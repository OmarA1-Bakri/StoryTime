import { afterEach, expect, it, vi } from "vitest";
import { createCallFixture } from "./fixtures/callDb";
import { FAMILY_ID, ISSUED_AT, OTHER_ID, OWNER_ID, type Row } from "./fixtures/invitationDb";

type Context = ReturnType<ReturnType<typeof createCallFixture>["asAdult"]>;
type Scope = { userId: string; environment: "test" | "development" };
type CleanupResult =
  { state: "pending"; cursor: string } | { state: "verified" } | { state: "blocked" };
type JobDelivery = (
  ctx: Context,
  fence: { jobId: string; version: number },
  now: number,
) => Promise<void>;

const { accountExportBatchSize, removeAccountExportPage } = await vi.importActual<{
  accountExportBatchSize: number;
  removeAccountExportPage: (
    ctx: Context,
    scope: Scope,
    now: number,
    cursor: string | null,
  ) => Promise<CleanupResult>;
}>("../../../convex/lib/accountExportCleanup");
const {
  claimPrivacyExport,
  expirePrivacyExport,
  heartbeatPrivacyExport,
  publishPrivacyExport,
  recoverPrivacyExport,
} = await vi.importActual<{
  claimPrivacyExport: JobDelivery;
  expirePrivacyExport: (ctx: Context, requestId: string, now: number) => Promise<void>;
  heartbeatPrivacyExport: JobDelivery;
  publishPrivacyExport: JobDelivery;
  recoverPrivacyExport: JobDelivery;
}>("../../../convex/lib/privacyExportJobs");
const { recoverUnscheduledPrivacyExport } = await vi.importActual<{
  recoverUnscheduledPrivacyExport: (ctx: Context, request: Row, now: number) => Promise<Row>;
}>("../../../convex/lib/privacyExportRecovery");

const now = ISSUED_AT;
const deadline = now + 60_000;
const scope: Scope = { userId: OWNER_ID, environment: "test" };

function request(id: string, overrides: Partial<Row> = {}): Row {
  return {
    _id: id,
    schemaVersion: 1,
    version: 2,
    requestedByUserId: OWNER_ID,
    familyId: FAMILY_ID,
    environment: "test",
    status: "ready",
    requestId: id,
    requestKey: id,
    createdAt: now - 1000,
    updatedAt: now - 500,
    expiresAt: deadline,
    ...overrides,
  };
}

function exportJob(id: string, requestId: string, overrides: Partial<Row> = {}): Row {
  return {
    _id: id,
    kind: "PRIVACY_EXPORT",
    schemaVersion: 1,
    payloadVersion: 1,
    version: 3,
    environment: "test",
    status: "QUEUED",
    idempotencyKey: `privacy-export:${requestId}`,
    payload: { requestId },
    priority: 1,
    notBefore: now - 1000,
    attempt: 1,
    maxAttempts: 3,
    createdAt: now - 1000,
    updatedAt: now - 500,
    ...overrides,
  };
}

function archive(id: string, exportRequestId: string, expiresAt = deadline): Row {
  return {
    _id: id,
    exportRequestId,
    expiresAt,
    snapshot: {
      schemaVersion: 1,
      policy: "synthetic_v1",
      requestedAt: now - 1000,
      ownerMembership: { role: "owner", createdAt: now - 2000 },
    },
  };
}

function setup(requests: Row[], jobs: Row[] = [], archives: Row[] = []) {
  const fixture = createCallFixture();
  fixture.tables.privacyExportRequests = requests;
  fixture.tables.jobs = jobs;
  fixture.tables.privacyExportArchives = archives;
  fixture.tables.dataRemovalRequests = [
    { _id: "account-removal", requestedByUserId: OWNER_ID, scope: "account", status: "requested" },
  ];
  // The fixture resolves index fields by property name. Mirror the nested Convex index field.
  for (const job of jobs) {
    Object.defineProperty(job, "payload.requestId", {
      get: () => (job.payload as { requestId?: string }).requestId,
    });
  }
  const ctx = fixture.asAdult(null);
  return {
    ...fixture,
    ctx,
    clean: (cursor: string | null = null) =>
      fixture.runMutation(() => removeAccountExportPage(ctx, scope, now, cursor)),
  };
}

afterEach(() => vi.unstubAllEnvs());

it("expires ready and legacy requests, removes stale snapshots, and preserves unrelated data on retry", async () => {
  const ready = request("ready");
  const legacy = request("legacy", { status: "queued", expiresAt: undefined });
  const expired = request("expired", { status: "expired" });
  const failed = request("failed", { status: "failed" });
  const other = request("other", { requestedByUserId: OTHER_ID });
  const development = request("development", { environment: "development" });
  const completed = exportJob("completed", "ready", { status: "COMPLETE" });
  const legacyJob = exportJob("legacy-job", "legacy");
  const retryJob = exportJob("retry-job", "failed", { status: "RETRY_WAIT" });
  const storage = exportJob("storage", "legacy", {
    kind: "RECONCILE_STORAGE",
    payload: { familyId: FAMILY_ID },
  });
  const otherJob = exportJob("other-job", "other");
  const developmentJob = exportJob("dev-job", "development", { environment: "development" });
  const otherArchive = archive("other-archive", "other");
  const developmentArchive = archive("dev-archive", "development");
  const fixture = setup(
    [ready, legacy, expired, failed, other, development],
    [completed, legacyJob, retryJob, storage, otherJob, developmentJob],
    [
      archive("ready-archive", "ready"),
      archive("stale-archive", "expired", now - 1),
      archive("failed-archive", "failed", now - 1),
      otherArchive,
      developmentArchive,
    ],
  );
  const before = fixture.snapshot();

  expect(await fixture.clean()).toEqual({ state: "verified" });
  expect(fixture.tables.privacyExportRequests).toEqual([
    { ...before.privacyExportRequests[0], status: "expired", version: 3, updatedAt: now },
    { ...before.privacyExportRequests[1], status: "expired", version: 3, updatedAt: now },
    expired,
    failed,
    other,
    development,
  ]);
  expect(fixture.tables.privacyExportArchives).toEqual([otherArchive, developmentArchive]);
  expect(fixture.tables.jobs).toEqual([
    completed,
    { ...before.jobs[1], status: "CANCELLED", version: 4, completedAt: now, updatedAt: now },
    { ...before.jobs[2], status: "CANCELLED", version: 4, completedAt: now, updatedAt: now },
    storage,
    otherJob,
    developmentJob,
  ]);
  expect(fixture.tables.families).toEqual(before.families);
  expect(fixture.tables.familyMembers).toEqual(before.familyMembers);
  expect(fixture.tables.auditLogs.map(({ action }) => action)).toEqual([
    "privacy.export.expired",
    "privacy.export.expired",
  ]);
  const settled = fixture.snapshot();
  expect(await fixture.clean()).toEqual({ state: "verified" });
  expect(fixture.snapshot()).toEqual(settled);
});

it("advances a stable cursor across request pages after fully draining surplus snapshots", async () => {
  const requests = Array.from({ length: accountExportBatchSize + 1 }, (_, index) =>
    request(`request-${index}`, { createdAt: now - 1000 + index }),
  );
  const last = requests.at(-1)!;
  const fixture = setup(
    requests,
    [],
    [
      ...Array.from({ length: 9 }, (_, index) => archive(`duplicate-${index}`, requests[0]._id)),
      archive("last-archive", last._id),
    ],
  );

  const partial = await fixture.clean();
  expect(partial).toEqual({ state: "pending", cursor: "" });
  expect(fixture.tables.privacyExportArchives).toHaveLength(2);
  const page = await fixture.clean("");
  if (page.state !== "pending") throw new Error("Expected a second request page");
  expect(page.cursor).not.toBe("");
  expect(fixture.tables.privacyExportArchives.map(({ _id }) => _id)).toEqual(["last-archive"]);
  expect(await fixture.clean(page.cursor)).toEqual({ state: "verified" });
  expect(fixture.tables.privacyExportArchives).toEqual([]);
  expect(fixture.tables.privacyExportRequests.every(({ status }) => status === "expired")).toBe(
    true,
  );
  expect(fixture.tables.auditLogs).toHaveLength(requests.length);
});

it.each([
  [
    "foreign payload",
    [exportJob("wrong-link", "other", { idempotencyKey: "privacy-export:target" })],
  ],
  ["foreign key", [exportJob("wrong-key", "target", { idempotencyKey: "privacy-export:other" })]],
  ["foreign environment", [exportJob("wrong-env", "target", { environment: "development" })]],
  ["duplicate jobs", [exportJob("duplicate-a", "target"), exportJob("duplicate-b", "target")]],
] as const)("blocks a page with %s before mutating other rows", async (_label, jobs) => {
  const fixture = setup(
    [request("valid"), request("target"), request("other", { requestedByUserId: OTHER_ID })],
    [exportJob("valid-job", "valid"), ...jobs],
    [archive("valid-archive", "valid"), archive("target-archive", "target")],
  );
  const before = fixture.snapshot();
  expect(await fixture.clean()).toEqual({ state: "blocked" });
  expect(fixture.snapshot()).toEqual(before);
});

it("fences stale leases, late publishers and legacy recovery", async () => {
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("STORYTIME_PRIVACY_EXPORT_POLICY", "synthetic_v1");
  const claimed = (id: string, expiresAt: number) =>
    exportJob(`${id}-job`, id, {
      status: "CLAIMED",
      lease: { workerId: "synthetic", expiresAt, heartbeatAt: now - 100, phase: "publishing" },
    });
  const fixture = setup(
    [
      request("stale", { status: "processing" }),
      request("publishing", { status: "processing" }),
      request("unscheduled", { status: "queued", expiresAt: undefined }),
    ],
    [
      claimed("stale", now - 1),
      claimed("publishing", now + 1000),
      exportJob("legacy-job", "unscheduled"),
    ],
  );
  expect(await fixture.clean()).toEqual({ state: "verified" });
  for (const row of fixture.tables.jobs) {
    expect(row).toMatchObject({ status: "CANCELLED", version: 4, completedAt: now });
    expect(row.lease).toBeUndefined();
  }
  const settled = fixture.snapshot();
  const { ctx, runMutation } = fixture;
  const fence = (jobId: string, version = 3) => ({ jobId, version });
  await runMutation(() => claimPrivacyExport(ctx, fence("legacy-job"), now));
  await runMutation(() => heartbeatPrivacyExport(ctx, fence("publishing-job"), now));
  await runMutation(() => publishPrivacyExport(ctx, fence("publishing-job"), now));
  await runMutation(() => publishPrivacyExport(ctx, fence("publishing-job", 4), now));
  await runMutation(() => recoverPrivacyExport(ctx, fence("stale-job"), now));
  const legacy = fixture.tables.privacyExportRequests[2];
  await runMutation(() => recoverUnscheduledPrivacyExport(ctx, legacy, now));
  await runMutation(() => expirePrivacyExport(ctx, legacy._id, deadline));
  expect(fixture.snapshot()).toEqual(settled);
});
