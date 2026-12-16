import { getFunctionName, type FunctionReference } from "convex/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ClerkIdentityEvent } from "../../../packages/validators/src/clerkIdentity";
import type {
  ChapterPlaybackGrant,
  ChapterPlaybackObject,
  ChapterPlaybackRequest,
} from "../../../packages/validators/src/chapterVault";
import { createCallFixture } from "./fixtures/callDb";
import {
  createInvitationFixture,
  family,
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  PROFILE_ID,
  type TestContext,
  user,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    httpAction: convex.httpActionGeneric,
    internalMutation: convex.internalMutationGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

type OwnerArgs = { ownerUserId: string };
type Scheduled = {
  runAfter: (delay: number, ref: FunctionReference<"mutation">, args: OwnerArgs) => Promise<string>;
};
type MutationContext = TestContext & { scheduler?: Scheduled };
type Handler<Args, Result, Context = TestContext> = {
  _handler: (ctx: Context, args: Args) => Promise<Result>;
};

const users = await vi.importActual<{
  applyClerkIdentityEvent: Handler<ClerkIdentityEvent, string, MutationContext>;
  ensureCurrentAdult: Handler<Record<string, never>, string>;
  getCurrent: Handler<Record<string, never>, unknown>;
}>("../../../convex/users");
const { reconcileDeletedOwner } = await vi.importActual<{
  reconcileDeletedOwner: Handler<OwnerArgs, null, MutationContext> & { isInternal: boolean };
}>("../../../convex/ownerResolution");
const { OWNER_QUARANTINE_BATCH_SIZE: batchSize } = await vi.importActual<{
  OWNER_QUARANTINE_BATCH_SIZE: number;
}>("../../../convex/lib/ownerResolution");
const vault = await vi.importActual<{
  issuePlaybackGrant: Handler<{ chapterId: string }, ChapterPlaybackGrant | null>;
  authorizePlayback: Handler<ChapterPlaybackRequest, ChapterPlaybackObject | null>;
}>("../../../convex/chapterVault");
const { register } = await vi.importActual<{
  register: Handler<{ environment: "test"; platform: "web" }, unknown>;
}>("../../../convex/devices");

const deletion = {
  eventId: "clerk-delete",
  eventType: "user.deleted",
  subject: `${OWNER_ID}-subject`,
  accountStatus: "deleted",
  occurredAt: ISSUED_AT - 5_000,
} satisfies ClerkIdentityEvent;
const active = {
  ...deletion,
  eventId: "clerk-update",
  eventType: "user.updated",
  accountStatus: "active",
  email: "synthetic@example.test",
  displayName: "Synthetic Adult",
} satisfies ClerkIdentityEvent;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", "https://synthetic.example");
  vi.stubEnv("VPC_PROVIDER", "mock");
  vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", "notice-call");
  vi.stubEnv("STORYTIME_CONSENT_TERMS_VERSION", "terms-call");
  vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", "privacy-call");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function sync(fixture: ReturnType<typeof createInvitationFixture>, scheduler?: Scheduled) {
  const ctx = { ...fixture.asAdult(null), scheduler };
  return (event: ClerkIdentityEvent) =>
    fixture.runMutation(() => users.applyClerkIdentityEvent._handler(ctx, event));
}

it("quarantines only active families owned by the deleted adult and records exact provenance", async () => {
  const unrelated = { ...family(), _id: "unrelated", ownerUserId: OTHER_ID };
  const deleting = { ...family(), _id: "already-deleting", status: "deleting" };
  const deleted = { ...family(), _id: "already-deleted", status: "deleted" };
  const fixture = createInvitationFixture({
    families: [family(), { ...family(), _id: "second" }, unrelated, deleting, deleted],
    users: [{ ...user(OWNER_ID), email: active.email, displayName: active.displayName }],
  });
  const before = fixture.snapshot();
  const apply = sync(fixture);
  await expect(apply(deletion)).resolves.toBe(OWNER_ID);
  expect(fixture.tables.families).toEqual([
    { ...family(), status: "ownership_pending", updatedAt: ISSUED_AT },
    { ...family(), _id: "second", status: "ownership_pending", updatedAt: ISSUED_AT },
    unrelated,
    deleting,
    deleted,
  ]);
  expect(fixture.tables.familyOwnershipResolutions).toHaveLength(2);
  for (const familyId of [FAMILY_ID, "second"]) {
    const row = fixture.tables.familyOwnershipResolutions.find(
      (item) => item.familyId === familyId,
    );
    expect(row).toEqual({
      _id: expect.any(String),
      _creationTime: expect.any(Number),
      familyId,
      priorOwnerUserId: OWNER_ID,
      reason: "clerk_owner_deleted",
      status: "pending",
      schemaVersion: 1,
      version: 1,
      providerDeletionEventId: deletion.eventId,
      providerDeletedAt: deletion.occurredAt,
      quarantinedAt: ISSUED_AT,
    });
  }
  expect(fixture.tables.users[0]).toMatchObject({ status: "deleted", identityStatus: "deleted" });
  expect(fixture.tables.users[0]).not.toHaveProperty("email");
  expect(fixture.tables.users[0]).not.toHaveProperty("displayName");
  for (const table of ["familyMembers", "profiles", "accessGrants", "familyProfileAssignments"]) {
    expect(fixture.tables[table]).toEqual(before[table]);
  }
  expect(fixture.db.calls.delete).toEqual([]);
  expect(fixture.db.calls.patch.map(({ id }) => id)).toEqual([OWNER_ID, FAMILY_ID, "second"]);
  expect(fixture.db.calls.insert.map(({ table }) => table)).toEqual([
    "identitySyncEvents",
    "familyOwnershipResolutions",
    "familyOwnershipResolutions",
  ]);

  const quarantined = fixture.snapshot();
  await expect(apply(deletion)).resolves.toBe(OWNER_ID);
  expect(fixture.snapshot()).toEqual(quarantined);
  await expect(users.getCurrent._handler(fixture.asAdult(OWNER_ID), {})).resolves.toBeNull();
  await expect(users.ensureCurrentAdult._handler(fixture.asAdult(OWNER_ID), {})).rejects.toThrow(
    "adult_identity_inactive",
  );
});

it("leaves ownership active on disable, ignores stale updates and makes deletion terminal", async () => {
  const fixture = createInvitationFixture();
  const apply = sync(fixture);
  await apply({ ...active, eventId: "disable", accountStatus: "disabled", occurredAt: ISSUED_AT });
  expect(fixture.tables.users[0]).toMatchObject({ status: "active", identityStatus: "disabled" });
  expect(fixture.tables.families).toEqual([family()]);
  expect(fixture.tables.familyOwnershipResolutions).toBeUndefined();
  await apply(active);
  await apply(deletion);
  await apply({ ...active, eventId: "new-update", occurredAt: ISSUED_AT + 1 });
  await apply({
    ...active,
    eventId: "new-create",
    eventType: "user.created",
    occurredAt: ISSUED_AT + 2,
  });
  expect(fixture.tables.identitySyncEvents.map((item) => item.outcome)).toEqual([
    "applied",
    "stale",
    "applied",
    "terminal",
    "terminal",
  ]);
  expect(fixture.tables.users[0]).toMatchObject({ status: "deleted", identityStatus: "deleted" });
  expect(fixture.tables.users[0]).not.toHaveProperty("email");
  expect(fixture.tables.familyOwnershipResolutions).toHaveLength(1);
});

it("records delete-before-create without contact fields and leaves nonowner families alone", async () => {
  const fixture = createInvitationFixture();
  const apply = sync(fixture);
  const subject = "new-clerk-subject";
  const id = await apply({
    ...deletion,
    subject,
    email: active.email,
    displayName: active.displayName,
  });
  await expect(
    apply({ ...active, subject, eventType: "user.created", occurredAt: ISSUED_AT }),
  ).resolves.toBe(id);
  await apply({ ...deletion, eventId: "nonowner-delete", subject: `${GUARDIAN_ID}-subject` });
  const tombstone = fixture.tables.users.find((item) => item._id === id);
  expect(tombstone).toMatchObject({ status: "deleted", identityStatus: "deleted" });
  expect(tombstone).not.toHaveProperty("email");
  expect(tombstone).not.toHaveProperty("displayName");
  expect(fixture.tables.users.filter((item) => item.authSubject === subject)).toHaveLength(1);
  expect(fixture.tables.families).toEqual([family()]);
  expect(fixture.tables.familyOwnershipResolutions).toBeUndefined();
});

it("reconciles old tombstones by replay or a scoped internal request", async () => {
  const fixture = createInvitationFixture({
    users: [
      {
        ...user(OWNER_ID),
        status: "deleted",
        identityStatus: "deleted",
        deletedAt: deletion.occurredAt,
      },
      { ...user(OTHER_ID), status: "deleted" },
      user(GUARDIAN_ID),
    ],
    families: [
      family(),
      { ...family(), _id: "legacy", ownerUserId: OTHER_ID },
      { ...family(), _id: "still-active", ownerUserId: GUARDIAN_ID },
    ],
    identitySyncEvents: [{ _id: "old-sync-row", ...deletion, userId: OWNER_ID }],
  });
  const apply = sync(fixture);
  const reconcile = (ownerUserId: string) =>
    fixture.runMutation(() =>
      reconcileDeletedOwner._handler(fixture.asAdult(null), { ownerUserId }),
    );
  expect(reconcileDeletedOwner.isInternal).toBe(true);
  await Promise.all([apply(deletion), apply(deletion)]);
  await reconcile(OTHER_ID);
  await reconcile(OTHER_ID);
  await reconcile(GUARDIAN_ID);
  await reconcile("missing-owner");
  const resolutions = fixture.tables.familyOwnershipResolutions;
  expect(resolutions.map(({ familyId }) => familyId)).toEqual([FAMILY_ID, "legacy"]);
  expect(resolutions[1]).not.toHaveProperty("providerDeletedAt");
  expect(fixture.tables.identitySyncEvents).toHaveLength(1);
  await apply({ ...active, subject: `${OTHER_ID}-subject` });
  expect(fixture.tables.identitySyncEvents[1].outcome).toBe("terminal");
  expect(fixture.tables.users[1]).not.toHaveProperty("email");
  expect(fixture.tables.families[2].status).toBe("active");
});

it("denies an already-issued replay grant during indexed overflow and drains retries idempotently", async () => {
  const fixture = createCallFixture();
  const filler = Array.from({ length: batchSize * 2 }, (_, index) => ({
    ...family(),
    _id: `filler-${index}`,
  }));
  fixture.tables.families.unshift(...filler);
  fixture.tables.families.push({ ...family(), _id: "unrelated", ownerUserId: OTHER_ID });
  Object.assign(fixture.db, {
    normalizeId: (table: string, id: string) =>
      fixture.tables[table]?.some((row) => row._id === id) ? id : null,
  });
  fixture.tables.chapterPlaybackGrants = [];
  fixture.tables.dataRemovalRequests = [];
  for (const consent of fixture.tables.consentGrants)
    consent.scopes = ["child_session", "private_replay"];
  const chapterId = "saved-chapter";
  const callId = "ended-call";
  const scope = { familyId: FAMILY_ID, profileId: PROFILE_ID };
  fixture.tables.chapters.push({ ...scope, _id: chapterId, status: "READY", version: 6 });
  fixture.tables.callSessions.push({
    ...scope,
    _id: callId,
    chapterId,
    environment: "test",
    status: "ENDED",
    open: false,
  });
  const video = {
    objectKey: "private/test/video.mp4",
    objectVersion: "v1",
    sizeBytes: 3,
    sha256: "a".repeat(64),
  };
  fixture.tables.chapterReplayPublications.push({
    ...scope,
    _id: "publication",
    schemaVersion: 1,
    chapterId,
    callId,
    environment: "test",
    chapterVersion: 6,
    video,
    captions: { ...video, objectKey: "private/test/captions.vtt" },
    durationMs: 2_000,
    captionCueCount: 1,
  });
  await register._handler(fixture.recipient, { environment: "test", platform: "web" });
  const grant = await vault.issuePlaybackGrant._handler(fixture.recipient, { chapterId });
  if (!grant) throw new Error("Expected a saved replay grant");
  const request = { chapterId, grantId: grant.grantId, resource: "video" } as const;
  await expect(vault.authorizePlayback._handler(fixture.recipient, request)).resolves.toEqual({
    key: video.objectKey,
    version: video.objectVersion,
    byteLength: video.sizeBytes,
    sha256: video.sha256,
  });

  const runAfter: Scheduled["runAfter"] = (delay, ref, args) =>
    fixture.db.insert("testScheduledJobs", { delay, path: getFunctionName(ref), args });
  const scheduler = { runAfter };
  await sync(fixture, scheduler)(deletion);
  expect(fixture.tables.familyOwnershipResolutions).toHaveLength(batchSize);
  expect(fixture.tables.families.find((row) => row._id === FAMILY_ID)?.status).toBe("active");
  await expect(vault.authorizePlayback._handler(fixture.recipient, request)).resolves.toBeNull();
  await expect(
    vault.issuePlaybackGrant._handler(fixture.recipient, { chapterId }),
  ).resolves.toBeNull();

  const next = () =>
    fixture.runMutation(() =>
      reconcileDeletedOwner._handler(
        { ...fixture.asAdult(null), scheduler },
        { ownerUserId: OWNER_ID },
      ),
    );
  await next();
  expect(fixture.tables.familyOwnershipResolutions).toHaveLength(2 * batchSize);
  expect(
    fixture.tables.testScheduledJobs.map(({ delay, path, args }) => ({ delay, path, args })),
  ).toEqual(
    Array.from({ length: 2 }, () => ({
      delay: 0,
      path: "ownerResolution:reconcileDeletedOwner",
      args: { ownerUserId: OWNER_ID },
    })),
  );
  await next();
  const completed = fixture.snapshot();
  await next();
  await sync(fixture, scheduler)(deletion);
  expect(fixture.snapshot()).toEqual(completed);
  const resolutionIds = fixture.tables.familyOwnershipResolutions.map(({ familyId }) => familyId);
  expect(resolutionIds).toHaveLength(filler.length + 1);
  expect(new Set(resolutionIds).size).toBe(filler.length + 1);
  expect(
    fixture.tables.families.filter(({ status }) => status === "active").map(({ _id }) => _id),
  ).toEqual(["unrelated"]);
  expect(fixture.tables.chapterPlaybackGrants).toHaveLength(1);
  expect(fixture.tables.dataRemovalRequests).toEqual([]);
  expect(fixture.tables.chapterReplayPublications).toHaveLength(1);
  await expect(vault.authorizePlayback._handler(fixture.recipient, request)).resolves.toBeNull();
});

it("rolls back identity, quarantine and audit if the continuation cannot be scheduled", async () => {
  const fixture = createInvitationFixture({
    families: Array.from({ length: batchSize + 1 }, (_, index) => ({
      ...family(),
      _id: `family-${index}`,
    })),
  });
  const before = fixture.snapshot();
  const apply = sync(fixture, {
    runAfter: async () => {
      throw new Error("synthetic scheduler failure");
    },
  });
  await expect(apply(deletion)).rejects.toThrow("synthetic scheduler failure");
  expect(fixture.snapshot()).toEqual(before);
});
