import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi, it, expect, beforeEach, afterEach } from "vitest";
import { bootWorker } from "./index";
import { runChapterCompositionLoop } from "./jobs/chapterComposition";
import { runChapterPurgeLoop } from "./jobs/chapterPurge";
import { SqliteReplayMutationStore } from "./providers/storage/SqliteReplayMutationStore";
import { CoordinatedR2ReplayStorage } from "./providers/storage/CoordinatedR2ReplayStorage";

vi.mock("./jobs/chapterComposition", () => ({ runChapterCompositionLoop: vi.fn() }));
vi.mock("./jobs/chapterPurge", () => ({ runChapterPurgeLoop: vi.fn() }));

let root: string;
let path: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hosted-replay-"));
  path = join(root, "ledger.db");
  const env = {
    APP_ENV: "test",
    NODE_ENV: "test",
    CONVEX_SITE_URL: "https://synthetic.convex.site",
    STORYTIME_HOSTED_REPLAY: "isolated-preview",
    STORYTIME_CHAPTER_COMPOSITION: "1",
    STORYTIME_CHAPTER_PURGE: "1",
    STORYTIME_REPLAY_MUTATION_URL: "https://mutation.invalid",
    STORYTIME_REPLAY_MUTATION_KEY: "a".repeat(64),
    STORYTIME_REPLAY_LEDGER_PATH: path,
    CHAPTER_COMPOSITION_WORKER_SECRET: "b".repeat(64),
    CHAPTER_PURGE_WORKER_SECRET: "c".repeat(64),
    CHAPTER_COMPOSITION_SCRATCH_ROOT: root,
    CHAPTER_COMPOSITION_FONT_PATH: join(root, "font.ttf"),
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  rmSync(root, { recursive: true, force: true });
});

it("boots both loops with one coordinated store and closes it on shutdown", async () => {
  SqliteReplayMutationStore.provision(path);
  const close = vi.spyOn(SqliteReplayMutationStore.prototype, "close");
  try {
    await bootWorker({ fetchRequest: vi.fn() });
    const storage = vi.mocked(runChapterCompositionLoop).mock.calls[0]![0].storage;
    expect(storage).toBeInstanceOf(CoordinatedR2ReplayStorage);
    expect(vi.mocked(runChapterPurgeLoop).mock.calls[0]![0].storage).toBe(storage);
    expect(vi.mocked(runChapterPurgeLoop).mock.calls[0]![0].captureClosure).toBeUndefined();
    expect(close).toHaveBeenCalledOnce();
  } finally {
    close.mockRestore();
  }
});

it("never initializes a missing database", () => {
  expect(() => bootWorker()).toThrow("PRIVATE_REPLAY_STORAGE_ERROR");
  expect(existsSync(path)).toBe(false);
});

it.each([
  ["APP_ENV", "production"],
  ["NODE_ENV", "production"],
  ["STORYTIME_HOSTED_REPLAY", undefined],
  ["STORYTIME_REPLAY_MUTATION_URL", "http://localhost"],
  ["STORYTIME_REPLAY_MUTATION_KEY", undefined],
  ["STORYTIME_REPLAY_LEDGER_PATH", "relative"],
  ["CONVEX_SITE_URL", "http://localhost:3211"],
  ["STORYTIME_REPLAY_ROOT", "local"],
  ["STORYTIME_CHAPTER_CAPTURE_IMPORT", "1"],
  ["STORYTIME_CHAPTER_RETENTION", "1"],
  ["CHAPTER_TURN_PROCESSING", "synthetic"],
  ["STORYTIME_REPLAY_READER_KEY", "a".repeat(64)],
])("rejects an unsafe or partial %s before starting loops", (name, value) => {
  SqliteReplayMutationStore.provision(path);
  vi.stubEnv(name!, value);
  expect(() => bootWorker()).toThrow();
  expect(runChapterCompositionLoop).not.toHaveBeenCalled();
  expect(runChapterPurgeLoop).not.toHaveBeenCalled();
});
