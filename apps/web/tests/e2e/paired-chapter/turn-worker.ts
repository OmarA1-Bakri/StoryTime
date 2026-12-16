import { mkdtemp, readdir, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chapterTurnProcessingResponses } from "../../../../../packages/validators/src/chapterTurnProcessing";
import {
  createSyntheticChapterTurnProviders,
  runChapterTurnBatch,
} from "../../../../worker/src/jobs/chapterTurnProcessing";
import {
  createChapterTurnClient,
  type ChapterTurnClient,
  type ChapterTurnSeal,
  type LocalIllustrationStoreBinding,
} from "../../../../worker/src/providers/chapterTurnClient";
import { createSyntheticSubmittedTurnSource } from "../../../../worker/src/providers/storage/SubmittedTurnSource";
import { createSyntheticIllustrationProviders } from "../../../../worker/src/providers/SyntheticIllustration";

export type SyntheticTrack = { track: ChapterTurnSeal["track"]; firstSampleAtMs: number };
const sampleRate = 8_000;
const trackDurationMs = 600;
export const turnSecret = "paired-turn-fixture-authorization-key";

export function createTurnWorker(
  serviceOrigin: string,
  ingress: (request: Request) => Promise<Response>,
) {
  const finishAttempts: {
    command: Parameters<ChapterTurnClient["finish"]>[0];
    accepted: boolean;
  }[] = [];
  const seals: ChapterTurnSeal[] = [];
  const clips: { wav: Buffer; durationMs: number }[] = [];
  const illustrationReceipts: string[] = [];
  let dropFinishReply = true;
  const fetchRequest: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    request.signal.throwIfAborted();
    const operation = new URL(request.url).pathname.split("/").at(-1);
    const response = await ingress(request.clone());
    if (!response.ok) return response;
    if (operation === "reserve-illustration" || operation === "confirm-illustration") {
      const { accepted } = chapterTurnProcessingResponses.finish.parse(
        await response.clone().json(),
      );
      if (accepted) illustrationReceipts.push(operation);
    }
    if (operation === "finish") {
      const { accepted } = chapterTurnProcessingResponses.finish.parse(
        await response.clone().json(),
      );
      finishAttempts.push({ command: await request.json(), accepted });
      if (dropFinishReply) {
        dropFinishReply = false;
        await response.body?.cancel();
        return new Response(null, { status: 503 });
      }
    }
    return response;
  };
  const queue = createChapterTurnClient(serviceOrigin, turnSecret, fetchRequest);
  const providers = createSyntheticChapterTurnProviders();

  async function run(
    tracks: SyntheticTrack[] = [],
    localIllustrationStore?: LocalIllustrationStoreBinding,
  ) {
    const scratchRoot = await mkdtemp(join(tmpdir(), "storytime-paired-turn-"));
    const lifetime = new AbortController();
    try {
      const sources = new Map(
        tracks.map(({ track, firstSampleAtMs }) => {
          const source = createSyntheticSubmittedTurnSource({
            track,
            clock: { firstSampleAtMs, sampleRate },
            scratchRoot,
            signal: lifetime.signal,
          });
          if (
            !source.append({ startSample: 0, sampleCount: (sampleRate * trackDurationMs) / 1000 })
          )
            throw new Error("Unable to load synthetic microphone frames");
          return [track.segmentId, source];
        }),
      );
      await runChapterTurnBatch(
        {
          queue,
          privateIllustration: localIllustrationStore && {
            ...createSyntheticIllustrationProviders(),
            siteUrl: serviceOrigin,
            secret: turnSecret,
            fetchRequest,
            localIllustrationStore,
          },
          workerId: "paired-browser-worker",
          environment: "test",
          getSource: async (seal) => {
            seals.push(seal);
            return sources.get(seal.track.segmentId) ?? null;
          },
          providers: {
            ...providers,
            transcribe: async (input, signal) => {
              clips.push({ wav: Buffer.from(input.wav), durationMs: input.durationMs });
              return providers.transcribe(input, signal);
            },
            generateStory: async (input, signal) => {
              const story = await providers.generateStory(input, signal);
              return clips.length === 2 && story && typeof story === "object"
                ? {
                    ...story,
                    caption: "The sparkle lights up a trail of tiny stars hiding in the clouds.",
                  }
                : story;
            },
          },
        },
        lifetime.signal,
      );
      if ((await readdir(scratchRoot)).length)
        throw new Error("Synthetic worker left scratch files");
    } finally {
      lifetime.abort();
      await rmdir(scratchRoot);
    }
  }

  return { run, seals, clips, finishAttempts, illustrationReceipts };
}
