import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CALLER_SESSION, createCallFixture } from "../apps/web/tests/fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
} from "../apps/web/tests/fixtures/invitationDb";
import type { Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { adultBetaParticipantsAllowed, readAdultBetaPolicy } from "./lib/adultBeta";
import { actingAdultDevice, createCall, requireCurrentAuthority } from "./lib/calls";
import { probeChapterAccess } from "./lib/chapterAccess";
import { issueVaultPlaybackGrant, readVaultPlaybackObject } from "./lib/chapterVault";
import { registerAdultDevice } from "./lib/devices";

const convexUrl = "https://isolated-fixture-123.convex.cloud";
const issuer = "https://synthetic.example";
const approved = {
  version: 1,
  convexUrl,
  issuer,
  adultIds: [OWNER_ID, GUARDIAN_ID],
  familyId: FAMILY_ID,
  syntheticProfileId: PROFILE_ID,
  expiresAt: ISSUED_AT + 60_000,
};
const createArgs = {
  familyId: FAMILY_ID as Id<"families">,
  profileId: PROFILE_ID as Id<"profiles">,
  recipientAdultId: GUARDIAN_ID as Id<"users">,
  requestId: "12345678-1234-4234-8234-123456789abc",
};
const participants = { ...createArgs, callerAdultId: OWNER_ID };
const callDenial = { data: { code: "call_access_denied" } };

function configureCohort(changes: Partial<typeof approved> = {}) {
  vi.stubEnv("STORYTIME_ADULT_BETA_COHORT", JSON.stringify({ ...approved, ...changes }));
}

function asMutation(ctx: ReturnType<typeof createCallFixture>["caller"]) {
  return ctx as unknown as MutationCtx;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("CONVEX_CLOUD_URL", convexUrl);
  vi.stubEnv("CONVEX_SITE_URL", "https://isolated-fixture-123.convex.site");
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
  vi.stubEnv("VPC_PROVIDER", "mock");
  vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", "notice-call");
  vi.stubEnv("STORYTIME_CONSENT_TERMS_VERSION", "terms-call");
  vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", "privacy-call");
  configureCohort();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("hosted adult beta configuration", () => {
  it.each([
    ["no policy", undefined],
    ["invalid JSON", "{"],
    ["extra keys", JSON.stringify({ ...approved, wildcard: true })],
    ["missing nomination", JSON.stringify({ ...approved, syntheticProfileId: undefined })],
    ["duplicate adults", JSON.stringify({ ...approved, adultIds: [OWNER_ID, OWNER_ID] })],
    ["wrong deployment", JSON.stringify({ ...approved, convexUrl: "https://wrong.convex.cloud" })],
    ["wrong issuer", JSON.stringify({ ...approved, issuer: "https://wrong.example" })],
    ["issuer path", JSON.stringify({ ...approved, issuer: `${issuer}/token` })],
    ["expired", JSON.stringify({ ...approved, expiresAt: ISSUED_AT })],
  ])("denies %s", (_name, json) => {
    vi.stubEnv("STORYTIME_ADULT_BETA_COHORT", json);
    expect(readAdultBetaPolicy(Date.now()).mode).toBe("denied");
    expect(adultBetaParticipantsAllowed(participants, Date.now())).toBe(false);
  });

  it("uses the ordinary local path only with local system URLs and no cohort configuration", () => {
    vi.stubEnv("STORYTIME_ADULT_BETA_COHORT", undefined);
    vi.stubEnv("CONVEX_CLOUD_URL", "http://127.0.0.1:3210");
    vi.stubEnv("CONVEX_SITE_URL", "http://127.0.0.1:3211");
    vi.stubEnv("APP_ENV", "development");
    expect(adultBetaParticipantsAllowed(participants, Date.now())).toBe(true);
    configureCohort();
    expect(readAdultBetaPolicy(Date.now()).mode).toBe("denied");
  });

  it("requires sandbox test mode and the runtime deployment binding", () => {
    expect(adultBetaParticipantsAllowed(participants, Date.now())).toBe(true);
    vi.stubEnv("APP_ENV", "development");
    expect(readAdultBetaPolicy(Date.now()).mode).toBe("denied");
    vi.stubEnv("APP_ENV", "production");
    expect(readAdultBetaPolicy(Date.now()).mode).toBe("denied");
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("CONVEX_CLOUD_URL", undefined);
    expect(readAdultBetaPolicy(Date.now()).mode).toBe("denied");
  });

  it("binds both adults, the family and the nominated profile", () => {
    expect(adultBetaParticipantsAllowed(participants, Date.now())).toBe(true);
    for (const mismatched of [
      { callerAdultId: OTHER_ID },
      { recipientAdultId: OTHER_ID },
      { recipientAdultId: OWNER_ID },
      { familyId: "other-family" },
      { profileId: SECOND_PROFILE_ID },
    ]) {
      expect(adultBetaParticipantsAllowed({ ...participants, ...mismatched }, Date.now())).toBe(
        false,
      );
    }
  });
});

async function withTrustedAdults() {
  const fixture = createCallFixture();
  for (const context of [fixture.caller, fixture.recipient]) {
    await fixture.runMutation(() =>
      registerAdultDevice(asMutation(context), { environment: "test", platform: "web" }),
    );
  }
  return fixture;
}

describe("hosted beta call and chapter authority", () => {
  it("admits the registered cohort and denies another profile and a revoked receipt", async () => {
    const fixture = await withTrustedAdults();
    const ctx = asMutation(fixture.caller);
    await expect(
      fixture.runMutation(() =>
        createCall(ctx, { ...createArgs, profileId: SECOND_PROFILE_ID as Id<"profiles"> }),
      ),
    ).rejects.toMatchObject(callDenial);
    const call = await fixture.runMutation(() => createCall(ctx, createArgs));
    expect(call.status).toBe("CREATED");
    const stored = await ctx.db.get(call.callId);
    expect(stored).toBeTruthy();
    await expect(requireCurrentAuthority(ctx, stored!, Date.now())).resolves.toBeUndefined();
    configureCohort({ adultIds: [OWNER_ID, OTHER_ID] });
    await expect(requireCurrentAuthority(ctx, stored!, Date.now())).rejects.toMatchObject(
      callDenial,
    );
    await expect(fixture.runMutation(() => createCall(ctx, createArgs))).rejects.toMatchObject(
      callDenial,
    );
    expect(fixture.tables.callSessions).toHaveLength(1);
  });

  it("denies a bound device with the wrong verified issuer", async () => {
    const fixture = await withTrustedAdults();
    const otherIssuer = "https://other.example";
    const ctx = asMutation(fixture.asAdult(OWNER_ID, { issuer: otherIssuer, sid: CALLER_SESSION }));
    vi.stubEnv("CONVEX_CLOUD_URL", "http://127.0.0.1:3210");
    vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", otherIssuer);
    vi.stubEnv("STORYTIME_ADULT_BETA_COHORT", undefined);
    const enrolled = await fixture.runMutation(() =>
      registerAdultDevice(ctx, { environment: "test", platform: "web" }),
    );
    vi.stubEnv("CONVEX_CLOUD_URL", convexUrl);
    vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
    configureCohort();

    expect(adultBetaParticipantsAllowed(participants, Date.now())).toBe(true);
    await expect(actingAdultDevice(ctx, "test")).resolves.toMatchObject({
      device: { _id: enrolled.deviceId, status: "active" },
    });
    await expect(fixture.runMutation(() => createCall(ctx, createArgs))).rejects.toMatchObject(
      callDenial,
    );
    expect(fixture.tables.callSessions).toHaveLength(0);
    expect(fixture.tables.chapters).toHaveLength(0);
    expect(fixture.tables.callCreateReceipts).toHaveLength(0);
  });

  it("keeps current consent and device requirements", async () => {
    const fixture = await withTrustedAdults();
    const ctx = asMutation(fixture.caller);
    fixture.tables.consentGrants[0].status = "REVOKED";
    await expect(fixture.runMutation(() => createCall(ctx, createArgs))).rejects.toMatchObject({
      data: { code: "call_consent_unavailable" },
    });
    const unbound = asMutation(fixture.bind(OWNER_ID, "sess_Unbound"));
    await expect(fixture.runMutation(() => createCall(unbound, createArgs))).rejects.toMatchObject({
      data: { code: "call_device_unavailable" },
    });
    expect(fixture.tables.callSessions).toHaveLength(0);
  });

  it.each(["HANDOFF_CONFIRMED", "ACTIVE", "RECONNECTING"])(
    "rechecks cohort access for a chapter in %s before any room verification",
    async (status) => {
      const fixture = await withTrustedAdults();
      const ctx = asMutation(fixture.caller);
      const call = await fixture.runMutation(() => createCall(ctx, createArgs));
      await fixture.db.patch(call.callId, {
        status,
        recipientDeviceId: fixture.tables.trustedDevices.find(
          (device) => device.adultUserId === GUARDIAN_ID,
        )?._id,
        reconnect:
          status === "RECONNECTING"
            ? {
                role: "remote",
                startedAt: ISSUED_AT,
                deadlineAt: ISSUED_AT + 60_000,
                lostParticipantSid: "PA_fixture",
                lostConnectionId: "fixture-connection",
              }
            : undefined,
      });
      const args = {
        callId: call.callId,
        expectedCallVersion: call.version + 1,
        expectedAuthorityRevision: call.authorityRevision,
      };
      await expect(probeChapterAccess(ctx, args)).rejects.toMatchObject({
        data: { code: "chapter_access_version_conflict" },
      });
      configureCohort({ adultIds: [OWNER_ID, OTHER_ID] });
      await expect(probeChapterAccess(ctx, args)).rejects.toMatchObject({
        data: { code: "chapter_access_denied" },
      });
    },
  );
});

async function withReadyReplay() {
  const fixture = await withTrustedAdults();
  const ctx = asMutation(fixture.caller);
  const chapterId = "chapter-ready" as Id<"chapters">;
  const callId = "ended-call";
  const object = {
    objectKey: "private/test/replay.mp4",
    objectVersion: "version-replay",
    sizeBytes: 8192,
    sha256: "a".repeat(64),
  };
  fixture.tables.chapters.push({
    _id: chapterId,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    status: "READY",
    version: 6,
  });
  fixture.tables.callSessions.push({
    _id: callId,
    ...participants,
    environment: "test",
    chapterId,
    open: false,
    status: "ENDED",
  });
  fixture.tables.chapterReplayPublications.push({
    _id: "publication-ready",
    schemaVersion: 1,
    chapterId,
    callId,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    chapterVersion: 6,
    environment: "test",
    video: object,
    captions: {
      ...object,
      objectKey: "private/test/replay.vtt",
      objectVersion: "version-captions",
    },
    durationMs: 45_000,
    captionCueCount: 3,
  });
  fixture.tables.consentGrants[0].scopes = ["child_session", "private_replay"];
  fixture.tables.chapterPlaybackGrants = [];
  Object.assign(fixture.db, {
    normalizeId: (table: string, id: string) =>
      fixture.tables[table]?.some((row) => row._id === id) ? id : null,
  });
  const issue = () =>
    fixture.runMutation(() => issueVaultPlaybackGrant(ctx, chapterId, Date.now()));
  return {
    fixture,
    ctx,
    chapterId,
    issue,
    video: {
      key: object.objectKey,
      version: object.objectVersion,
      byteLength: object.sizeBytes,
      sha256: object.sha256,
    },
  };
}

describe("hosted beta playback authorization", () => {
  it("rechecks grants for fresh reads after a cohort change or deletion", async () => {
    const { fixture, ctx, chapterId, video, issue } = await withReadyReplay();
    const grant = await issue();
    expect(grant?.expiresAt).toBe(approved.expiresAt);
    const read = () =>
      readVaultPlaybackObject(
        ctx,
        { chapterId, grantId: grant!.grantId, resource: "video" },
        Date.now(),
      );
    await expect(read()).resolves.toEqual(video);
    configureCohort({ syntheticProfileId: SECOND_PROFILE_ID });
    await expect(issue()).resolves.toBeNull();
    await expect(read()).resolves.toBeNull();
    configureCohort({ adultIds: [OWNER_ID, OTHER_ID] });
    await expect(issue()).resolves.toBeNull();
    await expect(read()).resolves.toBeNull();
    configureCohort();
    await fixture.db.patch(chapterId, { status: "DELETING" });
    await expect(issue()).resolves.toBeNull();
    await expect(read()).resolves.toBeNull();
    expect(fixture.tables.chapterPlaybackGrants).toHaveLength(1);
  });

  it("denies issuance and fresh authorization at the exact expiry boundary", async () => {
    const { ctx, chapterId, issue } = await withReadyReplay();
    const grant = await issue();
    expect(grant).toBeTruthy();
    vi.setSystemTime(approved.expiresAt);
    await expect(issue()).resolves.toBeNull();
    await expect(
      readVaultPlaybackObject(
        ctx,
        { chapterId, grantId: grant!.grantId, resource: "video" },
        Date.now(),
      ),
    ).resolves.toBeNull();
  });
});
