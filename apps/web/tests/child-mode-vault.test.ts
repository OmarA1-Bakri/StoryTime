import { afterEach, expect, it, vi } from "vitest";
import { issueRecentAuthProof } from "../../../packages/validators/src/recentAuth";
import type {
  ChildModeReturnPayload,
  ChildModeState,
} from "../../../packages/validators/src/childMode";
import {
  CHAPTER_PLAYBACK_TTL_MS,
  type ChapterPlaybackGrant,
  type ChapterPlaybackObject,
  type ChapterPlaybackRequest,
  type ChapterVaultEntry,
  type ChapterVaultPage,
  type ChapterVaultScope,
} from "../../../packages/validators/src/chapterVault";
import { PHONE_SESSION, TABLET_SESSION } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  identityFor,
  ISSUED_AT,
  PROFILE_ID,
  type TestContext,
} from "./fixtures/invitationDb";
import {
  lobby,
  lobbyCommand,
  RECORDING_NOTICE_VERSION,
  RECORDING_REQUEST_IDS,
  setupRecordingTest,
  verificationArgs,
} from "./fixtures/recordingDb";

vi.mock("./_generated/server", async () => {
  const { internalMutationGeneric, mutationGeneric, queryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: internalMutationGeneric,
    mutation: mutationGeneric,
    query: queryGeneric,
  };
});

type Handler<Args, Result = unknown> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Result>;
};
type Chapter = { chapterId: string };
type VaultList = ChapterVaultScope & { paginationOpts: { numItems: number; cursor: null } };
type PlaybackContext = {
  auth: TestContext["auth"];
  runMutation: (
    ref: unknown,
    args: ChapterPlaybackRequest,
  ) => Promise<ChapterPlaybackObject | null>;
};
type LobbyCommand = ReturnType<typeof lobbyCommand>;

const vault = await vi.importActual<{
  scopes: Handler<Record<string, never>, ChapterVaultScope[]>;
  list: Handler<VaultList, ChapterVaultPage>;
  detail: Handler<Chapter, ChapterVaultEntry | null>;
  issuePlaybackGrant: Handler<Chapter, ChapterPlaybackGrant | null>;
  authorizePlayback: Handler<ChapterPlaybackRequest, ChapterPlaybackObject | null>;
  handlePlaybackAuthorization(ctx: PlaybackContext, request: Request): Promise<Response>;
}>("../../../convex/chapterVault");

const recording = await vi.importActual<{
  accept: Handler<LobbyCommand & { requestId: string; noticeVersion: string }>;
  confirmHandoff: Handler<ReturnType<typeof verificationArgs>>;
}>("../../../convex/recordingOps");

const childMode = await vi.importActual<{
  state: Handler<Record<string, never>, ChildModeState>;
  returnToAdult: Handler<ChildModeReturnPayload & { recentAuthProof: string }, ChildModeState>;
}>("../../../convex/childMode");

const chapterId = "chapter-saved-before-handoff";
const savedCallId = "call-saved-before-handoff";
const gatewayKey = "synthetic-child-mode-vault-gateway-key";
const issuer = "https://synthetic.example";
const proofKey = "synthetic-child-mode-vault-proof-key";
const video = {
  objectKey: "replays/test/prior-chapter/replay.mp4",
  objectVersion: "synthetic-video-version",
  sizeBytes: 8192,
  sha256: "a".repeat(64),
};
const captions = {
  objectKey: "replays/test/prior-chapter/captions.vtt",
  objectVersion: "synthetic-caption-version",
  sizeBytes: 256,
  sha256: "b".repeat(64),
};
const thumbnail = {
  objectKey: "replays/test/prior-chapter/thumbnail.jpg",
  objectVersion: "synthetic-thumbnail-version",
  sizeBytes: 1024,
  sha256: "c".repeat(64),
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it("keeps Vault and every replay authorization locked through teardown and purge until a verified adult return", async () => {
  const { db, invoke, claim, join } = await setupRecordingTest();
  vi.stubEnv("REPLAY_GATEWAY_KEY", gatewayKey);
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
  vi.stubEnv("STORYTIME_REAUTH_SECRET", proofKey);
  const supervisor = db.asAdult(GUARDIAN_ID, {
    issuer,
    sid: PHONE_SESSION,
    storytime_reauthenticated_at: ISSUED_AT,
  });
  const independentAdult = db.bind(GUARDIAN_ID, TABLET_SESSION);
  const scope = { familyId: FAMILY_ID, profileId: PROFILE_ID };
  const chapter = { chapterId };

  const { scopes, list, detail, issuePlaybackGrant } = vault;
  const listArgs = { ...scope, paginationOpts: { numItems: 10, cursor: null } };
  db.tables.chapters.push({
    _id: chapterId,
    ...scope,
    schemaVersion: 1,
    status: "READY",
    version: 6,
    createdAt: ISSUED_AT - 5000,
    updatedAt: ISSUED_AT - 1000,
  });
  db.tables.callSessions.push({
    _id: savedCallId,
    ...scope,
    ...chapter,
    environment: "test",
    status: "ENDED",
    open: false,
  });
  db.tables.chapterReplayPublications = [
    {
      _id: "publication-saved-before-handoff",
      ...scope,
      ...chapter,
      schemaVersion: 2,
      environment: "test",
      callId: savedCallId,
      chapterVersion: 6,
      video,
      captions,
      thumbnail,
      durationMs: 45_000,
      captionCueCount: 1,
    },
  ];
  const consent = db.tables.consentGrants[0];
  consent.scopes = ["child_session", "chapter_capture", "private_replay"];
  consent.expiresAt = ISSUED_AT + 2 * CHAPTER_PLAYBACK_TTL_MS;
  Object.assign(db.db, {
    normalizeId: (table: string, id: string) =>
      db.tables[table]?.some((row) => row._id === id) ? id : null,
  });

  const issue = (ctx: TestContext) => invoke(issuePlaybackGrant, ctx, chapter);
  const [original, independent] = await Promise.all([issue(supervisor), issue(independentAdult)]);
  if (!original || !independent) throw new Error("Expected synthetic pre-handoff playback grants");

  const authorizeMedia = (
    ctx: TestContext,
    grantId: string,
    resource: ChapterPlaybackRequest["resource"],
  ) =>
    vault.handlePlaybackAuthorization(
      {
        auth: ctx.auth,
        runMutation: (_ref, args) => invoke(vault.authorizePlayback, ctx, args),
      },
      new Request("https://synthetic.example/internal/chapter-vault/authorize-playback", {
        method: "POST",
        headers: { "x-storytime-replay-gateway-key": gatewayKey },
        body: JSON.stringify({ chapterId, grantId, resource }),
      }),
    );

  const expectLocked = async () => {
    const denied = { data: { code: "vault_access_denied" } };
    await expect(invoke(scopes, supervisor, {})).rejects.toMatchObject(denied);
    await expect(invoke(list, supervisor, listArgs)).rejects.toMatchObject(denied);
    await expect(invoke(detail, supervisor, chapter)).resolves.toBeNull();
    await expect(issue(supervisor)).resolves.toBeNull();
    expect(db.tables.chapterPlaybackGrants).toHaveLength(2);
    for (const resource of ["video", "captions", "thumbnail"] as const) {
      const response = await authorizeMedia(supervisor, original.grantId, resource);
      expect(response.status).toBe(403);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      await expect(response.json()).resolves.toEqual({ code: "replay_denied" });
    }
  };

  expect((await authorizeMedia(supervisor, original.grantId, "video")).status).toBe(200);
  expect((await authorizeMedia(supervisor, original.grantId, "captions")).status).toBe(200);
  expect((await authorizeMedia(supervisor, original.grantId, "thumbnail")).status).toBe(200);

  const call = await join(await claim());
  const verified = await invoke(lobby.verify, supervisor, verificationArgs(call));
  for (const [adult, requestId] of [
    [db.caller, RECORDING_REQUEST_IDS.remoteAccept],
    [supervisor, RECORDING_REQUEST_IDS.nearbyAccept],
  ] as const) {
    await invoke(recording.accept, adult, {
      ...lobbyCommand(verified),
      requestId,
      noticeVersion: RECORDING_NOTICE_VERSION,
    });
  }
  await expect(
    invoke(
      recording.confirmHandoff,
      supervisor,
      verificationArgs(verified, RECORDING_REQUEST_IDS.handoff),
    ),
  ).resolves.toMatchObject({ recording: "HANDOFF_CONFIRMED" });

  vi.setSystemTime(original.expiresAt - 30_000);
  await db.db.patch(call.callId, { status: "ACTIVE" });
  await expectLocked();

  await db.db.patch(call.callId, { status: "ENDED", open: false });
  await expectLocked();

  const locked = await invoke(childMode.state, supervisor, {});
  if (locked.state !== "child") throw new Error("Expected persistent child lock");
  expect(locked).toMatchObject({ callId: call.callId, canReturn: false });
  // Model purge consuming the call data after the teardown worker verified transport closure.
  await db.db.patch(locked.lockId, { terminalAt: Date.now() });
  for (const handoff of [...db.tables.recordingHandoffs]) await db.db.delete(handoff._id);
  for (const closure of db.tables.handoffClosureIntents ?? []) await db.db.delete(closure._id);
  await db.db.delete(call.callId);
  await db.db.patch(call.chapterId, { status: "DELETED" });
  await expectLocked();

  await expect(invoke(childMode.state, supervisor, {})).resolves.toMatchObject({
    ...locked,
    canReturn: true,
  });
  const payload = {
    lockId: locked.lockId,
    expectedRevision: locked.revision,
    requestId: "00000000-0000-4000-8000-000000000201",
  };
  const iat = Math.floor(Date.now() / 1000);
  const issueReturnProof = async (factorAge: number, issuedAt: number) => {
    const proof = await issueRecentAuthProof({
      key: proofKey,
      identity: { issuer, subject: identityFor(GUARDIAN_ID).subject, sid: PHONE_SESSION },
      environment: "test",
      action: "childMode:returnToAdult",
      payload,
      claims: { fva: [factorAge, -1], iat: issuedAt, exp: iat + 120 },
      nowMs: Date.now(),
    });
    if (!proof) throw new Error("Expected signed synthetic first-factor proof");
    return proof;
  };
  // This signature is still valid, but the conservative first-factor time precedes handoff.
  const staleProof = await issueReturnProof(3, iat - 45);
  await expect(
    invoke(childMode.returnToAdult, supervisor, { ...payload, recentAuthProof: staleProof }),
  ).rejects.toThrow();
  await expectLocked();

  await expect(invoke(detail, independentAdult, chapter)).resolves.toMatchObject({
    status: "READY",
  });
  expect((await authorizeMedia(independentAdult, independent.grantId, "video")).status).toBe(200);
  expect((await authorizeMedia(independentAdult, independent.grantId, "thumbnail")).status).toBe(
    200,
  );
  const independentRenewed = await issue(independentAdult);
  expect(independentRenewed?.grantId).toBeDefined();
  expect(independentRenewed?.grantId).not.toBe(independent.grantId);

  const recentAuthProof = await issueReturnProof(0, iat);
  await expect(
    invoke(childMode.returnToAdult, supervisor, { ...payload, recentAuthProof }),
  ).resolves.toEqual({ state: "adult" });
  await expect(invoke(detail, supervisor, chapter)).resolves.toMatchObject({ status: "READY" });
  const renewed = await issue(supervisor);
  if (!renewed) throw new Error("Expected playback renewal after verified return");
  expect(renewed.grantId).not.toBe(original.grantId);
  expect((await authorizeMedia(supervisor, renewed.grantId, "video")).status).toBe(200);
  expect((await authorizeMedia(supervisor, renewed.grantId, "captions")).status).toBe(200);
  expect((await authorizeMedia(supervisor, renewed.grantId, "thumbnail")).status).toBe(200);
});
