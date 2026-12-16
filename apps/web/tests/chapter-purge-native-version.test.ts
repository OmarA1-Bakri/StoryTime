import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chapterPurgeClaimSchema,
  chapterPurgeCommandSchemas,
  type ChapterPurgeOutcome,
} from "../../../packages/validators/src/chapterPurge";
import { createInvitationFixture } from "./fixtures/invitationDb";

type Context = { db: ReturnType<typeof createInvitationFixture>["db"] };
type Claim = ReturnType<typeof chapterPurgeClaimSchema.parse>;
type Fence = Claim["fence"];

const { authorizePurge, claimPurge, commitPurge, reconcilePurge } = await vi.importActual<{
  authorizePurge(ctx: Context, fence: Fence, version: string | null, now: number): Promise<boolean>;
  claimPurge(ctx: Context, id: string, captureEnabled: boolean, now: number): Promise<Claim | null>;
  commitPurge(
    ctx: Context,
    fence: Fence,
    outcome: ChapterPurgeOutcome,
    now: number,
    sha256?: string,
  ): Promise<string>;
  reconcilePurge(ctx: Context, id: string, now: number): Promise<string | null>;
}>("../../../convex/lib/chapterPurge");

const now = 1_000;
const nativeVersion = "generation-3";
const otherVersion = "generation-1";
const sha256 = "de".repeat(32);
const byteLength = 144;
const key = `chapter-egress/v1/test/remote-camera/${"a".repeat(64)}-EG_fixture.mp4`;
const deletionId = "deletion";
const chapterId = "chapter";
const callId = "call";
const familyId = "family";
const profileId = "profile";
const intentId = "capture-intent";

function fixture(objectVersion: string | null = nativeVersion) {
  const scope = { environment: "test", familyId, profileId };
  const { db, tables, runMutation } = createInvitationFixture({
    chapters: [{ _id: chapterId, ...scope, status: "DELETING", version: 2 }],
    callSessions: [{ _id: callId, ...scope, chapterId, status: "ENDED", open: false }],
    chapterDeletionRequests: [
      {
        _id: deletionId,
        ...scope,
        chapterId,
        callId,
        requestedByUserId: "adult",
        status: "quarantined",
        version: 1,
        updatedAt: now,
      },
    ],
    chapterCaptureIntents: [
      {
        _id: intentId,
        chapterId,
        recordingId: "recording",
        segmentId: "segment",
        writeUntil: now,
        ...(objectVersion === null ? {} : { objectVersion }),
        manifest: {
          ...scope,
          chapterId,
          callId,
          recordingId: "recording",
          segmentId: "segment",
          egressId: "EG_fixture",
          objectKey: key,
          expectation: { sha256, sizeBytes: byteLength },
        },
        "manifest.environment": "test",
        "manifest.objectKey": key,
      },
    ],
  });
  const ctx = { db };
  return {
    db,
    tables,
    reconcile: (at = now) => runMutation(() => reconcilePurge(ctx, deletionId, at)),
    async claim(captureEnabled: boolean, at = now) {
      return chapterPurgeClaimSchema.parse(
        await runMutation(() => claimPurge(ctx, deletionId, captureEnabled, at)),
      );
    },
    authorize(fence: Fence, versionId: string | null, at = now) {
      const command = chapterPurgeCommandSchemas.authorize.parse({ fence, versionId });
      return runMutation(() => authorizePurge(ctx, command.fence, command.versionId, at));
    },
    commit: (fence: Fence, outcome: ChapterPurgeOutcome, at = now, checksum?: string) =>
      runMutation(() => commitPurge(ctx, fence, outcome, at, checksum)),
  };
}

async function inventory(f: ReturnType<typeof fixture>) {
  for (let step = 0; step < 25; step++) {
    await f.reconcile();
    if (f.tables.chapterPurgeProgress?.[0]?.step === "wait") return;
  }
  throw new Error("Deletion inventory did not reach wait");
}

beforeEach(() => vi.stubEnv("APP_ENV", "test"));
afterEach(() => vi.unstubAllEnvs());

describe("registered chapter capture deletion", () => {
  it("uses independent fenced receipts for the installed native version and the gateway raw copy", async () => {
    const f = fixture();
    await inventory(f);
    expect(f.tables.chapterPurgeTargets).toEqual([
      expect.objectContaining({
        kind: "object",
        state: "open",
        object: { source: "raw", key, versionId: nativeVersion, sha256, byteLength },
      }),
      expect.objectContaining({
        kind: "capture",
        state: "awaiting_provider",
        captureProbe: expect.objectContaining({ key, sha256, byteLength }),
      }),
    ]);

    const installed = await f.claim(false);
    expect(installed.target).toEqual({
      kind: "object",
      key,
      versionId: nativeVersion,
      sha256,
      byteLength,
    });
    expect(await f.authorize(installed.fence, otherVersion)).toBe(false);
    expect(await f.authorize(installed.fence, null)).toBe(false);
    expect(await f.commit(installed.fence, "deleted")).toBe("stale");
    expect(await f.authorize(installed.fence, nativeVersion)).toBe(true);
    expect(await f.commit(installed.fence, "retryable")).toBe("committed");

    const retryAt = now + 2_000;
    const retry = await f.claim(false, retryAt);
    expect(retry.target).toEqual(installed.target);
    expect(retry.fence).toEqual({ ...installed.fence, attempt: installed.fence.attempt + 1 });
    expect(await f.authorize(installed.fence, nativeVersion, retryAt)).toBe(false);
    expect(await f.commit(installed.fence, "deleted", retryAt)).toBe("stale");
    expect(await f.authorize(retry.fence, nativeVersion, retryAt)).toBe(true);
    expect(await f.commit(retry.fence, "deleted", retryAt)).toBe("committed");
    expect(await f.commit(retry.fence, "deleted", retryAt)).toBe("duplicate");

    const probe = await f.claim(true, retryAt);
    expect(probe.target).toMatchObject({ kind: "capture_probe", key, sha256, byteLength });
    expect(probe.fence.targetId).not.toBe(installed.fence.targetId);
    expect(await f.authorize(probe.fence, null, retryAt)).toBe(false);
    expect(await f.commit(probe.fence, "provider_final", retryAt, "f".repeat(64))).toBe("stale");
    expect(await f.commit(probe.fence, "provider_final", retryAt, sha256)).toBe("committed");
    expect(await f.commit(probe.fence, "provider_final", retryAt, sha256)).toBe("duplicate");

    const raw = await f.claim(true, retryAt);
    expect(raw.target).toMatchObject({ kind: "capture", key, sha256, byteLength });
    expect(raw.fence).toEqual({ ...probe.fence, attempt: probe.fence.attempt + 1 });
    expect(await f.authorize(raw.fence, nativeVersion, retryAt)).toBe(false);
    expect(await f.commit(raw.fence, "deleted", retryAt)).toBe("stale");
    expect(await f.authorize(raw.fence, null, retryAt)).toBe(true);
    expect(await f.commit(raw.fence, "deleted", retryAt)).toBe("committed");
    expect(await f.commit(raw.fence, "deleted", retryAt)).toBe("duplicate");

    for (let step = 0; step < 30; step++) {
      if ((await f.reconcile(retryAt + step)) === "completed") break;
    }
    expect(f.tables.chapterDeletionRequests[0].status).toBe("completed");
    expect(f.tables.chapterCaptureIntents).toHaveLength(0);
    expect(f.tables.chapters[0].status).toBe("DELETED");
  });

  it("pins discovered native versions and denies changes to the claim or registered version", async () => {
    const f = fixture(null);
    await inventory(f);
    const installed = await f.claim(false);
    expect(installed.target).toMatchObject({ kind: "object", key, versionId: null });
    expect(await f.authorize(installed.fence, nativeVersion)).toBe(true);
    expect(await f.authorize(installed.fence, null)).toBe(false);
    expect(await f.authorize(installed.fence, otherVersion)).toBe(false);
    expect(f.tables.chapterPurgeTargets[0]).toMatchObject({
      object: { versionId: nativeVersion },
      authorizedVersion: nativeVersion,
    });
    await f.db.patch(intentId, { objectVersion: otherVersion });
    expect(await f.authorize(installed.fence, nativeVersion)).toBe(false);
  });

  it("treats null authorization as a decision fenced to its own attempt", async () => {
    const f = fixture(null);
    await inventory(f);
    const installed = await f.claim(false);
    expect(await f.authorize(installed.fence, null)).toBe(true);
    expect(await f.authorize(installed.fence, nativeVersion)).toBe(false);
    expect(await f.commit(installed.fence, "deleted")).toBe("stale");
    expect(await f.commit(installed.fence, "absent")).toBe("committed");
  });
});
