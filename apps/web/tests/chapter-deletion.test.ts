import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issueRecentAuthProof } from "@storytime/validators";
import type { ChapterCompositionCommand } from "../../../packages/validators/src/chapterComposition";
import {
  chapterDeletionStatusSchema,
  type ChapterDeletionStatus,
} from "../../../packages/validators/src/chapterDeletion";
import type {
  ChapterPlaybackGrant,
  ChapterPlaybackObject,
  ChapterPlaybackRequest,
  ChapterVaultEntry,
} from "../../../packages/validators/src/chapterVault";
import { CALLER_SESSION, createCallFixture, PHONE_SESSION } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  GUARDIAN_MEMBERSHIP_ID,
  identityFor,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  PROFILE_ID,
  type Row,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: convex.internalMutationGeneric,
    internalQuery: convex.internalQueryGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

type Handler<Args, Result> = { _handler: (ctx: TestContext, args: Args) => Promise<Result> };
type Target = { chapterId: string };
type Command = Target & { requestId: string; recentAuthProof: string };
const deletion = await vi.importActual<{
  requestChapterDeletion: Handler<Command, ChapterDeletionStatus>;
  getChapterDeletionStatus: Handler<Target, ChapterDeletionStatus | null>;
}>("../../../convex/chapterDeletion");
const vault = await vi.importActual<{
  detail: Handler<Target, ChapterVaultEntry | null>;
  issuePlaybackGrant: Handler<Target, ChapterPlaybackGrant | null>;
  authorizePlayback: Handler<ChapterPlaybackRequest, ChapterPlaybackObject | null>;
  recordPlayback: Handler<Pick<ChapterPlaybackRequest, "chapterId" | "grantId">, boolean>;
  handlePlaybackAuthorization: (
    ctx: {
      auth: TestContext["auth"];
      runMutation: (
        ref: unknown,
        args: ChapterPlaybackRequest,
      ) => Promise<ChapterPlaybackObject | null>;
    },
    request: Request,
  ) => Promise<Response>;
}>("../../../convex/chapterVault");
const purge = await vi.importActual<{
  reconcile: Handler<{ deletionId: string }, ChapterDeletionStatus["status"] | null>;
}>("../../../convex/chapterPurge");
const devices = await vi.importActual<{
  register: Handler<{ environment: "test"; platform: "web" | "android" }, { deviceId: string }>;
}>("../../../convex/devices");
const { executeChapterComposition } = await vi.importActual<{
  executeChapterComposition: (
    ctx: TestContext,
    command: ChapterCompositionCommand,
    now: number,
  ) => Promise<unknown>;
}>("../../../convex/lib/chapterComposition");

const chapterId = "chapter-one";
const siblingId = "chapter-two";
const callId = "call-one";
const issuer = "https://synthetic.example";
const secret = "synthetic-deletion-reverification-secret-only";
const gatewayKey = "synthetic-deletion-replay-gateway-key-only";
const quarantined = { status: "quarantined", updatedAt: ISSUED_AT };
const denied = { data: { code: "chapter_deletion_denied" } };
const proofRequired = { data: { code: "recent_authentication_required" } };

let fixture: ReturnType<typeof createCallFixture>;
let outsider: TestContext;

async function command(
  target = chapterId,
  requestId = "delete-one",
  adult = OWNER_ID,
  sid = CALLER_SESSION,
): Promise<Command> {
  const payload = { chapterId: target, requestId };
  const recentAuthProof = await issueRecentAuthProof({
    key: secret,
    identity: { issuer, subject: identityFor(adult).subject, sid },
    environment: "test",
    action: "chapterDeletion:requestChapterDeletion",
    payload,
    claims: { fva: [0, -1], iat: ISSUED_AT / 1_000 - 1, exp: ISSUED_AT / 1_000 + 120 },
    nowMs: ISSUED_AT,
  });
  if (!recentAuthProof) throw new Error("Unable to issue synthetic recent adult proof");
  return { ...payload, recentAuthProof };
}

function run<Args, Result>(handler: Handler<Args, Result>, ctx: TestContext, args: Args) {
  return fixture.runMutation(() => handler._handler(ctx, args));
}

const request = (args: Command, ctx: TestContext = fixture.caller) =>
  run(deletion.requestChapterDeletion, ctx, args);
const status = (ctx: TestContext = fixture.caller) =>
  deletion.getChapterDeletionStatus._handler(ctx, { chapterId });

function seedChapter(id: string, linkedCall: string) {
  fixture.tables.chapters.push({
    _id: id,
    schemaVersion: 1,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    status: "READY",
    version: 6,
    createdAt: ISSUED_AT - 5_000,
    updatedAt: ISSUED_AT - 1_000,
  });
  fixture.tables.callSessions.push({
    _id: linkedCall,
    schemaVersion: 1,
    environment: "test",
    chapterId: id,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    callerAdultId: OWNER_ID,
    recipientAdultId: GUARDIAN_ID,
    status: "ENDED",
    open: false,
  });
  fixture.tables.chapterReplayPublications.push({
    _id: `publication-${id}`,
    schemaVersion: 1,
    chapterId: id,
    callId: linkedCall,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    chapterVersion: 6,
    environment: "test",
    video: {
      objectKey: `private/test/${id}.mp4`,
      objectVersion: "version-video",
      sizeBytes: 8192,
      sha256: "a".repeat(64),
    },
    captions: {
      objectKey: `private/test/${id}.vtt`,
      objectVersion: "version-captions",
      sizeBytes: 256,
      sha256: "b".repeat(64),
    },
    durationMs: 45_000,
    captionCueCount: 3,
    createdAt: ISSUED_AT - 1_000,
  });
}

async function issueGrant(id: string, ctx: TestContext) {
  const grant = await run(vault.issuePlaybackGrant, ctx, { chapterId: id });
  if (!grant) throw new Error("Expected synthetic playback grant");
  return grant.grantId;
}

function authorizeRange(ctx: TestContext, target: ChapterPlaybackRequest) {
  return vault.handlePlaybackAuthorization(
    {
      auth: ctx.auth,
      runMutation: (_ref, args) => run(vault.authorizePlayback, ctx, args),
    },
    new Request(`${issuer}/internal/chapter-vault/authorize-playback`, {
      method: "POST",
      headers: { "x-storytime-replay-gateway-key": gatewayKey },
      body: JSON.stringify(target),
    }),
  );
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  for (const [key, value] of Object.entries({
    APP_ENV: "test",
    CLERK_JWT_ISSUER_DOMAIN: issuer,
    STORYTIME_REAUTH_SECRET: secret,
    REPLAY_GATEWAY_KEY: gatewayKey,
    VPC_PROVIDER: "mock",
    STORYTIME_CONSENT_NOTICE_VERSION: "notice-call",
    STORYTIME_CONSENT_TERMS_VERSION: "terms-call",
    STORYTIME_CONSENT_PRIVACY_VERSION: "privacy-call",
  })) {
    vi.stubEnv(key, value);
  }
  fixture = createCallFixture();
  fixture.tables.chapterReplayPublications = [];
  seedChapter(chapterId, callId);
  seedChapter(siblingId, "call-two");
  for (const consent of fixture.tables.consentGrants) {
    consent.scopes = ["child_session", "private_replay"];
  }
  Object.assign(fixture.db, {
    normalizeId: (table: string, id: string) =>
      fixture.tables[table]?.some((row) => row._id === id) ? id : null,
  });
  outsider = fixture.bind(OTHER_ID, "sess_Other");
  for (const [ctx, platform] of [
    [fixture.caller, "web"],
    [fixture.recipient, "android"],
    [outsider, "web"],
  ] as const) {
    await run(devices.register, ctx, { environment: "test", platform });
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("exact chapter quarantine", () => {
  it("blocks late replay reports at quarantine and clears only the purged chapter's observation", async () => {
    const grantId = await issueGrant(chapterId, fixture.caller);
    const siblingGrantId = await issueGrant(siblingId, fixture.caller);
    const report = () => run(vault.recordPlayback, fixture.caller, { chapterId, grantId });
    await expect(report()).resolves.toBe(true);
    await expect(
      run(vault.recordPlayback, fixture.caller, { chapterId: siblingId, grantId: siblingGrantId }),
    ).resolves.toBe(true);
    const sibling = structuredClone(await fixture.db.get(siblingId));

    await expect(request(await command())).resolves.toEqual(quarantined);
    vi.setSystemTime(ISSUED_AT + 1);
    const held = fixture.snapshot();
    await expect(report()).resolves.toBe(false);
    expect(fixture.snapshot()).toEqual(held);
    expect(await fixture.db.get(chapterId)).toHaveProperty("firstReplayReportedAt", ISSUED_AT);

    // Start at content erasure after the synthetic object targets have been reconciled.
    const deletionId = fixture.tables.chapterDeletionRequests[0]._id;
    await fixture.db.insert("chapterPurgeProgress", { deletionId, step: "content", cursor: null });
    const reconcile = () => run(purge.reconcile, fixture.asAdult(null), { deletionId });
    for (let attempt = 0; attempt < 20; attempt++) {
      const result = await reconcile();
      if (result === "completed") break;
      expect(result).toBe("purging");
    }
    await expect(status()).resolves.toMatchObject({ status: "completed" });
    expect(await fixture.db.get(chapterId)).toMatchObject({ status: "DELETED", version: 8 });
    expect(await fixture.db.get(chapterId)).not.toHaveProperty("firstReplayReportedAt");
    expect(await fixture.db.get(siblingId)).toEqual(sibling);
    const purged = fixture.snapshot();
    await expect(report()).resolves.toBe(false);
    await expect(reconcile()).resolves.toBe("completed");
    expect(fixture.snapshot()).toEqual(purged);
  });

  it("denies renewed grants and next video and captions lookups while a sibling remains playable", async () => {
    const videoGrant = await issueGrant(chapterId, fixture.caller);
    const nativeGrant = await issueGrant(chapterId, fixture.recipient);
    const siblingGrant = await issueGrant(siblingId, fixture.caller);
    const video = { chapterId, grantId: videoGrant, resource: "video" } as const;
    const captions = { chapterId, grantId: nativeGrant, resource: "captions" } as const;
    expect((await authorizeRange(fixture.caller, video)).status).toBe(200);
    expect((await authorizeRange(fixture.recipient, captions)).status).toBe(200);

    expect(chapterDeletionStatusSchema.parse(await request(await command()))).toEqual(quarantined);
    expect((await authorizeRange(fixture.caller, video)).status).toBe(403);
    expect((await authorizeRange(fixture.recipient, captions)).status).toBe(403);
    await expect(
      run(vault.issuePlaybackGrant, fixture.recipient, { chapterId }),
    ).resolves.toBeNull();
    expect(await run(vault.detail, fixture.caller, { chapterId })).toMatchObject({
      status: "DELETING",
      replay: null,
    });
    expect(
      (
        await authorizeRange(fixture.caller, {
          ...video,
          chapterId: siblingId,
          grantId: siblingGrant,
        })
      ).status,
    ).toBe(200);
    expect(await fixture.db.get(siblingId)).toMatchObject({ status: "READY", version: 6 });
    expect(fixture.tables.entitlements[0].remainingAdventureCredits).toBe(1);
  });

  it("returns one durable safe result for concurrent retries and after proof expiry or purge", async () => {
    const args = await command();
    await expect(Promise.all([request(args), request(args)])).resolves.toEqual([
      quarantined,
      quarantined,
    ]);
    expect(fixture.tables.chapterDeletionRequests).toHaveLength(1);
    expect(fixture.tables.recentAuthReceipts).toHaveLength(1);
    expect(
      fixture.tables.auditLogs.filter((row) => row.action === "chapter.deletion.quarantined"),
    ).toHaveLength(1);
    expect(await fixture.db.get(chapterId)).toMatchObject({ status: "DELETING", version: 7 });
    expect(fixture.storedJson()).not.toContain(args.recentAuthProof);

    vi.setSystemTime(ISSUED_AT + 61_000);
    await expect(request(args)).resolves.toEqual(quarantined);
    await fixture.db.patch(fixture.tables.chapterDeletionRequests[0]._id, {
      status: "completed",
      version: 3,
      updatedAt: Date.now(),
    });
    await fixture.db.delete(chapterId);
    await fixture.db.delete(callId);
    const complete = { status: "completed", updatedAt: Date.now() };
    await expect(status()).resolves.toEqual(complete);
    await expect(request(args)).resolves.toEqual(complete);
    await expect(status(outsider)).resolves.toBeNull();
  });

  it("binds fresh proof to the exact adult, session, chapter and request identifier", async () => {
    const args = await command();
    await expect(request({ ...args, chapterId: siblingId })).rejects.toMatchObject(proofRequired);
    await expect(request({ ...args, requestId: "other-id" })).rejects.toMatchObject(proofRequired);
    await expect(request(args, fixture.recipient)).rejects.toMatchObject(proofRequired);
    await expect(request(args, outsider)).rejects.toMatchObject(denied);
    const otherSession = fixture.bind(OWNER_ID, "sess_OtherOwner");
    await run(devices.register, otherSession, { environment: "test", platform: "web" });
    await expect(request(args, otherSession)).rejects.toMatchObject(proofRequired);
    const trustedClaim = fixture.asAdult(OWNER_ID, {
      issuer,
      sid: CALLER_SESSION,
      storytime_reauthenticated_at: ISSUED_AT,
    });
    await expect(request({ ...args, recentAuthProof: "" }, trustedClaim)).rejects.toMatchObject(
      proofRequired,
    );
    expect(fixture.tables.chapterDeletionRequests ?? []).toHaveLength(0);
    await expect(request(args)).resolves.toEqual(quarantined);
    await expect(request({ ...args, requestId: "new-id" })).rejects.toMatchObject(proofRequired);
    await expect(request(await command(siblingId))).rejects.toMatchObject({
      data: { code: "chapter_deletion_request_conflict" },
    });
  });

  it("requires current assigned guardian authority for admission and status", async () => {
    const args = await command(chapterId, "guardian-delete", GUARDIAN_ID, PHONE_SESSION);
    await expect(request(args, fixture.recipient)).resolves.toEqual(quarantined);
    await expect(status(fixture.recipient)).resolves.toEqual(quarantined);
    await fixture.db.patch(GUARDIAN_MEMBERSHIP_ID, { role: "approved_adult" });
    await expect(status(fixture.recipient)).resolves.toBeNull();
    await expect(request(args, fixture.recipient)).rejects.toMatchObject(denied);
  });

  it("rolls back proof, tombstone and version if the quarantine audit write fails", async () => {
    const args = await command();
    fixture.failNextAudit();
    await expect(request(args)).rejects.toThrow("synthetic audit write failure");
    await expect(status()).resolves.toBeNull();
    expect(fixture.tables.recentAuthReceipts ?? []).toHaveLength(0);
    expect(await fixture.db.get(chapterId)).toMatchObject({ status: "READY", version: 6 });
    await expect(request(args)).resolves.toEqual(quarantined);
  });

  it.each(["ACTIVE", "RECONNECTING"] as const)(
    "starts canonical teardown for a %s call without settling its credit",
    async (callStatus) => {
      await fixture.db.patch(chapterId, { status: "STORY_ACTIVE" });
      await fixture.db.patch(callId, {
        status: callStatus,
        open: true,
        version: 6,
        authorityRevision: 3,
      });
      const recordingId = "recording-active";
      fixture.tables.chapterRecordings = [
        {
          _id: recordingId,
          schemaVersion: 1,
          callId,
          chapterId,
          version: 4,
          boundaryVersion: 2,
          phase: "recording",
          activation: { status: "confirmed" },
          binding: { callId, chapterId, environment: "test", authorityRevision: 2 },
        },
      ];
      fixture.tables.chapterCreditLedger = [
        { _id: "held-credit", ownerUserId: OWNER_ID, kind: "RESERVE", chapterId, callId },
      ];
      const credits = structuredClone(fixture.tables.chapterCreditLedger);
      const args = await command();
      await expect(request(args)).resolves.toEqual(quarantined);
      await expect(request(args)).resolves.toEqual(quarantined);
      expect(await fixture.db.get(chapterId)).toMatchObject({ status: "DELETING", version: 9 });
      expect(await fixture.db.get(callId)).toMatchObject({
        status: "ENDING",
        authorityRevision: 4,
      });
      expect(await fixture.db.get(recordingId)).toMatchObject({
        phase: "stopping",
        version: 5,
        revocation: { status: "pending" },
      });
      expect(fixture.tables.chapterCreditLedger).toEqual(credits);
      expect(fixture.tables.entitlements[0].remainingAdventureCredits).toBe(1);
      expect(fixture.tables.chapterDeletionRequests).toHaveLength(1);
    },
  );

  it("fences a delayed composition heartbeat and write intent after pre-READY quarantine", async () => {
    await fixture.db.patch(chapterId, { status: "COMPOSING" });
    fixture.tables.chapterReplayPublications.shift();
    const lease = { jobId: "running-job", attemptId: "attempt", leaseId: "lease" };
    fixture.tables.chapterCompositionOutbox = [
      {
        _id: lease.jobId,
        ...lease,
        chapterId,
        boundaryId: "boundary",
        status: "RUNNING",
        attempt: 1,
        leaseUntil: ISSUED_AT + 50_000,
        attemptDeadline: ISSUED_AT + 60_000,
      },
    ];
    fixture.tables.chapterReplayBoundaries = [{ _id: "boundary", chapterId, environment: "test" }];
    const args = await command();
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const atAudit = new Promise<void>((resolve) => (entered = resolve));
    const insert = fixture.db.insert;
    fixture.db.insert = async (table, row) => {
      if (table === "auditLogs" && row.action === "chapter.deletion.quarantined") {
        entered();
        await held;
      }
      return insert(table, row);
    };
    const admitting = request(args);
    await atAudit;
    const delayed = fixture.runMutation(() =>
      executeChapterComposition(fixture.caller, { op: "heartbeat", lease }, ISSUED_AT + 1),
    );
    release();
    await expect(admitting).resolves.toEqual(quarantined);
    await expect(delayed).resolves.toBeNull();
    expect(fixture.tables.chapterCompositionOutbox[0]).toMatchObject({
      status: "CANCELLED",
      failureCode: "authority_lost",
    });
    await expect(
      executeChapterComposition(
        fixture.caller,
        { op: "intent", kind: "stage", lease, objects: [] },
        ISSUED_AT + 2,
      ),
    ).resolves.toBe(false);
    expect(fixture.tables.chapterCompositionWrites ?? []).toHaveLength(0);
    expect(fixture.tables.chapterReplayPublications.map((row) => row.chapterId)).toEqual([
      siblingId,
    ]);
  });

  it.each(["profile", "account"] as const)("preserves the broader %s hold", async (scope) => {
    const grants = await Promise.all([
      issueGrant(chapterId, fixture.caller),
      issueGrant(siblingId, fixture.caller),
    ]);
    const hold: Row = {
      _id: "legacy-hold",
      scope,
      status: "processing",
      ...(scope === "profile" ? { profileId: PROFILE_ID } : { requestedByUserId: GUARDIAN_ID }),
    };
    fixture.tables.dataRemovalRequests = [hold];
    for (const [index, target] of [chapterId, siblingId].entries()) {
      expect(
        (
          await authorizeRange(fixture.caller, {
            chapterId: target,
            grantId: grants[index],
            resource: "video",
          })
        ).status,
      ).toBe(403);
    }
  });

  it("keeps both canonical chapters readable when profile ID is metadata on a legacy recording removal", async () => {
    fixture.tables.dataRemovalRequests = [
      { _id: "legacy-exact", scope: "recording", profileId: PROFILE_ID, status: "processing" },
    ];
    await issueGrant(chapterId, fixture.caller);
    await issueGrant(siblingId, fixture.caller);
  });
});
