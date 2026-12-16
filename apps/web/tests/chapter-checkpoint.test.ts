import { afterEach, describe, expect, it, vi } from "vitest";
import type { TestContext } from "./fixtures/invitationDb";
import { setupRecordingTest } from "./fixtures/recordingDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    action: convex.actionGeneric,
    internalAction: convex.internalActionGeneric,
    internalMutation: convex.internalMutationGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

type Handler<Args> = { _handler: (ctx: TestContext, args: Args) => Promise<unknown> };
const { hardEnd, recoverDue } = await vi.importActual<{
  hardEnd: Handler<{ recordingId: string }>;
  recoverDue: Handler<Record<string, never>>;
}>("../../../convex/chapterTurns");

const hardLimit = 30 * 60_000;

async function interruptedRecording(status: "ACTIVE" | "RECONNECTING") {
  const fixture = await setupRecordingTest();
  const call = await fixture.claim();
  const callRow = fixture.db.tables.callSessions[0];
  const chapter = fixture.db.tables.chapters[0];
  const startedAt = Date.now();
  await fixture.db.db.patch(call.callId, {
    status,
    reconnect:
      status === "RECONNECTING"
        ? { startedAt: startedAt + hardLimit - 50, deadlineAt: startedAt + hardLimit + 500 }
        : undefined,
  });
  await fixture.db.db.patch(chapter._id, { status: "SETUP_IN_PROGRESS" });
  const recordingId = await fixture.db.db.insert("chapterRecordings", {
    schemaVersion: 1,
    callId: call.callId,
    chapterId: chapter._id,
    phase: "recording",
    version: 1,
    boundaryVersion: 1,
    startedAt,
    binding: { environment: "test" },
    activation: { status: "confirmed" },
  });
  const reload = () => fixture.db.db.get(recordingId);
  const currentCall = () => fixture.db.db.get(callRow._id);
  const currentChapter = () => fixture.db.db.get(chapter._id);
  return {
    fixture,
    recordingId,
    hardEndAt: startedAt + hardLimit,
    reload,
    currentCall,
    currentChapter,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("recording hard-end recovery", () => {
  it("recovers an elapsed hard end without a baton or scheduled delivery, including during reconnect", async () => {
    const { fixture, recordingId, hardEndAt, reload, currentCall, currentChapter } =
      await interruptedRecording("RECONNECTING");
    const run = () => fixture.invoke(recoverDue, fixture.internal, {});
    vi.setSystemTime(hardEndAt - 1);
    await run();
    expect(await reload()).toMatchObject({ phase: "recording", version: 1 });
    vi.setSystemTime(hardEndAt + 120);
    await run();
    await fixture.invoke(hardEnd, fixture.internal, { recordingId });
    await run();
    expect(await reload()).toMatchObject({
      phase: "stopping",
      version: 2,
      stopRequestedAt: hardEndAt + 120,
      revocation: { status: "pending" },
    });
    expect(await currentCall()).toMatchObject({ status: "ENDING" });
    expect(await currentChapter()).toMatchObject({ status: "FINALIZING" });
    expect(
      fixture.db.tables.auditLogs.filter((row) => row.action === "chapter_recording.hard_end"),
    ).toHaveLength(1);
  });

  it("keeps a deleting chapter out of the timed story transition", async () => {
    const { fixture, hardEndAt, currentChapter } = await interruptedRecording("ACTIVE");
    const chapter = await currentChapter();
    await fixture.db.db.patch(chapter!._id, { status: "DELETING" });
    vi.setSystemTime(hardEndAt);
    await fixture.invoke(recoverDue, fixture.internal, {});
    expect(await currentChapter()).toMatchObject({ status: "DELETING", version: chapter!.version });
    expect(
      fixture.db.tables.auditLogs.filter((row) => row.action === "chapter_recording.hard_end"),
    ).toHaveLength(0);
  });
});
