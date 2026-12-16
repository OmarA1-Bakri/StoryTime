import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChapterTurnSeal } from "../chapterTurnClient";
import { createSyntheticTurnHost, seedSyntheticTurnSource } from "./SyntheticTurnHost";

const seal: ChapterTurnSeal = {
  status: "submitted",
  turnId: "turn",
  sealedBatonVersion: 4,
  authorityRevision: 3,
  track: {
    environment: "test",
    callId: "call",
    chapterId: "chapter",
    recordingId: "recording",
    segmentId: "segment",
    speaker: "child",
    participantSid: "PA_child",
    trackSid: "TR_child",
  },
  startMs: 0,
  endMs: 100,
};
const pcm = Buffer.alloc(3200);
for (let i = 0; i < 1600; i++) pcm.writeInt16LE(((i * i + 113 * i) % 65536) - 32768, i * 2);
pcm.writeInt16LE(32767, 3198);
const fixture = { firstSampleAtMs: 0, sampleRate: 16000, pcm };
let base: string;
let root: string;
let lifetime: AbortController;

beforeEach(async () => {
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("NODE_ENV", "test");
  base = await mkdtemp(join(tmpdir(), "storytime-pcm-"));
  root = join(base, "fixture");
  await mkdir(root);
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, base);
  lifetime = new AbortController();
});
afterEach(async () => {
  lifetime.abort();
  vi.unstubAllEnvs();
  try {
    expect(await readdir(base)).toEqual(["fixture"]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

async function host() {
  await seedSyntheticTurnSource(root, seal, fixture);
  return createSyntheticTurnHost(root);
}
async function resolved() {
  const resolve = await host();
  const source = await resolve(seal, lifetime.signal);
  if (!source) throw new Error("missing fixture");
  return source;
}
function request() {
  return {
    seal,
    signal: new AbortController().signal,
    authorize: vi.fn(async (): Promise<ChapterTurnSeal | null> => seal),
  };
}

describe("private synthetic submitted PCM", () => {
  it.each([0, 123])(
    "returns every supplied sample at origin %i and wipes on disposal or abort",
    async (startMs) => {
      const current = { ...seal, startMs, endMs: startMs + 100 };
      await seedSyntheticTurnSource(root, current, { ...fixture, firstSampleAtMs: startMs });
      const resolve = await createSyntheticTurnHost(root);
      const source = await resolve(
        Object.fromEntries(Object.entries(current).reverse()) as ChapterTurnSeal,
        lifetime.signal,
      );
      if (!source) throw new Error("missing fixture");
      const authorize = vi.fn(async () => current);
      const result = await source.read({ ...request(), seal: current, authorize });
      expect(result.status).toBe("ready");
      if (result.status !== "ready") throw new Error(result.code);
      expect(authorize.mock.calls.length).toBeGreaterThanOrEqual(4);
      expect(result.sampleCount).toBe(1600);
      expect(result.wav.readInt16LE(44)).toBe(-32768);
      expect(result.wav.readInt16LE(result.wav.length - 2)).toBe(32767);
      expect(result.wav.subarray(44).equals(pcm)).toBe(true);
      if (startMs === 0) result.dispose();
      else lifetime.abort();
      expect(result.wav.every((byte) => byte === 0)).toBe(true);
      source.dispose();
      expect((await source.read(request())).status).toBe("failed");
      expect((await readdir(root)).sort()).toEqual(["submitted.wav", "synthetic-turn-v1.json"]);
    },
    30000,
  );
  it.each(["NODE_ENV", "APP_ENV"])(
    "rejects production %s at startup and after resolution",
    async (name) => {
      const source = await resolved();
      vi.stubEnv(name, "production");
      await expect(createSyntheticTurnHost(root)).rejects.toThrow("synthetic_turn_unavailable");
      expect((await source.read(request())).status).toBe("failed");
    },
  );
  it("refuses relative, missing, unseeded or shared roots", async () => {
    for (const path of [".", join(root, "absent"), root])
      await expect(createSyntheticTurnHost(path)).rejects.toThrow("synthetic_turn_unavailable");
    await writeFile(join(root, "other"), "");
    await expect(seedSyntheticTurnSource(root, seal, fixture)).rejects.toThrow();
    expect(await readdir(root)).toEqual(["other"]);
  });
  it.each([
    { firstSampleAtMs: 1 },
    { sampleRate: 7999 },
    { pcm: pcm.subarray(1) },
    { pcm: Buffer.alloc(3202) },
  ])("rejects imprecise or excessive samples %#", async (patch) => {
    await expect(seedSyntheticTurnSource(root, seal, { ...fixture, ...patch })).rejects.toThrow();
    expect(await readdir(root)).toEqual([]);
  });
  it("denies changed track, interval, authority and read seal", async () => {
    const resolve = await host();
    for (const patch of [
      { track: { ...seal.track, segmentId: "other" } },
      { endMs: 99 },
      { authorityRevision: 4 },
      { turnId: "../other" },
    ]) {
      expect(await resolve({ ...seal, ...patch }, lifetime.signal)).toBeNull();
    }
    const source = await resolve(seal, lifetime.signal);
    expect(await source?.read({ ...request(), seal: { ...seal, sealedBatonVersion: 5 } })).toEqual({
      status: "failed",
      code: "authority_denied",
    });
  });
  it("refuses clock drift even on reopen", async () => {
    const resolve = await host();
    const path = join(root, "synthetic-turn-v1.json");
    const json = await readFile(path, "utf8");
    await writeFile(path, json.replace('"firstSampleAtMs":0', '"firstSampleAtMs":1'));
    expect(await resolve(seal, lifetime.signal)).toBeNull();
    const reopened = await createSyntheticTurnHost(root);
    expect(await reopened(seal, lifetime.signal)).toBeNull();
  });
  it("rejects replacement with another independently seeded directory", async () => {
    const source = await resolved();
    const old = join(base, "old");
    await rename(root, old);
    try {
      await seedReplacement();
      expect((await source.read(request())).status).toBe("failed");
    } finally {
      await rm(old, { recursive: true });
    }
    async function seedReplacement() {
      await mkdir(root);
      await seedSyntheticTurnSource(root, seal, fixture);
    }
  });
  it("rejects altered samples after reopening", async () => {
    await host();
    const path = join(root, "submitted.wav");
    const wav = await readFile(path);
    wav[45] ^= 1;
    await writeFile(path, wav);
    const resolve = await createSyntheticTurnHost(root);
    const source = await resolve(seal, lifetime.signal);
    expect((await source?.read(request()))?.status).toBe("failed");
  });
  it.each([1, 2, 4])(
    "denies revoked authority at check %i",
    async (step) => {
      const source = await resolved();
      let n = 0;
      const result = await source.read({
        ...request(),
        authorize: async () => (++n === step ? null : seal),
      });
      expect(result).toEqual({ status: "failed", code: "authority_denied" });
      expect(n).toBe(step);
    },
    30000,
  );
  it("cancels a stalled authorization on disposal without waiting for a timer", async () => {
    const source = await resolved();
    const result = await source.read({
      ...request(),
      authorize: () => {
        source.dispose();
        return new Promise(() => undefined);
      },
    });
    expect(result).toEqual({ status: "failed", code: "cancelled" });
  });
  it("rejects a pre-aborted lifetime", async () => {
    const resolve = await host();
    lifetime.abort();
    expect(await resolve(seal, lifetime.signal)).toBeNull();
  });
});
