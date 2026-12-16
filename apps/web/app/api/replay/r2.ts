import { ObjectReplayReader } from "../../../../worker/src/providers/storage/ObjectReplayReader";
import {
  R2ReplayReadTransport,
  type PrivateR2ReplayBucket,
} from "../../../../worker/src/providers/storage/R2ReplayReadTransport";
import type { PlaybackResource } from "./authority";
import { createReplayRoute } from "./gateway";

/** A server route supplies its private R2 binding when it creates a replay resource handler. */
export function createR2ReplayRoute(resource: PlaybackResource, bucket: PrivateR2ReplayBucket) {
  return createReplayRoute(
    resource,
    () => new ObjectReplayReader(new R2ReplayReadTransport(bucket)),
  );
}
