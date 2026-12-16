import { randomUUID } from "node:crypto";
import {
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { CaptureGatewayBucket, CaptureObject, CaptureWrite } from "../capture-gateway/gateway";
import {
  captureGatewayNamespace,
  captureMaxBytes,
  type CaptureWriteEvidence,
} from "../capture-gateway/protocol";
import { captureDigest } from "../capture-gateway/store";
import { uuid } from "../replay-mutations/protocol";

const keyPattern = /^raw\/test\/[a-f0-9]{64}$(?![\s\S])/;
const digestPattern = /^[a-f0-9]{64}$(?![\s\S])/;
const applicationId = 0x53544342;
const chunkSize = 64 * 1024;

function unavailable(): never {
  throw new Error("CAPTURE_STORAGE_UNAVAILABLE");
}

function requireSandbox() {
  if (process.env.APP_ENV !== "test" || process.env.NODE_ENV !== "test") unavailable();
}

function stat(path: string) {
  return lstatSync(path, { throwIfNoEntry: false });
}

function syncDirectory(path: string) {
  // Windows Node lacks a directory descriptor for fsync. Process restart recovery
  // still applies there, but durable hosting requires directory fsync support.
  if (process.platform === "win32") return;
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function connect(root: string): DatabaseSync {
  if (!isAbsolute(root)) unavailable();
  for (const directory of [root, join(root, "raw")]) {
    const info = stat(directory);
    if (!info?.isDirectory() || (process.platform !== "win32" && (info.mode & 0o077) !== 0))
      unavailable();
  }
  const path = join(root, "storage.sqlite");
  const info = stat(path);
  if (
    !info?.isFile() ||
    info.nlink !== 1 ||
    (process.platform !== "win32" && (info.mode & 0o077) !== 0)
  )
    unavailable();
  const url = pathToFileURL(path);
  url.searchParams.set("mode", "rw");
  const sqlite = process.getBuiltinModule("node:sqlite");
  if (!sqlite) unavailable();
  const db = new sqlite.DatabaseSync(url);
  try {
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA synchronous = EXTRA; PRAGMA secure_delete = ON");
    if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete") unavailable();
    // SQLite retains the lock between transactions in EXCLUSIVE locking mode.
    db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function writeBinding(write: CaptureWrite): string {
  if (
    !keyPattern.test(write.key) ||
    !uuid.test(write.attemptId) ||
    write.attemptId.length !== 36 ||
    !digestPattern.test(write.sha256) ||
    !Number.isInteger(write.byteLength) ||
    write.byteLength <= 0 ||
    write.byteLength > captureMaxBytes
  ) {
    unavailable();
  }
  return captureDigest(
    JSON.stringify([write.key, write.attemptId, write.sha256, write.byteLength]),
  );
}

type ObjectRow = {
  binding: string;
  version: string;
} & (
  | { state: "writing" | "stored" | "deleting"; sha256: string; byteLength: number }
  | { state: "rejected" | "deleted" }
);

/** Test-only adapter. The private volume and its SQLite journal have one owner. */
export class CaptureStorageBucket implements CaptureGatewayBucket {
  readonly namespace = captureGatewayNamespace;

  private constructor(
    private readonly rawDirectory: string,
    private readonly db: DatabaseSync,
    readonly bucketId: string,
  ) {}

  static provision(root: string): string {
    requireSandbox();
    if (!isAbsolute(root)) unavailable();
    const bucketId = randomUUID();
    mkdirSync(root, { mode: 0o700 });
    mkdirSync(join(root, "raw"), { mode: 0o700 });
    closeSync(openSync(join(root, "storage.sqlite"), "wx", 0o600));
    const db = connect(root);
    try {
      db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE identity (bucket_id TEXT PRIMARY KEY) STRICT, WITHOUT ROWID;
        CREATE TABLE objects (
          key TEXT PRIMARY KEY,
          attempt TEXT NOT NULL UNIQUE,
          binding TEXT NOT NULL,
          version TEXT NOT NULL UNIQUE,
          sha256 TEXT,
          byte_length INTEGER,
          state TEXT NOT NULL CHECK (state IN ('writing', 'stored', 'deleting', 'rejected', 'deleted')),
          CHECK ((state IN ('writing', 'stored', 'deleting') AND sha256 IS NOT NULL AND byte_length > 0)
            OR (state IN ('rejected', 'deleted') AND sha256 IS NULL AND byte_length IS NULL))
        ) STRICT, WITHOUT ROWID;
        PRAGMA application_id = ${applicationId};
        PRAGMA user_version = 1;`);
      db.prepare("INSERT INTO identity VALUES (?)").run(bucketId);
      db.exec("COMMIT");
    } finally {
      db.close();
    }
    syncDirectory(root);
    syncDirectory(join(root, ".."));
    return bucketId;
  }

  static open(root: string, bucketId: string): CaptureStorageBucket {
    requireSandbox();
    const db = connect(root);
    try {
      const identity = db.prepare("SELECT bucket_id FROM identity").all();
      if (
        db.prepare("PRAGMA application_id").get()?.application_id !== applicationId ||
        db.prepare("PRAGMA user_version").get()?.user_version !== 1 ||
        db.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok" ||
        identity.length !== 1 ||
        identity[0]?.bucket_id !== bucketId
      ) {
        unavailable();
      }
      const bucket = new CaptureStorageBucket(join(root, "raw"), db, bucketId);
      bucket.recover();
      return bucket;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  private path(key: string): string {
    if (!keyPattern.test(key)) unavailable();
    return join(this.rawDirectory, key.slice("raw/test/".length));
  }

  private row(key: string): ObjectRow | undefined {
    requireSandbox();
    const row = this.db.prepare("SELECT * FROM objects WHERE key = ?").get(key);
    if (!row) return undefined;
    if (typeof row.binding !== "string" || typeof row.version !== "string") unavailable();
    const { binding, version, state, sha256, byte_length: byteLength } = row;
    if (state === "rejected" || state === "deleted") return { binding, version, state };
    if (
      (state !== "writing" && state !== "stored" && state !== "deleting") ||
      typeof sha256 !== "string" ||
      typeof byteLength !== "number"
    ) {
      unavailable();
    }
    return { binding, version, state, sha256, byteLength };
  }

  private removeFile(path: string) {
    const current = stat(path);
    if (current) {
      if (!current.isFile() || current.nlink !== 1) unavailable();
      unlinkSync(path);
    }
    syncDirectory(this.rawDirectory);
  }

  private finishRemoval(key: string, state: "writing" | "deleting") {
    this.removeFile(this.path(key));
    const result = this.db
      .prepare(
        "UPDATE objects SET state = ?, sha256 = NULL, byte_length = NULL WHERE key = ? AND state = ?",
      )
      .run(state === "writing" ? "rejected" : "deleted", key, state);
    if (result.changes !== 1) unavailable();
  }

  private recover() {
    const unsettled = this.db
      .prepare("SELECT key, state FROM objects WHERE state IN ('writing', 'deleting')")
      .all();
    for (const { key, state } of unsettled) {
      if (typeof key !== "string" || (state !== "writing" && state !== "deleting")) unavailable();
      if (state === "writing") this.finishRemoval(key, state);
      else this.reconcileDeletion(key);
    }
    for (const name of readdirSync(this.rawDirectory)) {
      const key = `raw/test/${name}`;
      if (!this.object(key)) unavailable();
    }
  }

  private reconcileDeletion(key: string) {
    if (stat(this.path(key))) {
      // The authorized unlink did not happen. Preserve the bytes for a newly
      // authorized purge attempt instead of unlinking during recovery.
      this.db
        .prepare("UPDATE objects SET state = 'stored' WHERE key = ? AND state = 'deleting'")
        .run(key);
      return;
    }
    this.finishRemoval(key, "deleting");
  }

  private object(key: string): CaptureObject | null {
    const path = this.path(key);
    let row = this.row(key);
    if (row?.state === "deleting") {
      this.reconcileDeletion(key);
      row = this.row(key);
    }
    const file = stat(path);
    if (row?.state !== "stored") {
      if (file || row?.state === "writing" || row?.state === "deleting") unavailable();
      return null;
    }
    if (!file?.isFile() || file.nlink !== 1 || file.size !== row.byteLength) unavailable();
    return {
      key,
      version: row.version,
      sha256: row.sha256,
      byteLength: row.byteLength,
      etag: `"${row.sha256}"`,
    };
  }

  async head(key: string): Promise<CaptureObject | null> {
    return this.object(key);
  }

  async putIfAbsent(write: CaptureWrite, body: Uint8Array) {
    const binding = writeBinding(write);
    const path = this.path(write.key);
    const existing = this.row(write.key);
    if (existing) {
      if (
        existing.binding !== binding ||
        existing.state === "writing" ||
        existing.state === "deleting"
      )
        unavailable();
      const object = this.object(write.key);
      if (object) return { outcome: "committed", object } as const;
      if (existing.state === "rejected") return { outcome: "not_committed" } as const;
      // A duplicate cannot resurrect a deleted generation or reinterpret its receipt.
      unavailable();
    }
    if (stat(path) || body.byteLength !== write.byteLength || captureDigest(body) !== write.sha256)
      unavailable();

    const version = randomUUID();
    this.db
      .prepare("INSERT INTO objects VALUES (?, ?, ?, ?, ?, ?, 'writing')")
      .run(write.key, write.attemptId, binding, version, write.sha256, write.byteLength);
    // This file is private and unreachable while writing. No rename or second
    // file can leave an untracked copy. Recovery discards incomplete writes.
    const fd = openSync(path, "wx", 0o600);
    try {
      writeFileSync(fd, body);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    syncDirectory(this.rawDirectory);
    this.db
      .prepare("UPDATE objects SET state = 'stored' WHERE key = ? AND state = 'writing'")
      .run(write.key);
    const object = this.object(write.key);
    if (!object) unavailable();
    return { outcome: "committed", object } as const;
  }

  async openVersion(key: string, version: string) {
    const object = this.object(key);
    if (!object || object.version !== version) return null;
    let offset = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull: (controller) => {
          // No descriptor survives a pull. Removal cannot leave an open inode with
          // accessible bytes, and a previously opened stream cannot switch generations.
          if (this.object(key)?.version !== version) unavailable();
          if (offset === object.byteLength) {
            controller.close();
            return;
          }
          const bytes = new Uint8Array(Math.min(chunkSize, object.byteLength - offset));
          const fd = openSync(this.path(key), "r");
          try {
            if (fstatSync(fd).size !== object.byteLength) unavailable();
            const count = readSync(fd, bytes, 0, bytes.length, offset);
            if (count === 0) unavailable();
            offset += count;
            controller.enqueue(bytes.subarray(0, count));
          } finally {
            closeSync(fd);
          }
        },
      },
      { highWaterMark: 0 },
    );
    return { ...object, body };
  }

  async deleteVersion(key: string, version: string): Promise<"deleted" | "missing" | "conflict"> {
    const object = this.object(key);
    if (!object) return "missing";
    if (object.version !== version) return "conflict";
    const result = this.db
      .prepare(
        "UPDATE objects SET state = 'deleting' WHERE key = ? AND version = ? AND state = 'stored'",
      )
      .run(key, version);
    if (result.changes !== 1) unavailable();
    this.finishRemoval(key, "deleting");
    return "deleted";
  }

  /** Only the trusted evidence service should use this receipt to sign settlement. */
  terminalEvidence(write: CaptureWrite): CaptureWriteEvidence | null {
    const binding = writeBinding(write);
    const row = this.row(write.key);
    if (row?.binding !== binding) return null;
    if (row.state === "rejected" && this.object(write.key) === null)
      return { outcome: "not_committed" };
    if (row.state === "stored" && this.object(write.key))
      return { outcome: "committed", version: row.version };
    return null;
  }

  async verifyTerminalWrite(write: CaptureWrite, evidence: CaptureWriteEvidence): Promise<boolean> {
    const actual = this.terminalEvidence(write);
    return actual?.outcome === "not_committed"
      ? evidence.outcome === "not_committed"
      : actual?.outcome === "committed" &&
          evidence.outcome === "committed" &&
          actual.version === evidence.version;
  }
}
