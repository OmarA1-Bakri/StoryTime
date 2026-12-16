import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, vi, afterEach, beforeEach } from "vitest";
import handler from "../../../../../infra/replay-mutations/worker";
import reader from "../../../../../infra/replay-reader/worker";
import { replayHeader, replayReaderPath } from "../../../../../infra/replay-reader/protocol";
import { namespace } from "../../../../../infra/replay-mutations/protocol";
import { hostedReplayFactory } from "../../hostedBeta";
import { SqliteReplayMutationStore } from "./SqliteReplayMutationStore";
import { ReplayMutationLedger } from "./ReplayMutationLedger";
import type { PrivateR2ReplayWriteBucket } from "./R2ReplayWriter";

const key = "replays/test/" + "1".repeat(64) + "/replay.mp4";
const bytes = Buffer.from("synthetic");
const content = {
  sha256: createHash("sha256").update(bytes).digest("hex"),
  byteLength: bytes.length,
};
async function* source() {
  yield bytes;
}
const target = { key, ...content, version: null };
const secret = "f".repeat(64);

function synthetic() {
  const data = new Map<string, Uint8Array>();
  function head(key: string) {
    const value = data.get(key);
    if (!value) return null;
    return {
      key,
      version: "generation-1",
      httpEtag: '"etag"',
      size: value.length,
      checksums: { sha256: Uint8Array.from(createHash("sha256").update(value).digest()).buffer },
    };
  }
  const bucket: PrivateR2ReplayWriteBucket & { delete(key: string): Promise<void> } = {
    head: async (key) => head(key),
    get: async (key, { range, onlyIf }) => {
      expect(onlyIf.etagMatches).toBe("etag");
      const part = data.get(key)!.slice(range.offset, range.offset + range.length);
      return { ...head(key)!, range, body: new Response(part).body! };
    },
    put: async (key, value, options) => {
      expect(options.onlyIf.get("if-none-match")).toBe("*");
      expect(createHash("sha256").update(value).digest("hex")).toBe(options.sha256);
      if (data.has(key)) return null;
      data.set(key, value);
      return head(key);
    },
    delete: async (key) => {
      data.delete(key);
    },
  };
  const dispatch = (request: Request) =>
    handler.fetch(request, {
      APP_ENV: "test",
      REPLAY_BUCKET: bucket,
      STORYTIME_REPLAY_MUTATION_KEY: secret,
    });
  const send: typeof fetch = async (url, init) => dispatch(new Request(url, init));
  return { data, dispatch, send, bucket };
}

let root: string;
let path: string;
let close: (() => void) | undefined;
function open(send: typeof fetch) {
  close?.();
  close = undefined;
  const factory = hostedReplayFactory(
    {
      APP_ENV: "test",
      NODE_ENV: "test",
      STORYTIME_CHAPTER_PURGE: "1",
      CONVEX_SITE_URL: "https://synthetic.convex.site",
      STORYTIME_HOSTED_REPLAY: "isolated-preview",
      STORYTIME_REPLAY_MUTATION_URL: "https://mutation.invalid",
      STORYTIME_REPLAY_MUTATION_KEY: secret,
      STORYTIME_REPLAY_LEDGER_PATH: path,
    },
    send,
  )!;
  const host = factory();
  close = host.close;
  return host.storage;
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hosted-bucket-"));
  path = join(root, "ledger.db");
  SqliteReplayMutationStore.provision(path);
});
afterEach(() => {
  close?.();
  close = undefined;
  rmSync(root, { recursive: true, force: true });
});

it.each(["replay.mp4", "captions.vtt", "thumbnail.jpg"])(
  "publishes %s to the reader namespace and removes it after purge",
  async (name) => {
    const { send, bucket } = synthetic();
    const storage = open(send);
    const object = await storage.createImmutable(
      key.replace("replay.mp4", name),
      source(),
      content,
    );
    const readerKey = "e".repeat(64);
    const head = () =>
      reader.fetch(
        new Request("https://reader.invalid" + replayReaderPath, {
          method: "HEAD",
          headers: { authorization: "Bearer " + readerKey, [replayHeader.key]: object.key },
        }),
        { APP_ENV: "test", STORYTIME_REPLAY_READER_KEY: readerKey, REPLAY_BUCKET: bucket },
      );
    const response = await head();
    expect(response.status).toBe(200);
    expect(response.headers.get(replayHeader.version)).toBe(object.version);
    expect(response.headers.get(replayHeader.sha256)).toBe(content.sha256);
    expect(response.headers.get(replayHeader.size)).toBe(String(bytes.length));
    expect(await storage.purgeKey(object, () => true)).toBe("deleted");
    expect((await head()).status).toBe(404);
  },
);

it("pins duplicate writes and ranges, refreshes authority and maintains a permanent fence after restart", async () => {
  const { data, dispatch, send } = synthetic();
  let original: Request | undefined;
  const writer = open(async (url, init) => {
    original ??= new Request(url, init);
    return send(url, init);
  });
  const receipt = await writer.createImmutable(key, source(), content);
  expect(receipt).toEqual({ ...target, version: "generation-1" });
  expect(await writer.createImmutable(key, source(), content)).toEqual(receipt);
  const stream = await writer.readPinned(receipt, { offset: 1, length: 3 });
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  expect(Buffer.concat(chunks)).toEqual(bytes.subarray(1, 4));
  const authority = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect(await writer.purgeKey(receipt, authority)).toBe("denied");
  expect(data.has(key)).toBe(true);
  expect(await open(send).purgeKey(receipt, () => true)).toBe("deleted");
  expect((await dispatch(original!)).status).toBe(503);
  await expect(open(send).createImmutable(key, source(), content)).rejects.toThrow(
    "PRIVATE_REPLAY_KEY_CONFLICT",
  );
  expect(data.has(key)).toBe(false);
});

it("holds a delayed PUT through restart, absence and late commit until exact evidence", async () => {
  const { data, dispatch, send } = synthetic();
  let delayed: Request | undefined;
  const writer = open(async (url, init) => {
    delayed = new Request(url, init);
    return new Response(null, { status: 204, headers: { "x-result": "exists" } });
  });
  await expect(writer.createImmutable(key, source(), content)).rejects.toThrow(
    "PRIVATE_REPLAY_STORAGE_ERROR",
  );
  const purger = open(send);
  expect(await purger.purgeKey(target, () => true)).toBe("pending");
  expect((await dispatch(delayed!)).status).toBe(204);
  expect(await purger.purgeKey(target, () => true)).toBe("pending");
  expect(data.has(key)).toBe(true);
  const store = SqliteReplayMutationStore.open(path);
  try {
    const ledger = new ReplayMutationLedger(store);
    const attempt = { key, namespace, attemptId: delayed!.headers.get("x-id")! };
    expect(await ledger.reconcileWrite(attempt, async () => null)).toBe(false);
    expect(
      await ledger.reconcileWrite(attempt, async () => ({ ...attempt, outcome: "committed" })),
    ).toBe(true);
  } finally {
    store.close();
  }
  expect(await open(send).purgeKey(target, () => true)).toBe("deleted");
  expect(data.has(key)).toBe(false);
});

it("rejects forged operations and out-of-scope keys", async () => {
  const { data, dispatch } = synthetic();
  const storage = open(async (url, init) => {
    const request = new Request(url, init);
    request.headers.set("x-key", key.replace("replay.mp4", "thumbnail.jpg"));
    return dispatch(request);
  });
  await expect(storage.createImmutable(key, source(), content)).rejects.toThrow();
  await expect(storage.head(key.replace("/test/", "/prod/"))).rejects.toThrow();
  expect(data.size).toBe(0);
});
