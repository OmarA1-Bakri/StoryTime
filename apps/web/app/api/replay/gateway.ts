import { replaySliceLimit } from "../../../../../infra/replay-reader/protocol";
import {
  LocalPrivateReplayStorage,
  type PrivateReplayObject,
  type PrivateReplayStorage,
} from "../../../../worker/src/providers/storage/PrivateReplayStorage";
import {
  authenticate,
  authorize,
  cookie,
  Denial,
  issue,
  limit,
  opaque,
  postReplayUsage,
  recordPlayback,
  type PlaybackResource,
} from "./authority";
import { hostedReplay, type HostedReplay } from "./hosted";
import { createReplayUsage } from "./usage";

type Endpoint = PlaybackResource | "session" | "played";
type Storage = Pick<PrivateReplayStorage, "head" | "readPinned">;
type CreateReader = () => Storage;

function createLocalReader() {
  return new LocalPrivateReplayStorage({ rootDirectory: process.env.STORYTIME_REPLAY_ROOT ?? "" });
}

const contentType: Record<PlaybackResource, string> = {
  video: "video/mp4",
  captions: "text/vtt; charset=utf-8",
  thumbnail: "image/jpeg",
};
const policy = {
  "Cache-Control": "private, no-store, no-transform",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
};

function interval(header: string | null, size: number) {
  if (header === null) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d{0,16})-(\d{0,16})$/i.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start <= end ? { start, end } : null;
}
function same(a: PrivateReplayObject, b: PrivateReplayObject | null) {
  return (
    b &&
    a.key === b.key &&
    a.version === b.version &&
    a.byteLength === b.byteLength &&
    a.sha256 === b.sha256
  );
}

async function requireEmptyBody(req: Request) {
  const length = req.headers.get("content-length");
  if (length !== null && length !== "0") throw new Denial(403);
  const reader = req.body?.getReader();
  if (!reader) return;
  // Next can supply a stream for a POST even if the client sent zero bytes.
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(1000)]);
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return;
      if (value.byteLength > 0) throw new Denial(403);
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

async function handle(
  req: Request,
  chapterId: string,
  resource: Endpoint,
  createReader: CreateReader,
  hosted?: HostedReplay,
) {
  const { NODE_ENV, APP_ENV, VERCEL_ENV } = process.env;
  if (
    !hosted &&
    (VERCEL_ENV === "preview" ||
      VERCEL_ENV === "production" ||
      (NODE_ENV !== undefined && !["development", "test"].includes(NODE_ENV)) ||
      !["development", "test"].includes(APP_ENV ?? ""))
  )
    throw new Error();
  limit("global:requests", 2400);
  if (new URL(req.url).search || !opaque.safeParse(chapterId).success) throw new Denial(403);
  if (resource === "session" && !hosted) createLocalReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const actor = await Promise.race([
    authenticate(req, hosted),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error()), 8000);
    }),
  ]).finally(() => clearTimeout(timer));
  req.signal.throwIfAborted();
  const name = "st_playback";
  if (resource === "session") {
    const { grantId, expiresAt } = await issue(chapterId, actor.token, req.signal, hosted);
    req.signal.throwIfAborted();
    if (Date.now() >= actor.expiresAt) throw new Denial(401);
    const headers = new Headers(policy);
    headers.set("Date", new Date(Date.now()).toUTCString());
    if (!actor.mobile) {
      const secure = new URL(req.url).protocol === "https:" ? "; Secure" : "";
      headers.set(
        "Set-Cookie",
        name +
          "=" +
          grantId +
          "; Path=/api/replay/" +
          chapterId +
          "/; HttpOnly; SameSite=Strict; Max-Age=" +
          Math.floor((expiresAt - Date.now()) / 1000) +
          secure,
      );
    }
    return Response.json(
      {
        playbackId: grantId,
        expiresAt: actor.mobile ? Math.min(expiresAt, actor.bearerExpiry) : expiresAt,
      },
      { headers },
    );
  }
  const header = req.headers.get("x-storytime-playback-id");
  const browser = cookie(req, name);
  const grant = opaque.safeParse(actor.mobile ? header : browser);
  if (!grant.success || (actor.mobile ? browser !== undefined : header !== null))
    throw new Denial(403);
  if (resource === "played") {
    await requireEmptyBody(req);
    req.signal.throwIfAborted();
    if (Date.now() >= actor.expiresAt) throw new Denial(401);
    await recordPlayback(chapterId, grant.data, actor.token, req.signal, hosted);
    req.signal.throwIfAborted();
    return new Response(null, { status: 204, headers: policy });
  }
  const cancel = new AbortController();
  const signal = AbortSignal.any([cancel.signal, req.signal]);
  const check = () => {
    signal.throwIfAborted();
    if (Date.now() >= actor.expiresAt) throw new Denial(401);
    return authorize(chapterId, resource, grant.data, actor.token, signal, hosted);
  };
  const ref = await check();
  const requireCurrent = async () => {
    if (!same(ref, await check())) throw new Denial(403);
  };
  signal.throwIfAborted();
  const storage = (hosted?.reader ?? createReader)();
  const stored = await storage.head(ref.key, ref.version);
  signal.throwIfAborted();
  if (!same(ref, stored)) throw new Error();
  const range = resource === "thumbnail" ? null : req.headers.get("range");
  const span = interval(range, ref.byteLength);
  const headers = new Headers(policy);
  if (resource !== "thumbnail") headers.set("Accept-Ranges", "bytes");
  if (!span) {
    headers.set("Content-Range", "bytes */" + ref.byteLength);
    return new Response(null, { status: 416, headers });
  }
  const { start, end } = span;
  headers.set("Content-Length", String(end - start + 1));
  headers.set("Content-Type", contentType[resource]);
  if (range) headers.set("Content-Range", "bytes " + start + "-" + end + "/" + ref.byteLength);
  const init = { status: range ? 206 : 200, headers };
  if (req.method === "HEAD") {
    if (hosted) await requireCurrent();
    return new Response(null, init);
  }

  // Buffer only one slice. Never splice versions or expose partial, short storage reads.
  let offset = start;
  const read = async () => {
    if (offset !== start) await requireCurrent();
    signal.throwIfAborted();
    const length = Math.min(replaySliceLimit, end - offset + 1);
    const source = await storage.readPinned(ref, { offset, length, signal });
    const bytes = new Uint8Array(length);
    let written = 0;
    for await (const chunk of source) {
      if (!(chunk instanceof Uint8Array)) throw new Error();
      bytes.set(chunk, written);
      written += chunk.byteLength;
    }
    signal.throwIfAborted();
    if (written !== length) throw new Error();
    if (hosted) await requireCurrent();
    offset += length;
    return bytes;
  };
  // Surface initial storage failures before committing success headers.
  let first: Uint8Array | undefined = await read();
  signal.throwIfAborted();
  const usage = createReplayUsage({ chapterId, resource, grantId: grant.data }, (command) =>
    postReplayUsage(command, actor.token, hosted),
  );
  function finish() {
    first = undefined;
    req.signal.removeEventListener("abort", abort);
    return usage.finish();
  }
  function abort() {
    void finish();
  }
  req.signal.addEventListener("abort", abort, { once: true });
  return new Response(
    new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            signal.throwIfAborted();
            if (hosted && first) await requireCurrent();
            const bytes = first ?? (await read());
            signal.throwIfAborted();
            controller.enqueue(bytes);
            first = undefined;
            usage.enqueued(bytes.byteLength);
            if (offset > end) {
              controller.close();
              await finish();
            }
          } catch {
            controller.error(new Error("Replay interrupted"));
            console.info("replay", resource, signal.aborted ? "cancelled" : "interrupted");
            await finish();
          }
        },
        cancel() {
          cancel.abort();
          return finish();
        },
      },
      { highWaterMark: 0 },
    ),
    init,
  );
}

// Route modules supply a trusted server-side reader. Requests only select an authorized reference.
export function createReplayRoute(resource: Endpoint, createReader: CreateReader, mounted = false) {
  return async (req: Request, ctx: { params: Promise<{ chapterId: string }> }) => {
    let response: Response;
    try {
      const hosted =
        mounted && process.env.STORYTIME_HOSTED_REPLAY !== undefined
          ? hostedReplay(req)
          : undefined;
      response = await handle(req, (await ctx.params).chapterId, resource, createReader, hosted);
    } catch (error) {
      const status = error instanceof Denial ? error.status : 503;
      const headers = new Headers(policy);
      if (status === 429) headers.set("Retry-After", "60");
      response = new Response(null, { status, headers });
    }
    console.info("replay", resource, response.status);
    return response;
  };
}

export function route(resource: Endpoint) {
  return createReplayRoute(resource, createLocalReader, true);
}
