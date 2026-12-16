import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ISSUED_AT, type Row } from "./fixtures/invitationDb";
import {
  activeFamily,
  createVaultReconciliationDb,
  replay,
  type RecountFence,
} from "./fixtures/vaultReconciliationDb";

vi.mock("./_generated/server", async () => {
  const { internalMutationGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internalMutation: internalMutationGeneric };
});

type Fixture = ReturnType<typeof createVaultReconciliationDb>;
type Handler<Args, Result> = {
  _handler(ctx: Fixture["ctx"], args: Args): Promise<Result> | Result;
};
const handlers = await vi.importActual<{
  discover: Handler<Record<string, never>, number>;
  dispatch: Handler<Record<string, never>, number>;
  advance: Handler<RecountFence, string>;
}>("../../../convex/vaultReconciliation");
const writes = await vi.importActual<{
  noteVaultInsert(ctx: Fixture["ctx"], row: Row, now: number): Promise<void>;
  noteVaultRemoval(ctx: Fixture["ctx"], rows: Row[], now: number): Promise<void>;
}>("../../../convex/lib/vaultInventory");

const tick = 60_000;
const replays = (count: number) =>
  Array.from({ length: count }, (_, i) => replay(i, { modern: i % 2 === 0 })).reverse();

function at(now: number) {
  vi.setSystemTime(now);
}

function discover(f: Fixture) {
  return f.runMutation(async () => handlers.discover._handler(f.ctx, {}));
}

function dispatch(f: Fixture) {
  return f.runMutation(async () => handlers.dispatch._handler(f.ctx, {}));
}

function advance(f: Fixture, fence = f.latestFence()) {
  return f.runMutation(async () => handlers.advance._handler(f.ctx, fence));
}

async function nextPage(f: Fixture, now = Date.now() + tick, familyId = "family") {
  at(now);
  expect(await dispatch(f)).toBeGreaterThan(0);
  return advance(f, f.latestFence(f.jobFor(familyId)?._id));
}

describe("periodic Vault reconciliation", () => {
  beforeEach(() => {
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("STORYTIME_PRIVACY_EXPORT_POLICY", "");
    vi.useFakeTimers();
    at(ISSUED_AT);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("publishes exact mixed bytes only after all bounded pages, including a short first page", async () => {
    const f = createVaultReconciliationDb({
      families: [activeFamily("family", 1), activeFamily("empty", 2)],
      chapterReplayPublications: [
        ...replays(251),
        replay(0, { environment: "development" }),
        replay(0, { familyId: "unrelated" }),
      ],
      jobs: [
        {
          _id: "export",
          kind: "PRIVACY_EXPORT",
          status: "QUEUED",
          environment: "test",
          idempotencyKey: "reconcile-storage:test:family",
          notBefore: 0,
        },
      ],
    });
    expect(await discover(f)).toBe(2);
    expect(await Promise.all([dispatch(f), dispatch(f)])).toEqual([2, 0]);
    const first = f.latestFence(f.jobFor("family")?._id);
    f.shortenNextPublicationPage();
    expect(await Promise.all([advance(f, first), advance(f, first)])).toEqual(["pending", "stale"]);
    expect(f.inventoryFor("family")).not.toHaveProperty("snapshot");
    expect(f.inventoryFor("empty")).toBeUndefined();
    expect(await advance(f, f.latestFence(f.jobFor("empty")?._id))).toBe("complete");
    expect(f.inventoryFor("empty")?.snapshot).toEqual({
      generation: 0,
      usedBytes: 0,
      calculatedAt: ISSUED_AT,
    });

    for (let page = 0; page < 7; page++) {
      expect(await nextPage(f)).toBe("pending");
      expect(f.inventoryFor("family")).not.toHaveProperty("snapshot");
    }
    expect(await nextPage(f)).toBe("complete");
    expect(f.inventoryFor("family")?.snapshot).toEqual({
      generation: 0,
      usedBytes: 126 * 150 + 125 * 120,
      calculatedAt: Date.now(),
    });
    expect(f.tables.vaultReconciliationProgress).toEqual([]);
    expect(f.inventoryFor("family", "development")).toBeUndefined();
    expect(f.inventoryFor("unrelated")).toBeUndefined();
    expect(f.tables.jobs.find((job) => job._id === "export")?.status).toBe("QUEUED");
    expect(
      f.pages.filter(({ table }) => table === "chapterReplayPublications").map(({ size }) => size),
    ).toEqual([1, 0, 32, 32, 32, 32, 32, 32, 32, 26]);
  });

  it.each(["insertion", "removal"] as const)(
    "discards a claimed page when a concurrent %s fences it",
    async (change) => {
      const seed = replays(34);
      const f = createVaultReconciliationDb({ chapterReplayPublications: seed });
      await discover(f);
      expect(await nextPage(f, ISSUED_AT)).toBe("pending");
      at(ISSUED_AT + tick);
      expect(await dispatch(f)).toBe(1);
      const stale = f.latestFence();
      await f.runMutation(async () => {
        if (change === "removal") {
          const row = seed[0];
          await writes.noteVaultRemoval(f.ctx, [row], Date.now());
          await f.db.delete(row._id);
        } else {
          const row = replay(34, { modern: true });
          const id = await f.db.insert("chapterReplayPublications", row);
          const publication = await f.db.get(id);
          if (!publication) throw new Error("missing synthetic publication");
          await writes.noteVaultInsert(f.ctx, publication, Date.now());
        }
      });
      expect(await advance(f, stale)).toBe("retry_wait");
      expect(await advance(f, stale)).toBe("stale");
      expect(f.inventoryFor("family")).not.toHaveProperty("snapshot");
      expect(f.tables.vaultReconciliationProgress).toEqual([]);
      expect(await nextPage(f)).toBe("pending");
      expect(await nextPage(f)).toBe("complete");
      expect(f.inventoryFor("family")?.snapshot).toMatchObject({
        generation: 1,
        usedBytes: 17 * 270 + (change === "insertion" ? 150 : -120),
      });
    },
  );

  it("recovers an expired delivery from the last committed cursor and rejects its old lease", async () => {
    const f = createVaultReconciliationDb({ chapterReplayPublications: replays(34) });
    await discover(f);
    expect(await nextPage(f, ISSUED_AT)).toBe("pending");
    const progress = structuredClone(f.tables.vaultReconciliationProgress);
    at(ISSUED_AT + tick);
    expect(await dispatch(f)).toBe(1);
    const oldLease = f.latestFence();
    expect(f.jobFor("family")?.lease).toMatchObject({ heartbeatAt: Date.now(), phase: "starting" });
    f.failNextPublicationPage();
    await expect(advance(f, oldLease)).rejects.toThrow("synthetic page failure");
    expect(f.tables.vaultReconciliationProgress).toEqual(progress);
    expect(await dispatch(f)).toBe(0);
    at(ISSUED_AT + 3 * tick);
    expect(await advance(f, oldLease)).toBe("stale");
    expect(await dispatch(f)).toBe(0);
    expect(f.jobFor("family")).toMatchObject({
      status: "RETRY_WAIT",
      attempt: 1,
      notBefore: ISSUED_AT + 4 * tick,
    });
    expect(await nextPage(f)).toBe("complete");
    expect(await advance(f, oldLease)).toBe("stale");
    expect(
      f.pages.filter(({ table }) => table === "chapterReplayPublications").map(({ size }) => size),
    ).toEqual([32, 2]);
  });

  it("dead-letters repeated lease losses and makes the partition eligible for a future sweep", async () => {
    const f = createVaultReconciliationDb();
    await discover(f);
    for (let attempt = 1; attempt <= 4; attempt++) {
      at(Number(f.jobFor("family")?.notBefore));
      expect(await dispatch(f)).toBe(1);
      at(Date.now() + 2 * tick);
      expect(await dispatch(f)).toBe(0);
      expect(f.jobFor("family")).toMatchObject({
        attempt,
        status: attempt === 4 ? "DEAD_LETTER" : "RETRY_WAIT",
      });
    }
    expect(await discover(f)).toBe(0);
    at(Number(f.jobFor("family")?.notBefore));
    expect(await discover(f)).toBe(1);
    expect(await nextPage(f, Date.now())).toBe("complete");
    expect(f.jobFor("family")).toMatchObject({ status: "COMPLETE" });
  });

  it.each(["malformed", "duplicate", "overflow"] as const)(
    "invalidates a same-generation snapshot for late %s",
    async (reason) => {
      const publications = replays(33);
      if (reason === "duplicate") publications[0].chapterId = publications[1].chapterId;
      if (reason === "malformed") publications[0].video = { objectKey: "invalid" };
      const f = createVaultReconciliationDb({
        chapterReplayPublications: publications,
        vaultInventories: [
          {
            _id: "initialized",
            schemaVersion: 1,
            familyId: "family",
            environment: "test",
            generation: 10,
            snapshot: { generation: 10, usedBytes: 42, calculatedAt: ISSUED_AT },
          },
        ],
      });
      await discover(f);
      expect(await nextPage(f, ISSUED_AT)).toBe("pending");
      expect(f.inventoryFor("family")?.snapshot).toMatchObject({ usedBytes: 42 });
      if (reason === "overflow") {
        await f.db.patch(f.tables.vaultReconciliationProgress[0]._id, {
          usedBytes: Number.MAX_SAFE_INTEGER - 100,
        });
      }
      expect(await nextPage(f)).toBe("invalid_publication");
      expect(f.inventoryFor("family")).not.toHaveProperty("snapshot");
      expect(f.tables.vaultReconciliationProgress).toEqual([]);
      expect(f.jobFor("family")).toMatchObject({ status: "DEAD_LETTER" });
    },
  );

  it("discovers active families across a wrap and gives older due jobs priority over continuation pages", async () => {
    const families = Array.from({ length: 20 }, (_, i) => activeFamily(`family-${i}`, i + 1));
    const f = createVaultReconciliationDb({
      families: [
        ...families,
        { ...activeFamily("deleted", 0), status: "deleted" },
        { ...activeFamily("reactivated", 0), status: "deleting" },
      ],
      chapterReplayPublications: Array.from({ length: 34 }, (_, i) =>
        replay(i, { familyId: "family-0" }),
      ),
    });
    expect(await discover(f)).toBe(16);
    expect(f.tables.vaultReconciliationSweeps[0].cursor).toEqual(expect.any(String));
    expect(await dispatch(f)).toBe(8);
    const first = f.latestFence(f.jobFor("family-0")?._id);
    expect(await advance(f, first)).toBe("pending");
    await f.db.patch("reactivated", { status: "active" });
    expect(await discover(f)).toBe(4);
    expect(f.tables.vaultReconciliationSweeps[0].cursor).toBeNull();
    expect(await discover(f)).toBe(1);
    expect(f.jobFor("reactivated")).toBeDefined();
    expect(f.jobFor("deleted")).toBeUndefined();
    at(ISSUED_AT + 1);
    expect(await dispatch(f)).toBe(8);
    expect(f.latestFence(f.jobFor("family-0")?._id)).toEqual(first);
    expect(f.jobFor("family-15")?.status).toBe("CLAIMED");
  });

  it("cancels inactive families and checks trusted environment again at delivery", async () => {
    const f = createVaultReconciliationDb();
    vi.stubEnv("APP_ENV", "production");
    expect(await discover(f)).toBe(0);
    expect(await dispatch(f)).toBe(0);
    vi.stubEnv("APP_ENV", "test");
    expect(await discover(f)).toBe(1);
    expect(await dispatch(f)).toBe(1);
    const fence = f.latestFence();
    vi.stubEnv("APP_ENV", "development");
    expect(await advance(f, fence)).toBe("stale");
    vi.stubEnv("APP_ENV", "test");
    await f.db.patch("family", { status: "deleting" });
    expect(await advance(f, fence)).toBe("cancelled");
    expect(f.tables.vaultInventories).toEqual([]);
    expect(f.jobFor("family")?.status).toBe("CANCELLED");
  });

  it("rejects ambiguous inventory without scanning or replacing either generation", async () => {
    const f = createVaultReconciliationDb({
      vaultInventories: [2, 3].map((generation) => ({
        _id: `inventory-${generation}`,
        familyId: "family",
        environment: "test",
        schemaVersion: 1,
        generation,
        snapshot: { generation, usedBytes: 10, calculatedAt: ISSUED_AT },
      })),
    });
    await discover(f);
    expect(await nextPage(f, ISSUED_AT)).toBe("invalid_inventory");
    expect(f.pages.map(({ table }) => table)).toEqual(["families"]);
    expect(f.tables.vaultInventories.map(({ generation }) => generation)).toEqual([2, 3]);
    expect(f.tables.vaultInventories.every((row) => row.snapshot === undefined)).toBe(true);
  });
});
