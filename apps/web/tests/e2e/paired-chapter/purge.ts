import { expect } from "@playwright/test";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { chapterPurgeCommandSchemas } from "../../../../../packages/validators/src/chapterPurge";
import { createChapterPurgeClient } from "../../../../worker/src/providers/chapterPurgeClient";
import { LocalChapterCaptureClosure } from "../../../../worker/src/providers/storage/ChapterCaptureClosure";
import { chapterCaptureBasename } from "../../../../worker/src/providers/storage/ChapterCaptureSource";
import type { ChapterCaptureManifest } from "../../../../worker/src/jobs/chapterCaptureImport";
import type { createBackend } from "./backend";
import { purgeSecret } from "./bundle";
import type { ReplaySandbox } from "./replay";

export async function verifyPhysicalPurge(
  backend: ReturnType<typeof createBackend>,
  sandbox: ReplaySandbox,
  keys: string[],
  illustrationKey: string,
  manifests: ChapterCaptureManifest[],
) {
  const deleted = new Set<string>();
  const signal = AbortSignal.timeout(20_000);
  const queue = createChapterPurgeClient(
    "http://127.0.0.1:3211",
    purgeSecret,
    async (input, init) => {
      const request = new Request(input, init);
      const response = await backend.workerIngress(request.clone());
      expect(response.status, new URL(request.url).pathname).toBe(200);
      if (new URL(request.url).pathname.endsWith("/commit")) {
        const { fence, outcome } = chapterPurgeCommandSchemas.commit.parse(await request.json());
        if (outcome === "deleted") {
          expect(await response.clone().json()).toBe(
            deleted.has(fence.targetId) ? "duplicate" : "committed",
          );
          deleted.add(fence.targetId);
        }
      }
      return response;
    },
  );
  const uniqueKeys = [...new Set(keys)];
  const spoolPaths = manifests.flatMap((manifest) =>
    ["json", "body"].map((extension) =>
      join(sandbox.captureRoots.rootDirectory, `${chapterCaptureBasename(manifest)}.${extension}`),
    ),
  );
  await Promise.all(spoolPaths.map((path) => access(path)));
  for (const key of uniqueKeys) expect(await sandbox.physicalVersions(key)).toHaveLength(1);
  const captureClosure = new LocalChapterCaptureClosure({
    ...sandbox.captureRoots,
    environment: "test",
  });
  const reports: string[] = [];
  const pass = () =>
    backend.runPurge(
      {
        queue,
        storage: sandbox.storage,
        localIllustrationStore: sandbox.localIllustrationStore,
        captureClosure,
      },
      signal,
      (event) => reports.push(event),
    );
  const request = () => backend.row("chapterDeletionRequests");
  for (let count = 0; count < 112 && request().status !== "completed"; count++) await pass();
  const targets = backend.db.tables.chapterPurgeTargets;
  expect(
    request().status,
    JSON.stringify({
      progress: backend.db.tables.chapterPurgeProgress?.map(({ step, hold }) => ({ step, hold })),
      targets: targets?.map(({ kind, state, result }) => ({ kind, state, result })),
      reports,
    }),
  ).toBe("completed");
  expect(reports).toEqual([]);
  expect(deleted.size).toBe(uniqueKeys.length + manifests.length);
  expect(targets).toContainEqual(
    expect.objectContaining({
      kind: "illustration",
      result: "deleted",
    }),
  );
  expect(uniqueKeys).toContain(illustrationKey);
  for (const key of uniqueKeys) {
    expect(await sandbox.storage.head(key)).toBeNull();
    expect(await sandbox.physicalVersions(key)).toEqual([]);
  }
  for (const path of spoolPaths)
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
  const capture = targets.find(({ kind, result }) => kind === "capture" && result === "deleted");
  if (!capture) throw new Error("Missing the registered capture purge receipt");
  expect(
    await queue.commit(
      {
        fence: {
          deletionId: request()._id,
          targetId: capture._id,
          attempt: Number(capture.attempt),
        },
        outcome: "deleted",
      },
      signal,
    ),
  ).toBe("duplicate");
  expect(await pass()).toBe(false);
}
