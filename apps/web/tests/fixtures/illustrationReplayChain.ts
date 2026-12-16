import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { getFunctionName, type FunctionReference, type HttpRouter } from "convex/server";
import { expect, vi } from "vitest";
import type { VerifiedChapterInput } from "../../../worker/src/jobs/chapterRetention";
import { verifyChapterSegment } from "../../../worker/src/jobs/chapterSegment";
import { provisionLocalIllustrationStore } from "../../../worker/src/providers/storage/LocalIllustrationIdentity";
import {
  LocalPrivateReplayStorage,
  type PrivateReplayObject,
} from "../../../worker/src/providers/storage/PrivateReplayStorage";
import { createRawTrack } from "../e2e/paired-chapter/replay";
import type { TestContext } from "./invitationDb";

type Dispatch = (
  reference: FunctionReference<"query" | "mutation">,
  args: unknown,
) => Promise<unknown>;
type Handler = { _handler(ctx: TestContext, args: unknown): Promise<unknown> };
type RegisteredAction = {
  _handler(ctx: { runQuery: Dispatch; runMutation: Dispatch }, request: Request): Promise<Response>;
};
export type Handlers = Record<string, Handler>;

export const site = "http://127.0.0.1:3211";
export const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export function routeWorkerRequests(
  router: HttpRouter,
  modules: Record<string, Handlers>,
  invoke: (handler: Handler, args: unknown) => Promise<unknown>,
) {
  const dispatch: Dispatch = (reference, args) => {
    const [module, name] = getFunctionName(reference).split(":");
    const handler = modules[module]?.[name];
    if (!handler) throw new Error("Unexpected registered worker function " + module + ":" + name);
    return invoke(handler, args);
  };
  return async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const { origin, pathname } = new URL(request.url);
    expect(origin).toBe(site);
    expect(request.method).toBe("POST");
    request.signal.throwIfAborted();
    const registered = router.lookup(pathname, "POST");
    if (!registered) throw new Error("Missing registered worker route " + pathname);
    const action = registered[0] as unknown as RegisteredAction;
    return action._handler({ runMutation: dispatch, runQuery: dispatch }, request);
  };
}

export async function createIllustrationReplaySandbox() {
  const root = await mkdtemp(join(tmpdir(), "storytime-illustration-replay-chain-"));
  const privateRoot = join(root, "private");
  const scratchRoot = join(root, "scratch");
  const sourceRoot = join(root, "source");
  const close = () => rm(root, { recursive: true, force: true });
  try {
    await Promise.all([mkdir(privateRoot), mkdir(scratchRoot), mkdir(sourceRoot)]);
    const expectedId = await provisionLocalIllustrationStore(privateRoot);
    const storage = new LocalPrivateReplayStorage({ rootDirectory: privateRoot });
    return {
      storage,
      privateRoot,
      scratchRoot,
      sourceRoot,
      localIllustrationStore: { rootDirectory: privateRoot, expectedId },
      close,
      contents: (object: PrivateReplayObject) =>
        storage.readPinned(object).then((body) => buffer(Readable.from(body))),
      scratchFiles: () => readdir(scratchRoot),
      physicalVersions: async (key: string) =>
        (await readdir(join(privateRoot, digest(Buffer.from(key))), { recursive: true })).filter(
          (path) => /(^|[\\/])body$/.test(path),
        ),
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export type Sandbox = Awaited<ReturnType<typeof createIllustrationReplaySandbox>>;

export async function createReplayInputs(
  sandbox: Sandbox,
  {
    environment,
    callId,
    chapterId,
    recordingId,
    familyId,
  }: Pick<
    VerifiedChapterInput["binding"],
    "environment" | "callId" | "chapterId" | "recordingId" | "familyId"
  >,
) {
  const inputs: VerifiedChapterInput[] = [];
  for (const role of ["remote", "child"] as const) {
    for (const source of ["camera", "microphone"] as const) {
      const segmentId = role + "-" + source;
      const { stored, expectation } = await createRawTrack(
        sandbox,
        "private/synthetic/" + segmentId,
        source === "microphone",
        inputs.length,
      );
      const evidence = await verifyChapterSegment({
        source: await sandbox.storage.readPinned(stored),
        expectation,
        maxBytes: stored.byteLength,
        expectedSha256: stored.sha256,
        scratchRoot: sandbox.scratchRoot,
        timeoutMs: 10_000,
      });
      if (evidence.status !== "verified") throw new Error(segmentId + ": " + evidence.code);
      inputs.push({
        schemaVersion: 1,
        binding: {
          environment,
          callId,
          chapterId,
          recordingId,
          familyId,
          segmentId,
          role,
          source,
          trackSid: "TR_" + segmentId,
          egressId: "EG_" + segmentId,
          objectKey: stored.key,
          objectVersion: stored.version,
          offsetMs: 0,
          generation: 1,
        },
        evidence,
      });
    }
  }
  return inputs;
}

export function testFont() {
  const font = [
    process.env.STORYTIME_TEST_FONT,
    process.env.WINDIR && join(process.env.WINDIR, "Fonts", "arial.ttf"),
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
  ].find((path): path is string => !!path && existsSync(path));
  if (!font) throw new Error("Set STORYTIME_TEST_FONT to a local TrueType font");
  return font;
}

export function decodeFrame(input: Buffer, filter: string) {
  return execFileSync(
    process.env.FFMPEG_PATH ?? "ffmpeg",
    [
      "-hide_banner",
      "-v",
      "error",
      "-nostdin",
      "-xerror",
      "-threads",
      "1",
      "-i",
      "pipe:0",
      "-map",
      "0:v:0",
      "-an",
      "-filter_threads",
      "1",
      "-vf",
      filter,
      "-frames:v",
      "1",
      "-pix_fmt",
      "rgb24",
      "-c:v",
      "rawvideo",
      "-threads",
      "1",
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    { input, windowsHide: true, timeout: 20_000 },
  );
}

export async function runTurnUntilSaved(
  fetchRequest: typeof fetch,
  boot: (options: { signal: AbortSignal; fetchRequest: typeof fetch }) => unknown,
) {
  const controller = new AbortController();
  let failure: unknown;
  let saved = false;
  let requests = 0;
  try {
    await boot({
      signal: controller.signal,
      async fetchRequest(input, init) {
        try {
          if (++requests > 32) throw new Error("Unexpected turn request count");
          const request = new Request(input, init);
          const path = new URL(request.url).pathname;
          if (path.endsWith("/fail")) {
            const { code } = (await request.json()) as { code: string };
            throw new Error("Turn worker failed with " + code);
          }
          const response = await fetchRequest(request);
          if (!response.ok) throw new Error("Turn worker failed at " + path);
          if (path.endsWith("/reserve-illustration") || path.endsWith("/confirm-illustration")) {
            expect(await response.clone().json(), path).toMatchObject({ accepted: true });
          }
          if (path.endsWith("/finish")) {
            expect(await response.clone().json()).toEqual({ accepted: true });
            saved = true;
            // Let the worker consume the real acknowledgement before cancelling its next poll.
            setImmediate(() => controller.abort());
          }
          return response;
        } catch (error) {
          failure = error;
          controller.abort();
          throw error;
        }
      },
    });
  } finally {
    controller.abort();
  }
  if (failure) throw failure;
  expect(saved).toBe(true);
}
