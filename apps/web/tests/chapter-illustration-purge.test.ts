import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChapterDeletionStatus } from "../../../packages/validators/src/chapterDeletion";
import { createInvitationFixture, type Database, type Row } from "./fixtures/invitationDb";

const { reconcilePurge } = await vi.importActual<{
  reconcilePurge(
    ctx: { db: Database },
    id: string,
    now: number,
  ): Promise<ChapterDeletionStatus["status"] | null>;
}>("../../../convex/lib/chapterPurge");

const deletionId = "deletion-target";
const chapterId = "chapter-target";
const callId = "call-target";
const scope = { environment: "test", familyId: "family-target", profileId: "profile-target" };
const now = 1000;
const illustration = {
  key: "illustrations/test/chapter-target/turn-target.webp",
  sha256: "de".repeat(32),
  byteLength: 144,
  width: 64,
  height: 64,
  contentType: "image/webp",
  version: null,
};

function turnJob(_id: string): Row {
  return { _id, chapterId, callId, environment: scope.environment };
}

function fixture(jobs: Row[]) {
  const { db, tables, runMutation } = createInvitationFixture({
    chapters: [{ _id: chapterId, ...scope, status: "DELETING", version: 2 }],
    callSessions: [{ _id: callId, ...scope, chapterId, status: "ENDED", open: false }],
    chapterDeletionRequests: [
      {
        _id: deletionId,
        ...scope,
        chapterId,
        callId,
        requestedByUserId: "adult-target",
        status: "purging",
        version: 1,
      },
    ],
    chapterPurgeProgress: [{ _id: "progress-target", deletionId, step: "content", cursor: null }],
    chapterTurnJobs: jobs,
    chapterPlaybackGrants: [{ _id: "grant-target", chapterId }],
  });
  return {
    tables,
    reconcile: (at: number) => runMutation(() => reconcilePurge({ db }, deletionId, at)),
  };
}

beforeEach(() => vi.stubEnv("APP_ENV", "test"));
afterEach(() => vi.unstubAllEnvs());

describe("chapter purge illustration evidence", () => {
  it.each([
    { name: "reservation without an upload receipt", evidence: illustration },
    { name: "confirmed immutable upload", evidence: { ...illustration, version: "version-1" } },
    { name: "malformed evidence", evidence: { version: false } },
    { name: "malformed null record", evidence: null },
  ])("preserves a $name across saved purge attempts", async ({ evidence }) => {
    const job = { ...turnJob("turn-job-target"), illustration: evidence };
    const { tables, reconcile } = fixture([job]);
    const grants = structuredClone(tables.chapterPlaybackGrants);

    for (const at of [now, now + 1, now + 60_000]) {
      expect(await reconcile(at)).toBe("partial");
      expect(tables.chapterDeletionRequests[0]).toMatchObject({ status: "partial", updatedAt: at });
      expect(tables.chapterPurgeProgress[0]).toMatchObject({ step: "content", cursor: null });
      expect(tables.chapterTurnJobs).toStrictEqual([job]);
      expect(tables.chapterPlaybackGrants).toStrictEqual(grants);
      expect(tables.chapters[0].status).toBe("DELETING");
      expect(tables.callSessions[0]._id).toBe(callId);
      expect(tables.chapterPurgeTargets ?? []).toEqual([]);
      expect(tables.auditLogs).toEqual([]);
    }
  });

  it("preserves illustration evidence in a later erase batch", async () => {
    const earlierJobs = Array.from({ length: 8 }, (_, index) => turnJob(`earlier-job-${index}`));
    const ordinaryJob = turnJob("later-ordinary-job");
    const illustratedJob = { ...turnJob("later-illustrated-job"), illustration };
    const { tables, reconcile } = fixture([...earlierJobs, ordinaryJob, illustratedJob]);

    expect(await reconcile(now)).toBe("purging");
    expect(tables.chapterPlaybackGrants).toEqual([]);
    expect(await reconcile(now + 1)).toBe("purging");
    expect(tables.chapterTurnJobs).toStrictEqual([ordinaryJob, illustratedJob]);
    for (const at of [now + 2, now + 3]) {
      expect(await reconcile(at)).toBe("partial");
      expect(tables.chapterTurnJobs).toStrictEqual([ordinaryJob, illustratedJob]);
      expect(tables.chapters[0].status).toBe("DELETING");
    }
  });

  it("completes ordinary purge with a sibling chapter's illustration still present", async () => {
    const siblingJob = {
      ...turnJob("sibling-job"),
      chapterId: "sibling-chapter",
      callId: "sibling-call",
      illustration,
    };
    const { tables, reconcile } = fixture([siblingJob, turnJob("ordinary-job")]);

    expect(await reconcile(now)).toBe("purging");
    expect(await reconcile(now + 1)).toBe("purging");
    expect(await reconcile(now + 2)).toBe("completed");
    expect(tables.chapterTurnJobs).toStrictEqual([siblingJob]);
    expect(tables.chapterPlaybackGrants).toEqual([]);
    expect(tables.chapterPurgeProgress).toEqual([]);
    expect(tables.chapters[0].status).toBe("DELETED");
    expect(tables.auditLogs).toMatchObject([{ action: "chapter.deletion.completed" }]);
  });
});
