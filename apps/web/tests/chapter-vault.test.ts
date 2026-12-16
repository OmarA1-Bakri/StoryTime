import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { maxCompositionThumbnailBytes } from "../../../packages/validators/src/chapterComposition";
import {
  CHAPTER_PLAYBACK_TTL_MS,
  chapterVaultEntrySchema,
  chapterVaultPageSchema,
  type ChapterPlaybackGrant,
  type ChapterPlaybackObject,
  type ChapterPlaybackRequest,
  type ChapterVaultEntry,
  type ChapterVaultPage,
  type ChapterVaultScope,
  type ChapterVaultStorage,
} from "../../../packages/validators/src/chapterVault";
import { betaContext, GRANT_END, loadBetaHandlers } from "./fixtures/betaGrants";
import { createCallFixture, PHONE_SESSION, TABLET_SESSION } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ASSIGNMENT_ID,
  GUARDIAN_ID,
  GUARDIAN_MEMBERSHIP_ID,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  assignment,
  membership,
  type Row,
  type TestContext,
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

type Handler<Args, Result> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Result>;
  isInternal?: boolean;
};
type Chapter = { chapterId: string };
type Scope = { familyId: string; profileId?: string };
type List = Scope & { paginationOpts: { numItems: number; cursor: string | null } };
type AuthorizeContext = {
  auth: TestContext["auth"];
  runMutation: (
    ref: unknown,
    args: ChapterPlaybackRequest,
  ) => Promise<ChapterPlaybackObject | null>;
};

const vault = await vi.importActual<{
  scopes: Handler<Record<string, never>, ChapterVaultScope[]>;
  list: Handler<List, ChapterVaultPage>;
  detail: Handler<Chapter, ChapterVaultEntry | null>;
  storage: Handler<{ familyId: string }, ChapterVaultStorage>;
  issuePlaybackGrant: Handler<Chapter, ChapterPlaybackGrant | null>;
  expirePlaybackGrant: Handler<{ grantId: string }, void>;
  authorizePlayback: Handler<ChapterPlaybackRequest, ChapterPlaybackObject | null>;
  recordPlayback: Handler<Pick<ChapterPlaybackRequest, "chapterId" | "grantId">, boolean>;
  handlePlaybackAuthorization(ctx: AuthorizeContext, request: Request): Promise<Response>;
}>("../../../convex/chapterVault");
const beta = await loadBetaHandlers();
const betaScope = { familyId: FAMILY_ID, ownerUserId: OWNER_ID, environment: "test" };

function issueStorageGrant(storageLimitBytes: number, operationId = "vault-grant-issue") {
  return fixture.runMutation(() =>
    beta.issue._handler(betaContext(fixture.db), {
      ...betaScope,
      operationId,
      credits: 1,
      expiresAt: GRANT_END,
      storageLimitBytes,
    }),
  );
}

const devices = await vi.importActual<{
  register: Handler<
    { environment: "test"; platform: "web" | "ios" | "android" },
    { deviceId: string }
  >;
}>("../../../convex/devices");

const chapterId = "chapter-ready";
const publicationId = "publication-ready";
const callId = "call-ended";
const firstRange = { chapterId, resource: "video" } as const;
const thumbnailRequest = { chapterId, resource: "thumbnail" } as const;
const gatewayKey = "synthetic-gateway-key-for-test-only";
const video = {
  objectKey: "private/test/output.mp4",
  objectVersion: "version-video",
  sizeBytes: 8192,
  sha256: "a".repeat(64),
};
const captions = {
  objectKey: "private/test/output.vtt",
  objectVersion: "version-captions",
  sizeBytes: 256,
  sha256: "b".repeat(64),
};
const replayPrefix = "replays/test/synthetic-chapter";
const thumbnail = {
  objectKey: `${replayPrefix}/thumbnail.jpg`,
  objectVersion: "version-thumbnail",
  sizeBytes: 1024,
  sha256: "c".repeat(64),
};
const publicationWithThumbnail = {
  schemaVersion: 2,
  video: { ...video, objectKey: `${replayPrefix}/replay.mp4` },
  captions: { ...captions, objectKey: `${replayPrefix}/captions.vtt` },
  thumbnail,
};
const ready = {
  _id: chapterId,
  schemaVersion: 1,
  familyId: FAMILY_ID,
  profileId: PROFILE_ID,
  status: "READY",
  version: 6,
  createdAt: ISSUED_AT - 5000,
  updatedAt: ISSUED_AT - 1000,
};
const endedCall = {
  _id: callId,
  schemaVersion: 1,
  environment: "test",
  chapterId,
  familyId: FAMILY_ID,
  profileId: PROFILE_ID,
  callerAdultId: OWNER_ID,
  recipientAdultId: GUARDIAN_ID,
  status: "ENDED",
  open: false,
};
const inventory = {
  _id: "inventory",
  schemaVersion: 1,
  familyId: FAMILY_ID,
  environment: "test",
  generation: 3,
  snapshot: { generation: 3, usedBytes: 251 * 8448, calculatedAt: ISSUED_AT - 1000 },
};

let fixture: ReturnType<typeof createCallFixture>;
let ownerDeviceId: string;
let guardianDeviceId: string;
let tablet: TestContext;
let outsider: TestContext;

function barrier() {
  let open!: () => void;
  const ready = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { ready, open };
}

function run<Args, Result>(handler: Handler<Args, Result>, ctx: TestContext, args: Args) {
  return fixture.runMutation(() => handler._handler(ctx, args));
}

async function grant(ctx: TestContext = fixture.caller) {
  const issued = await run(vault.issuePlaybackGrant, ctx, { chapterId });
  if (!issued) throw new Error("Expected synthetic playback grant");
  return issued;
}

function lookup(
  ctx: TestContext,
  grantId: string,
  resource: ChapterPlaybackRequest["resource"] = "video",
) {
  return run(vault.authorizePlayback, ctx, { chapterId, grantId, resource });
}

function seedChapter(row: Row) {
  fixture.tables.chapters.push(row);
  fixture.tables.callSessions.push({
    ...endedCall,
    _id: `call-${row._id}`,
    chapterId: row._id,
    profileId: row.profileId,
    familyId: row.familyId,
  });
}

function seedStoragePublications(count: number) {
  const original = fixture.tables.chapterReplayPublications[0];
  fixture.tables.chapterReplayPublications = Array.from({ length: count }, (_, index) => ({
    ...original,
    _id: index === 0 ? original._id : `publication-${index}`,
    chapterId: index === 0 ? original.chapterId : `chapter-${index}`,
  }));
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("VPC_PROVIDER", "mock");
  vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", "notice-call");
  vi.stubEnv("STORYTIME_CONSENT_TERMS_VERSION", "terms-call");
  vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", "privacy-call");
  vi.stubEnv("REPLAY_GATEWAY_KEY", gatewayKey);
  fixture = createCallFixture();
  fixture.tables.chapters.push({ ...ready });
  fixture.tables.callSessions.push({ ...endedCall });
  fixture.tables.chapterReplayPublications = [
    {
      _id: publicationId,
      schemaVersion: 1,
      chapterId,
      callId,
      familyId: FAMILY_ID,
      profileId: PROFILE_ID,
      chapterVersion: ready.version,
      environment: "test",
      video,
      captions,
      durationMs: 45000,
      captionCueCount: 3,
      createdAt: ISSUED_AT,
    },
  ];
  fixture.tables.chapterPlaybackGrants = [];
  fixture.tables.dataRemovalRequests = [];
  fixture.tables.recordingHandoffs = [];
  fixture.tables.storageUsage = [];
  for (const consent of fixture.tables.consentGrants) {
    consent.scopes = ["child_session", "private_replay"];
    consent.expiresAt = ISSUED_AT + 2 * CHAPTER_PLAYBACK_TTL_MS;
  }
  const rawGet = fixture.db.get;
  fixture.db.get = async (id) => structuredClone(await rawGet(id));
  Object.assign(fixture.db, {
    normalizeId: (table: string, id: string) =>
      fixture.tables[table]?.some((row) => row._id === id) ? id : null,
  });

  tablet = fixture.bind(GUARDIAN_ID, TABLET_SESSION);
  outsider = fixture.bind(OTHER_ID, "sess_Other");
  ownerDeviceId = (
    await run(devices.register, fixture.caller, { environment: "test", platform: "web" })
  ).deviceId;
  guardianDeviceId = (
    await run(devices.register, fixture.recipient, { environment: "test", platform: "ios" })
  ).deviceId;
  await run(devices.register, tablet, { environment: "test", platform: "android" });
  await run(devices.register, outsider, { environment: "test", platform: "web" });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("authorized saved chapters", () => {
  it("lists only the indexed caller scope and advances across empty pages", async () => {
    seedChapter({ ...ready, _id: "draft", status: "DRAFT" });
    seedChapter({ ...ready, _id: "different-family", familyId: "other-family" });
    seedChapter({ ...ready, _id: "composing", status: "COMPOSING", profileId: SECOND_PROFILE_ID });
    const args = { familyId: FAMILY_ID, paginationOpts: { numItems: 1, cursor: null } };
    const initial = await run(vault.list, fixture.caller, args);
    expect(chapterVaultPageSchema.parse(initial)).toMatchObject({
      page: [{ chapterId, status: "READY", replay: { canPlay: true } }],
      isDone: false,
    });
    const skipped = await run(vault.list, fixture.caller, {
      ...args,
      paginationOpts: { numItems: 1, cursor: initial.continueCursor },
    });
    expect(skipped).toMatchObject({ page: [], isDone: false });
    const last = await run(vault.list, fixture.caller, {
      ...args,
      paginationOpts: { numItems: 1, cursor: skipped.continueCursor },
    });
    expect(last).toMatchObject({
      page: [{ chapterId: "composing", status: "PROCESSING" }],
      isDone: true,
    });
    await expect(run(vault.list, outsider, args)).rejects.toMatchObject({
      data: { code: "vault_access_denied" },
    });
    await expect(run(vault.detail, outsider, { chapterId })).resolves.toBeNull();
    await expect(
      run(vault.detail, fixture.caller, { chapterId: "different-family" }),
    ).resolves.toBeNull();
    await expect(
      run(vault.list, fixture.caller, { ...args, paginationOpts: { numItems: 26, cursor: null } }),
    ).rejects.toMatchObject({ data: { code: "vault_page_invalid" } });
  });

  it("keeps Vault discovery and granted replay permission independent", async () => {
    fixture.tables.familyMembers.push(
      membership({ id: "approved", adultUserId: OTHER_ID, role: "approved_adult" }),
    );
    fixture.tables.familyProfileAssignments.push({
      ...assignment({ id: "approved-profile", memberId: "approved" }),
      replayPermitted: true,
    });
    expect(await run(vault.scopes, fixture.caller, {})).toEqual([{ familyId: FAMILY_ID }]);
    expect(await run(vault.scopes, fixture.recipient, {})).toEqual([
      { familyId: FAMILY_ID, profileId: PROFILE_ID },
      { familyId: FAMILY_ID, profileId: SECOND_PROFILE_ID },
    ]);
    expect(await run(vault.scopes, outsider, {})).toEqual([]);
    expect(await run(vault.detail, outsider, { chapterId })).toBeNull();
    expect(await lookup(outsider, (await grant(outsider)).grantId)).not.toBeNull();
    await fixture.db.patch("approved-profile", { replayPermitted: false });
    await expect(run(vault.issuePlaybackGrant, outsider, { chapterId })).resolves.toBeNull();
    await expect(
      run(vault.list, fixture.recipient, {
        familyId: FAMILY_ID,
        paginationOpts: { numItems: 2, cursor: null },
      }),
    ).rejects.toMatchObject({ data: { code: "vault_access_denied" } });
    await fixture.db.patch(GUARDIAN_ASSIGNMENT_ID, { status: "revoked" });
    await expect(run(vault.detail, fixture.recipient, { chapterId })).resolves.toBeNull();
  });

  it.each([
    ["FINALIZING", "PROCESSING"],
    ["STOPPED", "PROCESSING"],
    ["COMPOSING", "PROCESSING"],
    ["RECOVERING", "RECOVERABLE_FAILURE"],
    ["COMPOSITION_FAILED", "RECOVERABLE_FAILURE"],
    ["DELETING", "DELETING"],
  ])("projects %s without playable media", async (status, projected) => {
    await fixture.db.patch(chapterId, { status });
    const result = await run(vault.detail, fixture.caller, { chapterId });
    expect(chapterVaultEntrySchema.parse(result)).toMatchObject({
      status: projected,
      replay: null,
    });
    expect(await run(vault.issuePlaybackGrant, fixture.caller, { chapterId })).toBeNull();
  });

  it("requires exactly one matching, versioned publication and never projects its references", async () => {
    const valid = chapterVaultEntrySchema.parse(
      await run(vault.detail, fixture.caller, { chapterId }),
    );
    expect(valid).toEqual({
      chapterId,
      profileId: PROFILE_ID,
      status: "READY",
      createdAt: ready.createdAt,
      updatedAt: ready.updatedAt,
      replay: { durationMs: 45000, captionCueCount: 3, sizeBytes: 8448, canPlay: true },
    });
    await fixture.db.patch(publicationId, { chapterVersion: ready.version - 1 });
    expect(await run(vault.detail, fixture.caller, { chapterId })).toMatchObject({
      status: "RECOVERABLE_FAILURE",
      replay: null,
    });
    await fixture.db.patch(publicationId, { chapterVersion: ready.version });
    fixture.tables.chapterReplayPublications.push({
      ...fixture.tables.chapterReplayPublications[0],
      _id: "publication-conflict",
    });
    expect(await run(vault.issuePlaybackGrant, fixture.caller, { chapterId })).toBeNull();
  });

  it("counts only trusted family replay publications and ignores the legacy quota row", async () => {
    const scope = { familyId: FAMILY_ID };
    fixture.tables.entitlements[0].storageLimitBytes = 10_000;
    expect(await run(vault.storage, fixture.caller, scope)).toEqual({
      usedBytes: 8448,
      limitBytes: 10_000,
      calculatedAt: ISSUED_AT,
    });
    fixture.tables.storageUsage.push({
      _id: "storage-owner",
      userId: OWNER_ID,
      usedBytes: 9999,
      limitBytes: 10000,
      lastCalculatedAt: ISSUED_AT,
    });
    fixture.tables.chapterReplayPublications.push(
      { ...fixture.tables.chapterReplayPublications[0], _id: "foreign", familyId: "other-family" },
      {
        ...fixture.tables.chapterReplayPublications[0],
        _id: "different-environment",
        environment: "development",
      },
    );
    expect(await run(vault.storage, fixture.caller, scope)).toEqual({
      usedBytes: 8448,
      limitBytes: 10_000,
      calculatedAt: ISSUED_AT,
    });
    await expect(run(vault.storage, fixture.recipient, scope)).rejects.toMatchObject({
      data: { code: "vault_access_denied" },
    });
  });

  it.each([undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "preserves verified usage with an invalid or missing limit (%s)",
    async (storageLimitBytes) => {
      fixture.tables.entitlements[0].storageLimitBytes = storageLimitBytes;
      expect(await run(vault.storage, fixture.caller, { familyId: FAMILY_ID })).toEqual({
        usedBytes: 8448,
        limitBytes: null,
        calculatedAt: ISSUED_AT,
      });
    },
  );

  it("preserves verified usage without exactly one active owner plan", async () => {
    const plan = { ...fixture.tables.entitlements[0], storageLimitBytes: 10_000 };
    const scope = { familyId: FAMILY_ID };
    fixture.tables.entitlements = [{ ...plan, active: false }];
    expect(await run(vault.storage, fixture.caller, scope)).toMatchObject({
      usedBytes: 8448,
      limitBytes: null,
    });
    fixture.tables.entitlements = [plan, { ...plan, _id: "duplicate-plan" }];
    expect(await run(vault.storage, fixture.caller, scope)).toMatchObject({
      usedBytes: 8448,
      limitBytes: null,
    });
    fixture.tables.entitlements = [{ ...plan, _id: "guardian-plan", userId: GUARDIAN_ID }];
    expect(await run(vault.storage, fixture.caller, scope)).toMatchObject({
      usedBytes: 8448,
      limitBytes: null,
    });
  });

  it("shows owner storage from a household grant even after its last credit is spent", async () => {
    fixture.tables.entitlements = [];
    const issued = await issueStorageGrant(10_000);
    expect(issued).toMatchObject({ status: "active" });
    await fixture.db.patch(issued!.grantId, { remainingAdventureCredits: 0, consumed: 1 });

    const scope = { familyId: FAMILY_ID };
    expect(await run(vault.storage, fixture.caller, scope)).toEqual({
      usedBytes: 8448,
      limitBytes: 10_000,
      calculatedAt: ISSUED_AT,
    });
    await expect(run(vault.storage, fixture.recipient, scope)).rejects.toMatchObject({
      data: { code: "vault_access_denied" },
    });
  });

  it("does not share a household grant or legacy limit with another family of the same owner", async () => {
    const familyId = "second-owned-family";
    fixture.tables.families.push({ ...fixture.tables.families[0], _id: familyId });
    fixture.tables.familyMembers.push({
      ...membership({ id: "second-owner-membership", adultUserId: OWNER_ID, role: "owner" }),
      familyId,
    });
    expect(await issueStorageGrant(10_000)).toMatchObject({ status: "active" });

    expect(await run(vault.storage, fixture.caller, { familyId: FAMILY_ID })).toEqual({
      usedBytes: 8448,
      limitBytes: 10_000,
      calculatedAt: ISSUED_AT,
    });
    expect(await run(vault.storage, fixture.caller, { familyId })).toEqual({
      usedBytes: 0,
      limitBytes: null,
      calculatedAt: ISSUED_AT,
    });
  });

  it("drops the storage limit at exact grant expiry without losing usage or replay", async () => {
    expect(await issueStorageGrant(10_000)).toMatchObject({ status: "active" });
    const scope = { familyId: FAMILY_ID };
    vi.setSystemTime(GRANT_END - 1);
    expect(await run(vault.storage, fixture.caller, scope)).toMatchObject({ limitBytes: 10_000 });
    vi.setSystemTime(GRANT_END);
    expect(await run(vault.storage, fixture.caller, scope)).toEqual({
      usedBytes: 8448,
      limitBytes: null,
      calculatedAt: GRANT_END,
    });
    const issued = await grant();
    expect(await lookup(fixture.caller, issued.grantId)).toMatchObject({ key: video.objectKey });
  });

  it("counts quarantined replay bytes until the publication is removed", async () => {
    fixture.tables.entitlements[0].storageLimitBytes = 8448;
    await fixture.db.patch(chapterId, { status: "DELETING", version: ready.version + 1 });
    const scope = { familyId: FAMILY_ID };
    expect(await run(vault.storage, fixture.caller, scope)).toMatchObject({
      usedBytes: 8448,
      limitBytes: 8448,
    });
    await fixture.db.delete(publicationId);
    expect(await run(vault.storage, fixture.caller, scope)).toMatchObject({
      usedBytes: 0,
      limitBytes: 8448,
    });
  });

  it("uses a scoped verified snapshot and each current grant above 250 publications", async () => {
    seedStoragePublications(251);
    fixture.tables.vaultInventories = [
      { ...inventory, _id: "other-family-inventory", familyId: "other-family" },
      { ...inventory, _id: "development-inventory", environment: "development" },
      inventory,
    ];
    const scope = { familyId: FAMILY_ID };
    const { usedBytes, calculatedAt } = inventory.snapshot;
    const firstGrant = await issueStorageGrant(usedBytes + 1);
    expect(firstGrant).toMatchObject({ status: "active" });
    expect(await run(vault.storage, fixture.caller, scope)).toEqual({
      usedBytes,
      limitBytes: usedBytes + 1,
      calculatedAt,
    });
    const revoked = await fixture.runMutation(() =>
      beta.revoke._handler(betaContext(fixture.db), {
        ...betaScope,
        operationId: "vault-grant-revoke",
        grantId: firstGrant!.grantId,
        expectedVersion: 1,
      }),
    );
    expect(revoked).toMatchObject({ status: "revoked" });
    expect(await run(vault.storage, fixture.caller, scope)).toEqual({
      usedBytes,
      limitBytes: null,
      calculatedAt,
    });
    expect(await issueStorageGrant(usedBytes, "vault-grant-replacement")).toMatchObject({
      status: "active",
    });
    expect(await run(vault.storage, fixture.caller, scope)).toEqual({
      usedBytes,
      limitBytes: usedBytes,
      calculatedAt,
    });
    const issued = await grant();
    expect(await lookup(fixture.caller, issued.grantId)).toMatchObject({ key: video.objectKey });
    for (const caller of [fixture.recipient, outsider, fixture.asAdult(null)]) {
      await expect(run(vault.storage, caller, scope)).rejects.toMatchObject({
        data: { code: "vault_access_denied" },
      });
    }
  });

  it("keeps exact direct validation at 250 publications even with a verified snapshot", async () => {
    seedStoragePublications(250);
    fixture.tables.vaultInventories = [inventory];
    fixture.tables.entitlements[0].storageLimitBytes = 3_000_000;
    const scope = { familyId: FAMILY_ID };
    expect(await run(vault.storage, fixture.caller, scope)).toEqual({
      usedBytes: 250 * 8448,
      limitBytes: 3_000_000,
      calculatedAt: ISSUED_AT,
    });
    await fixture.db.patch(publicationId, { video: { ...video, sizeBytes: -1 } });
    expect(await run(vault.storage, fixture.caller, scope)).toEqual({
      usedBytes: null,
      limitBytes: null,
      calculatedAt: null,
    });
  });

  it.each<[string, Row[]]>([
    ["missing", []],
    ["wrong scope", [{ ...inventory, environment: "development" }]],
    ["duplicate", [inventory, { ...inventory, _id: "duplicate-inventory" }]],
    ["unknown schema", [{ ...inventory, schemaVersion: 2 }]],
    ["stale", [{ ...inventory, generation: 4 }]],
    [
      "negative generation",
      [{ ...inventory, generation: -1, snapshot: { ...inventory.snapshot, generation: -1 } }],
    ],
    [
      "unsafe generation",
      [
        {
          ...inventory,
          generation: Infinity,
          snapshot: { ...inventory.snapshot, generation: Infinity },
        },
      ],
    ],
    [
      "unsafe bytes",
      [
        {
          ...inventory,
          snapshot: { ...inventory.snapshot, usedBytes: Number.MAX_SAFE_INTEGER + 1 },
        },
      ],
    ],
    ["negative bytes", [{ ...inventory, snapshot: { ...inventory.snapshot, usedBytes: -1 } }]],
    ["invalid time", [{ ...inventory, snapshot: { ...inventory.snapshot, calculatedAt: 1.5 } }]],
    [
      "future time",
      [{ ...inventory, snapshot: { ...inventory.snapshot, calculatedAt: ISSUED_AT + 1 } }],
    ],
    [
      "partial snapshot",
      [{ ...inventory, snapshot: { generation: inventory.generation, usedBytes: 1000 } }],
    ],
    ["candidate only", [{ ...inventory, snapshot: undefined, candidate: inventory.snapshot }]],
  ])("reports unknown usage for %s large inventory", async (_label, inventories) => {
    seedStoragePublications(251);
    fixture.tables.vaultInventories = inventories;
    expect(await run(vault.storage, fixture.caller, { familyId: FAMILY_ID })).toEqual({
      usedBytes: null,
      limitBytes: null,
      calculatedAt: null,
    });
  });

  it("counts each immutable object in mixed publication versions and preserves the Vault projection", async () => {
    fixture.tables.entitlements[0].storageLimitBytes = 20_000;
    fixture.tables.chapterReplayPublications.push({
      ...fixture.tables.chapterReplayPublications[0],
      _id: "publication-legacy",
      chapterId: "chapter-legacy",
    });
    await fixture.db.patch(publicationId, publicationWithThumbnail);
    expect(
      chapterVaultEntrySchema.parse(await run(vault.detail, fixture.caller, { chapterId })),
    ).toEqual({
      chapterId,
      profileId: PROFILE_ID,
      status: "READY",
      createdAt: ready.createdAt,
      updatedAt: ready.updatedAt,
      replay: { durationMs: 45000, captionCueCount: 3, sizeBytes: 9472, canPlay: true },
    });
    expect(await run(vault.storage, fixture.caller, { familyId: FAMILY_ID })).toEqual({
      usedBytes: 17920,
      limitBytes: 20_000,
      calculatedAt: ISSUED_AT,
    });
    fixture.tables.chapterReplayPublications.push({
      ...fixture.tables.chapterReplayPublications[0],
      _id: "publication-duplicate",
    });
    expect(await run(vault.storage, fixture.caller, { familyId: FAMILY_ID })).toEqual({
      usedBytes: null,
      limitBytes: null,
      calculatedAt: null,
    });
  });

  it.each([
    ["missing", undefined],
    ["wrong sibling", { ...thumbnail, objectKey: "replays/test/other-chapter/thumbnail.jpg" }],
    ["wrong file", { ...thumbnail, objectKey: publicationWithThumbnail.video.objectKey }],
    ["invalid version", { ...thumbnail, objectVersion: "null" }],
    ["invalid checksum", { ...thumbnail, sha256: "bad" }],
    ["empty", { ...thumbnail, sizeBytes: 0 }],
    ["oversized", { ...thumbnail, sizeBytes: maxCompositionThumbnailBytes + 1 }],
  ])("fails closed for a %s v2 thumbnail pointer", async (_case, invalidThumbnail) => {
    await fixture.db.patch(publicationId, publicationWithThumbnail);
    const issued = await grant();
    await fixture.db.patch(publicationId, { thumbnail: invalidThumbnail });
    expect(await lookup(fixture.caller, issued.grantId, "thumbnail")).toBeNull();
    expect(await lookup(fixture.caller, issued.grantId)).toBeNull();
    expect(await run(vault.issuePlaybackGrant, fixture.caller, { chapterId })).toBeNull();
    expect(await run(vault.detail, fixture.caller, { chapterId })).toMatchObject({
      status: "RECOVERABLE_FAILURE",
      replay: null,
    });
    expect(await run(vault.storage, fixture.caller, { familyId: FAMILY_ID })).toEqual({
      usedBytes: null,
      limitBytes: null,
      calculatedAt: null,
    });
  });
});

describe("reported replay progress", () => {
  it("records one server timestamp across concurrent reports and later retries", async () => {
    expect(vault.recordPlayback.isInternal).toBe(true);
    const ownerGrant = await grant();
    const guardianGrant = await grant(fixture.recipient);
    await expect(lookup(fixture.caller, ownerGrant.grantId)).resolves.not.toBeNull();
    expect(await fixture.db.get(chapterId)).toEqual(ready);

    const before = fixture.snapshot();
    const ownerArgs = { chapterId, grantId: ownerGrant.grantId };
    const guardianArgs = { chapterId, grantId: guardianGrant.grantId };
    const firstReplayReportedAt = Date.now();
    await expect(
      Promise.all([
        run(vault.recordPlayback, fixture.caller, ownerArgs),
        run(vault.recordPlayback, fixture.recipient, guardianArgs),
      ]),
    ).resolves.toEqual([true, true]);

    expect(fixture.snapshot()).toEqual({
      ...before,
      chapters: [{ ...ready, firstReplayReportedAt }],
    });
    expect(fixture.db.calls.patch.filter(({ id }) => id === chapterId)).toEqual([
      { id: chapterId, value: { firstReplayReportedAt } },
    ]);
    vi.setSystemTime(firstReplayReportedAt + 1);
    await expect(run(vault.recordPlayback, fixture.caller, ownerArgs)).resolves.toBe(true);
    await expect(run(vault.detail, fixture.caller, { chapterId })).resolves.not.toHaveProperty(
      "firstReplayReportedAt",
    );
    expect(await fixture.db.get(chapterId)).toEqual({ ...ready, firstReplayReportedAt });
    expect(fixture.db.calls.patch.filter(({ id }) => id === chapterId)).toHaveLength(1);
  });

  it("rejects wrong or unauthenticated actors and expired or revoked grants even after a report", async () => {
    const ownerGrant = await grant();
    const guardianGrant = await grant(fixture.recipient);
    const ownerArgs = { chapterId, grantId: ownerGrant.grantId };
    const guardianArgs = { chapterId, grantId: guardianGrant.grantId };
    seedChapter({ ...ready, _id: "other-chapter" });
    const before = fixture.snapshot();

    for (const ctx of [fixture.asAdult(null), outsider, tablet]) {
      await expect(run(vault.recordPlayback, ctx, guardianArgs)).resolves.toBe(false);
    }
    await expect(
      run(vault.recordPlayback, fixture.caller, { ...ownerArgs, chapterId: "other-chapter" }),
    ).resolves.toBe(false);
    await expect(
      run(vault.recordPlayback, fixture.caller, { ...ownerArgs, grantId: "unknown-grant" }),
    ).resolves.toBe(false);
    expect(fixture.snapshot()).toEqual(before);

    vi.setSystemTime(ownerGrant.expiresAt - 1);
    await expect(run(vault.recordPlayback, fixture.caller, ownerArgs)).resolves.toBe(true);
    await fixture.db.patch(ownerDeviceId, { status: "revoked" });
    await fixture.db.patch(GUARDIAN_MEMBERSHIP_ID, { status: "revoked" });
    const revoked = fixture.snapshot();
    await expect(run(vault.recordPlayback, fixture.caller, ownerArgs)).resolves.toBe(false);
    await expect(run(vault.recordPlayback, fixture.recipient, guardianArgs)).resolves.toBe(false);
    expect(fixture.snapshot()).toEqual(revoked);

    await fixture.db.patch(ownerDeviceId, { status: "active" });
    vi.setSystemTime(ownerGrant.expiresAt);
    const expired = fixture.snapshot();
    await expect(run(vault.recordPlayback, fixture.caller, ownerArgs)).resolves.toBe(false);
    expect(fixture.snapshot()).toEqual(expired);
  });

  it("rechecks private replay consent, video validity and publication time before saving", async () => {
    const { grantId } = await grant();
    const report = () => run(vault.recordPlayback, fixture.caller, { chapterId, grantId });
    await fixture.db.patch(publicationId, { createdAt: ISSUED_AT + 1 });
    await expect(report()).resolves.toBe(false);
    vi.setSystemTime(ISSUED_AT + 1);
    await fixture.db.patch(publicationId, { video: { ...video, sizeBytes: 0 } });
    await expect(report()).resolves.toBe(false);
    await fixture.db.patch(publicationId, { video });
    await fixture.db.patch(fixture.tables.consentGrants[0]._id, { scopes: ["child_session"] });
    await expect(report()).resolves.toBe(false);
    expect(await fixture.db.get(chapterId)).toEqual(ready);
  });
});

describe("private playback grants", () => {
  it("still serves v1 video and captions, and denies a v1 thumbnail", async () => {
    const { grantId } = await grant();
    expect(await lookup(fixture.caller, grantId)).toMatchObject({ key: video.objectKey });
    expect(await lookup(fixture.caller, grantId, "captions")).toMatchObject({
      key: captions.objectKey,
    });
    expect(await lookup(fixture.caller, grantId, "thumbnail")).toBeNull();
  });

  it("binds v2 thumbnail authorization to the exact chapter version and current publication", async () => {
    await fixture.db.patch(publicationId, publicationWithThumbnail);
    const { grantId, expiresAt } = await grant();
    expect(await lookup(fixture.caller, grantId, "thumbnail")).toEqual({
      key: thumbnail.objectKey,
      version: thumbnail.objectVersion,
      byteLength: thumbnail.sizeBytes,
      sha256: thumbnail.sha256,
    });
    expect(await lookup(tablet, grantId, "thumbnail")).toBeNull();
    vi.setSystemTime(expiresAt);
    expect(await lookup(fixture.caller, grantId, "thumbnail")).toBeNull();
    vi.setSystemTime(expiresAt + 1);
    const replacement = await grant();
    await fixture.db.patch(chapterId, { version: ready.version + 1 });
    await fixture.db.patch(publicationId, { chapterVersion: ready.version + 1 });
    expect(await lookup(fixture.caller, replacement.grantId, "thumbnail")).toBeNull();
    const updated = await grant();
    fixture.tables.chapterReplayPublications = [
      { ...fixture.tables.chapterReplayPublications[0], _id: "publication-replaced" },
    ];
    expect(await lookup(fixture.caller, updated.grantId, "thumbnail")).toBeNull();
    const current = await grant();
    expect(await lookup(fixture.caller, current.grantId, "thumbnail")).toMatchObject({
      version: thumbnail.objectVersion,
    });
  });

  it("deduplicates simultaneous requests and expires at five minutes without reusing old IDs", async () => {
    const [first, duplicate] = await Promise.all([grant(), grant()]);
    expect(duplicate).toEqual(first);
    expect(first.expiresAt).toBe(ISSUED_AT + CHAPTER_PLAYBACK_TTL_MS);
    expect(fixture.tables.chapterPlaybackGrants).toHaveLength(1);
    expect(fixture.tables.scheduledCallJobs).toMatchObject([
      {
        timestamp: first.expiresAt,
        functionName: "chapterVault:expirePlaybackGrant",
        args: { grantId: first.grantId },
      },
    ]);
    vi.setSystemTime(first.expiresAt - 1);
    expect(await lookup(fixture.caller, first.grantId)).toMatchObject({
      version: video.objectVersion,
    });
    await run(vault.expirePlaybackGrant, fixture.asAdult(null), first);
    expect(fixture.tables.chapterPlaybackGrants).toHaveLength(1);
    vi.setSystemTime(first.expiresAt);
    expect(await lookup(fixture.caller, first.grantId)).toBeNull();
    const replacement = await grant();
    expect(replacement.grantId).not.toBe(first.grantId);
    await run(vault.expirePlaybackGrant, fixture.asAdult(null), first);
    expect(await lookup(fixture.caller, replacement.grantId)).not.toBeNull();
    vi.setSystemTime(replacement.expiresAt);
    await run(vault.expirePlaybackGrant, fixture.asAdult(null), replacement);
    expect(fixture.tables.chapterPlaybackGrants).toHaveLength(0);
  });

  it("rejects the wrong device, audience, chapter, or revoked device", async () => {
    const issued = await grant(fixture.recipient);
    expect(await lookup(fixture.recipient, issued.grantId, "captions")).toEqual({
      key: captions.objectKey,
      version: captions.objectVersion,
      byteLength: captions.sizeBytes,
      sha256: captions.sha256,
    });
    expect(await lookup(tablet, issued.grantId)).toBeNull();
    expect(await lookup(fixture.asAdult(null), issued.grantId)).toBeNull();
    seedChapter({ ...ready, _id: "other-chapter" });
    expect(
      await run(vault.authorizePlayback, fixture.recipient, {
        ...firstRange,
        chapterId: "other-chapter",
        grantId: issued.grantId,
      }),
    ).toBeNull();
    await fixture.db.patch(guardianDeviceId, { platform: "android" });
    expect(await lookup(fixture.recipient, issued.grantId)).toBeNull();
    await fixture.db.patch(guardianDeviceId, { platform: "ios", status: "revoked" });
    expect(await lookup(fixture.recipient, issued.grantId)).toBeNull();
  });

  it("renews once near expiry while the old grant remains independently revocable", async () => {
    const old = await grant(fixture.recipient);
    vi.setSystemTime(old.expiresAt - 30_001);
    expect(await grant(fixture.recipient)).toEqual(old);
    vi.setSystemTime(old.expiresAt - 30_000);
    const [renewed, duplicate] = await Promise.all([
      grant(fixture.recipient),
      grant(fixture.recipient),
    ]);
    expect(renewed.grantId).not.toBe(old.grantId);
    expect(duplicate).toEqual(renewed);
    expect(renewed.expiresAt).toBe(Date.now() + CHAPTER_PLAYBACK_TTL_MS);
    vi.setSystemTime(old.expiresAt - 12_000);
    expect(await grant(fixture.recipient)).toEqual(renewed);
    expect(await lookup(fixture.recipient, old.grantId)).not.toBeNull();
    expect(await lookup(fixture.recipient, renewed.grantId)).not.toBeNull();
    await fixture.db.patch(GUARDIAN_MEMBERSHIP_ID, { status: "revoked" });
    expect(await lookup(fixture.recipient, old.grantId)).toBeNull();
    expect(await lookup(fixture.recipient, renewed.grantId)).toBeNull();
  });

  it("denies an in-flight renewal whose transaction follows revocation", async () => {
    await fixture.db.patch(publicationId, publicationWithThumbnail);
    const issued = await grant(fixture.recipient);
    vi.setSystemTime(issued.expiresAt - 1000);
    expect(await lookup(fixture.recipient, issued.grantId, "thumbnail")).toMatchObject({
      version: thumbnail.objectVersion,
    });
    const entered = barrier();
    const release = barrier();
    const revocation = fixture.runMutation(async () => {
      entered.open();
      await release.ready;
      await fixture.db.patch(GUARDIAN_MEMBERSHIP_ID, { status: "revoked" });
    });
    await entered.ready;
    const refresh = run(vault.issuePlaybackGrant, fixture.recipient, { chapterId });
    const nextThumbnail = lookup(fixture.recipient, issued.grantId, "thumbnail");
    release.open();
    await revocation;
    expect(await refresh).toBeNull();
    expect(await nextThumbnail).toBeNull();
    expect(await lookup(fixture.recipient, issued.grantId)).toBeNull();
  });

  it("rechecks membership, consent scope and publication state on each range", async () => {
    await fixture.db.patch(publicationId, publicationWithThumbnail);
    const issued = await grant(fixture.recipient);
    expect(await lookup(fixture.recipient, issued.grantId)).not.toBeNull();
    expect(await lookup(fixture.recipient, issued.grantId, "thumbnail")).not.toBeNull();
    await fixture.db.patch(GUARDIAN_MEMBERSHIP_ID, { status: "revoked" });
    expect(await lookup(fixture.recipient, issued.grantId)).toBeNull();
    expect(await lookup(fixture.recipient, issued.grantId, "thumbnail")).toBeNull();
    await fixture.db.patch(GUARDIAN_MEMBERSHIP_ID, { status: "active", updatedAt: ISSUED_AT });
    expect(await lookup(fixture.recipient, issued.grantId)).toBeNull();
    const renewed = await grant(fixture.recipient);
    await fixture.db.patch(publicationId, { environment: "development" });
    expect(await lookup(fixture.recipient, renewed.grantId)).toBeNull();
    await fixture.db.patch(publicationId, { environment: "test" });
    await fixture.db.patch(fixture.tables.consentGrants[0]._id, { scopes: ["child_session"] });
    expect(await lookup(fixture.recipient, renewed.grantId)).toBeNull();
    expect(await lookup(fixture.recipient, renewed.grantId, "thumbnail")).toBeNull();
  });

  it.each(["chapter", "profile", "family", "account"] as const)(
    "denies the next range and grant after %s deletion begins",
    async (scope) => {
      await fixture.db.patch(publicationId, publicationWithThumbnail);
      const issued = await grant();
      expect(await lookup(fixture.caller, issued.grantId)).toMatchObject({
        key: publicationWithThumbnail.video.objectKey,
      });
      expect(await lookup(fixture.caller, issued.grantId, "thumbnail")).toMatchObject({
        key: thumbnail.objectKey,
      });
      switch (scope) {
        case "chapter":
          await fixture.db.patch(chapterId, { status: "DELETING" });
          break;
        case "profile":
          fixture.tables.dataRemovalRequests.push({
            _id: "removal",
            scope,
            profileId: PROFILE_ID,
            status: "requested",
          });
          break;
        case "family":
          await fixture.db.patch(FAMILY_ID, { status: "deleting" });
          break;
        case "account":
          fixture.tables.dataRemovalRequests.push({
            _id: "removal",
            scope,
            requestedByUserId: GUARDIAN_ID,
            status: "requested",
          });
          break;
      }
      expect(await lookup(fixture.caller, issued.grantId)).toBeNull();
      expect(await lookup(fixture.caller, issued.grantId, "thumbnail")).toBeNull();
      expect(await run(vault.issuePlaybackGrant, fixture.caller, { chapterId })).toBeNull();
    },
  );

  it("blocks adult routes on the device in committed child mode and fences unsupported environments", async () => {
    const issued = await grant();
    fixture.tables.callSessions.push({
      ...endedCall,
      _id: "child-session",
      chapterId: "active-chapter",
      recipientDeviceId: ownerDeviceId,
      status: "ENDING",
      open: true,
    });
    fixture.tables.recordingHandoffs.push({
      _id: "handoff",
      callId: "child-session",
      status: "COMMITTED",
    });
    expect(await lookup(fixture.caller, issued.grantId)).toBeNull();
    await expect(
      run(vault.recordPlayback, fixture.caller, { chapterId, grantId: issued.grantId }),
    ).resolves.toBe(false);
    expect(await run(vault.detail, fixture.caller, { chapterId })).toBeNull();
    await expect(run(vault.scopes, fixture.caller, {})).rejects.toMatchObject({
      data: { code: "vault_access_denied" },
    });
    vi.stubEnv("APP_ENV", "production");
    expect(await run(vault.issuePlaybackGrant, fixture.recipient, { chapterId })).toBeNull();
  });

  it("sends references only through a gateway-authorized, adult-authenticated noncacheable response", async () => {
    await fixture.db.patch(publicationId, publicationWithThumbnail);
    const { grantId } = await grant();
    const auth = fixture.caller.auth;
    const runMutation = vi.fn((_ref: unknown, args: ChapterPlaybackRequest) =>
      run(vault.authorizePlayback, fixture.caller, args),
    );
    const request = (key: string, body: unknown = { ...thumbnailRequest, grantId }) =>
      new Request("https://synthetic.example/internal/chapter-vault/authorize-playback", {
        method: "POST",
        headers: { "x-storytime-replay-gateway-key": key },
        body: JSON.stringify(body),
      });
    expect(vault.authorizePlayback.isInternal).toBe(true);
    expect(
      (await vault.handlePlaybackAuthorization({ auth, runMutation }, request("wrong"))).status,
    ).toBe(403);
    expect(
      (
        await vault.handlePlaybackAuthorization(
          { auth, runMutation },
          request(gatewayKey, { ...thumbnailRequest, grantId, key: thumbnail.objectKey }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await vault.handlePlaybackAuthorization(
          { auth: fixture.asAdult(null).auth, runMutation },
          request(gatewayKey),
        )
      ).status,
    ).toBe(403);
    expect(runMutation).not.toHaveBeenCalled();
    const response = await vault.handlePlaybackAuthorization(
      { auth, runMutation },
      request(gatewayKey),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({
      key: thumbnail.objectKey,
      version: thumbnail.objectVersion,
      byteLength: thumbnail.sizeBytes,
      sha256: thumbnail.sha256,
    });
    expect(runMutation).toHaveBeenCalledTimes(1);
    expect(runMutation).toHaveBeenCalledWith(expect.anything(), { ...thumbnailRequest, grantId });
    await fixture.db.patch(chapterId, { status: "DELETING" });
    const denied = await vault.handlePlaybackAuthorization(
      { auth, runMutation },
      request(gatewayKey),
    );
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ code: "replay_denied" });
  });
});
