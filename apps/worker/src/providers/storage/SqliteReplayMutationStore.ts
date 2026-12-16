import { closeSync, openSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import {
  requireReplayMutationAddress,
  type ReplayMutationAddress,
  type ReplayMutationState,
  type ReplayMutationStore,
} from "./ReplayMutationLedger";

const schema = `CREATE TABLE replay_mutations (
  namespace TEXT NOT NULL,
  key TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  fenced INTEGER NOT NULL CHECK (fenced IN (0, 1)),
  pending TEXT NOT NULL,
  PRIMARY KEY (namespace, key)
) STRICT, WITHOUT ROWID`;
const applicationId = 0x5354524d;
const schemaVersion = 1;
const attemptIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function storageError(): Error {
  return new Error("PRIVATE_REPLAY_STORAGE_ERROR");
}

function connect(path: string): DatabaseSync {
  if (!isAbsolute(path)) throw storageError();
  const url = pathToFileURL(path);
  // SQLite itself must refuse a missing database, including a file lost just before open.
  url.searchParams.set("mode", "rw");
  const sqlite = process.getBuiltinModule("node:sqlite");
  if (!sqlite) throw storageError();
  const db = new sqlite.DatabaseSync(url);
  try {
    db.exec("PRAGMA busy_timeout = 1000; PRAGMA trusted_schema = OFF; PRAGMA synchronous = EXTRA");
    if (
      db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete" ||
      db.prepare("PRAGMA synchronous").get()?.synchronous !== 3
    ) {
      throw storageError();
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function validateState(revision: unknown, fenced: unknown, pending: unknown): ReplayMutationState {
  if (
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    typeof fenced !== "boolean" ||
    !Array.isArray(pending) ||
    pending.length > 32 ||
    pending.length > revision
  ) {
    throw storageError();
  }
  const ids = new Set<string>();
  for (const id of pending as unknown[]) {
    if (typeof id !== "string" || id.length !== 36 || !attemptIdPattern.test(id) || ids.has(id)) {
      throw storageError();
    }
    ids.add(id);
  }
  return Object.freeze({ revision, fenced, pending: Object.freeze([...ids]) });
}

function decodeRow(row: Record<string, unknown>): ReplayMutationState {
  if (
    (row.fenced !== 0 && row.fenced !== 1) ||
    typeof row.pending !== "string" ||
    row.pending.length > 1250
  ) {
    throw storageError();
  }
  const pending: unknown = JSON.parse(row.pending);
  return validateState(row.revision, row.fenced === 1, pending);
}

/**
 * Opt-in store for workers on one host using the same absolute path on a private, durable
 * local filesystem with reliable SQLite locking and sync. Keep its rollback journal with it.
 * Provision only before first use for the physical storage namespace. Stop mutations if the
 * database is lost, replaced, or corrupt. Never provision over that loss or restore a stale
 * backup, since either can erase a fence or an outstanding admission. This store alone cannot
 * detect a valid but stale snapshot. Shared/network filesystems and hosted coordination are
 * outside this contract. All writers and purgers must use the same namespace and store.
 */
export class SqliteReplayMutationStore implements ReplayMutationStore {
  private constructor(private readonly db: DatabaseSync) {}

  static provision(path: string): void {
    let db: DatabaseSync | undefined;
    try {
      if (!isAbsolute(path)) throw storageError();
      closeSync(openSync(path, "wx", 0o600));
      db = connect(path);
      db.exec(`BEGIN IMMEDIATE;
        ${schema};
        PRAGMA application_id = ${applicationId};
        PRAGMA user_version = ${schemaVersion};
        COMMIT;`);
    } catch {
      // Leave a failed provisioning file in place so neither open nor provision can reset it.
      throw storageError();
    } finally {
      db?.close();
    }
  }

  static open(path: string): SqliteReplayMutationStore {
    let db: DatabaseSync | undefined;
    try {
      db = connect(path);
      db.exec("BEGIN");
      const objects = db.prepare("SELECT type, sql FROM sqlite_schema").all();
      if (
        db.prepare("PRAGMA application_id").get()?.application_id !== applicationId ||
        db.prepare("PRAGMA user_version").get()?.user_version !== schemaVersion ||
        db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check !== "ok" ||
        objects.length !== 1 ||
        objects[0]?.type !== "table" ||
        objects[0].sql !== schema
      ) {
        throw storageError();
      }
      for (const row of db.prepare("SELECT * FROM replay_mutations").iterate()) {
        if (typeof row.namespace !== "string" || typeof row.key !== "string") throw storageError();
        requireReplayMutationAddress({ namespace: row.namespace, key: row.key });
        decodeRow(row);
      }
      db.exec("COMMIT");
      return new SqliteReplayMutationStore(db);
    } catch {
      db?.close();
      throw storageError();
    }
  }

  close(): void {
    this.db.close();
  }

  async transact<T>(
    address: ReplayMutationAddress,
    transition: (current: ReplayMutationState | null) => { result: T; next?: ReplayMutationState },
  ): Promise<T> {
    const { namespace, key } = address;
    requireReplayMutationAddress({ namespace, key });
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare(
          "SELECT revision, fenced, pending FROM replay_mutations WHERE namespace = ? AND key = ?",
        )
        .get(namespace, key);
      const current = row ? decodeRow(row) : null;
      const { result, next } = transition(current);
      if (next !== undefined) {
        if (!next || Object.keys(next).length !== 3) throw storageError();
        const state = validateState(next.revision, next.fenced, next.pending);
        if (
          state.revision !== (current?.revision ?? 0) + 1 ||
          (current?.fenced &&
            (!state.fenced || state.pending.some((id) => !current.pending.includes(id))))
        ) {
          throw storageError();
        }
        this.db
          .prepare(
            `INSERT INTO replay_mutations (namespace, key, revision, fenced, pending)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (namespace, key) DO UPDATE SET
              revision = excluded.revision, fenced = excluded.fenced, pending = excluded.pending`,
          )
          .run(namespace, key, state.revision, Number(state.fenced), JSON.stringify(state.pending));
      }
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
