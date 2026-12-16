import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChapterCaptureManifest } from "../../../../../packages/validators/src/chapterCapture";
import {
  LocalChapterCaptureClosure,
  LocalChapterCaptureProducer,
  type ChapterCaptureClosureTarget,
  type ChapterCaptureProbeTarget,
} from "./ChapterCaptureClosure";
import { chapterCaptureBasename, LocalChapterCaptureSource } from "./ChapterCaptureSource";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const bytes = Buffer.from("generated synthetic sample");
const manifest: ChapterCaptureManifest = {
  schemaVersion: 1,
  environment: "test",
  familyId: "family",
  chapterId: "chapter-a",
  callId: "call",
  recordingId: "recording",
  segmentId: "segment-a",
  participantSid: "PA_1",
  trackSid: "TR_1",
  egressId: "EG_1",
  generation: 1,
  transportAttempt: 1,
  authorityVersion: 2,
  role: "child",
  source: "microphone",
  firstSampleAt: 1000,
  objectKey: "raw/test/segment-a-EG_1.ogg",
  expectation: {
    kind: "audio",
    codec: "opus",
    container: "ogg",
    timebase: "1/48000",
    durationMs: 1000,
    durationToleranceMs: 0,
    sizeBytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  },
};
const target: ChapterCaptureClosureTarget = {
  kind: "capture",
  environment: manifest.environment,
  familyId: manifest.familyId,
  chapterId: manifest.chapterId,
  recordingId: manifest.recordingId,
  segmentId: manifest.segmentId,
  egressId: manifest.egressId,
  key: manifest.objectKey,
  sha256: manifest.expectation.sha256,
  byteLength: bytes.length,
};
const basename = chapterCaptureBasename(target);
const probe: ChapterCaptureProbeTarget = { ...target, kind: "capture_probe", sha256: null };
const pending = { status: "provider_pending" };
const final = { status: "provider_final", sha256: target.sha256 };
const allowed = async () => true;
const signal = () => new AbortController().signal;

function barrier() {
  let release!: () => void;
  const passed = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { passed, release };
}

describe("local synthetic capture closure", () => {
  let fixture: string;
  let options: ConstructorParameters<typeof LocalChapterCaptureClosure>[0];
  let producer: LocalChapterCaptureProducer;
  let closer: LocalChapterCaptureClosure;
  let bodyPath: string;
  let manifestPath: string;

  beforeEach(async () => {
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("NODE_ENV", "test");
    fixture = await mkdtemp(join(await realpath(tmpdir()), "storytime-capture-closure-"));
    options = {
      rootDirectory: join(fixture, "spool"),
      producerStateDirectory: join(fixture, "producer"),
      environment: "test",
    };
    await Promise.all([mkdir(options.rootDirectory), mkdir(options.producerStateDirectory)]);
    producer = new LocalChapterCaptureProducer(options);
    closer = new LocalChapterCaptureClosure(options);
    bodyPath = join(options.rootDirectory, basename + ".body");
    manifestPath = join(options.rootDirectory, basename + ".json");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(fixture, { recursive: true, force: true });
  });

  function publish(input = manifest) {
    return producer.publish(input, async () => bytes, signal());
  }

  it("reports pending before a producer seals and returns the digest on duplicate inspections", async () => {
    const entered = barrier();
    const finish = barrier();
    expect(await closer.inspectExact(probe, signal())).toEqual(pending);
    const publishing = producer.publish(
      manifest,
      async () => {
        entered.release();
        await finish.passed;
        return bytes;
      },
      signal(),
    );
    try {
      await entered.passed;
      expect(await closer.inspectExact(probe, signal())).toEqual(pending);
    } finally {
      finish.release();
      await publishing;
    }

    const statePath = join(options.producerStateDirectory, basename);
    const sealPath = join(statePath, "finality.json");
    const originalSeal = await readFile(sealPath);
    const originalManifest = await readFile(manifestPath);
    const spoolEntries = await readdir(options.rootDirectory);
    expect(
      await Promise.all([
        closer.inspectExact(probe, signal()),
        new LocalChapterCaptureClosure(options).inspectExact(
          { ...probe, sha256: target.sha256 },
          signal(),
        ),
      ]),
    ).toEqual([final, final]);
    expect(await readdir(options.rootDirectory)).toEqual(spoolEntries);
    expect(await readdir(statePath)).toEqual(["finality.json"]);
    expect(await readFile(sealPath)).toEqual(originalSeal);
    expect(await readFile(manifestPath)).toEqual(originalManifest);
    expect(await readFile(bodyPath)).toEqual(bytes);
    expect(await closer.closeExact(target, async () => false, signal())).toBe("lease_lost");
    expect(await readdir(statePath)).toEqual(["finality.json"]);
  });

  it("discards evidence if inspection is cancelled during verification", async () => {
    await publish();
    const controller = new AbortController();
    const checkAbort = controller.signal.throwIfAborted.bind(controller.signal);
    const abortCheck = vi.spyOn(controller.signal, "throwIfAborted");
    abortCheck.mockImplementationOnce(checkAbort).mockImplementationOnce(() => {
      controller.abort();
      checkAbort();
    });
    expect(await closer.inspectExact(probe, controller.signal)).toEqual(pending);
    expect(controller.signal.aborted).toBe(true);
    expect(await closer.inspectExact(probe, controller.signal)).toEqual(pending);
    expect(await closer.inspectExact(probe, signal())).toEqual(final);
    expect(await readFile(bodyPath)).toEqual(bytes);
    expect(await readdir(join(options.producerStateDirectory, basename))).toEqual([
      "finality.json",
    ]);
  });

  it("requires the published seal even when both spool files are present", async () => {
    await publish();
    const sealPath = join(options.producerStateDirectory, basename, "finality.json");
    const pendingSeal = sealPath + ".pending";
    await rename(sealPath, pendingSeal);
    expect(await closer.inspectExact(probe, signal())).toEqual(pending);
    expect(await readFile(bodyPath)).toEqual(bytes);
    expect(JSON.parse(await readFile(manifestPath, "utf8"))).toEqual(manifest);
    await rename(pendingSeal, sealPath);
    expect(await closer.inspectExact(probe, signal())).toEqual(final);
  });

  it("leaves a replaced body untouched and withholds the digest", async () => {
    await publish();
    expect(await closer.inspectExact(probe, signal())).toEqual(final);
    const replacement = Buffer.alloc(bytes.length, 1);
    await writeFile(bodyPath, replacement);
    expect(await closer.inspectExact(probe, signal())).toEqual(pending);
    expect(await readFile(bodyPath)).toEqual(replacement);
    expect(JSON.parse(await readFile(manifestPath, "utf8"))).toEqual(manifest);
  });

  it.each([{ environment: "dev" as const }, { egressId: "EG_unknown" }, { sha256: "invalid" }])(
    "reports pending for an unknown or invalid probe %o",
    async (mismatch) => {
      await publish();
      expect(await closer.inspectExact({ ...probe, ...mismatch }, signal())).toEqual(pending);
      expect(await closer.inspectExact(probe, signal())).toEqual(final);
    },
  );

  it("only removes the matching source and manifest, preserving siblings and other versions", async () => {
    const otherSources = [
      {
        ...manifest,
        egressId: "EG_2",
        transportAttempt: 2,
        objectKey: "raw/test/segment-a-EG_2.ogg",
      },
      {
        ...manifest,
        egressId: "EG_3",
        chapterId: "chapter-b",
        objectKey: "raw/test/segment-a-EG_3.ogg",
      },
    ];
    await Promise.all([publish(), ...otherSources.map(publish)]);
    const importerSource = new LocalChapterCaptureSource(options);
    expect(await importerSource.loadManifest(target, signal())).toEqual(manifest);
    expect(await closer.closeExact(target, allowed, signal())).toBe("deleted");
    expect(await importerSource.loadManifest(target, signal())).toBeNull();
    expect(await importerSource.openBody(target, bytes.length, signal())).toBeNull();
    for (const source of otherSources) {
      const name = chapterCaptureBasename(source);
      expect(await readFile(join(options.rootDirectory, name + ".body"))).toEqual(bytes);
      expect(await importerSource.loadManifest(source, signal())).toEqual(source);
    }
    expect(
      await new LocalChapterCaptureClosure(options).closeExact(target, allowed, signal()),
    ).toBe("absent");
    await expect(
      new LocalChapterCaptureProducer(options).publish(manifest, async () => bytes, signal()),
    ).rejects.toMatchObject({ code: "EEXIST" });
  });

  it("excludes concurrent and late producers and waits for a real producer to finalize", async () => {
    const entered = barrier();
    const finish = barrier();
    const first = producer.publish(
      manifest,
      async () => {
        entered.release();
        await finish.passed;
        return bytes;
      },
      signal(),
    );
    try {
      await entered.passed;
      const unauthorizedLoader = vi.fn(async () => bytes);
      await expect(
        new LocalChapterCaptureProducer(options).publish(manifest, unauthorizedLoader, signal()),
      ).rejects.toMatchObject({ code: "EEXIST" });
      expect(unauthorizedLoader).not.toHaveBeenCalled();
      expect(await closer.closeExact(target, allowed, signal())).toBe("retryable");
    } finally {
      finish.release();
      await first;
    }
    expect(await closer.closeExact(target, allowed, signal())).toBe("deleted");
    const alternateState = join(fixture, "alternate-state");
    await mkdir(alternateState);
    const lateProducer = new LocalChapterCaptureProducer({
      ...options,
      producerStateDirectory: alternateState,
    });
    const loader = vi.fn(async () => bytes);
    await expect(lateProducer.publish(manifest, loader, signal())).rejects.toMatchObject({
      code: "EEXIST",
    });
    expect(loader).not.toHaveBeenCalled();
  });

  it("resumes after a worker process exits between removals and requires authorization again", async () => {
    await publish();
    const moduleUrl = new URL("./ChapterCaptureClosure.ts", import.meta.url).href;
    const child = `
      import { LocalChapterCaptureClosure } from ${JSON.stringify(moduleUrl)};
      const closure = new LocalChapterCaptureClosure(${JSON.stringify(options)});
      let approvals = 0;
      await closure.closeExact(${JSON.stringify(target)}, async () => {
        if (++approvals === 4) process.exit(17);
        return true;
      }, new AbortController().signal);
    `;
    const run = promisify(execFile);
    await expect(
      run(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", child], {
        timeout: 25_000,
      }),
    ).rejects.toMatchObject({ code: 17 });
    await expect(readFile(bodyPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await readFile(manifestPath, "utf8"))).toEqual(manifest);
    const restarted = new LocalChapterCaptureClosure(options);
    const statePath = join(options.producerStateDirectory, basename);
    const stateEntries = await readdir(statePath);
    const seal = await readFile(join(statePath, "finality.json"));
    const intent = "purging-" + createHash("sha256").update(seal).digest("hex");
    expect(stateEntries).toEqual(["finality.json", intent]);
    const intentPath = join(statePath, intent);
    const wrongIntent = join(statePath, "purging-" + "0".repeat(64));
    await rename(intentPath, wrongIntent);
    expect(await restarted.inspectExact(probe, signal())).toEqual(pending);
    await rename(wrongIntent, intentPath);
    expect(await restarted.inspectExact(probe, signal())).toEqual(final);
    expect(await readdir(statePath)).toEqual(stateEntries);
    await expect(readFile(bodyPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await readFile(manifestPath, "utf8"))).toEqual(manifest);
    expect(await restarted.closeExact(target, async () => false, signal())).toBe("lease_lost");
    expect(await restarted.closeExact(target, allowed, signal())).toBe("deleted");
    expect(
      await new LocalChapterCaptureClosure(options).closeExact(target, allowed, signal()),
    ).toBe("absent");
  }, 30_000);

  it("requires a fresh authorization even after a durable authorized purge removed both files", async () => {
    await publish();
    let approvals = 0;
    expect(await closer.closeExact(target, async () => ++approvals < 5, signal())).toBe(
      "lease_lost",
    );
    expect(await readdir(options.rootDirectory)).toEqual(["." + basename + ".producer"]);
    expect(await closer.inspectExact(probe, signal())).toEqual(final);
    expect(
      await new LocalChapterCaptureClosure(options).closeExact(target, allowed, signal()),
    ).toBe("absent");
  });

  it("defers an untouched legacy or missing source even with plausible spool-local proof", async () => {
    const authorize = vi.fn(allowed);
    expect(await closer.closeExact(target, authorize, signal())).toBe("retryable");
    await writeFile(bodyPath, bytes);
    await writeFile(manifestPath, JSON.stringify(manifest));
    await writeFile(
      join(options.rootDirectory, basename + ".finality.json"),
      JSON.stringify(target),
    );
    expect(await closer.inspectExact(probe, signal())).toEqual(pending);
    expect(await closer.closeExact(target, authorize, signal())).toBe("retryable");
    expect(authorize).not.toHaveBeenCalled();
    expect(await readFile(bodyPath)).toEqual(bytes);
  });

  it("does not infer an authorized prior removal from one missing sealed file", async () => {
    await publish();
    await unlink(bodyPath);
    expect(await closer.inspectExact(probe, signal())).toEqual(pending);
    expect(await closer.closeExact(target, allowed, signal())).toBe("retryable");
    expect(await readFile(manifestPath, "utf8")).toContain(manifest.recordingId);
    expect(await readdir(join(options.producerStateDirectory, basename))).toEqual([
      "finality.json",
    ]);
  });

  it.each([
    { familyId: "other-family" },
    { chapterId: "chapter-b" },
    { recordingId: "other-recording" },
    { segmentId: "other-segment" },
    { key: "raw/test/unbound.ogg" },
    { key: "raw/test/../unbound.ogg" },
    { sha256: "a".repeat(64) },
    { byteLength: bytes.length + 1 },
  ])("refuses a mismatched or unknown binding %o", async (mismatch) => {
    await publish();
    expect(await closer.inspectExact({ ...probe, ...mismatch }, signal())).toEqual(pending);
    expect(await closer.inspectExact(probe, signal())).toEqual(final);
    const authorize = vi.fn(allowed);
    expect(await closer.closeExact({ ...target, ...mismatch }, authorize, signal())).toBe(
      "conflict",
    );
    expect(authorize).not.toHaveBeenCalled();
    expect(await readFile(bodyPath)).toEqual(bytes);
  });

  it("defers an unrecognized egress even when the rest of the target matches", async () => {
    await publish();
    expect(await closer.closeExact({ ...target, egressId: "EG_unknown" }, allowed, signal())).toBe(
      "retryable",
    );
    expect(await readFile(bodyPath)).toEqual(bytes);
  });

  it("refuses to use a seal with a different spool", async () => {
    await publish();
    const replacement = join(fixture, "other-spool");
    await mkdir(replacement);
    const otherSpool = new LocalChapterCaptureClosure({ ...options, rootDirectory: replacement });
    expect(await otherSpool.inspectExact(probe, signal())).toEqual(pending);
    expect(await otherSpool.closeExact(target, allowed, signal())).toBe("conflict");
    expect(await readFile(bodyPath)).toEqual(bytes);
  });

  it("refuses a manifest replacement and a body linked to another location", async () => {
    await publish();
    const sibling = join(options.rootDirectory, "unrelated-body");
    await link(bodyPath, sibling);
    expect(await closer.inspectExact(probe, signal())).toEqual(pending);
    expect(await closer.closeExact(target, allowed, signal())).toBe("conflict");
    await unlink(sibling);
    await writeFile(manifestPath, JSON.stringify({ ...manifest, authorityVersion: 3 }));
    expect(await closer.inspectExact(probe, signal())).toEqual(pending);
    expect(await closer.closeExact(target, allowed, signal())).toBe("conflict");
    expect(await readFile(bodyPath)).toEqual(bytes);
  });

  it("refuses a replacement that appears while waiting for fresh authorization", async () => {
    await publish();
    const replacement = Buffer.alloc(bytes.length, 1);
    let approvals = 0;
    const authorize = async () => {
      if (++approvals === 3) {
        await unlink(bodyPath);
        await writeFile(bodyPath, replacement);
      }
      return true;
    };
    expect(await closer.closeExact(target, authorize, signal())).toBe("conflict");
    expect(await readFile(bodyPath)).toEqual(replacement);
    expect(await readFile(manifestPath, "utf8")).toContain(manifest.recordingId);
  });

  it("preserves a failed writer's permanent claim and defers unverified bytes", async () => {
    await expect(
      producer.publish(manifest, async () => Buffer.from("different"), signal()),
    ).rejects.toThrow("chapter_capture_closure_conflict");
    await expect(publish()).rejects.toMatchObject({ code: "EEXIST" });
    expect(await closer.inspectExact(probe, signal())).toEqual(pending);
    expect(await closer.closeExact(target, allowed, signal())).toBe("retryable");
    expect(await readdir(options.rootDirectory)).toEqual(["." + basename + ".producer"]);
  });

  it("refuses live mode at construction and after the environment changes", async () => {
    await publish();
    vi.stubEnv("APP_ENV", "production");
    expect(() => new LocalChapterCaptureClosure(options)).toThrow(
      "chapter_capture_closure_sandbox_disabled",
    );
    expect(() => new LocalChapterCaptureProducer(options)).toThrow(
      "chapter_capture_closure_sandbox_disabled",
    );
    expect(await closer.inspectExact(probe, signal())).toEqual(pending);
    expect(await closer.closeExact(target, allowed, signal())).toBe("retryable");
    expect(await readFile(bodyPath)).toEqual(bytes);
  });
});
