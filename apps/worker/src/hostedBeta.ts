import { isAbsolute } from "node:path";
import { normalizeConvexSiteUrl } from "../../../packages/validators/src/serviceBoundary";
import { CoordinatedR2ReplayStorage } from "./providers/storage/CoordinatedR2ReplayStorage";
import { HostedChapterCapture } from "./providers/storage/HostedChapterCapture";
import { HostedReplayBucket } from "./providers/storage/HostedReplayBucket";
import { ReplayMutationLedger } from "./providers/storage/ReplayMutationLedger";
import { SqliteReplayMutationStore } from "./providers/storage/SqliteReplayMutationStore";

export function hostedCaptureAdapter(env: NodeJS.ProcessEnv, send: typeof fetch) {
  const {
    STORYTIME_HOSTED_CAPTURE: mode,
    STORYTIME_CAPTURE_GATEWAY_URL: origin,
    STORYTIME_CAPTURE_GATEWAY_WORKER_KEY: secret,
  } = env;
  if ([mode, origin, secret].every((value) => value === undefined)) return;
  if (
    mode !== "isolated-preview" ||
    env.APP_ENV !== "test" ||
    env.NODE_ENV !== "test" ||
    env.STORYTIME_HOSTED_REPLAY !== "isolated-preview" ||
    env.STORYTIME_CHAPTER_PURGE !== "1" ||
    env.STORYTIME_SYNTHETIC_CAPTURE_PRODUCER === "1" ||
    !origin ||
    !secret ||
    [
      env.STORYTIME_CAPTURE_GATEWAY_PRODUCER_KEY,
      env.STORYTIME_CAPTURE_GATEWAY_EVIDENCE_KEY,
      env.STORYTIME_REPLAY_MUTATION_KEY,
      env.STORYTIME_REPLAY_READER_KEY,
      env.REPLAY_GATEWAY_KEY,
      env.CHAPTER_COMPOSITION_WORKER_SECRET,
      env.CHAPTER_RETENTION_WORKER_SECRET,
      env.CHAPTER_PURGE_WORKER_SECRET,
    ].includes(secret)
  ) {
    throw new Error("hosted_capture_configuration_invalid");
  }
  return new HostedChapterCapture({ origin, secret, environment: "test", send });
}

export function hostedReplayFactory(
  env: NodeJS.ProcessEnv,
  send: typeof fetch,
  capture?: HostedChapterCapture,
) {
  const {
    STORYTIME_HOSTED_REPLAY: mode,
    STORYTIME_REPLAY_MUTATION_URL: url,
    STORYTIME_REPLAY_MUTATION_KEY: key,
    STORYTIME_REPLAY_LEDGER_PATH: path,
  } = env;
  if ([mode, url, key, path].every((value) => value === undefined)) return;
  if (
    mode !== "isolated-preview" ||
    env.APP_ENV !== "test" ||
    env.NODE_ENV !== "test" ||
    !normalizeConvexSiteUrl(env.CONVEX_SITE_URL) ||
    !url ||
    !key ||
    !path ||
    !isAbsolute(path) ||
    [
      env.STORYTIME_REPLAY_READER_KEY,
      env.REPLAY_GATEWAY_KEY,
      env.CHAPTER_COMPOSITION_WORKER_SECRET,
      env.CHAPTER_PURGE_WORKER_SECRET,
      env.CHAPTER_RETENTION_WORKER_SECRET,
    ].includes(key) ||
    (env.STORYTIME_CHAPTER_COMPOSITION !== "1" && env.STORYTIME_CHAPTER_PURGE !== "1") ||
    (env.STORYTIME_CHAPTER_CAPTURE_IMPORT === "1" && !capture) ||
    env.STORYTIME_CHAPTER_RETENTION === "1" ||
    env.CHAPTER_TURN_PROCESSING === "synthetic" ||
    [
      env.STORYTIME_REPLAY_ROOT,
      env.CHAPTER_CAPTURE_PRODUCER_STATE_ROOT,
      env.CHAPTER_CAPTURE_SOURCE_ROOT,
      env.STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE,
      env.STORYTIME_SYNTHETIC_TURN_SOURCE_ROOT,
    ].some((value) => value !== undefined)
  ) {
    throw new Error("hosted_replay_configuration_invalid");
  }
  const bucket = new HostedReplayBucket(url, key, send);
  return () => {
    const store = SqliteReplayMutationStore.open(path);
    const storage = new CoordinatedR2ReplayStorage(bucket, bucket, new ReplayMutationLedger(store));
    return { storage, close: () => store.close() };
  };
}
