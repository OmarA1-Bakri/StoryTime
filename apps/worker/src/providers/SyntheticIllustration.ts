import { createHash } from "node:crypto";
import type { ChapterTurnProcessingDependencies } from "../jobs/chapterTurnProcessing";

type IllustrationProviders = Pick<
  NonNullable<ChapterTurnProcessingDependencies["privateIllustration"]>,
  "image" | "safety"
>;

// Original pixel-art fixture: a crescent moon and stars above two hills.
const fixtureWebP =
  "UklGRsYAAABXRUJQVlA4TLkAAAAvP8ALACdAlo3kz3TzSRzBj49DJm1juIb71scYYbbR/IlmMoF7HsT8x+8tgjochatIkhTrkQFSAAr2TsAj/6oWph//9lRE/xGmbZsEqnb75PGX9BrIpZ8D6u9WjbeqVscTshVyaYb6YYXMKoDRPlAeWzJzE6dSq8fbOdUeb2KwVS1RKWKL4Krav0fMEQdM94B9ZojYZYL7+N8tlT0cKQAnx1sAQAhAnI4KACBQAIA4AABhCgAADXz9AgA=";

// Pin the approved fixture independently of the generator and caller-supplied digest.
const approvedFixture = {
  sha256: "610348a37e3e63f62fb58088e2994ccdaa79dbefe7ae247490d904044f215990",
  byteLength: 206,
  contentType: "image/webp",
  width: 64,
  height: 48,
} as const;

function requireSyntheticMode(environment: string | undefined, signal?: AbortSignal): void {
  if (signal?.aborted) {
    const error = new Error("SYNTHETIC_ILLUSTRATION_ABORTED");
    error.name = "AbortError";
    throw error;
  }
  const { AI_MODE, APP_ENV, NODE_ENV } = process.env;
  if (
    AI_MODE !== "mock" ||
    (environment !== "development" && environment !== "test") ||
    APP_ENV !== environment ||
    NODE_ENV !== environment
  ) {
    throw new Error("SYNTHETIC_ILLUSTRATION_DISABLED");
  }
}

export function createSyntheticIllustrationProviders(): IllustrationProviders {
  const environment = process.env.APP_ENV;
  requireSyntheticMode(environment);
  return {
    image: {
      async generate(_input, signal) {
        requireSyntheticMode(environment, signal);
        return {
          bytes: Buffer.from(fixtureWebP, "base64"),
          contentType: "image/webp",
          width: 64,
          height: 48,
        };
      },
    },
    safety: {
      async moderateImage(image, signal) {
        requireSyntheticMode(environment, signal);
        const { bytes, contentType, width, height, sha256 } = image ?? {};
        if (
          contentType !== approvedFixture.contentType ||
          width !== approvedFixture.width ||
          height !== approvedFixture.height ||
          sha256 !== approvedFixture.sha256 ||
          !Buffer.isBuffer(bytes) ||
          bytes.length !== approvedFixture.byteLength ||
          createHash("sha256").update(bytes).digest("hex") !== approvedFixture.sha256
        ) {
          throw new Error("SYNTHETIC_ILLUSTRATION_UNAPPROVED");
        }
        return { sha256: approvedFixture.sha256, flagged: false, categories: [] };
      },
    },
  };
}
