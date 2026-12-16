import { randomUUID } from "node:crypto";
import {
  allowedKey,
  authentic,
  namespace,
  path,
  secretPattern,
  sign,
  uuid,
  validSize,
} from "../../../../../infra/replay-mutations/protocol";
import type { ExclusiveReplayNamespaceMutations } from "./CoordinatedR2ReplayStorage";
import type { PrivateR2ReplayBucket } from "./R2ReplayReadTransport";
import type { ReplayWriteAttempt } from "./ReplayMutationLedger";

type ObjectInfo = NonNullable<Awaited<ReturnType<PrivateR2ReplayBucket["head"]>>>;
function fail(): never {
  throw new Error("PRIVATE_REPLAY_STORAGE_ERROR");
}

export class HostedReplayBucket
  implements PrivateR2ReplayBucket, ExclusiveReplayNamespaceMutations
{
  readonly mode = "exclusive-namespace";
  readonly namespace = namespace;
  constructor(
    private readonly origin: string,
    private readonly secret: string,
    private readonly send: typeof fetch = fetch,
  ) {
    if (!secretPattern.test(secret) || !/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(origin))
      fail();
  }
  head(key: string) {
    return this.request("head", key);
  }
  get(key: string, { onlyIf, range }: Parameters<PrivateR2ReplayBucket["get"]>[1]) {
    return this.request(
      "get",
      key,
      [onlyIf.etagMatches, range.offset, range.length].join(":"),
      undefined,
      undefined,
      range,
    );
  }
  async put(
    attempt: ReplayWriteAttempt,
    bytes: Uint8Array<ArrayBuffer>,
    options: { onlyIf: Headers; sha256: string },
  ) {
    if (
      attempt.namespace !== namespace ||
      !uuid.test(attempt.attemptId) ||
      options.onlyIf.get("if-none-match") !== "*" ||
      !secretPattern.test(options.sha256) ||
      !validSize(bytes.length)
    )
      fail();
    return this.request(
      "put",
      attempt.key,
      options.sha256 + ":" + bytes.length,
      attempt.attemptId,
      bytes,
    );
  }
  async delete(key: string) {
    await this.request("delete", key);
  }

  private async request(
    op: "put" | "head" | "get" | "delete",
    key: string,
    args = "",
    id: string = randomUUID(),
    body?: Uint8Array<ArrayBuffer>,
    range?: { offset: number; length: number },
  ): Promise<ObjectInfo | null> {
    if (!allowedKey(key)) fail();
    const time = String(Date.now());
    const signature = sign(this.secret, [namespace, op, key, id, time, args]);
    let response: Response | undefined;
    let reading = false;
    try {
      response = await this.send(this.origin + path, {
        method: "POST",
        body,
        headers: {
          "x-operation": op,
          "x-key": key,
          "x-id": id,
          "x-time": time,
          "x-args": args,
          "x-signature": signature,
          ...(body && { "content-length": String(body.length) }),
        },
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(30000),
      });
      const result = response.headers.get("x-result") ?? "";
      const meta = response.headers.get("x-meta") ?? "";
      if (
        response.status !== (response.body ? 200 : 204) ||
        response.redirected ||
        !authentic(
          sign(this.secret, ["reply", signature, result, meta]),
          response.headers.get("x-signature"),
        )
      )
        fail();
      if (
        !meta &&
        !response.body &&
        ((result === "missing" && (op === "head" || op === "get")) ||
          (op === "put" && result === "exists") ||
          (op === "delete" && result === "removed"))
      )
        return null;
      if (result !== "object" || op === "delete" || Boolean(response.body) !== Boolean(range))
        fail();
      const fields: unknown = JSON.parse(meta);
      if (!Array.isArray(fields) || fields.length !== 4) fail();
      const [version, httpEtag, size, digest]: unknown[] = fields;
      if (
        typeof version !== "string" ||
        !/^(?!null$)[A-Za-z0-9_.~+/=-]{1,1024}$/.test(version) ||
        typeof httpEtag !== "string" ||
        !/^"[A-Za-z0-9_-]{1,128}"$/.test(httpEtag) ||
        version === httpEtag.slice(1, -1) ||
        typeof size !== "number" ||
        !validSize(size) ||
        typeof digest !== "string" ||
        !secretPattern.test(digest)
      )
        fail();
      const object = {
        key,
        version,
        httpEtag,
        size,
        checksums: { sha256: Uint8Array.from(Buffer.from(digest, "hex")).buffer },
      };
      if (range && response.body) {
        reading = true;
        return { ...object, range, body: response.body };
      }
      return object;
    } catch {
      return fail();
    } finally {
      if (!reading) void response?.body?.cancel().catch(() => {});
    }
  }
}
