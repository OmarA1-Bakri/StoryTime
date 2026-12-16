import { describe, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  ISSUED_AT,
  type Database,
  type Row,
} from "./fixtures/invitationDb";

const { noteVaultInsert, noteVaultRemoval } = await vi.importActual<{
  noteVaultInsert(ctx: { db: Database }, row: Row, now: number): Promise<void>;
  noteVaultRemoval(ctx: { db: Database }, rows: readonly Row[], now: number): Promise<void>;
}>("../../../convex/lib/vaultInventory");

const scope = { familyId: "family", environment: "test" };
const changedAt = ISSUED_AT + 5;

function object(objectKey: string, sizeBytes: number) {
  return { objectKey, sizeBytes, objectVersion: "synthetic-version", sha256: "a".repeat(64) };
}

function replay(chapterId: string, schemaVersion: 1 | 2 = 1) {
  const prefix = `replays/test/${chapterId}`;
  return {
    _id: `publication-${chapterId}`,
    chapterId,
    ...scope,
    schemaVersion,
    video: object(`${prefix}/replay.mp4`, 100),
    captions: object(`${prefix}/captions.vtt`, 20),
    ...(schemaVersion === 2 ? { thumbnail: object(`${prefix}/thumbnail.jpg`, 30) } : {}),
  };
}

function snapshot(generation: number, usedBytes: number, calculatedAt = ISSUED_AT) {
  return { generation, usedBytes, calculatedAt };
}

function inventory(generation: number, committed = snapshot(generation, 120)): Row {
  return { _id: "inventory", ...scope, schemaVersion: 1, generation, snapshot: committed };
}

function fixture(rows: Row[], inventories: Row[] = []) {
  return createInvitationFixture({
    chapterReplayPublications: rows,
    vaultInventories: inventories,
  });
}

async function erase(f: ReturnType<typeof fixture>, rows: readonly Row[]) {
  await f.runMutation(async () => {
    await noteVaultRemoval(f, rows, changedAt);
    for (const row of rows) await f.db.delete(row._id);
  });
}

describe("Vault inventory revisions", () => {
  it("fences cold writes and ignores empty batches without creating a total", async () => {
    const row = replay("first");
    const f = fixture([row]);
    await noteVaultRemoval(f, [], ISSUED_AT);
    expect(f.tables.vaultInventories).toEqual([]);

    await noteVaultInsert(f, row, ISSUED_AT);
    expect(f.tables.vaultInventories).toEqual([
      {
        _id: expect.any(String),
        _creationTime: expect.any(Number),
        ...scope,
        schemaVersion: 1,
        generation: 1,
      },
    ]);
    await erase(f, [row]);
    expect(f.tables.vaultInventories[0]).toMatchObject({ generation: 2 });
    expect(f.tables.vaultInventories[0]).not.toHaveProperty("snapshot");
  });

  it("creates a cold fence when deletion is the first observed change", async () => {
    const row = replay("first");
    const f = fixture([row]);
    await erase(f, [row]);
    expect(f.tables.chapterReplayPublications).toEqual([]);
    expect(f.tables.vaultInventories[0]).toMatchObject({ ...scope, generation: 1 });
    expect(f.tables.vaultInventories[0]).not.toHaveProperty("snapshot");
  });

  it("applies mixed v1/v2 bytes and advances once for a nonempty batch", async () => {
    const legacy = replay("legacy");
    const modern = replay("modern", 2);
    const f = fixture([legacy], [inventory(8)]);

    await f.runMutation(async () => {
      const { _id, ...values } = modern;
      const id = await f.db.insert("chapterReplayPublications", values);
      await noteVaultInsert(f, { ...modern, _id: id }, changedAt);
    });
    expect(f.tables.vaultInventories[0]).toMatchObject({
      generation: 9,
      snapshot: snapshot(9, 270, changedAt),
    });

    await erase(f, f.tables.chapterReplayPublications.slice());
    expect(f.tables.chapterReplayPublications).toEqual([]);
    expect(f.tables.vaultInventories[0]).toMatchObject({
      generation: 10,
      snapshot: snapshot(10, 0, changedAt),
    });
    await erase(f, []);
    expect(f.tables.vaultInventories[0].generation).toBe(10);
  });

  it("partitions removal and exact chapter checks by family and environment", async () => {
    const first = replay("shared");
    const otherEnvironment = { ...first, _id: "dev-publication", environment: "development" };
    const otherFamily = { ...first, _id: "foreign-publication", familyId: "other-family" };
    const f = fixture(
      [first, otherEnvironment, otherFamily],
      [
        inventory(1),
        { ...inventory(2), _id: "dev-inventory", environment: "development" },
        { ...inventory(3), _id: "foreign-inventory", familyId: "other-family" },
      ],
    );

    await erase(f, [first, otherEnvironment]);
    expect(f.tables.chapterReplayPublications).toEqual([otherFamily]);
    expect(f.tables.vaultInventories).toEqual([
      inventory(2, snapshot(2, 0, changedAt)),
      {
        ...inventory(3, snapshot(3, 0, changedAt)),
        _id: "dev-inventory",
        environment: "development",
      },
      { ...inventory(3), _id: "foreign-inventory", familyId: "other-family" },
    ]);
  });

  it.each([
    ["stale snapshot", snapshot(2, 120)],
    ["unsafe snapshot bytes", snapshot(3, Number.MAX_SAFE_INTEGER + 1)],
    ["negative snapshot bytes", snapshot(3, -1)],
    ["invalid snapshot time", snapshot(3, Number.NaN)],
    ["unsafe sum", snapshot(3, Number.MAX_SAFE_INTEGER)],
  ])("clears %s and fences the old generation", async (_label, committed) => {
    const row = replay("first");
    const f = fixture([row], [inventory(3, committed)]);
    await noteVaultInsert(f, row, changedAt);
    expect(f.tables.vaultInventories[0]).toMatchObject({ generation: 4 });
    expect(f.tables.vaultInventories[0]).not.toHaveProperty("snapshot");
  });

  it.each([
    ["malformed reference", { ...replay("first"), video: { sizeBytes: 100 } }],
    [
      "out-of-range reference size",
      { ...replay("first"), video: object("private/video", Number.MAX_SAFE_INTEGER) },
    ],
    [
      "mismatched thumbnail",
      { ...replay("first", 2), thumbnail: object("other/thumbnail.jpg", 30) },
    ],
    ["underflow", replay("first", 2)],
  ])("permits removal with %s and requires a new verified snapshot", async (_label, row) => {
    const f = fixture([row], [inventory(3)]);
    await erase(f, [row]);
    expect(f.tables.chapterReplayPublications).toEqual([]);
    expect(f.tables.vaultInventories[0]).toMatchObject({ generation: 4 });
    expect(f.tables.vaultInventories[0]).not.toHaveProperty("snapshot");

    const next = replay("after-purge");
    f.tables.chapterReplayPublications.push(next);
    await noteVaultInsert(f, next, changedAt);
    expect(f.tables.vaultInventories[0]).toMatchObject({ generation: 5 });
    expect(f.tables.vaultInventories[0]).not.toHaveProperty("snapshot");

    // Model a subsequent full recount committing at the current fence.
    await f.db.patch("inventory", { snapshot: snapshot(5, 120, changedAt) });
    await erase(f, [next]);
    expect(f.tables.vaultInventories[0]).toMatchObject({
      generation: 6,
      snapshot: snapshot(6, 0, changedAt),
    });
  });

  it("invalidates duplicate chapter membership on both insert and delete", async () => {
    const first = replay("duplicate");
    const second = { ...first, _id: "duplicate-publication" };
    const f = fixture([first, second], [inventory(1)]);
    const duplicate = fixture([first, second], [inventory(1, snapshot(1, 240))]);
    await noteVaultInsert(f, second, changedAt);
    await erase(duplicate, [second]);
    for (const { tables } of [f, duplicate]) {
      expect(tables.vaultInventories[0]).toMatchObject({ generation: 2 });
      expect(tables.vaultInventories[0]).not.toHaveProperty("snapshot");
    }
    expect(duplicate.tables.chapterReplayPublications).toEqual([first]);
  });

  it("rejects repeated input and mismatched persisted identities", async () => {
    const row = replay("first");
    const repeated = fixture([row], [inventory(1, snapshot(1, 240))]);
    const mismatch = fixture([row], [inventory(1)]);
    await noteVaultRemoval(repeated, [row, row], changedAt);
    await noteVaultRemoval(mismatch, [{ ...row, _id: "missing" }], changedAt);
    for (const { tables } of [repeated, mismatch]) {
      expect(tables.vaultInventories[0]).toMatchObject({ generation: 2 });
      expect(tables.vaultInventories[0]).not.toHaveProperty("snapshot");
    }
  });

  it("invalidates ambiguous singleton rows without interrupting erasure", async () => {
    const row = replay("first");
    const f = fixture([row], [inventory(1), { ...inventory(5), _id: "duplicate-inventory" }]);
    await erase(f, [row]);
    expect(f.tables.chapterReplayPublications).toEqual([]);
    expect(f.tables.vaultInventories.map((row) => row.generation)).toEqual([2, 6]);
    for (const row of f.tables.vaultInventories) expect(row).not.toHaveProperty("snapshot");
  });

  it("invalidates the snapshot and fences the last safe generation on overflow", async () => {
    const row = replay("first");
    const f = fixture([row], [inventory(Number.MAX_SAFE_INTEGER)]);
    await erase(f, [row]);
    expect(f.tables.chapterReplayPublications).toEqual([]);
    expect(f.tables.vaultInventories[0]).toMatchObject({ generation: Number.MAX_SAFE_INTEGER + 1 });
    expect(f.tables.vaultInventories[0]).not.toHaveProperty("snapshot");
  });
});
