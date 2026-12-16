import { createHmac, timingSafeEqual } from "node:crypto";

export const path = "/v1/replay-mutations";
export const secretPattern = /^[a-f0-9]{64}$/;
export const namespace = "replays:test";
export const maxBytes = 64 * 1024 ** 2;
export const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

// Match the capture gateway's canonical key. The gateway stores its own copy under raw/test/.
const installedTrackKey =
  /^chapter-egress\/v1\/test\/(?:remote|child)-(?:camera|microphone)\/[a-f0-9]{64}-[A-Za-z0-9_.-]+$(?![\s\S])/;

export function allowedKey(key: string) {
  return (
    (key.length <= 1024 && installedTrackKey.test(key)) ||
    /^(?:staging\/)?replays\/test\/[a-f0-9]{64}\/(?:replay\.mp4|captions\.vtt|thumbnail\.jpg)$/.test(
      key,
    ) ||
    /^composition-assets\/test\/[a-zA-Z0-9_-]{1,128}\/[1-9]\d{0,15}\.(?:png|webp|vtt)$/.test(key)
  );
}

export function sign(secret: string, fields: readonly (string | number)[]) {
  return createHmac("sha256", secret).update(JSON.stringify(fields)).digest("hex");
}

export function authentic(expected: string, supplied: string | null) {
  return (
    !!supplied &&
    secretPattern.test(supplied) &&
    timingSafeEqual(Buffer.from(expected), Buffer.from(supplied))
  );
}

export function validSize(size: number) {
  return Number.isSafeInteger(size) && size >= 0 && size <= maxBytes;
}
