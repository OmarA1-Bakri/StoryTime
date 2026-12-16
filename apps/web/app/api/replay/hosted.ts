import { isStrongServiceSecret, normalizeConvexSiteUrl } from "@storytime/validators";
import {
  replayHeader,
  replayReaderKeyPattern,
  replayReaderPath,
  replaySliceLimit,
} from "../../../../../infra/replay-reader/protocol";
import { ObjectReplayReader } from "../../../../worker/src/providers/storage/ObjectReplayReader";
import { normalizeIssuer, normalizeWebOrigin } from "../adult/reverification/config";
import { normalizeConvexCloudUrl } from "../livekit/token/bridge";

export type HostedReplay = ReturnType<typeof hostedReplay>;

export function hostedReplay(request: Request) {
  const env = process.env;
  const cloud = normalizeConvexCloudUrl(env.NEXT_PUBLIC_CONVEX_URL);
  const site = normalizeConvexSiteUrl(env.CONVEX_SITE_URL);
  const origin = normalizeIssuer(env.STORYTIME_REPLAY_READER_URL);
  const key = env.STORYTIME_REPLAY_READER_KEY;
  const adults = new Set(env.STORYTIME_REPLAY_ADULT_SUBJECTS?.split(",").map((id) => id.trim()));
  const requestUrl = new URL(request.url);
  const webOrigins = env.STORYTIME_WEB_ORIGINS?.split(",").map((value) =>
    normalizeWebOrigin(value.trim()),
  );
  if (
    env.STORYTIME_HOSTED_REPLAY !== "isolated-preview" ||
    env.APP_ENV !== "test" ||
    env.VERCEL_ENV !== "preview" ||
    env.NODE_ENV !== "production" ||
    !env.CLERK_SECRET_KEY?.startsWith("sk_test_") ||
    !normalizeIssuer(env.CLERK_JWT_ISSUER_DOMAIN) ||
    !isStrongServiceSecret(env.REPLAY_GATEWAY_KEY) ||
    !cloud ||
    !site ||
    cloud.replace(/\.convex\.cloud$/, ".convex.site") !== site ||
    !origin ||
    !key ||
    !replayReaderKeyPattern.test(key) ||
    key === env.REPLAY_GATEWAY_KEY ||
    !adults.size ||
    [...adults].some((id) => !/^user_[A-Za-z0-9]{1,128}$/.test(id)) ||
    requestUrl.protocol !== "https:" ||
    !webOrigins?.includes(requestUrl.origin)
  )
    throw new Error();

  const url = origin + replayReaderPath;
  return {
    adults,
    cloud,
    site,
    reader: () =>
      new ObjectReplayReader({
        async request(input) {
          const headers = new Headers({
            Authorization: "Bearer " + key,
            "Accept-Encoding": "identity",
            [replayHeader.key]: input.key,
          });
          if (input.method === "GET") {
            if (input.length > replaySliceLimit) throw new Error();
            headers.set(replayHeader.version, input.version);
            headers.set(replayHeader.offset, String(input.offset));
            headers.set(replayHeader.length, String(input.length));
            headers.set("If-Match", input.ifMatch);
          }
          const response = await fetch(url, {
            method: input.method,
            headers,
            cache: "no-store",
            redirect: input.redirect,
            signal: AbortSignal.any([
              request.signal,
              AbortSignal.timeout(5000),
              ...(input.signal ? [input.signal] : []),
            ]),
          });
          const size = response.headers.get(replayHeader.size) ?? "";
          const metadata = {
            key: response.headers.get(replayHeader.key),
            version: response.headers.get(replayHeader.version),
            sha256: response.headers.get(replayHeader.sha256),
            byteLength: /^[1-9]\d{0,9}$/.test(size) ? Number(size) : NaN,
          };
          const received = new Headers(response.headers);
          if (input.method === "HEAD")
            received.set("content-length", received.get(replayHeader.size) ?? "");
          return {
            status: response.status,
            headers: received,
            redirected: response.redirected,
            metadata,
            body: response.body ?? undefined,
          };
        },
      }),
  };
}
