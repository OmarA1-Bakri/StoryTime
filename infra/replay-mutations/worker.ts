import type { PrivateR2ReplayWriteBucket } from "../../apps/worker/src/providers/storage/R2ReplayWriter";
import {
  allowedKey,
  authentic,
  namespace,
  path,
  secretPattern,
  sign,
  uuid,
  validSize,
} from "./protocol";

type ObjectInfo = NonNullable<Awaited<ReturnType<PrivateR2ReplayWriteBucket["head"]>>>;
type Environment = {
  APP_ENV?: string;
  STORYTIME_REPLAY_MUTATION_KEY?: string;
  REPLAY_BUCKET?: PrivateR2ReplayWriteBucket & { delete(key: string): Promise<void> };
};

const policy = { "cache-control": "private, no-store, no-transform" };
function unavailable() {
  return new Response(null, { status: 503, headers: policy });
}

export default {
  async fetch(request: Request, env: Environment): Promise<Response> {
    try {
      const url = new URL(request.url);
      const secret = env.STORYTIME_REPLAY_MUTATION_KEY;
      const bucket = env.REPLAY_BUCKET;
      if (
        env.APP_ENV !== "test" ||
        !bucket ||
        !secret ||
        !secretPattern.test(secret) ||
        request.method !== "POST" ||
        url.protocol !== "https:" ||
        url.pathname !== path ||
        url.search
      )
        return unavailable();
      const h = request.headers;
      const op = h.get("x-operation") ?? "";
      const key = h.get("x-key") ?? "";
      const id = h.get("x-id") ?? "";
      const time = h.get("x-time") ?? "";
      const args = h.get("x-args") ?? "";
      const signature = sign(secret, [namespace, op, key, id, time, args]);
      if (
        !authentic(signature, h.get("x-signature")) ||
        !allowedKey(key) ||
        !uuid.test(id) ||
        !/^\d{13}$/.test(time) ||
        Math.abs(Date.now() - Number(time)) > 30000
      )
        return unavailable();

      function reply(result: string, object?: ObjectInfo) {
        let meta = "";
        if (object) {
          const digest = object.checksums.sha256;
          if (
            object.key !== key ||
            !validSize(object.size) ||
            !(digest instanceof ArrayBuffer) ||
            digest.byteLength !== 32 ||
            (object.httpMetadata?.contentEncoding ?? "identity") !== "identity" ||
            !object.version ||
            !object.httpEtag ||
            (op !== "get" && (object.body || object.range))
          )
            return unavailable();
          meta = JSON.stringify([
            object.version,
            object.httpEtag,
            object.size,
            Buffer.from(digest).toString("hex"),
          ]);
        }
        const body = op === "get" ? object?.body : null;
        return new Response(body, {
          status: body ? 200 : 204,
          headers: {
            ...policy,
            "x-result": result,
            "x-meta": meta,
            "x-signature": sign(secret!, ["reply", signature, result, meta]),
          },
        });
      }
      if (op === "head" && !args) {
        const object = await bucket.head(key);
        return object === null ? reply("missing") : reply("object", object);
      }
      if (op === "get") {
        const [etag, start, count] = args.split(":");
        const offset = Number(start),
          length = Number(count);
        if (
          !etag ||
          !/^[A-Za-z0-9_-]{1,128}$/.test(etag) ||
          !validSize(offset) ||
          !validSize(length) ||
          !length
        )
          return unavailable();
        const object = await bucket.get(key, {
          onlyIf: { etagMatches: etag },
          range: { offset, length },
        });
        if (object === null) return reply("missing");
        if (
          !object.body ||
          object.range?.offset !== offset ||
          object.range.length !== length ||
          object.range.suffix !== undefined ||
          offset + length > object.size ||
          object.httpEtag !== '"' + etag + '"'
        ) {
          await object.body?.cancel();
          return unavailable();
        }
        return reply("object", object);
      }
      if (op === "delete" && !args) {
        await bucket.delete(key);
        return reply("removed");
      }
      if (op === "put") {
        const [sha256, size] = args.split(":");
        if (
          !sha256 ||
          !secretPattern.test(sha256) ||
          !size ||
          !validSize(Number(size)) ||
          h.get("content-length") !== size
        )
          return unavailable();
        const bytes = new Uint8Array(await request.arrayBuffer());
        if (bytes.length !== Number(size)) return unavailable();
        const onlyIf = new Headers({ "if-none-match": "*" });
        // Consume the signed admission exactly once, even if a duplicate arrives after purge.
        // A collision is never evidence of how the first invocation completed.
        const marker = "mutation-attempts/test/" + id;
        const claimed = await bucket.put(marker, new Uint8Array(), {
          onlyIf,
          sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        });
        if (claimed?.key !== marker) return unavailable();
        const object = await bucket.put(key, bytes, { onlyIf, sha256 });
        return object === null ? reply("exists") : reply("object", object);
      }
      return unavailable();
    } catch {
      return unavailable();
    }
  },
};
