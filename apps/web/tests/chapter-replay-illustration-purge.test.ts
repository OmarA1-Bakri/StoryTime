import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import {
  materializeChapterAssets,
  type ChapterObjectDraft,
} from "../../worker/src/jobs/chapterAssets";
import type { ClosedChapterManifestSource } from "../../worker/src/jobs/chapterManifest";
import { runChapterPurgePass } from "../../worker/src/jobs/chapterPurge";
import { createReplayIllustrationReader } from "../../worker/src/jobs/readReplayIllustration";
import { createChapterPurgeClient } from "../../worker/src/providers/chapterPurgeClient";
import {
  createLocalIllustrationStorage,
  provisionLocalIllustrationStore,
} from "../../worker/src/providers/storage/LocalIllustrationIdentity";
import { privateIllustrationKey } from "../../worker/src/providers/storage/PrivateIllustrationStore";
import { LocalPrivateReplayStorage } from "../../worker/src/providers/storage/PrivateReplayStorage";
import { createInvitationFixture, OWNER_ID, type TestContext } from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const server = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    action: server.actionGeneric,
    httpAction: server.httpActionGeneric,
    internalAction: server.internalActionGeneric,
    internalMutation: server.internalMutationGeneric,
    internalQuery: server.internalQueryGeneric,
    mutation: server.mutationGeneric,
    query: server.queryGeneric,
  };
});

vi.mock("./_generated/api", async () => {
  const { anyApi } = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internal: anyApi };
});

type Dispatch = (ref: FunctionReference<"query" | "mutation">, args: unknown) => Promise<unknown>;
type Handler = { _handler: (ctx: TestContext, args: unknown) => Promise<unknown> };
type Action = {
  _handler(ctx: { runQuery: Dispatch; runMutation: Dispatch }, request: Request): Promise<Response>;
};

const handlers = await vi.importActual<Record<string, Handler>>("../../../convex/chapterPurge");
const { default: http } = await vi.importActual<{ default: HttpRouter }>("../../../convex/http");
const site = "https://synthetic.convex.site";
const secret = "synthetic-purge-service-credential";
const storeEnv = "STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE";
const deletionId = "deletion";
const turnId = "approved-turn";
const scope = {
  environment: "test",
  familyId: "family",
  profileId: "profile",
  callId: "call",
  chapterId: "chapter",
  recordingId: "recording",
} as const;
const attemptId = "composition-attempt";
const now = 20_000;
const webp = Buffer.from("UklGRhwAAABXRUJQVlA4TA8AAAAvD8ACAAcQ9Y/+ByKi/wEA", "base64");
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const metadata = { sha256: hash(webp), byteLength: webp.length };
const prefix = "storytime-replay-illustration-purge-";

async function* body(bytes: Uint8Array) {
  yield bytes;
}

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function physicalBodies(root: string, key: string) {
  return (await readdir(join(root, hash(key)), { recursive: true })).filter(
    (path) => basename(path) === "body",
  );
}

it.each(["shared", "separate"])(
  "purges the approved source and composition WebP with %s roots",
  async (layout) => {
    const sandbox = await mkdtemp(join(tmpdir(), prefix));
    if (dirname(resolve(sandbox)) !== resolve(tmpdir()) || !basename(sandbox).startsWith(prefix)) {
      throw new Error("Unexpected synthetic storage directory");
    }
    try {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now);
      vi.stubEnv("APP_ENV", "test");
      vi.stubEnv("NODE_ENV", "test");
      vi.stubEnv("AI_MODE", "mock");
      vi.stubEnv("CHAPTER_PURGE_WORKER_SECRET", secret);

      const replayRoot = join(sandbox, "replay");
      const sourceRoot = layout === "shared" ? replayRoot : join(sandbox, "source");
      const wrongRoot = join(sandbox, "wrong");
      await Promise.all(
        [...new Set([sourceRoot, replayRoot, wrongRoot])].map((root) => mkdir(root)),
      );
      const local = {
        rootDirectory: sourceRoot,
        expectedId: await provisionLocalIllustrationStore(sourceRoot),
      };
      const wrong = {
        rootDirectory: wrongRoot,
        expectedId: await provisionLocalIllustrationStore(wrongRoot),
      };
      vi.stubEnv(storeEnv, local.expectedId);
      const originalStore = createLocalIllustrationStorage(local);
      const sourceReader = new LocalPrivateReplayStorage({ rootDirectory: sourceRoot });
      const replayStore = new LocalPrivateReplayStorage({ rootDirectory: replayRoot });
      const wrongStore = createLocalIllustrationStorage(wrong);
      const wrongReader = new LocalPrivateReplayStorage({ rootDirectory: wrongRoot });
      const sourceKey = privateIllustrationKey({
        status: "submitted",
        environment: scope.environment,
        chapterId: scope.chapterId,
        turnId,
      });
      const original = await originalStore.createImmutable(sourceKey, body(webp), metadata);
      const decoy = await wrongStore.createImmutable(sourceKey, body(webp), metadata);
      const image = { ...original, width: 16, height: 12, contentType: "image/webp" as const };
      const fixture = createInvitationFixture({
        chapters: [{ _id: scope.chapterId, ...scope, status: "STOPPED", version: 3 }],
        callSessions: [{ _id: scope.callId, ...scope, status: "ENDED", open: false }],
        chapterTurnJobs: [
          {
            _id: "approved-job",
            ...scope,
            turnId,
            processingMode: "synthetic",
            status: "published",
            attempt: 1,
            terminalAt: now - 1000,
            illustration: image,
            illustrationLocalStoreId: local.expectedId,
            // The fixture's index implementation uses flat fields.
            "illustration.key": image.key,
          },
        ],
        chapterTurns: [{ _id: turnId, ...scope, state: { kind: "published", sceneId: "scene" } }],
      });
      const { db, tables, runMutation } = fixture;
      const signal = new AbortController().signal;
      const writeIds = new Map<string, string>();
      async function registerWrite(draft: ChapterObjectDraft, owner: string, attempt: string) {
        const id = await db.insert("chapterCompositionWrites", {
          ...draft,
          schemaVersion: 1,
          environment: scope.environment,
          chapterId: owner,
          jobId: `${owner}-job`,
          attemptId: attempt,
          kind: "asset",
          state: "OPEN",
          cleanupAt: now + 60_000,
          cleanupAttempt: 0,
        });
        writeIds.set(draft.objectKey, id);
      }
      const source: ClosedChapterManifestSource = {
        scope,
        chapter: { status: "STOPPED", retention: "retained", version: 3 },
        recording: { phase: "stopped", version: 2, startedAt: 10_000, stoppedAt: 12_000 },
        attempt: { id: attemptId, manifestVersion: 1 },
        ledger: {
          setupId: "setup",
          authorityRevision: 3,
          closedSequence: 1,
          events: [
            {
              callId: scope.callId,
              chapterId: scope.chapterId,
              setupId: "setup",
              schemaVersion: 1,
              sequence: 1,
              kind: "scene_published",
              role: "remote",
              callVersion: 2,
              chapterVersion: 2,
              batonVersion: 2,
              authorityRevision: 3,
              occurredAt: 10_500,
              recordingOffsetMs: 500,
              sceneVersion: 1,
              turnId,
            },
          ],
        },
        expectedSegments: [],
        verifiedSegments: [],
        assets: [],
      };
      // The persisted rows model the composition worker's registered intents and pinned receipts.
      const [replay, captions] = await materializeChapterAssets(
        source,
        [
          {
            turnId,
            sceneVersion: 1,
            art: "stars",
            caption: "A paper boat floats beneath the stars.",
            speaker: "narrator",
            interval: { startMs: 500, endMs: 1500 },
            illustration: { image, localStoreId: local.expectedId },
          },
        ],
        async (drafts) => {
          for (const draft of drafts) await registerWrite(draft, scope.chapterId, attemptId);
        },
        async (draft, bytes, activeSignal) => {
          const id = writeIds.get(draft.objectKey);
          if (!id) throw new Error("Composition asset was not registered before storage");
          const stored = await replayStore.createImmutable(draft.objectKey, body(bytes), {
            sha256: draft.sha256,
            byteLength: draft.sizeBytes,
            signal: activeSignal,
          });
          await db.patch(id, { objectVersion: stored.version });
          return { ...draft, objectVersion: stored.version };
        },
        signal,
        createReplayIllustrationReader({
          localIllustrationStore: local,
          authorize: async () => (await db.get(scope.chapterId))?.status === "STOPPED",
        }),
      );
      expect(replay).toMatchObject({
        objectKey: `composition-assets/test/${attemptId}/1.webp`,
        kind: "scene",
        sha256: original.sha256,
        sizeBytes: original.byteLength,
      });
      expect(replay.objectVersion).not.toBe(original.version);

      const siblingKey = "composition-assets/test/sibling-attempt/1.webp";
      const sibling = await replayStore.createImmutable(siblingKey, body(webp), metadata);
      await registerWrite(
        { objectKey: siblingKey, sha256: metadata.sha256, sizeBytes: metadata.byteLength },
        "sibling",
        "sibling-attempt",
      );
      const siblingId = writeIds.get(siblingKey)!;
      await db.patch(siblingId, { objectVersion: sibling.version });
      const pendingKey = "composition-assets/test/interrupted-attempt/1.webp";
      await registerWrite(
        { objectKey: pendingKey, sha256: metadata.sha256, sizeBytes: webp.length },
        scope.chapterId,
        "interrupted-attempt",
      );
      expect(await physicalBodies(sourceRoot, sourceKey)).toHaveLength(1);
      expect(await physicalBodies(replayRoot, replay.objectKey)).toHaveLength(1);

      const worker = fixture.asAdult(null);
      const dispatch: Dispatch = (ref, args) => {
        const [module, operation] = getFunctionName(ref).split(":");
        if (module !== "chapterPurge" || !handlers[operation])
          throw new Error("Unexpected purge dispatch");
        return runMutation(() => handlers[operation]._handler(worker, args));
      };
      const commits: { command: unknown; result: unknown }[] = [];
      const authorizedVersions: unknown[] = [];
      let loseCommitReply = true;
      const transport: typeof fetch = async (input, init) => {
        const request = new Request(input, init);
        const { origin, pathname } = new URL(request.url);
        expect(origin).toBe(site);
        const route = http.lookup(pathname, "POST");
        if (!route) throw new Error(`Missing registered purge route ${pathname}`);
        const payload: unknown = await request.clone().json();
        const action = route[0] as unknown as Action;
        const response = await action._handler(
          { runQuery: dispatch, runMutation: dispatch },
          request,
        );
        if (pathname.endsWith("/authorize")) authorizedVersions.push(payload);
        if (pathname.endsWith("/commit")) {
          const result: unknown = await response.clone().json();
          commits.push({ command: payload, result });
          if (loseCommitReply) {
            loseCommitReply = false;
            await response.body?.cancel();
            throw new Error("Synthetic transport lost an already committed response");
          }
        }
        return response;
      };
      const queue = createChapterPurgeClient(site, secret, transport);
      const report = vi.fn();
      const pass = (localIllustrationStore = local) =>
        runChapterPurgePass(
          { queue, storage: replayStore, localIllustrationStore },
          signal,
          report,
        );
      const progress = () => tables.chapterPurgeProgress?.[0]?.step;
      const target = (key: string) =>
        tables.chapterPurgeTargets.find(
          (row) => (row.object as { key?: string } | undefined)?.key === key,
        );
      const ready = barrier();
      const release = barrier();
      async function* heldWriter() {
        ready.release();
        await release.promise;
        yield webp;
      }
      const inFlight = replayStore.createImmutable(pendingKey, heldWriter(), metadata);
      // Attach both handlers before entering the test barriers so a failure cannot leak a writer.
      const writerOutcome = inFlight.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );

      try {
        await Promise.race([ready.promise, inFlight]);
        await db.patch(scope.chapterId, { status: "DELETING", version: 4 });
        tables.chapterDeletionRequests = [
          {
            _id: deletionId,
            ...scope,
            requestedByUserId: OWNER_ID,
            status: "quarantined",
            version: 1,
            updatedAt: now,
          },
        ];
        for (let count = 0; count < 12 && progress() !== "wait"; count++) {
          await queue.reconcile({ deletionId }, signal);
        }
        expect(progress()).toBe("wait");
        expect(target(replay.objectKey)).toMatchObject({
          kind: "object",
          object: { source: "composition", versionId: replay.objectVersion, key: replay.objectKey },
        });
        expect(target(captions.objectKey)).toMatchObject({ kind: "object" });
        const pendingTarget = target(pendingKey);
        expect(pendingTarget).toMatchObject({ kind: "object", object: { versionId: null } });
        expect(target(siblingKey)).toBeUndefined();

        for (let count = 0; count < 3 && pendingTarget?.result !== "retryable"; count++)
          await pass();
        expect(commits[0]).toMatchObject({ command: { outcome: "deleted" }, result: "committed" });
        expect(commits[1]).toEqual({ command: commits[0].command, result: "duplicate" });
        expect(await replayStore.head(replay.objectKey, replay.objectVersion)).toBeNull();
        expect(await physicalBodies(replayRoot, replay.objectKey)).toEqual([]);
        expect(pendingTarget).toMatchObject({ state: "open", result: "retryable" });
        expect(report.mock.calls).toEqual([["target_deferred"]]);
        expect(await replayStore.head(pendingKey)).toBeNull();
        expect(await db.get(writeIds.get(pendingKey)!)).toMatchObject({ state: "OPEN" });
      } finally {
        release.release();
        await writerOutcome;
      }
      expect(await writerOutcome).toEqual({ error: new Error("PRIVATE_REPLAY_KEY_CONFLICT") });
      expect(await physicalBodies(replayRoot, pendingKey)).toEqual([]);
      await expect(replayStore.createImmutable(pendingKey, body(webp), metadata)).rejects.toThrow(
        "PRIVATE_REPLAY_KEY_CONFLICT",
      );
      vi.setSystemTime(now + 60_000);

      for (let count = 0; count < 12 && !target(sourceKey); count++) await pass();
      expect(progress()).toBe("content");
      const sourceTarget = target(sourceKey);
      expect(sourceTarget).toMatchObject({
        kind: "illustration",
        object: { source: "illustration", versionId: original.version, key: sourceKey },
      });
      expect(
        commits.some(({ command }) => (command as { outcome?: string }).outcome === "absent"),
      ).toBe(true);
      expect(await physicalBodies(replayRoot, captions.objectKey)).toEqual([]);
      expect(await sourceReader.head(sourceKey, original.version)).toEqual(original);

      vi.stubEnv(storeEnv, wrong.expectedId);
      expect(await queue.claim({ deletionId }, signal)).toBeNull();
      vi.stubEnv(storeEnv, local.expectedId);
      const authorizationCount = authorizedVersions.length;
      expect(await pass(wrong)).toBe(false);
      expect(authorizedVersions).toHaveLength(authorizationCount);
      expect(sourceTarget).toMatchObject({ state: "open", result: "retryable" });
      expect(await sourceReader.head(sourceKey, original.version)).toEqual(original);
      expect(await wrongReader.head(sourceKey, decoy.version)).toEqual(decoy);
      expect(tables.chapterTurnJobs).toHaveLength(1);

      vi.setSystemTime(now + 120_000);
      expect(await pass()).toBe(true);
      expect(authorizedVersions.at(-1)).toMatchObject({ versionId: original.version });
      expect(await sourceReader.head(sourceKey, original.version)).toBeNull();
      expect(await physicalBodies(sourceRoot, sourceKey)).toEqual([]);
      expect(await physicalBodies(wrongRoot, sourceKey)).toHaveLength(1);
      for (let count = 0; count < 20 && tables.chapters[0].status !== "DELETED"; count++)
        await pass();
      expect(tables.chapterDeletionRequests).toMatchObject([{ status: "completed" }]);
      expect(tables.chapters[0].status).toBe("DELETED");
      expect(tables.chapterTurnJobs).toEqual([]);
      expect(tables.chapterCompositionWrites).toMatchObject([
        { _id: siblingId, objectKey: siblingKey },
      ]);
      expect(await replayStore.head(siblingKey, sibling.version)).toEqual(sibling);
      expect(await physicalBodies(replayRoot, siblingKey)).toHaveLength(1);
      expect(report.mock.calls).toEqual([["target_deferred"], ["target_deferred"]]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      await rm(sandbox, { recursive: true, force: true });
    }
  },
);
