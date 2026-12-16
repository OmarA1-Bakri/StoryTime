import { createHash } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { ChapterCaptureManifest } from "../../packages/validators/src/chapterCapture";
import type { CaptureOperation } from "./protocol";
import { captureGatewayNamespace, captureManifest, captureVersion } from "./protocol";

type CaptureTarget = Extract<CaptureOperation, { kind: "purge" }>["target"];
type ProbeTarget = Extract<CaptureOperation, { kind: "probe" }>["target"];

const schema = `CREATE TABLE captures (
  address TEXT PRIMARY KEY,
  locator TEXT NOT NULL UNIQUE,
  attempt TEXT NOT NULL UNIQUE,
  binding TEXT NOT NULL,
  manifest_hash TEXT NOT NULL,
  manifest TEXT,
  version TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending', 'stored', 'purging', 'purged', 'rejected')),
  CHECK (
    (state = 'pending' AND manifest IS NOT NULL AND version IS NULL) OR
    (state IN ('stored', 'purging') AND manifest IS NOT NULL AND version IS NOT NULL) OR
    (state = 'purged' AND manifest IS NULL AND version IS NOT NULL) OR
    (state = 'rejected' AND manifest IS NULL AND version IS NULL)
  )
) STRICT, WITHOUT ROWID`;
const identitySchema = `CREATE TABLE gateway_identity (binding TEXT PRIMARY KEY) STRICT, WITHOUT ROWID`;
const applicationId = 0x53544347;
const schemaVersion = 1;

export type CaptureRecord = {
  attemptId: string;
  binding: string;
  manifestHash: string;
} & (
  | { state: "pending"; manifest: ChapterCaptureManifest; version: null }
  | { state: "stored" | "purging"; manifest: ChapterCaptureManifest; version: string }
  | { state: "purged"; manifest: null; version: string }
  | { state: "rejected"; manifest: null; version: null }
);

export function captureDigest(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function captureTargetBinding(target: CaptureTarget | ProbeTarget, sha256: string): string {
  return captureDigest(
    JSON.stringify([
      target.environment,
      target.familyId,
      target.chapterId,
      target.recordingId,
      target.segmentId,
      target.egressId,
      target.key,
      target.byteLength,
      sha256,
    ]),
  );
}

function manifestBinding(manifest: ChapterCaptureManifest): string {
  const { sha256, sizeBytes } = manifest.expectation;
  return captureTargetBinding(
    {
      ...manifest,
      environment: "test",
      kind: "capture",
      key: manifest.objectKey,
      byteLength: sizeBytes,
      sha256,
    },
    sha256,
  );
}

function address(key: string) {
  return captureDigest(JSON.stringify([captureGatewayNamespace, "key", key]));
}

function locator(egressId: string) {
  return captureDigest(JSON.stringify([captureGatewayNamespace, "egress", egressId]));
}

function connect(path: string): DatabaseSync {
  if (!isAbsolute(path)) throw new Error("CAPTURE_STORE_UNAVAILABLE");
  const url = pathToFileURL(path);
  url.searchParams.set("mode", "rw");
  const sqlite = process.getBuiltinModule("node:sqlite");
  if (!sqlite) throw new Error("CAPTURE_STORE_UNAVAILABLE");
  const db = new sqlite.DatabaseSync(url);
  try {
    db.exec(
      "PRAGMA busy_timeout = 1000; PRAGMA trusted_schema = OFF; PRAGMA synchronous = EXTRA; PRAGMA secure_delete = ON",
    );
    if (
      db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete" ||
      db.prepare("PRAGMA synchronous").get()?.synchronous !== 3 ||
      db.prepare("PRAGMA secure_delete").get()?.secure_delete !== 1
    )
      throw new Error("CAPTURE_STORE_UNAVAILABLE");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function bucketBinding(bucketId: string): string {
  if (!/^[A-Za-z0-9_.:-]{1,256}$(?![\s\S])/.test(bucketId)) {
    throw new Error("CAPTURE_STORE_UNAVAILABLE");
  }
  return captureDigest(JSON.stringify([captureGatewayNamespace, bucketId]));
}

function decode(row: Record<string, unknown> | undefined): CaptureRecord | null {
  if (!row) return null;
  if (
    typeof row.attempt !== "string" ||
    typeof row.binding !== "string" ||
    typeof row.manifest_hash !== "string"
  )
    throw new Error("CAPTURE_STORE_UNAVAILABLE");
  const base = { attemptId: row.attempt, binding: row.binding, manifestHash: row.manifest_hash };
  if (row.state === "purged") {
    return {
      ...base,
      state: row.state,
      manifest: null,
      version: captureVersion.parse(row.version),
    };
  }
  if (row.state === "rejected") {
    return { ...base, state: row.state, manifest: null, version: null };
  }
  if (typeof row.manifest !== "string" || captureDigest(row.manifest) !== base.manifestHash) {
    throw new Error("CAPTURE_STORE_UNAVAILABLE");
  }
  const manifest = captureManifest.parse(JSON.parse(row.manifest));
  if (
    row.binding !== manifestBinding(manifest) ||
    row.address !== address(manifest.objectKey) ||
    row.locator !== locator(manifest.egressId)
  )
    throw new Error("CAPTURE_STORE_UNAVAILABLE");
  if (row.state === "pending") return { ...base, state: row.state, manifest, version: null };
  if (row.state === "stored" || row.state === "purging") {
    return { ...base, state: row.state, manifest, version: captureVersion.parse(row.version) };
  }
  throw new Error("CAPTURE_STORE_UNAVAILABLE");
}

/** One private durable disk and one initially empty, exclusive physical raw namespace. */
export class CaptureGatewayStore {
  private constructor(
    private readonly db: DatabaseSync,
    readonly bucketId: string,
  ) {}

  static provision(path: string, bucketId: string): void {
    const binding = bucketBinding(bucketId);
    if (!isAbsolute(path)) throw new Error("CAPTURE_STORE_UNAVAILABLE");
    closeSync(openSync(path, "wx", 0o600));
    const db = connect(path);
    try {
      db.exec(`BEGIN IMMEDIATE;
        ${schema};
        ${identitySchema};
        PRAGMA application_id = ${applicationId};
        PRAGMA user_version = ${schemaVersion};`);
      db.prepare("INSERT INTO gateway_identity VALUES (?)").run(binding);
      db.exec("COMMIT");
    } finally {
      db.close();
    }
  }

  static open(path: string, bucketId: string): CaptureGatewayStore {
    const binding = bucketBinding(bucketId);
    const db = connect(path);
    try {
      db.exec("BEGIN");
      const objects = db.prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL").all();
      if (
        db.prepare("PRAGMA application_id").get()?.application_id !== applicationId ||
        db.prepare("PRAGMA user_version").get()?.user_version !== schemaVersion ||
        db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check !== "ok" ||
        objects.length !== 2 ||
        !objects.some((row) => row.sql === schema) ||
        !objects.some((row) => row.sql === identitySchema)
      ) {
        throw new Error("CAPTURE_STORE_UNAVAILABLE");
      }
      const identity = db.prepare("SELECT binding FROM gateway_identity").all();
      if (identity.length !== 1 || identity[0]?.binding !== binding) {
        throw new Error("CAPTURE_STORE_UNAVAILABLE");
      }
      db.exec("COMMIT");
      return new CaptureGatewayStore(db, bucketId);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  byKey(key: string): CaptureRecord | null {
    return decode(this.db.prepare("SELECT * FROM captures WHERE address = ?").get(address(key)));
  }

  byEgress(egressId: string): CaptureRecord | null {
    return decode(
      this.db.prepare("SELECT * FROM captures WHERE locator = ?").get(locator(egressId)),
    );
  }

  admit(
    manifest: ChapterCaptureManifest,
    attemptId: string,
  ): "admitted" | "duplicate" | "conflict" {
    const encoded = JSON.stringify(manifest);
    const hash = captureDigest(encoded);
    const inserted = this.db
      .prepare(
        `INSERT INTO captures
      (address, locator, attempt, binding, manifest_hash, manifest, state)
      VALUES (?, ?, ?, ?, ?, ?, 'pending') ON CONFLICT DO NOTHING`,
      )
      .run(
        address(manifest.objectKey),
        locator(manifest.egressId),
        attemptId,
        manifestBinding(manifest),
        hash,
        encoded,
      );
    if (inserted.changes === 1) return "admitted";
    const current = this.byKey(manifest.objectKey);
    return current?.attemptId === attemptId && current.manifestHash === hash
      ? "duplicate"
      : "conflict";
  }

  settle(key: string, attemptId: string, version: string | null): boolean {
    const update =
      version === null
        ? this.db
            .prepare(
              "UPDATE captures SET state = 'rejected', manifest = NULL WHERE address = ? AND attempt = ? AND state = 'pending'",
            )
            .run(address(key), attemptId)
        : this.db
            .prepare(
              "UPDATE captures SET state = 'stored', version = ? WHERE address = ? AND attempt = ? AND state = 'pending'",
            )
            .run(captureVersion.parse(version), address(key), attemptId);
    return update.changes === 1;
  }

  beginPurge(key: string, record: { attemptId: string; version: string }): boolean {
    return (
      this.db
        .prepare(
          "UPDATE captures SET state = 'purging' WHERE address = ? AND attempt = ? AND version = ? AND state = 'stored'",
        )
        .run(address(key), record.attemptId, record.version).changes === 1
    );
  }

  finishPurge(key: string, record: { attemptId: string; version: string }): boolean {
    return (
      this.db
        .prepare(
          "UPDATE captures SET state = 'purged', manifest = NULL WHERE address = ? AND attempt = ? AND version = ? AND state = 'purging'",
        )
        .run(address(key), record.attemptId, record.version).changes === 1
    );
  }
}
