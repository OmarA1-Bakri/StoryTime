import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createInvitationFixture } from "./fixtures/invitationDb";

type Context = { db: ReturnType<typeof createInvitationFixture>["db"] };
type Fence = { deletionId: string; targetId: string; attempt: number };
type Claim = { fence: Fence; target: { kind: string; sha256?: string | null } };
const { authorizePurge, claimPurge, commitPurge, reconcilePurge } = await vi.importActual<{
  authorizePurge(ctx: Context, fence: Fence, version: string | null, now: number): Promise<boolean>;
  claimPurge(ctx: Context, id: string, captureEnabled: boolean, now: number): Promise<Claim | null>;
  commitPurge(
    ctx: Context,
    fence: Fence,
    outcome: string,
    now: number,
    sha256?: string,
  ): Promise<string>;
  reconcilePurge(ctx: Context, id: string, now: number): Promise<string | null>;
}>("../../../convex/lib/chapterPurge");

const now = 1_000;
const sha256 = "de".repeat(32);
const identity = { environment: "test", familyId: "family", profileId: "profile" };
const chapter = {
  environment: "test",
  chapterId: "chapter",
  callId: "call",
  authorityRevision: 3,
  chapterRoomName: "chapter-room",
  roomSid: "RM_a",
  remoteParticipantId: "remote",
  childParticipantId: "child",
  supervisorParticipantId: "supervisor",
};
const prefix =
  "chapter-egress/v1/test/child-camera/66e528cda5daa536f51e0cff7bcd38b58dc605aaa8b0f6a8b37bc4de8dc7487d";
const key = prefix + "-EG_a.mp4";
const row = (_id: string, fields: Record<string, unknown>) => ({
  _id,
  _creationTime: now,
  ...fields,
});

function fixture(withIntent: boolean) {
  const { db, tables } = createInvitationFixture({
    chapters: [row("chapter", { ...identity, status: "DELETING", version: 2 })],
    callSessions: [row("call", { ...identity, chapterId: "chapter", open: false })],
    chapterDeletionRequests: [
      row("deletion", {
        ...identity,
        chapterId: "chapter",
        callId: "call",
        requestedByUserId: "adult",
        status: "quarantined",
        version: 1,
        updatedAt: now,
      }),
    ],
    chapterRecordings: [
      row("recording", {
        ...identity,
        callId: "call",
        chapterId: "chapter",
        binding: chapter,
        childParticipantSid: "PA_a",
        phase: "stopped",
        revocation: { status: "confirmed" },
      }),
    ],
    chapterShutdownIntents: [
      row("shutdown", {
        ...identity,
        callId: "call",
        chapterId: "chapter",
        chapterRoomName: chapter.chapterRoomName,
        roomSid: chapter.roomSid,
        status: "COMPLETED",
        roomAbsentConfirmedAt: now,
      }),
    ],
    chapterSegments: [
      row("segment", {
        "chapter.chapterId": "chapter",
        chapter,
        recordingId: "recording",
        role: "child",
        source: "camera",
        participantSid: "PA_a",
        trackSid: "TR_a",
        segmentIndex: 0,
        open: false,
        startDispatched: true,
        observation: {
          phase: "stopped",
          egressId: "EG_a",
          objectKeyPrefix: prefix,
          outputPath: prefix + "-{egress_id}.mp4",
          objectKey: key,
          file: { sizeBytes: 300, durationMs: 50 },
        },
      }),
    ],
    chapterCaptureIntents: withIntent
      ? [
          row("intent", {
            chapterId: "chapter",
            recordingId: "recording",
            segmentId: "segment",
            writeUntil: now,
            "manifest.environment": "test",
            "manifest.objectKey": key,
            manifest: {
              ...identity,
              chapterId: "chapter",
              callId: "call",
              recordingId: "recording",
              segmentId: "segment",
              egressId: "EG_a",
              objectKey: key,
              expectation: { sizeBytes: 300, sha256 },
            },
          }),
        ]
      : [],
  });
  return { ctx: { db }, tables };
}

async function inventory({ ctx, tables }: ReturnType<typeof fixture>, time: number) {
  for (let i = 0; i < 24 && tables.chapterPurgeProgress?.[0]?.step !== "wait"; i++) {
    await reconcilePurge(ctx, "deletion", time);
  }
  expect(tables.chapterPurgeProgress[0].step).toBe("wait");
}

beforeEach(() => vi.stubEnv("APP_ENV", "test"));
afterEach(() => vi.unstubAllEnvs());

it("closes a late capture without creating a retention intent, job, or publication", async () => {
  const f = fixture(false);
  await inventory(f, now);
  const first = await claimPurge(f.ctx, "deletion", true, now);
  expect(first).toMatchObject({
    target: { kind: "capture_probe", sha256: null },
  });
  expect(await authorizePurge(f.ctx, first!.fence, null, now)).toBe(false);
  expect(await commitPurge(f.ctx, first!.fence, "absent", now)).toBe("stale");
  expect(await commitPurge(f.ctx, first!.fence, "provider_pending", now)).toBe("committed");
  expect(await commitPurge(f.ctx, first!.fence, "provider_pending", now)).toBe("duplicate");
  expect(await claimPurge(f.ctx, "deletion", true, now + 1999)).toBeNull();
  expect(await reconcilePurge(f.ctx, "deletion", now + 1999)).toBe("partial");
  await inventory(f, now + 2000);
  const second = await claimPurge(f.ctx, "deletion", true, now + 2000);
  expect(second!.fence.attempt).toBe(first!.fence.attempt + 1);
  expect(await commitPurge(f.ctx, first!.fence, "provider_final", now + 2000, sha256)).toBe(
    "stale",
  );
  expect(await commitPurge(f.ctx, second!.fence, "provider_final", now + 2000, sha256)).toBe(
    "committed",
  );
  expect(await commitPurge(f.ctx, second!.fence, "provider_final", now + 2000, sha256)).toBe(
    "duplicate",
  );
  expect(await authorizePurge(f.ctx, second!.fence, null, now + 2000)).toBe(false);
  expect(f.tables.chapters[0].status).toBe("DELETING");
  expect(f.tables.chapterCaptureIntents).toEqual([]);
  expect(f.tables.chapterRetentionJobs ?? []).toEqual([]);
  expect(f.tables.chapterReplayPublications ?? []).toEqual([]);
  const closure = await claimPurge(f.ctx, "deletion", true, now + 2000);
  expect(closure?.target).toMatchObject({ kind: "capture", sha256 });
  expect(await authorizePurge(f.ctx, closure!.fence, null, now + 2000)).toBe(true);
  expect(await commitPurge(f.ctx, closure!.fence, "deleted", now + 2000)).toBe("committed");
  for (let i = 0; i < 40; i++) await reconcilePurge(f.ctx, "deletion", now + 2001);
  expect(f.tables.chapters[0].status).toBe("DELETED");
  expect(
    f.tables.auditLogs.filter(({ action }) => action === "chapter.deletion.completed"),
  ).toHaveLength(1);
});

it("checks for late producer finality after a legacy capture target exhausted retries", async () => {
  const f = fixture(true);
  await inventory(f, now);
  const target = f.tables.chapterPurgeTargets.find(({ kind }) => kind === "capture")!;
  const probe = target.captureProbe as Claim["target"];
  await f.ctx.db.patch(target._id, {
    state: "open",
    capture: { ...probe, kind: "capture" },
    captureProbe: undefined,
  });
  const raw = (await claimPurge(f.ctx, "deletion", false, now))!;
  expect(await authorizePurge(f.ctx, raw.fence, null, now)).toBe(true);
  expect(await commitPurge(f.ctx, raw.fence, "absent", now)).toBe("committed");
  let clock = now;
  for (let attempt = 1; attempt <= 8; attempt++) {
    const claim = await claimPurge(f.ctx, "deletion", true, clock);
    expect(claim).toMatchObject({ fence: { attempt }, target: { kind: "capture" } });
    expect(await commitPurge(f.ctx, claim!.fence, "retryable", clock)).toBe("committed");
    clock += 1000 * 2 ** attempt;
  }
  await reconcilePurge(f.ctx, "deletion", clock);
  await inventory(f, clock);
  const recovered = await claimPurge(f.ctx, "deletion", true, clock);
  expect(recovered).toMatchObject({
    target: { kind: "capture_probe", sha256 },
  });
  expect(await commitPurge(f.ctx, recovered!.fence, "provider_final", clock, "ab".repeat(32))).toBe(
    "stale",
  );
  expect(await commitPurge(f.ctx, recovered!.fence, "provider_final", clock, sha256)).toBe(
    "committed",
  );
  for (let attempt = 1; attempt <= 8; attempt++) {
    const closure = await claimPurge(f.ctx, "deletion", true, clock);
    expect(closure).toMatchObject({
      fence: { attempt: recovered!.fence.attempt + attempt },
      target: { kind: "capture" },
    });
    expect(await commitPurge(f.ctx, closure!.fence, "retryable", clock)).toBe("committed");
    clock += 1000 * 2 ** attempt;
  }
  await reconcilePurge(f.ctx, "deletion", clock);
  await inventory(f, clock);
  expect(await claimPurge(f.ctx, "deletion", true, clock)).toBeNull();
  expect(await reconcilePurge(f.ctx, "deletion", clock)).toBe("partial");
});

it("backs off beyond eight pending checks and only accepts the current evidence fence", async () => {
  const f = fixture(false);
  await inventory(f, now);
  let clock = now;
  for (let attempt = 1; attempt <= 9; attempt++) {
    const probe = await claimPurge(f.ctx, "deletion", true, clock);
    expect(probe).toMatchObject({
      fence: { attempt },
      target: { kind: "capture_probe" },
    });
    expect(await commitPurge(f.ctx, probe!.fence, "provider_pending", clock)).toBe("committed");
    const next = clock + 1000 * 2 ** Math.min(attempt, 6);
    expect(await claimPurge(f.ctx, "deletion", true, next - 1)).toBeNull();
    clock = next;
  }
  const timedOut = (await claimPurge(f.ctx, "deletion", true, clock))!;
  clock += 60_000;
  expect(await commitPurge(f.ctx, timedOut.fence, "provider_final", clock, sha256)).toBe("stale");
  const current = (await claimPurge(f.ctx, "deletion", true, clock))!;
  expect(current.fence.attempt).toBe(timedOut.fence.attempt + 1);
  expect(await commitPurge(f.ctx, current.fence, "provider_final", clock, sha256)).toBe(
    "committed",
  );
});

it("preserves a late conflicting sibling source after finality is pinned", async () => {
  const f = fixture(false);
  await inventory(f, now);
  const probe = (await claimPurge(f.ctx, "deletion", true, now))!;
  expect(await commitPurge(f.ctx, probe.fence, "provider_final", now, sha256)).toBe("committed");
  const closure = (await claimPurge(f.ctx, "deletion", true, now))!;
  await f.ctx.db.insert("chapterCaptureIntents", {
    chapterId: "sibling",
    "manifest.environment": "test",
    "manifest.objectKey": key,
    manifest: { chapterId: "sibling" },
    writeUntil: now,
  });
  expect(await authorizePurge(f.ctx, closure.fence, null, now)).toBe(false);
  expect(await commitPurge(f.ctx, closure.fence, "deleted", now)).toBe("stale");
  expect(await reconcilePurge(f.ctx, "deletion", now)).toBe("partial");
  expect(f.tables.chapterCaptureIntents).toHaveLength(1);
  expect(f.tables.chapters[0].status).toBe("DELETING");
});
