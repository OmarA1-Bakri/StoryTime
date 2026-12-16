import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createInvitationFixture, type Database, type Row } from "./fixtures/invitationDb";

const { reconcilePurge } = await vi.importActual<{
  reconcilePurge(ctx: { db: Database }, id: string, now: number): Promise<string | null>;
}>("../../../convex/lib/chapterPurge");

const now = 1_000;
const scope = { environment: "test", familyId: "family", profileId: "profile" };
const usage = {
  tickets: 2,
  providerAccepted: 1,
  providerRejected: 0,
  unregistered: 0,
  unavailable: 0,
  foregroundAcks: 1,
  videoBytes: 512,
  captionsBytes: 32,
  thumbnailBytes: 0,
};

function transfer(index: number, overrides: Partial<Row> = {}): Row {
  return {
    _id: `transfer-${index}`,
    _creationTime: now + index,
    chapterId: "chapter",
    familyId: scope.familyId,
    environment: scope.environment,
    responseId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    deviceId: "device",
    grantDigest: "a".repeat(64),
    publicationId: "publication",
    resource: "video",
    maxBytes: 1_024,
    bytes: 512,
    final: index % 2 === 0,
    expiresAt: now + 60_000,
    ...overrides,
  };
}

function fixture(transfers: Row[] = [], deliveryUsage: typeof usage | null = usage) {
  return createInvitationFixture({
    chapters: [
      {
        _id: "chapter",
        ...scope,
        status: "DELETING",
        version: 3,
        updatedAt: now,
        ...(deliveryUsage && { deliveryUsage }),
      },
      { _id: "sibling", ...scope, status: "READY", deliveryUsage: usage },
    ],
    callSessions: [{ _id: "call", ...scope, chapterId: "chapter", open: false }],
    chapterDeletionRequests: [
      {
        _id: "deletion",
        ...scope,
        chapterId: "chapter",
        callId: "call",
        requestedByUserId: "adult",
        status: "purging",
        version: 2,
        updatedAt: now,
      },
    ],
    chapterPurgeProgress: [{ _id: "progress", deletionId: "deletion", step: "content" }],
    replayUsageTransfers: transfers,
  });
}

function reconcile(f: ReturnType<typeof fixture>, time: number) {
  return f.runMutation(() => reconcilePurge({ db: f.db }, "deletion", time));
}

beforeEach(() => vi.stubEnv("APP_ENV", "test"));
afterEach(() => vi.unstubAllEnvs());

it("uses exactly the fields declared by the replay transfer table", async () => {
  const { replayUsageTransfers } = await vi.importActual<{
    replayUsageTransfers: { validator: { fields: Record<string, unknown> } };
  }>("../../../convex/lib/replayUsageTables");
  const fields = Object.keys(replayUsageTransfers.validator.fields);
  expect(Object.keys(transfer(0)).sort()).toEqual([...fields, "_id", "_creationTime"].sort());
});

it("drains eight transfers, resumes the final transfer after restart, and clears counters once", async () => {
  const transfers = Array.from({ length: 9 }, (_, index) => transfer(index));
  const sibling = transfer(9, { chapterId: "sibling" });
  const f = fixture([...transfers, sibling]);
  expect(await reconcile(f, now + 1)).toBe("purging");
  expect(f.tables.replayUsageTransfers).toEqual([transfers[8], sibling]);
  expect(f.tables.chapters[0]).toMatchObject({
    status: "DELETING",
    version: 3,
    updatedAt: now,
  });
  expect(f.tables.auditLogs).toEqual([]);

  const restarted = createInvitationFixture(f.snapshot());
  expect(await reconcile(restarted, now + 2)).toBe("purging");
  expect(restarted.tables.replayUsageTransfers).toEqual([sibling]);
  expect(await reconcile(restarted, now + 3)).toBe("completed");
  expect(restarted.tables.chapters[0]).toMatchObject({
    status: "DELETED",
    version: 4,
    updatedAt: now + 3,
  });
  expect(restarted.tables.chapters[0]).not.toHaveProperty("deliveryUsage");
  expect(restarted.tables.chapters[1].deliveryUsage).toEqual(usage);
  expect(restarted.tables.callSessions).toEqual([]);
  expect(restarted.tables.chapterPurgeProgress).toEqual([]);
  expect(restarted.tables.auditLogs).toEqual([
    expect.objectContaining({ action: "chapter.deletion.completed", targetId: "chapter" }),
  ]);

  const completed = restarted.snapshot();
  expect(await reconcile(restarted, now + 4)).toBe("completed");
  expect(restarted.snapshot()).toEqual(completed);
});

it.each([null, usage])(
  "completes on the first content pass with no transfers (counters %j)",
  async (counts) => {
    const f = fixture([], counts);
    expect(await reconcile(f, now + 1)).toBe("completed");
    expect(f.tables.chapters[0]).not.toHaveProperty("deliveryUsage");
  },
);

it.each([{ familyId: "other-family" }, { environment: "development" }])(
  "holds the entire batch when a transfer has a conflicting scope %j",
  async (conflict) => {
    const transfers = [transfer(0), transfer(1, conflict)];
    const f = fixture(transfers);
    expect(await reconcile(f, now + 1)).toBe("partial");
    expect(f.tables.replayUsageTransfers).toEqual(transfers);
    expect(f.tables.chapters[0]).toMatchObject({ status: "DELETING", deliveryUsage: usage });
    expect(f.tables.auditLogs).toEqual([]);
  },
);

it("rolls back a partially erased batch and retries it", async () => {
  const f = fixture([transfer(0), transfer(1)]);
  const before = f.snapshot();
  const remove = f.db.delete;
  const failure = vi.spyOn(f.db, "delete").mockImplementation(async (id) => {
    if (id === "transfer-1") throw new Error("synthetic transfer delete failure");
    await remove(id);
  });
  await expect(reconcile(f, now + 1)).rejects.toThrow("synthetic transfer delete failure");
  expect(f.db.calls.delete).toContain("transfer-0");
  expect(f.snapshot()).toEqual(before);
  failure.mockRestore();
  expect(await reconcile(f, now + 2)).toBe("purging");
  expect(await reconcile(f, now + 3)).toBe("completed");
  expect(f.tables.replayUsageTransfers).toEqual([]);
  expect(f.tables.chapters[0]).not.toHaveProperty("deliveryUsage");
});

it("rolls back counter removal when writing the completion audit fails", async () => {
  const f = fixture();
  const before = f.snapshot();
  const insert = f.db.insert;
  const failure = vi.spyOn(f.db, "insert").mockImplementation(async (table, value) => {
    if (table === "auditLogs") throw new Error("synthetic audit write failure");
    return insert(table, value);
  });
  await expect(reconcile(f, now + 1)).rejects.toThrow("synthetic audit write failure");
  expect(f.snapshot()).toEqual(before);
  failure.mockRestore();
  expect(await reconcile(f, now + 2)).toBe("completed");
  expect(f.tables.chapters[0]).not.toHaveProperty("deliveryUsage");
});
