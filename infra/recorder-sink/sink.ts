import { createHash, createPublicKey, sign, type KeyObject } from "node:crypto";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  bindMeasuredCapture,
  publishMeasuredCapture,
  type MuxerMeasurement,
  type StoppedCaptureOutput,
} from "../capture-producer/producer";
import {
  admission,
  block,
  digest,
  measurementDomain,
  nsPerSecond,
  readEvidence,
  stopped,
  verifyClock,
  type SignedEvidence,
} from "./evidence";
import { profile, sealMedia, spoolLimit, type MediaTools } from "./media";

type Publisher = Omit<Parameters<typeof publishMeasuredCapture>[1], "recorderPublicKey">;
type Result = Awaited<ReturnType<typeof publishMeasuredCapture>> | { status: "cleanup_failed" };

function isAbsent(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function removeIfPresent(action: () => void) {
  try {
    action();
    return true;
  } catch (error) {
    return isAbsent(error);
  }
}

function absent(path: string) {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return isAbsent(error);
  }
}

/** Bind this entry point to an isolated, private test recorder process. */
export function openRecorderSink({
  root,
  permit,
  controlKey,
  sourceKey,
  signingKey,
  tools,
  publisher,
  signal,
}: {
  root: string;
  permit: SignedEvidence;
  controlKey: KeyObject;
  sourceKey: KeyObject;
  signingKey: KeyObject;
  tools: MediaTools;
  publisher: Publisher;
  signal: AbortSignal;
}) {
  if (
    process.env.NODE_ENV !== "test" ||
    process.env.APP_ENV !== "test" ||
    signingKey.type !== "private" ||
    signingKey.asymmetricKeyType !== "ed25519" ||
    sourceKey.type !== "public" ||
    sourceKey.asymmetricKeyType !== "ed25519" ||
    sourceKey.equals(controlKey) ||
    !isAbsolute(root) ||
    !lstatSync(root).isDirectory() ||
    signal.aborted
  ) {
    throw new Error("recorder_unavailable");
  }
  const recorderPublicKey = createPublicKey(signingKey);
  if (sourceKey.equals(recorderPublicKey) || controlKey.equals(recorderPublicKey)) {
    throw new Error("recorder_unavailable");
  }

  const { data: accepted, digest: admissionDigest } = readEvidence(admission, permit, controlKey);
  const { identity, format, clockId, attemptId } = accepted;
  const selected = profile(format);
  const pathPrefix = `chapter-egress/v1/test/${identity.role}-${identity.source}/`;
  const pathPattern = identity.outputPath.split("{time}");
  const [pathStart, pathEnd = ""] = pathPattern;
  if (
    format.kind !== (identity.source === "microphone" ? "audio" : "video") ||
    !pathStart?.startsWith(pathPrefix) ||
    !identity.objectKey.startsWith(pathStart) ||
    !identity.objectKey.endsWith(pathEnd) ||
    (pathPattern.length === 1 && identity.objectKey !== pathStart) ||
    (pathPattern.length === 2 &&
      !/^[A-Za-z0-9_.-]+$/.test(
        identity.objectKey.slice(pathStart.length, identity.objectKey.length - pathEnd.length),
      )) ||
    pathPattern.length > 2
  ) {
    throw new Error("invalid_recorder_admission");
  }

  // This directory is the exclusive local writer claim for the admitted generation.
  // Its parent must be on an isolated private volume, including the platform ACL on Windows.
  const directory = join(root, digest(Buffer.from(identity.objectKey)));
  mkdirSync(directory, { mode: 0o700 });
  const raw = join(directory, "retained.raw");
  const partial = join(directory, "mux.partial");
  const sealed = join(directory, "mux.sealed");
  const cancellation = new AbortController();
  const active = AbortSignal.any([signal, cancellation.signal, AbortSignal.timeout(120_000)]);
  const retainedHash = createHash("sha256");

  let fd: number | undefined;
  let accepting = true;
  let released = false;
  let verifiedAbsent = false;
  let result: Promise<Result> | undefined;
  let sourceOrigin: bigint | undefined;
  let nextUnit = 0;
  let retainedUnits = 0;
  let firstSample: bigint | undefined;

  function closeWriter() {
    if (fd === undefined) return;
    const handle = fd;
    fd = undefined;
    closeSync(handle);
  }

  function removeMedia() {
    let closed = true;
    try {
      closeWriter();
    } catch {
      closed = false;
    }
    const removed = [raw, partial, sealed].map((path) => {
      return removeIfPresent(() => unlinkSync(path)) && absent(path);
    });
    return closed && removed.every(Boolean);
  }

  function cleanup() {
    if (released) return verifiedAbsent;
    if (!removeMedia() || !removeIfPresent(() => rmdirSync(directory))) return false;
    released = true;
    verifiedAbsent = absent(directory);
    active.removeEventListener("abort", fence);
    return verifiedAbsent;
  }

  function fence() {
    accepting = false;
    if (!result) cleanup();
  }
  active.addEventListener("abort", fence, { once: true });

  try {
    fd = openSync(raw, "wx", 0o600);
  } catch {
    throw new Error(cleanup() ? "recorder_unavailable" : "recorder_cleanup_failed");
  }

  function append(observation: SignedEvidence, bytes: Uint8Array) {
    if (!accepting || active.aborted || fd === undefined) throw new Error("recorder_fenced");
    try {
      const { data } = readEvidence(block, observation, sourceKey);
      if (
        data.admissionDigest !== admissionDigest ||
        data.clockId !== clockId ||
        data.roomSid !== identity.roomSid ||
        data.participantSid !== identity.participantSid ||
        data.trackSid !== identity.trackSid ||
        data.firstUnit !== nextUnit ||
        !bytes.byteLength ||
        bytes.byteLength > 4 * 1024 * 1024 ||
        bytes.byteLength % selected.unitBytes !== 0
      ) {
        throw new Error("invalid_source_block");
      }
      const snapshot = Buffer.from(bytes);
      if (digest(snapshot) !== data.sha256) throw new Error("invalid_source_block");
      const units = snapshot.byteLength / selected.unitBytes;
      const rate = BigInt(selected.rate);
      const observed = BigInt(data.recorderNs);
      const origin = (sourceOrigin ??= observed);
      const clockAt = (unit: number) => origin + (BigInt(unit) * nsPerSecond) / rate;
      if (observed !== clockAt(nextUnit) || nextUnit + units > 120 * selected.rate) {
        throw new Error("source_clock_gap");
      }

      const cutoff = BigInt(accepted.retainFromRecorderNs) - origin;
      const trimUnits = cutoff > 0n ? (cutoff * rate + nsPerSecond - 1n) / nsPerSecond : 0n;
      const skip = Math.min(units, Math.max(0, Number(trimUnits) - nextUnit));
      if (skip < units) {
        const retained = snapshot.subarray(skip * selected.unitBytes);
        if (retainedUnits * selected.unitBytes + retained.byteLength > spoolLimit) {
          throw new Error("recorder_spool_limit");
        }
        firstSample ??= clockAt(nextUnit + skip);
        if (writeSync(fd, retained) !== retained.byteLength)
          throw new Error("recorder_short_write");
        retainedHash.update(retained);
        retainedUnits += units - skip;
      }
      nextUnit += units;
    } catch {
      cancellation.abort();
      throw new Error(cleanup() ? "invalid_source_block" : "recorder_cleanup_failed");
    }
  }

  async function sealAndPublish(stop: SignedEvidence): Promise<Result> {
    let bytes: Buffer | undefined;
    try {
      active.throwIfAborted();
      closeWriter();
      const { data: calibration } = readEvidence(stopped, stop, controlKey);
      if (
        calibration.admissionDigest !== admissionDigest ||
        calibration.clockId !== clockId ||
        calibration.unitCount !== nextUnit ||
        firstSample === undefined
      ) {
        throw new Error("invalid_recorder_stop");
      }
      verifyClock(
        calibration,
        firstSample,
        identity.recordingStartedAt,
        retainedUnits,
        selected.rate,
      );

      const measured = await sealMedia({
        tools,
        format,
        raw,
        partial,
        sealed,
        units: retainedUnits,
        retainedHash: retainedHash.digest("hex"),
        signal: active,
      });
      active.throwIfAborted();
      bytes = readFileSync(sealed);
      if (!bytes.byteLength || bytes.byteLength > spoolLimit)
        throw new Error("recorder_spool_limit");
      const expectation = { ...measured, sizeBytes: bytes.byteLength, sha256: digest(bytes) };
      const sourceVersion = digest(Buffer.from(`${admissionDigest}:${expectation.sha256}`));
      const binding = {
        ...identity,
        sourceVersion,
        recordingStoppedAt: calibration.recordingStoppedAt,
      };
      const measurement: MuxerMeasurement = {
        ...binding,
        measurement: "first-retained-mux-sample",
        sourceFinality: "sealed-local-spool",
        firstSampleRecorderNs: firstSample.toString(),
        before: calibration.before,
        after: calibration.after,
        maxClockErrorNs: calibration.maxClockErrorNs,
        expectation,
      };
      const output: StoppedCaptureOutput = {
        ...binding,
        sizeBytes: expectation.sizeBytes,
        sha256: expectation.sha256,
        durationMs: expectation.durationMs,
      };
      if (!removeMedia()) return { status: "cleanup_failed" };
      active.throwIfAborted();
      const payload = Buffer.from(JSON.stringify(measurement));
      const receipt = {
        payload,
        signature: sign(null, Buffer.concat([Buffer.from(measurementDomain), payload]), signingKey),
      };
      if (!bindMeasuredCapture(output, receipt, recorderPublicKey)) {
        return { status: cleanup() ? "invalid_evidence" : "cleanup_failed" };
      }
      const published = await publishMeasuredCapture(
        { attemptId, output, receipt, bytes: Uint8Array.from(bytes), signal: active },
        { ...publisher, recorderPublicKey },
      );
      return cleanup() ? published : { status: "cleanup_failed" };
    } catch {
      if (!cleanup()) return { status: "cleanup_failed" };
      return { status: active.aborted ? "unavailable" : "invalid_evidence" };
    } finally {
      bytes?.fill(0);
    }
  }

  return {
    append,
    finish(stop: SignedEvidence) {
      accepting = false;
      result ??= sealAndPublish(stop);
      return result;
    },
    async dispose(): Promise<{ absent: boolean }> {
      cancellation.abort();
      await result;
      return { absent: cleanup() };
    },
  };
}
