import { createHash } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { z } from "zod";
import { compositionSceneCaption } from "../../../../packages/validators/src/chapterComposition";
import {
  chapterIllustrationLocalStoreIdSchema,
  chapterIllustrationRequests,
} from "../../../../packages/validators/src/chapterIllustration";
import type { ClosedChapterManifestSource } from "./chapterManifest";

type Asset = ClosedChapterManifestSource["assets"][number];
export type ChapterObject = Pick<Asset, "objectKey" | "objectVersion" | "sizeBytes" | "sha256">;
export type ChapterObjectDraft = Omit<ChapterObject, "objectVersion">;
type PinnedAsset = ChapterObject & Pick<Asset, "kind" | "sceneVersion">;
type Art = "garden" | "ocean" | "stars";

const illustrationPin = z
  .object({
    image: chapterIllustrationRequests.confirm.shape.image,
    localStoreId: chapterIllustrationLocalStoreIdSchema.optional(),
  })
  .strict();

export type ReviewedChapterScene = Readonly<{
  sceneVersion: number;
  turnId?: string;
  art: Art;
  caption: string;
  speaker: "narrator";
  interval: Readonly<{ startMs: number; endMs: number }>;
  illustration?: z.infer<typeof illustrationPin>;
}>;

type PendingAsset = {
  meta: Pick<Asset, "kind" | "sceneVersion">;
  draft: ChapterObjectDraft;
} & ({ bytes: Uint8Array } | { read: () => Promise<Uint8Array> });

const SIZE = { width: 320, height: 180 };
const MAX_DURATION_MS = 30 * 60_000;
const ID = /^[A-Za-z0-9_.~-]{1,256}$/;
const palettes = {
  garden: [0x283450, 0x8072a1, 0x3b685b, 0x234338, 0xffd196],
  ocean: [0x172b56, 0x4e5882, 0x376a8d, 0x234e76, 0xffe1a9],
  stars: [0x18183d, 0x53466a, 0x5b5489, 0x3a3666, 0xffdfae],
} as const;

export class InvalidReviewedChapterAssets extends Error {
  constructor() {
    super("invalid_reviewed_assets");
  }
}

function chunk(kind: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(kind, "ascii"), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, checksum]);
}

function disc(x: number, y: number, cx: number, cy: number, radius: number) {
  return (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2;
}

function colorAt(art: Art, x: number, y: number) {
  const [sky, twilight, far, near, light] = palettes[art];
  if (art === "garden" && y >= 129) {
    const stemX = 14 + 31 * Math.round((x - 14) / 31);
    const bloomY = 141 + Math.abs(stemX % 13);
    if (disc(x, y, stemX, bloomY, 4)) return light;
    if (Math.abs(x - stemX) < 2 && y > bloomY && y < bloomY + 12) return far;
  }
  if (art === "ocean" && y >= 116 && y % 9 === 0 && Math.abs(x - 244) < (y - 107) / 2)
    return twilight;
  if (y > 143 + Math.sin(x / 21) * 8) return near;
  if (y > 118 + Math.sin(x / 36) * 12) return far;
  if (disc(x, y, 244, 47, 22)) return light;
  const sparkleX = 12 + ((Math.floor(y / 16) * 23) % 31);
  if ((x + sparkleX) % 37 < 2 && y % 16 < 2) return light;
  return y < 85 ? sky : twilight;
}

/** Authored sandbox illustrations corresponding to the reviewed live scene catalogue. */
function illustration(art: Art): Buffer {
  const { width, height } = SIZE;
  const row = width * 3 + 1;
  const pixels = Buffer.alloc(row * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const rgb = colorAt(art, x, y);
      pixels.writeUIntBE(rgb, row * y + 1 + x * 3, 3);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  // Uncompressed DEFLATE keeps pinned bytes stable across zlib compressor versions.
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels, { level: 0 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function digest(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function materializeChapterAssets(
  source: ClosedChapterManifestSource,
  scenes: readonly ReviewedChapterScene[],
  register: (drafts: ChapterObjectDraft[], signal: AbortSignal) => Promise<void>,
  store: (
    draft: ChapterObjectDraft,
    bytes: Uint8Array,
    signal: AbortSignal,
  ) => Promise<ChapterObject>,
  signal: AbortSignal,
  readIllustration?: (
    illustration: NonNullable<ReviewedChapterScene["illustration"]>,
    signal: AbortSignal,
  ) => Promise<Uint8Array>,
): Promise<PinnedAsset[]> {
  const { scope, ledger, recording, attempt } = source;
  const duration = recording.stoppedAt - recording.startedAt;
  const events = ledger.events.filter(
    (event) => event.kind === "scene_published" || event.kind === "scene_fallback",
  );
  if (
    (scope.environment !== "dev" && scope.environment !== "test") ||
    ![scope.familyId, scope.callId, scope.chapterId, scope.recordingId, attempt.id].every(
      (part) => typeof part === "string" && ID.test(part),
    ) ||
    !Number.isSafeInteger(duration) ||
    duration < 1 ||
    duration > MAX_DURATION_MS ||
    scenes.length > 48 ||
    scenes.length !== events.length
  )
    throw new InvalidReviewedChapterAssets();

  const artBytes = new Map<Art, Buffer>();
  const drafts = scenes.flatMap<PendingAsset>((scene, index) => {
    signal.throwIfAborted();
    const event = events[index];
    const { art, caption, speaker, sceneVersion, turnId, interval } = scene;
    const end = events[index + 1]?.recordingOffsetMs ?? duration;
    if (
      event.sceneVersion !== sceneVersion ||
      sceneVersion !== index + 1 ||
      event.turnId !== turnId ||
      (event.kind === "scene_fallback" && art !== "stars") ||
      !Object.hasOwn(palettes, art) ||
      speaker !== "narrator" ||
      typeof caption !== "string" ||
      !caption.trim() ||
      [...caption].length > 160 ||
      /[<>&\p{Cc}\p{Bidi_Control}]|-->/u.test(caption) ||
      !interval ||
      !Number.isSafeInteger(interval.startMs) ||
      !Number.isSafeInteger(interval.endMs) ||
      interval.startMs !== event.recordingOffsetMs ||
      interval.startMs < 0 ||
      interval.endMs <= interval.startMs ||
      interval.endMs > end ||
      interval.endMs > duration
    )
      throw new InvalidReviewedChapterAssets();
    const prefix = `composition-assets/${scope.environment}/${attempt.id}/${sceneVersion}`;
    const meta = { sceneVersion, kind: "scene" } as const;
    let sceneAsset: PendingAsset;
    if (scene.illustration !== undefined) {
      const pin = illustrationPin.safeParse(scene.illustration);
      if (
        event.kind !== "scene_published" ||
        !pin.success ||
        typeof readIllustration !== "function"
      )
        throw new InvalidReviewedChapterAssets();
      const { sha256, byteLength } = pin.data.image;
      sceneAsset = {
        meta,
        draft: { objectKey: `${prefix}.webp`, sha256, sizeBytes: byteLength },
        read: () => readIllustration(pin.data, signal),
      };
    } else {
      let png = artBytes.get(art);
      if (!png) {
        png = illustration(art);
        artBytes.set(art, png);
      }
      sceneAsset = {
        meta,
        draft: { objectKey: `${prefix}.png`, sha256: digest(png), sizeBytes: png.length },
        bytes: png,
      };
    }
    const vtt = Buffer.from(compositionSceneCaption({ interval, caption }));
    return [
      sceneAsset,
      {
        meta: { sceneVersion, kind: "captions" },
        draft: { objectKey: `${prefix}.vtt`, sha256: digest(vtt), sizeBytes: vtt.length },
        bytes: vtt,
      },
    ];
  });
  const assets: PinnedAsset[] = [];
  signal.throwIfAborted();
  if (drafts.length)
    await register(
      drafts.map(({ draft }) => draft),
      signal,
    );
  for (const asset of drafts) {
    const { meta, draft } = asset;
    signal.throwIfAborted();
    let bytes: Uint8Array;
    if ("read" in asset) {
      bytes = await asset.read();
      signal.throwIfAborted();
      if (bytes.byteLength !== draft.sizeBytes || digest(bytes) !== draft.sha256)
        throw new InvalidReviewedChapterAssets();
    } else {
      bytes = asset.bytes;
    }
    const result = await store(draft, bytes, signal);
    signal.throwIfAborted();
    if (
      result.objectKey !== draft.objectKey ||
      result.sha256 !== draft.sha256 ||
      result.sizeBytes !== draft.sizeBytes ||
      typeof result.objectVersion !== "string" ||
      !ID.test(result.objectVersion) ||
      result.objectVersion === "null"
    )
      throw new Error("invalid_asset_receipt");
    assets.push({ ...meta, ...result });
  }
  return assets;
}
