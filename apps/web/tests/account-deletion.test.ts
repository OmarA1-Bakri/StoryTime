import { createHash } from "node:crypto";
import { issueRecentAuthProof, type RecentAuthAction } from "@storytime/validators";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  ChapterPlaybackGrant,
  ChapterPlaybackRequest,
} from "../../../packages/validators/src/chapterVault";
import type { ClerkIdentityEvent } from "../../../packages/validators/src/clerkIdentity";
import { createCallFixture, PHONE_SESSION } from "./fixtures/callDb";
import {
  createInvitationFixture,
  family,
  FAMILY_ID,
  GUARDIAN_ID,
  identityFor,
  INVITED_ID,
  ISSUED_AT,
  legacyGrant,
  membership,
  OTHER_ID,
  OWNER_ID,
  profile,
  PROFILE_ID,
  type Tables,
  type TestContext,
  user,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const { mutationGeneric, queryGeneric, internalMutationGeneric, httpActionGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    mutation: mutationGeneric,
    query: queryGeneric,
    internalMutation: internalMutationGeneric,
    httpAction: httpActionGeneric,
  };
});

type Handler<Args, Result = unknown> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Result>;
  exportArgs: () => string;
};
type NoArgs = Record<string, never>;
type Command = { requestId: string; recentAuthProof: string };
type Fixture = ReturnType<typeof createInvitationFixture>;

const deletion = await vi.importActual<{
  eligibility: Handler<NoArgs>;
  request: Handler<Command>;
}>("../../../convex/accountDeletion");
const users = await vi.importActual<{
  getCurrent: Handler<NoArgs>;
  ensureCurrentAdult: Handler<NoArgs>;
  applyClerkIdentityEvent: Handler<ClerkIdentityEvent>;
}>("../../../convex/users");
const preferences = await vi.importActual<{
  notifications: Handler<{ environment: "test" }>;
  updateNotifications: Handler<{
    environment: "test";
    expectedVersion: number;
    storyReminders: boolean;
  }>;
}>("../../../convex/accountSettings");
const devices = await vi.importActual<{
  register: Handler<{ environment: "test"; platform: "web" }>;
}>("../../../convex/devices");
const vault = await vi.importActual<{
  issuePlaybackGrant: Handler<{ chapterId: string }, ChapterPlaybackGrant | null>;
  authorizePlayback: Handler<ChapterPlaybackRequest>;
}>("../../../convex/chapterVault");

const issuer = "https://synthetic.example";
const signingKey = "synthetic-account-proof-signing-key-test-only";
const sid = "sess_Deletion";
const newSid = "sess_Second";
const requestId = "fda31c24-cfdb-4bfe-9dc5-b07d14408873";
const otherRequestId = "3b465723-c7bd-46cc-a9fa-c8b6d12104a4";
const receipt = { state: "quarantined", version: 1 };
const testEnv = { environment: "test" } as const;
const registerArgs = { ...testEnv, platform: "web" } as const;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
  vi.stubEnv("STORYTIME_REAUTH_SECRET", signingKey);
  vi.stubEnv("VPC_PROVIDER", "mock");
  vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", "notice-call");
  vi.stubEnv("STORYTIME_CONSENT_TERMS_VERSION", "terms-call");
  vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", "privacy-call");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function self(fixture: Fixture, adultId = INVITED_ID, session = sid) {
  return fixture.asAdult(adultId, { issuer, sid: session });
}

async function proofFor(
  overrides: {
    adultId?: string;
    session?: string;
    intent?: string;
    now?: number;
    action?: RecentAuthAction;
    environment?: "test" | "development";
  } = {},
) {
  const timestamp = overrides.now ?? ISSUED_AT;
  const action = overrides.action ?? "accountDeletion:request";
  const proof = await issueRecentAuthProof({
    key: signingKey,
    identity: {
      issuer,
      subject: identityFor(overrides.adultId ?? INVITED_ID).subject,
      sid: overrides.session ?? sid,
    },
    environment: overrides.environment ?? "test",
    action,
    payload:
      action === "accountDeletion:request"
        ? { requestId: overrides.intent ?? requestId }
        : { familyId: FAMILY_ID, requestId },
    claims: { fva: [0, -1], iat: timestamp / 1000 - 5, exp: timestamp / 1000 + 110 },
    nowMs: timestamp,
  });
  if (!proof) throw new Error("Expected a synthetic recent authentication proof");
  return proof;
}

function request(fixture: Fixture, proof: string, id = requestId, ctx = self(fixture)) {
  return fixture.runMutation(() =>
    deletion.request._handler(ctx, { requestId: id, recentAuthProof: proof }),
  );
}

function deny(code: string) {
  return { data: { code } };
}

it("exposes only current-account eligibility and the exact two request arguments", async () => {
  const fixture = createInvitationFixture();
  expect(JSON.parse(deletion.eligibility.exportArgs()).value).toEqual({});
  expect(Object.keys(JSON.parse(deletion.request.exportArgs()).value).sort()).toEqual([
    "recentAuthProof",
    "requestId",
  ]);
  await expect(deletion.eligibility._handler(self(fixture), {})).resolves.toEqual({
    state: "eligible",
  });
  await expect(deletion.eligibility._handler(fixture.asAdult(null), {})).resolves.toEqual({
    state: "unavailable",
  });
  for (const ctx of [
    fixture.asAdult(INVITED_ID, { issuer }),
    fixture.asAdult(INVITED_ID, { issuer: "https://other.example", sid }),
  ]) {
    await expect(deletion.eligibility._handler(ctx, {})).resolves.toEqual({ state: "unavailable" });
  }
  expect(fixture.db.calls.insert).toEqual([]);
});

it.each([
  ["active", { families: [{ ...family(), ownerUserId: INVITED_ID }] }],
  ["deleting", { families: [{ ...family(), ownerUserId: INVITED_ID, status: "deleting" }] }],
  [
    "pending",
    { families: [{ ...family(), ownerUserId: INVITED_ID, status: "ownership_pending" }] },
  ],
  [
    "pending resolution without a current owner pointer",
    {
      familyOwnershipResolutions: [
        { _id: "resolution", priorOwnerUserId: INVITED_ID, status: "pending" },
      ],
    },
  ],
  [
    "family-less legacy profile",
    { profiles: [{ ...profile(), ownerUserId: INVITED_ID, familyId: undefined }] },
  ],
  [
    "scope-mismatched archived profile",
    { profiles: [{ ...profile(), ownerUserId: INVITED_ID, status: "archived" }] },
  ],
  [
    "unexpired provisional slot",
    { provisionalChildSlots: [{ _id: "slot", ownerUserId: INVITED_ID, expiresAt: ISSUED_AT + 1 }] },
  ],
] satisfies [string, Partial<Tables>][])(
  "blocks %s ownership without inferring disposition",
  async (_label, overrides) => {
    const fixture = createInvitationFixture(overrides);
    const before = fixture.snapshot();
    await expect(deletion.eligibility._handler(self(fixture), {})).resolves.toEqual({
      state: "ownership_required",
    });
    await expect(request(fixture, await proofFor())).rejects.toMatchObject(
      deny("account_deletion_ownership_required"),
    );
    expect(fixture.snapshot()).toEqual(before);
  },
);

it.each(["guardian", "approved_adult", "owner"] as const)(
  "requires review for an active %s membership, even with an inconsistent tenant",
  async (role) => {
    const fixture = createInvitationFixture({
      familyMembers: [
        {
          ...membership({ id: "dangling", adultUserId: INVITED_ID, role }),
          familyId: "missing-family",
        },
      ],
    });
    const before = fixture.snapshot();
    await expect(deletion.eligibility._handler(self(fixture), {})).resolves.toEqual({
      state: "membership_review",
    });
    await expect(request(fixture, await proofFor())).rejects.toMatchObject(
      deny("account_deletion_membership_review"),
    );
    expect(fixture.snapshot()).toEqual(before);
  },
);

it("rechecks persisted authority after eligibility was shown and leaves the proof reusable on denial", async () => {
  const fixture = createInvitationFixture();
  await expect(deletion.eligibility._handler(self(fixture), {})).resolves.toEqual({
    state: "eligible",
  });
  const proof = await proofFor();
  const grantId = await fixture.db.insert("accessGrants", {
    ...legacyGrant(),
    adultUserId: INVITED_ID,
  });
  await expect(deletion.eligibility._handler(self(fixture), {})).resolves.toEqual({
    state: "membership_review",
  });
  await expect(request(fixture, proof)).rejects.toMatchObject(
    deny("account_deletion_membership_review"),
  );
  expect(fixture.tables.recentAuthReceipts).toBeUndefined();
  await fixture.db.patch(grantId, { status: "revoked" });
  await expect(request(fixture, proof)).resolves.toEqual(receipt);
});

it.each([
  [
    "same-session handoff",
    {
      childModeLocks: [
        {
          _id: "lock",
          userId: INVITED_ID,
          sessionHash: createHash("sha256")
            .update(JSON.stringify([issuer, sid]))
            .digest("hex"),
        },
      ],
    },
  ],
  [
    "another session's unreleased terminal handoff",
    {
      childModeLocks: [
        {
          _id: "lock",
          userId: INVITED_ID,
          sessionHash: "another-session",
          terminalAt: ISSUED_AT - 1,
        },
      ],
    },
  ],
  [
    "open caller binding",
    { callSessions: [{ _id: "call", callerAdultId: INVITED_ID, open: true }] },
  ],
  [
    "open nearby binding",
    { callSessions: [{ _id: "call", recipientAdultId: INVITED_ID, open: true }] },
  ],
  [
    "legacy account-removal marker",
    {
      dataRemovalRequests: [
        { _id: "removal", requestedByUserId: INVITED_ID, scope: "account", status: "failed" },
      ],
    },
  ],
] satisfies [string, Partial<Tables>][])(
  "rejects %s without changing state",
  async (_label, overrides) => {
    const fixture = createInvitationFixture(overrides);
    const before = fixture.snapshot();
    await expect(deletion.eligibility._handler(self(fixture), {})).resolves.toEqual({
      state: "unavailable",
    });
    await expect(request(fixture, await proofFor())).rejects.toMatchObject(
      deny("account_deletion_unavailable"),
    );
    expect(fixture.snapshot()).toEqual(before);
  },
);

it.each(["production", "preview", "", "missing-secret"])(
  "fails closed with configuration %s",
  async (configuration) => {
    const fixture = createInvitationFixture();
    const before = fixture.snapshot();
    if (configuration === "missing-secret") vi.stubEnv("STORYTIME_REAUTH_SECRET", "");
    else vi.stubEnv("APP_ENV", configuration);
    await expect(deletion.eligibility._handler(self(fixture), {})).resolves.toEqual({
      state: "unavailable",
    });
    await expect(request(fixture, await proofFor())).rejects.toMatchObject(
      deny("account_deletion_unavailable"),
    );
    expect(fixture.snapshot()).toEqual(before);
  },
);

it.each([
  ["mock", { authProvider: "mock" }],
  ["disabled", { status: "disabled" }],
  ["provider-disabled", { identityStatus: "disabled" }],
  ["provider-deleted", { identityStatus: "deleted" }],
])("rejects the %s account with no qualifying intent", async (_label, patch) => {
  const fixture = createInvitationFixture({ users: [{ ...user(INVITED_ID), ...patch }] });
  const before = fixture.snapshot();
  await expect(deletion.eligibility._handler(self(fixture), {})).resolves.toEqual({
    state: "unavailable",
  });
  await expect(request(fixture, await proofFor())).rejects.toMatchObject(
    deny("account_deletion_unavailable"),
  );
  expect(fixture.snapshot()).toEqual(before);
});

it("denies missing, stale, wrong-action, argument, actor, session and environment proofs", async () => {
  const fixture = createInvitationFixture();
  const before = fixture.snapshot();
  const trustedClaim = fixture.asAdult(INVITED_ID, {
    issuer,
    sid,
    storytime_reauthenticated_at: ISSUED_AT,
  });
  const invalidProofs = [
    "",
    "garbage",
    await proofFor({ now: ISSUED_AT - 61_000 }),
    await proofFor({ action: "privacyExport:request" }),
    await proofFor({ intent: otherRequestId }),
    await proofFor({ adultId: OTHER_ID }),
    await proofFor({ session: newSid }),
    await proofFor({ environment: "development" }),
  ];
  for (const proof of invalidProofs) {
    await expect(request(fixture, proof, requestId, trustedClaim)).rejects.toMatchObject(
      deny("recent_authentication_required"),
    );
  }
  await expect(request(fixture, await proofFor(), requestId.toUpperCase())).rejects.toMatchObject(
    deny("account_deletion_request_invalid"),
  );
  await expect(
    request(fixture, await proofFor(), requestId, fixture.asAdult(null)),
  ).rejects.toMatchObject(deny("account_deletion_unavailable"));
  expect(fixture.snapshot()).toEqual(before);
});

it("persists only the local fence, account removal signal, pending work and content-free audit", async () => {
  const fixture = createInvitationFixture({
    families: [
      family(),
      { ...family(), _id: "deleted-family", ownerUserId: INVITED_ID, status: "deleted" },
    ],
    users: [
      user(OWNER_ID),
      {
        ...user(INVITED_ID),
        identityUpdatedAt: ISSUED_AT - 10,
        lastIdentityEventId: "provider-event",
      },
    ],
    provisionalChildSlots: [{ _id: "expired", ownerUserId: INVITED_ID, expiresAt: ISSUED_AT }],
  });
  const before = fixture.snapshot();
  const proof = await proofFor();
  await expect(request(fixture, proof)).resolves.toEqual(receipt);
  expect(fixture.db.calls.patch).toEqual([
    { id: INVITED_ID, value: { status: "disabled", updatedAt: ISSUED_AT } },
  ]);
  const [auth, removal, job, audit] = fixture.db.calls.insert;
  expect(fixture.db.calls.insert).toHaveLength(4);
  expect(auth).toMatchObject({
    table: "recentAuthReceipts",
    value: { digest: createHash("sha256").update(proof).digest("hex") },
  });
  expect(removal).toEqual({
    table: "dataRemovalRequests",
    id: expect.any(String),
    value: {
      requestedByUserId: INVITED_ID,
      scope: "account",
      status: "requested",
      requestedAt: ISSUED_AT,
    },
  });
  expect(job).toEqual({
    table: "accountDeletionJobs",
    id: expect.any(String),
    value: {
      userId: INVITED_ID,
      removalRequestId: removal.id,
      requestId,
      environment: "test",
      status: "pending",
      version: 1,
      schemaVersion: 1,
      attempt: 0,
      notBefore: ISSUED_AT,
      quarantinedAt: ISSUED_AT,
    },
  });
  expect(audit).toEqual({
    table: "auditLogs",
    id: expect.any(String),
    value: {
      actorUserId: INVITED_ID,
      targetId: job.id,
      targetType: "account_deletion_job",
      action: "account_deletion_quarantined",
      createdAt: ISSUED_AT,
    },
  });
  expect(fixture.tables.users[1]).toEqual({
    ...before.users[1],
    status: "disabled",
    updatedAt: ISSUED_AT,
  });
  for (const table of Object.keys(before).filter(
    (name) => name !== "users" && name !== "auditLogs",
  )) {
    expect(fixture.tables[table]).toEqual(before[table]);
  }
  expect(fixture.db.calls.delete).toEqual([]);
  expect(fixture.storedJson()).not.toContain(proof);
  await expect(deletion.eligibility._handler(self(fixture), {})).resolves.toEqual({
    state: "unavailable",
  });
});

it.each(["dataRemovalRequests", "accountDeletionJobs", "auditLogs"])(
  "rolls back the fence and proof if inserting %s fails",
  async (failureTable) => {
    const fixture = createInvitationFixture();
    const before = fixture.snapshot();
    const insert = fixture.db.insert;
    fixture.db.insert = (table, value) => {
      if (table === failureTable) throw new Error("synthetic transaction failure");
      return insert(table, value);
    };
    const proof = await proofFor();
    await expect(request(fixture, proof)).rejects.toThrow("synthetic transaction failure");
    expect(fixture.snapshot()).toEqual(before);
    fixture.db.insert = insert;
    await expect(request(fixture, proof)).resolves.toEqual(receipt);
  },
);

it("converges concurrent same-intent requests and requires a fresh proof even for receipt-only retries", async () => {
  const fixture = createInvitationFixture();
  const first = await proofFor();
  const second = await proofFor();
  await expect(Promise.all([request(fixture, first), request(fixture, second)])).resolves.toEqual([
    receipt,
    receipt,
  ]);
  await expect(request(fixture, first)).rejects.toMatchObject(
    deny("recent_authentication_required"),
  );
  await expect(request(fixture, "")).rejects.toMatchObject(deny("recent_authentication_required"));
  await expect(request(fixture, await proofFor({ now: ISSUED_AT - 61_000 }))).rejects.toMatchObject(
    deny("recent_authentication_required"),
  );
  await expect(
    request(fixture, await proofFor({ intent: otherRequestId }), otherRequestId),
  ).rejects.toMatchObject(deny("account_deletion_unavailable"));
  await expect(
    request(
      fixture,
      await proofFor({ session: newSid }),
      requestId,
      self(fixture, INVITED_ID, newSid),
    ),
  ).resolves.toEqual(receipt);
  expect(fixture.tables.recentAuthReceipts).toHaveLength(3);
  expect(fixture.tables.dataRemovalRequests).toHaveLength(1);
  expect(fixture.tables.accountDeletionJobs).toHaveLength(1);
  expect(fixture.tables.auditLogs).toHaveLength(1);
  expect(fixture.db.calls.patch).toHaveLength(1);
});

it("commits one intent and one proof across conflicting or replayed concurrent requests", async () => {
  const fixture = createInvitationFixture();
  const first = await proofFor();
  const second = await proofFor({ intent: otherRequestId });
  const [accepted, conflicting, replay] = await Promise.allSettled([
    request(fixture, first),
    request(fixture, second, otherRequestId),
    request(fixture, first),
  ]);
  expect(accepted).toEqual({ status: "fulfilled", value: receipt });
  expect(conflicting).toMatchObject({
    status: "rejected",
    reason: deny("account_deletion_unavailable"),
  });
  expect(replay).toMatchObject({
    status: "rejected",
    reason: deny("recent_authentication_required"),
  });
  expect(fixture.tables.accountDeletionJobs).toHaveLength(1);
  expect(fixture.tables.recentAuthReceipts).toHaveLength(1);
});

it("denies old session access, a previously issued replay, device registration and preferences after late Clerk updates", async () => {
  const fixture = createCallFixture();
  Object.assign(fixture.db, {
    normalizeId: (table: string, id: string) =>
      fixture.tables[table]?.some((row) => row._id === id) ? id : null,
  });
  const chapterId = "ready-chapter";
  const callId = "ended-call";
  const scope = { familyId: FAMILY_ID, profileId: PROFILE_ID };
  const video = {
    objectKey: "private/test/video.mp4",
    objectVersion: "v1",
    sizeBytes: 3,
    sha256: "a".repeat(64),
  };
  for (const consent of fixture.tables.consentGrants)
    consent.scopes = ["child_session", "private_replay"];
  fixture.tables.chapters.push({ ...scope, _id: chapterId, status: "READY", version: 6 });
  fixture.tables.callSessions.push({
    ...scope,
    _id: callId,
    chapterId,
    environment: "test",
    status: "ENDED",
    open: false,
  });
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
  await devices.register._handler(fixture.recipient, registerArgs);
  const grant = await vault.issuePlaybackGrant._handler(fixture.recipient, { chapterId });
  if (!grant) throw new Error("Expected an authorized synthetic playback grant");
  const playback = { chapterId, grantId: grant.grantId, resource: "video" } as const;
  await expect(
    vault.authorizePlayback._handler(fixture.recipient, playback),
  ).resolves.toMatchObject({ key: video.objectKey });
  await devices.register._handler(fixture.caller, registerArgs);
  const ownerGrant = await vault.issuePlaybackGrant._handler(fixture.caller, { chapterId });
  if (!ownerGrant) throw new Error("Expected the retained family owner's playback grant");
  await preferences.updateNotifications._handler(fixture.recipient, {
    ...testEnv,
    expectedVersion: 0,
    storyReminders: true,
  });

  // The separate family role must be resolved first. The issued grant and device rows survive.
  const member = fixture.tables.familyMembers.find((row) => row.adultUserId === GUARDIAN_ID);
  if (!member) throw new Error("Expected the synthetic guardian membership");
  await fixture.db.patch(member._id, { status: "revoked" });
  const before = fixture.snapshot();
  const proof = await proofFor({ adultId: GUARDIAN_ID, session: PHONE_SESSION });
  await expect(request(fixture, proof, requestId, fixture.recipient)).resolves.toEqual(receipt);
  for (const eventType of ["user.created", "user.updated"] as const) {
    await fixture.runMutation(() =>
      users.applyClerkIdentityEvent._handler(fixture.asAdult(null), {
        eventType,
        eventId: `late-${eventType}`,
        subject: identityFor(GUARDIAN_ID).subject,
        accountStatus: "active",
        occurredAt: ISSUED_AT + 1,
      }),
    );
  }
  expect(fixture.tables.users.find((row) => row._id === GUARDIAN_ID)).toMatchObject({
    status: "disabled",
    identityStatus: "active",
  });
  await expect(users.ensureCurrentAdult._handler(fixture.recipient, {})).rejects.toThrow(
    "adult_identity_inactive",
  );
  await expect(users.getCurrent._handler(fixture.recipient, {})).resolves.toBeNull();
  const inactiveAdult = { code: "adult_not_registered" };
  await expect(devices.register._handler(fixture.recipient, registerArgs)).rejects.toMatchObject(
    inactiveAdult,
  );
  await expect(
    preferences.notifications._handler(fixture.recipient, testEnv),
  ).rejects.toMatchObject(inactiveAdult);
  await expect(
    preferences.updateNotifications._handler(fixture.recipient, {
      ...testEnv,
      expectedVersion: 1,
      storyReminders: false,
    }),
  ).rejects.toMatchObject(inactiveAdult);
  await expect(
    vault.issuePlaybackGrant._handler(fixture.recipient, { chapterId }),
  ).resolves.toBeNull();
  await expect(vault.authorizePlayback._handler(fixture.recipient, playback)).resolves.toBeNull();
  await expect(
    vault.authorizePlayback._handler(fixture.caller, { ...playback, grantId: ownerGrant.grantId }),
  ).resolves.toMatchObject({ key: video.objectKey });
  for (const table of [
    "families",
    "familyMembers",
    "profiles",
    "callSessions",
    "trustedDevices",
    "accountNotificationPreferences",
    "chapterPlaybackGrants",
    "chapterReplayPublications",
    "entitlements",
  ]) {
    expect(fixture.tables[table]).toEqual(before[table]);
  }
  await expect(users.getCurrent._handler(fixture.caller, {})).resolves.toMatchObject({
    _id: OWNER_ID,
    status: "active",
  });
});
