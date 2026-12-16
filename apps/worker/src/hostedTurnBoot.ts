import { normalizeConvexSiteUrl } from "../../../packages/validators/src/serviceBoundary";
import { createHostedSubmittedTurnSource } from "./providers/storage/HostedSubmittedTurnSource";

function invalid(): never {
  throw new Error("hosted_turn_source_configuration_invalid");
}

/** Compose the signed source only in the dedicated synthetic turn worker. */
export function hostedTurnSourceAdapter(
  env: NodeJS.ProcessEnv,
  fetchRequest: typeof fetch,
  hasInjectedDependencies: boolean,
) {
  const {
    STORYTIME_HOSTED_TURN_SOURCE: mode,
    STORYTIME_TURN_SOURCE_URL: endpoint,
    STORYTIME_TURN_SOURCE_WORKER_KEY: token,
    STORYTIME_TURN_SOURCE_PUBLIC_KEY_PEM: producerPublicKeyPem,
    CHAPTER_TURN_WORKER_SECRET: queueSecret,
  } = env;
  if ([mode, endpoint, token, producerPublicKeyPem].every((value) => value === undefined)) return;

  const queueOrigin = normalizeConvexSiteUrl(env.CONVEX_SITE_URL);
  if (
    mode !== "isolated-preview" ||
    env.APP_ENV !== "test" ||
    env.NODE_ENV !== "test" ||
    env.AI_MODE !== "mock" ||
    env.CHAPTER_TURN_PROCESSING !== "synthetic" ||
    env.NODE_TLS_REJECT_UNAUTHORIZED === "0" ||
    !queueOrigin ||
    !endpoint ||
    !token ||
    !producerPublicKeyPem ||
    !queueSecret ||
    hasInjectedDependencies ||
    [
      env.STORYTIME_CHAPTER_COMPOSITION,
      env.STORYTIME_CHAPTER_CAPTURE_IMPORT,
      env.STORYTIME_CHAPTER_RETENTION,
      env.STORYTIME_CHAPTER_PURGE,
      env.STORYTIME_SYNTHETIC_CAPTURE_PRODUCER,
      env.STORYTIME_CALL_NOTIFICATIONS,
      env.STORYTIME_PROCESSOR_DELETION,
    ].some((setting) => setting !== undefined && setting !== "0") ||
    [
      env.STORYTIME_HOSTED_CAPTURE,
      env.STORYTIME_CAPTURE_GATEWAY_URL,
      env.STORYTIME_HOSTED_REPLAY,
      env.STORYTIME_REPLAY_MUTATION_URL,
      env.STORYTIME_REPLAY_LEDGER_PATH,
      env.STORYTIME_REPLAY_ROOT,
      env.CHAPTER_CAPTURE_SOURCE_ROOT,
      env.CHAPTER_CAPTURE_PRODUCER_STATE_ROOT,
      env.STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE,
      env.STORYTIME_SYNTHETIC_TURN_SOURCE_ROOT,
    ].some((setting) => setting !== undefined) ||
    [
      env.STORYTIME_CAPTURE_GATEWAY_WORKER_KEY,
      env.STORYTIME_CAPTURE_GATEWAY_PRODUCER_KEY,
      env.STORYTIME_CAPTURE_GATEWAY_EVIDENCE_KEY,
      env.STORYTIME_REPLAY_MUTATION_KEY,
      env.STORYTIME_REPLAY_READER_KEY,
      env.REPLAY_GATEWAY_KEY,
      env.CHAPTER_COMPOSITION_WORKER_SECRET,
      env.CHAPTER_PURGE_WORKER_SECRET,
      env.CHAPTER_RETENTION_WORKER_SECRET,
      env.CALL_NOTIFICATION_WORKER_SECRET,
      env.PROCESSOR_DELETION_WORKER_SECRET,
    ].some((secret) => secret === token || secret === queueSecret) ||
    token === queueSecret
  ) {
    invalid();
  }

  try {
    const url = new URL(endpoint);
    if (
      url.port ||
      url.origin === queueOrigin ||
      !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/.test(url.hostname) ||
      /\.(?:localhost|local|internal)$/.test(url.hostname)
    ) {
      invalid();
    }
    return createHostedSubmittedTurnSource({
      environment: "test",
      endpoint,
      token,
      producerPublicKeyPem,
      fetchRequest,
    });
  } catch {
    invalid();
  }
}
