import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReplayMutationLedger } from "./ReplayMutationLedger";
import { SqliteReplayMutationStore } from "./SqliteReplayMutationStore";

const address = { namespace: "test:replays", key: "private/replay" };
const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
const storageError = "PRIVATE_REPLAY_STORAGE_ERROR";
let directory: string;
let path: string;
let close: Array<() => void>;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "storytime-replay-mutations-"));
  path = join(directory, "ledger.db");
  close = [];
});

afterEach(() => {
  for (const dispose of close.reverse()) dispose();
  rmSync(directory, { recursive: true });
});

function openStore() {
  const store = SqliteReplayMutationStore.open(path);
  close.push(() => store.close());
  return store;
}

function inspectDb() {
  const db = new DatabaseSync(path);
  close.push(() => db.close());
  return db;
}

function runWorker(code: string) {
  const child = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "--eval",
      `import { ReplayMutationLedger } from ${JSON.stringify(new URL("./ReplayMutationLedger.ts", import.meta.url).href)};
       import { SqliteReplayMutationStore } from ${JSON.stringify(new URL("./SqliteReplayMutationStore.ts", import.meta.url).href)};
       const store = SqliteReplayMutationStore.open(process.argv[1]);
       const ledger = new ReplayMutationLedger(store);
       const address = ${JSON.stringify(address)};
       ${code}`,
      path,
    ],
    { encoding: "utf8", timeout: 10_000, windowsHide: true },
  );
  if (child.error) throw child.error;
  return child;
}

describe("SqliteReplayMutationStore", () => {
  it("requires explicit provisioning and never creates a missing file during reopen", () => {
    expect(() => SqliteReplayMutationStore.open(path)).toThrow(storageError);
    expect(existsSync(path)).toBe(false);
    expect(() => SqliteReplayMutationStore.open(":memory:")).toThrow(storageError);
    expect(() => SqliteReplayMutationStore.provision(":memory:")).toThrow(storageError);
    SqliteReplayMutationStore.provision(path);
    expect(() => SqliteReplayMutationStore.provision(path)).toThrow(storageError);
    openStore();
  });

  it("rejects a foreign, empty, truncated or unknown-version database", () => {
    writeFileSync(path, "");
    expect(() => SqliteReplayMutationStore.open(path)).toThrow(storageError);
    writeFileSync(path, "not a SQLite database");
    expect(() => SqliteReplayMutationStore.open(path)).toThrow(storageError);
    rmSync(path);
    const foreign = new DatabaseSync(path);
    foreign.exec("CREATE TABLE unrelated (value TEXT)");
    foreign.close();
    expect(() => SqliteReplayMutationStore.open(path)).toThrow(storageError);
    rmSync(path);
    SqliteReplayMutationStore.provision(path);
    inspectDb().exec("PRAGMA user_version = 2");
    expect(() => SqliteReplayMutationStore.open(path)).toThrow(storageError);
  });

  it("preserves a committed admission after abrupt exit, then persists the fence and settlement across restarts", async () => {
    SqliteReplayMutationStore.provision(path);
    const admission = runWorker(`
      await ledger.runWrite(address, () => process.exit(41));
    `);
    expect(admission.status, admission.stderr).toBe(41);

    const fence = runWorker(`
      const admitted = await ledger.read(address);
      if (admitted.revision !== 1 || admitted.fenced || admitted.pending.length !== 1) process.exit(42);
      const fenced = await ledger.fence(address, admitted.revision);
      if (!fenced?.fenced) process.exit(43);
      process.exit(44);
    `);
    expect(fence.status, fence.stderr).toBe(44);

    const settlement = runWorker(`
      const fenced = await ledger.read(address);
      if (fenced.revision !== 2 || !fenced.fenced || fenced.pending.length !== 1) process.exit(45);
      const attempt = { ...address, attemptId: fenced.pending[0] };
      if (await ledger.reconcileWrite(attempt, async () => null)) process.exit(46);
      if (!(await ledger.reconcileWrite(attempt, async (proven) => ({ ...proven, outcome: "not_committed" })))) process.exit(47);
      process.exit(48);
    `);
    expect(settlement.status, settlement.stderr).toBe(48);

    const ledger = new ReplayMutationLedger(openStore());
    await expect(ledger.read(address)).resolves.toEqual({ revision: 3, fenced: true, pending: [] });
    const submit = vi.fn();
    await expect(ledger.runWrite(address, submit)).resolves.toEqual({ status: "fenced" });
    expect(submit).not.toHaveBeenCalled();
  }, 35_000);

  it("compares competing revisions across independent connections and isolates namespaces and keys", async () => {
    SqliteReplayMutationStore.provision(path);
    const first = new ReplayMutationLedger(openStore());
    const second = new ReplayMutationLedger(openStore());
    const observed = await second.read(address);
    await expect(first.runWrite(address, async () => "receipt")).resolves.toEqual({
      status: "settled",
      receipt: "receipt",
    });
    await expect(second.fence(address, observed.revision)).resolves.toBeNull();
    const revision = (await second.read(address)).revision;
    await expect(
      Promise.all([first.fence(address, revision), second.fence(address, revision)]),
    ).resolves.toEqual([{ revision: 3, fenced: true, pending: [] }, null]);
    for (const other of [
      { ...address, namespace: "other:replays" },
      { ...address, key: "private/other" },
    ]) {
      await expect(second.read(other)).resolves.toEqual({
        revision: 0,
        fenced: false,
        pending: [],
      });
      await expect(second.runWrite(other, async () => "independent")).resolves.toMatchObject({
        status: "settled",
      });
    }
    await expect(first.read(address)).resolves.toEqual({ revision: 3, fenced: true, pending: [] });
  });

  it("rolls back callback failures and invalid revisions without reopening a fence", async () => {
    SqliteReplayMutationStore.provision(path);
    const store = openStore();
    const other = new ReplayMutationLedger(openStore());
    await expect(other.fence(address, 0)).resolves.toEqual({
      revision: 1,
      fenced: true,
      pending: [],
    });
    await expect(
      store.transact(address, () => {
        throw new Error("synthetic transition failure");
      }),
    ).rejects.toThrow("synthetic transition failure");
    for (const next of [
      { revision: 1, fenced: true, pending: [] },
      { revision: 2, fenced: false, pending: [] },
      { revision: 2, fenced: true, pending: [randomUUID()] },
      { revision: 3, fenced: true, pending: [] },
    ]) {
      await expect(store.transact(address, () => ({ result: true, next }))).rejects.toThrow(
        storageError,
      );
    }
    await expect(other.read(address)).resolves.toEqual({ revision: 1, fenced: true, pending: [] });
    await expect(other.fence({ ...address, key: "after/rollback" }, 0)).resolves.toMatchObject({
      fenced: true,
    });
  });

  it("rolls back an unacknowledged write when a held reader prevents commit", async () => {
    SqliteReplayMutationStore.provision(path);
    const ledger = new ReplayMutationLedger(openStore());
    const reader = inspectDb();
    reader.exec("BEGIN; SELECT * FROM replay_mutations");
    try {
      await expect(ledger.fence(address, 0)).rejects.toThrow(storageError);
      expect(reader.prepare("SELECT count(*) AS count FROM replay_mutations").get()?.count).toBe(0);
    } finally {
      reader.exec("ROLLBACK");
    }
    await expect(ledger.read(address)).resolves.toEqual({
      revision: 0,
      fenced: false,
      pending: [],
    });
    await expect(ledger.fence(address, 0)).resolves.toMatchObject({ fenced: true });
  });

  const duplicate = randomUUID();
  it.each([
    ["invalid JSON", "{"],
    ["non-array", "{}"],
    ["invalid attempt ID", '["invalid"]'],
    ["duplicate attempt ID", JSON.stringify([duplicate, duplicate])],
    ["too many attempts", JSON.stringify(Array.from({ length: 33 }, () => randomUUID()))],
  ])("fails closed on %s in stored state", async (_name, pending) => {
    SqliteReplayMutationStore.provision(path);
    const ledger = new ReplayMutationLedger(openStore());
    const db = inspectDb();
    db.prepare("INSERT INTO replay_mutations VALUES (?, ?, 40, 0, ?)").run(
      address.namespace,
      address.key,
      pending,
    );
    expect(() => SqliteReplayMutationStore.open(path)).toThrow(storageError);
    const submit = vi.fn();
    await expect(ledger.runWrite(address, submit)).rejects.toThrow(storageError);
    expect(submit).not.toHaveBeenCalled();
  });

  it("does not materialize missing records or rewrite existing records for no-op reads", async () => {
    SqliteReplayMutationStore.provision(path);
    const ledger = new ReplayMutationLedger(openStore());
    const observer = inspectDb();
    const version = () => observer.prepare("PRAGMA data_version").get()?.data_version;
    const beforeRead = version();
    await ledger.read(address);
    expect(version()).toBe(beforeRead);
    expect(observer.prepare("SELECT count(*) AS count FROM replay_mutations").get()?.count).toBe(0);
    const fence = await ledger.fence(address, 0);
    const afterWrite = version();
    expect(afterWrite).not.toBe(beforeRead);
    await expect(ledger.read(address)).resolves.toEqual(fence);
    await expect(ledger.fence(address, 1)).resolves.toEqual(fence);
    expect(version()).toBe(afterWrite);
  });
});
