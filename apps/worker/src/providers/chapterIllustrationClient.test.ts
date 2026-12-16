import { mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChapterIllustrationClient, type ChapterTurnLease } from "./chapterTurnClient";
import { provisionLocalIllustrationStore } from "./storage/LocalIllustrationIdentity";
import { privateIllustrationKey } from "./storage/PrivateIllustrationStore";

const origin = "http://127.0.0.1:3211";
const secret = "synthetic-fixture-secret-local-only";
const fence = {
  jobId: "job_1",
  workerId: "worker_1",
  leaseToken: "55d9f68f-84ab-46a3-a173-28d4c5393102",
};
const scope = {
  status: "submitted",
  environment: "test",
  chapterId: "chapter_1",
  turnId: "turn_1",
} as const;
const lease = {
  ...fence,
  attempt: 1,
  leaseUntil: 1_800_000_000_000,
  fallbackAt: 1_800_000_000_001,
  seal: {
    status: scope.status,
    turnId: scope.turnId,
    sealedBatonVersion: 2,
    authorityRevision: 1,
    track: {
      environment: scope.environment,
      chapterId: scope.chapterId,
      callId: "call_1",
      recordingId: "recording_1",
      segmentId: "segment_1",
      speaker: "child",
      participantSid: "PA_participant_1",
      trackSid: "TR_track_1",
    },
    startMs: 30,
    endMs: 130,
  },
  ageBand: "6-8",
  seed: {
    character: "rabbit",
    setting: "garden",
    problem: "lost-stars",
    tone: "gentle",
    visualFormat: "storybook",
  },
} satisfies ChapterTurnLease;
const image = {
  key: privateIllustrationKey(scope),
  sha256: "b".repeat(64),
  byteLength: 64,
  width: 16,
  height: 16,
  contentType: "image/webp",
} as const;
const receipt = { ...image, version: "123e4567-e89b-42d3-a456-426614174001" };
const failure = /^chapter_turn_service_request_failed$/;

beforeEach(() => {
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("NODE_ENV", "test");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("chapter illustration callbacks", () => {
  it.each([
    { ...scope, status: "open" },
    { ...scope, environment: "development" },
    { ...scope, chapterId: "chapter_2" },
    { ...scope, turnId: "turn_2" },
    { ...scope, jobId: "other" },
  ])("rejects scope drift before either POST %#", async (drifted) => {
    const fetcher = vi.fn<typeof fetch>();
    const client = createChapterIllustrationClient(origin, secret, lease, fetcher);
    const signal = new AbortController().signal;
    await expect(client.reserve(image, drifted as typeof scope, signal)).rejects.toThrow(failure);
    await expect(client.confirm(receipt, drifted as typeof scope, signal)).rejects.toThrow(failure);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects the wrong key, malformed metadata, and sentinel versions before POST", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const client = createChapterIllustrationClient(origin, secret, lease, fetcher);
    const signal = new AbortController().signal;
    const wrongKey = privateIllustrationKey({ ...scope, turnId: "turn_2" });
    await expect(client.reserve({ ...image, key: wrongKey }, scope, signal)).rejects.toThrow(
      failure,
    );
    await expect(client.confirm({ ...receipt, key: wrongKey }, scope, signal)).rejects.toThrow(
      failure,
    );
    await expect(client.reserve({ ...image, byteLength: 0 }, scope, signal)).rejects.toThrow(
      failure,
    );
    for (const version of ["null", "undefined", receipt.version + "\n"]) {
      await expect(client.confirm({ ...receipt, version }, scope, signal)).rejects.toThrow(failure);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects a malformed lease at construction", () => {
    const fetcher = vi.fn<typeof fetch>();
    expect(() =>
      createChapterIllustrationClient(origin, secret, { ...lease, leaseToken: "bad" }, fetcher),
    ).toThrow(/^chapter_turn_service_configuration_invalid$/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    ["NODE_ENV", "production"],
    ["APP_ENV", "development"],
  ] as const)("rejects callbacks when %s changes to %s", async (name, value) => {
    const fetcher = vi.fn<typeof fetch>();
    const client = createChapterIllustrationClient(origin, secret, lease, fetcher);
    const signal = new AbortController().signal;
    vi.stubEnv(name, value);
    await expect(client.reserve(image, scope, signal)).rejects.toThrow(failure);
    await expect(client.confirm(receipt, scope, signal)).rejects.toThrow(failure);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    ["reserve", image],
    ["confirm", receipt],
  ] as const)("retries the exact %s request after a committed reply is lost", async (op, data) => {
    const committed = new Set<string>();
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const body = String(init?.body);
      if (committed.has(body)) return Response.json({ accepted: true });
      committed.add(body);
      throw new Error("synthetic private transport detail");
    });
    const mutableLease = { ...lease };
    const client = createChapterIllustrationClient(origin, secret, mutableLease, fetcher);
    mutableLease.leaseToken = "other";
    const signal = new AbortController().signal;
    const invoke = () =>
      op === "reserve"
        ? client.reserve(data, scope, signal)
        : client.confirm(receipt, scope, signal);
    await expect(invoke()).rejects.toThrow(failure);
    expect(committed.size).toBe(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(invoke()).resolves.toEqual({ accepted: true });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(committed.size).toBe(1);
    for (const [url, request] of fetcher.mock.calls) {
      expect(String(url)).toBe(`${origin}/internal/chapter-turn/${op}-illustration`);
      expect(request).toEqual({
        method: "POST",
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body: JSON.stringify({ ...fence, image: data }),
        cache: "no-store",
        redirect: "error",
        signal: expect.any(AbortSignal),
      });
    }
  });

  it("returns server denial as a strict boolean acknowledgement", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ accepted: false }));
    const client = createChapterIllustrationClient(origin, secret, lease, fetcher);
    const signal = new AbortController().signal;
    await expect(client.reserve(image, scope, signal)).resolves.toEqual({ accepted: false });
    await expect(client.confirm(receipt, scope, signal)).resolves.toEqual({ accepted: false });
  });

  it.each([
    ["redirect", () => Response.redirect("https://other.example.test", 307)],
    ["denied status", () => Response.json({ accepted: true }, { status: 403 })],
    ["extra fields", () => Response.json({ accepted: true, detail: "synthetic private detail" })],
    ["coerced boolean", () => Response.json({ accepted: "true" })],
    ["malformed JSON", () => new Response("{")],
    ["oversized body", () => new Response(" ".repeat(16_385))],
  ] as const)("normalizes a %s response without retrying", async (_label, response) => {
    const fetcher = vi.fn<typeof fetch>(async () => response());
    const client = createChapterIllustrationClient(origin, secret, lease, fetcher);
    await expect(client.reserve(image, scope, new AbortController().signal)).rejects.toThrow(
      failure,
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("rejects an already cancelled callback without sending the fence", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const client = createChapterIllustrationClient(origin, secret, lease, fetcher);
    await expect(client.confirm(receipt, scope, AbortSignal.abort())).rejects.toThrow(failure);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("cancels an in-flight response body", async () => {
    const active = new AbortController();
    const cancel = vi.fn();
    const fetcher = vi.fn<typeof fetch>(
      async () =>
        new Response(
          new ReadableStream({
            pull: () => active.abort(new Error("synthetic private cancellation detail")),
            cancel,
          }),
        ),
    );
    const client = createChapterIllustrationClient(origin, secret, lease, fetcher);
    await expect(client.confirm(receipt, scope, active.signal)).rejects.toThrow(failure);
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("bounds a stalled fetch with the same deadline passed to the transport", async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const fetcher = vi.fn<typeof fetch>(() => new Promise<Response>(() => {}));
    const client = createChapterIllustrationClient(origin, secret, lease, fetcher);
    const pending = client.confirm(receipt, scope, new AbortController().signal);
    expect(timeout).toHaveBeenCalledWith(2_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    deadline.abort(new Error("synthetic private timeout detail"));
    await expect(pending).rejects.toThrow(failure);
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });
});

describe("marked chapter illustration callbacks", () => {
  let scratch: string;
  let rootDirectory: string;
  let expectedId: string;

  beforeEach(async () => {
    scratch = await mkdtemp(join(tmpdir(), "storytime-illustration-client-"));
    rootDirectory = join(scratch, "bound");
    expectedId = await provisionLocalIllustrationStore(rootDirectory);
  });

  afterEach(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  it("sends the verified store ID as a top-level field on reserve and confirm", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ accepted: true }));
    const binding = { rootDirectory, expectedId };
    const client = createChapterIllustrationClient(origin, secret, lease, fetcher, binding);
    binding.rootDirectory = join(scratch, "other");
    const signal = new AbortController().signal;

    await expect(client.reserve(image, scope, signal)).resolves.toEqual({ accepted: true });
    await expect(client.confirm(receipt, scope, signal)).resolves.toEqual({ accepted: true });
    expect(
      fetcher.mock.calls.map(([url, init]) => [String(url), JSON.parse(String(init?.body))]),
    ).toEqual([
      [
        `${origin}/internal/chapter-turn/reserve-illustration`,
        { ...fence, localStoreId: expectedId, image },
      ],
      [
        `${origin}/internal/chapter-turn/confirm-illustration`,
        { ...fence, localStoreId: expectedId, image: receipt },
      ],
    ]);
  });

  it("rechecks the local identity on each callback and fails before POST after replacement", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ accepted: true }));
    const client = createChapterIllustrationClient(origin, secret, lease, fetcher, {
      rootDirectory,
      expectedId,
    });
    const signal = new AbortController().signal;
    await expect(client.reserve(image, scope, signal)).resolves.toEqual({ accepted: true });
    const original = join(scratch, "original");
    await rename(rootDirectory, original);
    const replacementId = await provisionLocalIllustrationStore(rootDirectory);
    expect(replacementId).not.toBe(expectedId);

    await expect(client.reserve(image, scope, signal)).rejects.toThrow(failure);
    await expect(client.confirm(receipt, scope, signal)).rejects.toThrow(failure);
    expect(fetcher).toHaveBeenCalledTimes(1);

    await rename(rootDirectory, join(scratch, "replacement"));
    await rename(original, rootDirectory);
    await expect(client.confirm(receipt, scope, signal)).resolves.toEqual({ accepted: true });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("refuses an empty directory without provisioning it", async () => {
    const empty = join(scratch, "empty");
    await mkdir(empty);
    const fetcher = vi.fn<typeof fetch>();
    const client = createChapterIllustrationClient(origin, secret, lease, fetcher, {
      rootDirectory: empty,
      expectedId,
    });
    const signal = new AbortController().signal;

    await expect(client.reserve(image, scope, signal)).rejects.toThrow(failure);
    await expect(client.confirm(receipt, scope, signal)).rejects.toThrow(failure);
    expect(fetcher).not.toHaveBeenCalled();
    await expect(readdir(empty)).resolves.toEqual([]);
  });
});
