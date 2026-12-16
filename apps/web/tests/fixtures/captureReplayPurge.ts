import { issueRecentAuthProof } from "@storytime/validators";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { chapterPurgeCommandSchemas } from "../../../../packages/validators/src/chapterPurge";
import { runChapterPurgePass } from "../../../worker/src/jobs/chapterPurge";
import { createChapterPurgeClient } from "../../../worker/src/providers/chapterPurgeClient";
import { LocalChapterCaptureClosure } from "../../../worker/src/providers/storage/ChapterCaptureClosure";
import { chapterCaptureBasename } from "../../../worker/src/providers/storage/ChapterCaptureSource";
import type { ChapterCaptureManifest } from "../../../worker/src/jobs/chapterCaptureImport";
import type { CaptureReplayFixture } from "./captureReplayLifecycle";
import { CALLER_SESSION } from "./callDb";
import { identityFor, OWNER_ID } from "./invitationDb";
import { site, type Sandbox } from "./illustrationReplayChain";

const purgeSecret = "synthetic-capture-replay-purge-credential";
const proofSecret = "synthetic-capture-replay-proof-credential";

export async function quarantine(fixture: CaptureReplayFixture) {
  vi.stubEnv("STORYTIME_REAUTH_SECRET", proofSecret);
  const nowMs = Date.now();
  const payload = { chapterId: fixture.row("chapters")._id, requestId: "capture-replay-delete" };
  const recentAuthProof = await issueRecentAuthProof({
    key: proofSecret,
    identity: {
      issuer: "https://synthetic.example",
      subject: identityFor(OWNER_ID).subject,
      sid: CALLER_SESSION,
    },
    environment: "test",
    action: "chapterDeletion:requestChapterDeletion",
    payload,
    claims: { fva: [0, -1], iat: Math.floor(nowMs / 1000), exp: Math.floor(nowMs / 1000) + 120 },
    nowMs,
  });
  if (!recentAuthProof) throw new Error("Unable to issue the synthetic deletion proof");
  expect(
    await fixture.invoke(
      "chapterDeletion:requestChapterDeletion",
      { ...payload, recentAuthProof },
      fixture.caller,
    ),
  ).toMatchObject({ status: "quarantined" });
}

export async function verifyPhysicalPurge(
  fixture: CaptureReplayFixture,
  sandbox: Sandbox,
  roots: { rootDirectory: string; producerStateDirectory: string },
  manifests: ChapterCaptureManifest[],
  privateKeys: string[],
  signal: AbortSignal,
) {
  vi.stubEnv("CHAPTER_PURGE_WORKER_SECRET", purgeSecret);
  const commits = new Set<string>();
  const queue = createChapterPurgeClient(site, purgeSecret, async (input, init) => {
    const req = new Request(input, init);
    const response = await fixture.workerTransport(req.clone());
    expect(response.status, new URL(req.url).pathname).toBe(200);
    if (new URL(req.url).pathname.endsWith("/commit")) {
      const command = chapterPurgeCommandSchemas.commit.parse(await req.json());
      if (command.outcome === "deleted") {
        const { targetId } = command.fence;
        expect(await response.clone().json()).toBe(
          commits.has(targetId) ? "duplicate" : "committed",
        );
        commits.add(targetId);
      }
    }
    return response;
  });
  const closure = new LocalChapterCaptureClosure({ ...roots, environment: "test" });
  const report = vi.fn();
  const pass = () =>
    runChapterPurgePass(
      {
        queue,
        storage: sandbox.storage,
        localIllustrationStore: sandbox.localIllustrationStore,
        captureClosure: closure,
      },
      signal,
      report,
    );
  const spool = manifests.flatMap((manifest) =>
    ["json", "body"].map((extension) =>
      join(roots.rootDirectory, chapterCaptureBasename(manifest) + "." + extension),
    ),
  );
  await Promise.all(spool.map((path) => access(path)));
  for (const key of privateKeys) expect(await sandbox.physicalVersions(key)).toHaveLength(1);

  const request = () => fixture.row("chapterDeletionRequests");
  const writeDeadline = Math.max(
    ...fixture.rows("chapterCaptureIntents").map(({ writeUntil }) => Number(writeUntil)),
  );
  expect(writeDeadline).toBeGreaterThan(Date.now());
  vi.setSystemTime(writeDeadline);
  const diagnostics = () =>
    JSON.stringify({
      progress: fixture.rows("chapterPurgeProgress").map(({ step, hold }) => ({ step, hold })),
      targets: fixture
        .rows("chapterPurgeTargets")
        .map(({ kind, state, result }) => ({ kind, state, result })),
      reports: report.mock.calls,
    });
  // The worker runs a bounded inventory pass, then erases at most one content batch per pass.
  const progress = () => fixture.rows("chapterPurgeProgress")[0]?.step;
  for (let count = 0; count < 64 && progress() !== "content"; count++) await pass();
  expect(progress(), diagnostics()).toBe("content");
  for (let count = 0; count < 48 && request().status !== "completed"; count++) await pass();
  expect(request(), diagnostics()).toMatchObject({ status: "completed" });
  expect(fixture.row("chapters").status).toBe("DELETED");
  for (const path of spool) await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
  for (const key of privateKeys) {
    expect(await sandbox.storage.head(key)).toBeNull();
    expect(await sandbox.physicalVersions(key)).toEqual([]);
  }
  expect(commits.size).toBe(privateKeys.length + manifests.length);
  expect(report.mock.calls).toEqual([]);
  const completed = structuredClone(request());
  expect(await pass()).toBe(false);
  const target = fixture
    .rows("chapterPurgeTargets")
    .find(({ kind, result }) => kind === "capture" && result === "deleted");
  if (!target) throw new Error("Missing the retained capture purge receipt");
  expect(
    await queue.commit(
      {
        fence: { deletionId: completed._id, targetId: target._id, attempt: Number(target.attempt) },
        outcome: "deleted",
      },
      signal,
    ),
  ).toBe("duplicate");
  expect(request()).toEqual(completed);
}
