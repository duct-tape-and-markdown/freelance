/**
 * Memory store database layer. Four tables plus an FTS5 virtual table
 * mirroring `propositions.content`.
 */

import "./suppress-warnings.js";
import path from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { EC, EngineError } from "../errors.js";

// Loose-typed adapter over `node:sqlite`. Centralises the `unknown ↔
// SQLInputValue / SQLOutputValue` casts in one place so store.ts can
// keep its own row types without re-casting at every call site.
export interface Stmt {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): void;
}

export interface Db {
  prepare(sql: string): Stmt;
  exec(sql: string): void;
  close(): void;
}

function wrap(inner: DatabaseSync): Db {
  const wrapStmt = (stmt: StatementSync): Stmt => ({
    all: (...params: unknown[]) => stmt.all(...(params as SQLInputValue[])),
    get: (...params: unknown[]) => stmt.get(...(params as SQLInputValue[])),
    run: (...params: unknown[]) => {
      stmt.run(...(params as SQLInputValue[]));
    },
  });
  return {
    prepare: (sql: string) => wrapStmt(inner.prepare(sql)),
    exec: (sql: string) => inner.exec(sql),
    close: () => {
      // Truncate the WAL before closing so `memory.db-wal` / `memory.db-shm`
      // don't linger on disk. Without this, the sidecar files persist after
      // the process exits and can grow indefinitely between checkpoints.
      try {
        inner.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } catch {
        // Checkpoint failure shouldn't block close — the WAL stays on disk
        // but SQLite will recover from it on next open.
      }
      inner.close();
    },
  };
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS entities (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_entity_name ON entities(name);
-- Functional index on LOWER(name). Without it, findEntity's OR-of-
-- three-predicates query (id, name, LOWER(name)) degrades to a full
-- table scan: SQLite's OR-decomposition can union indexed lookups
-- only when every arm is indexable.
CREATE INDEX IF NOT EXISTS idx_entity_name_lower ON entities(LOWER(name));
CREATE INDEX IF NOT EXISTS idx_entity_kind ON entities(kind);

CREATE TABLE IF NOT EXISTS propositions (
  id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_prop_hash ON propositions(content_hash);

CREATE TABLE IF NOT EXISTS about (
  proposition_id TEXT NOT NULL REFERENCES propositions(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  PRIMARY KEY (proposition_id, entity_id)
);
CREATE INDEX IF NOT EXISTS idx_about_entity ON about(entity_id);

CREATE TABLE IF NOT EXISTS proposition_sources (
  proposition_id TEXT NOT NULL REFERENCES propositions(id) ON DELETE CASCADE,
  file_path TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  PRIMARY KEY (proposition_id, file_path)
);
CREATE INDEX IF NOT EXISTS idx_ps_file ON proposition_sources(file_path);

CREATE VIRTUAL TABLE IF NOT EXISTS propositions_fts USING fts5(
  content,
  content='propositions',
  content_rowid='rowid'
);

-- Keep FTS in sync with propositions table. Only INSERT and DELETE
-- triggers fire in practice: memory_emit uses ON CONFLICT DO NOTHING on
-- the content_hash unique index, so an UPDATE path on the propositions
-- row never executes. The AFTER UPDATE trigger was present in earlier
-- schemas and never fired; removing it keeps the schema honest about
-- the real write path.
CREATE TRIGGER IF NOT EXISTS propositions_ai AFTER INSERT ON propositions BEGIN
  INSERT INTO propositions_fts(rowid, content) VALUES (new.rowid, new.content);
END;
CREATE TRIGGER IF NOT EXISTS propositions_ad AFTER DELETE ON propositions BEGIN
  INSERT INTO propositions_fts(propositions_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
END;
`;

function checkSchemaCompatibility(db: Db): void {
  // Pre-1.3 databases have `sessions` and `session_files` tables and a
  // `propositions.session_id NOT NULL` column. The schema is incompatible
  // enough that migration isn't worth the code — surface a clear error.
  const legacyTables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('sessions', 'session_files')",
    )
    .all() as Array<{ name: string }>;

  if (legacyTables.length > 0) {
    throw new Error(
      "Memory database uses a pre-1.3 schema (sessions/session_files tables present). " +
        "The storage layout is incompatible with this version — delete the memory.db file " +
        "and re-run. Freelance will re-compile knowledge on demand.",
    );
  }
}

/**
 * Transparent migration for the dead `collection` column on `propositions`.
 *
 * Memory's single-flat-namespace invariant (see `docs/memory-intent.md`)
 * rules out collections as a feature, but the schema carried a
 * `collection TEXT NOT NULL DEFAULT 'default'` column plus a compound
 * UNIQUE(content_hash, collection) index from an earlier iteration.
 * No write path ever set anything other than `'default'` and no read
 * path filtered on it, so the column + compound index can be dropped
 * in place: existing rows' `content_hash` is already unique on its
 * own because every row's `collection` was `'default'`.
 *
 * Runs after `SCHEMA_SQL` so the new `idx_prop_hash` exists before the
 * old compound index is removed — readers never see a window without a
 * content_hash index.
 */
function migrateDropCollectionColumn(db: Db): void {
  const cols = db.prepare("PRAGMA table_info(propositions)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "collection")) return;

  db.exec("DROP INDEX IF EXISTS idx_prop_hash_coll");
  db.exec("DROP INDEX IF EXISTS idx_prop_collection");
  db.exec("ALTER TABLE propositions DROP COLUMN collection");
}

/**
 * Transparent migration for the dead `mtime_ms` column on
 * `proposition_sources`. Post-#74 the column was neither written nor
 * read — drift detection re-hashes content per-call via
 * `StalenessCache` amortization — but the column was retained for
 * existing databases. 1.4 drops it outright. Mirrors the
 * `propositions.collection` drop pattern above.
 *
 * mtime-based drift detection is fundamentally unsafe: `git checkout`,
 * `rsync -t`, and `touch -r` all preserve mtime across real edits. No
 * legitimate use absent the removed fast path. See `docs/decisions.md`
 * § "mtime_ms column removed from `proposition_sources`".
 */
function migrateDropMtimeColumn(db: Db): void {
  const cols = db.prepare("PRAGMA table_info(proposition_sources)").all() as Array<{
    name: string;
  }>;
  if (!cols.some((c) => c.name === "mtime_ms")) return;

  db.exec("ALTER TABLE proposition_sources DROP COLUMN mtime_ms");
}

/**
 * The one spelling a source file has in `proposition_sources.file_path`:
 * a path relative to the source root, normalized, with forward slashes.
 * `./src/a.ts`, `src//a.ts` and `src\\a.ts` (on Windows) all store as
 * `src/a.ts`, so emit, `by-source` and prune agree on what names a file.
 */
export function storedSourcePath(relativePath: string): string {
  return path.normalize(relativePath).split(path.sep).join("/").replace(/\/+$/, "");
}

/**
 * Transparent migration for source paths stored as written. Before emit
 * normalized paths, `src/a.ts` and `./src/a.ts` were separate rows for
 * one file, and a lookup by the normalized spelling missed the others.
 * Each row moves to its `storedSourcePath`. Where a proposition already
 * cites the file under another spelling, the later row's content hash
 * wins, since it records the file as the later emit read it.
 *
 * Normalizing a relative path does not depend on the source root, so
 * the migration needs none. Rows whose path leaves the root are left
 * as they are. The scan reads one index entry per distinct path and
 * writes nothing once every path is normalized.
 */
function migrateNormalizeSourcePaths(db: Db): void {
  const renames = new Map<string, string[]>();
  const rows = db.prepare("SELECT DISTINCT file_path FROM proposition_sources").all() as Array<{
    file_path: string;
  }>;
  for (const { file_path: from } of rows) {
    if (path.isAbsolute(from)) continue;
    const to = storedSourcePath(from);
    if (to === from || to === "." || to === ".." || to.startsWith("../")) continue;
    const froms = renames.get(to);
    if (froms) froms.push(from);
    else renames.set(to, [from]);
  }
  if (renames.size === 0) return;

  withTransaction(db, () => {
    for (const [to, froms] of renames) {
      const spellings = [to, ...froms];
      const cited = db
        .prepare(
          `SELECT proposition_id, content_hash FROM proposition_sources
           WHERE file_path IN (${sqlPlaceholders(spellings.length)}) ORDER BY rowid`,
        )
        .all(...spellings) as Array<{ proposition_id: string; content_hash: string }>;
      const latest = new Map(cited.map((r) => [r.proposition_id, r.content_hash]));
      db.prepare(
        `DELETE FROM proposition_sources WHERE file_path IN (${sqlPlaceholders(spellings.length)})`,
      ).run(...spellings);
      const insert = db.prepare(
        "INSERT INTO proposition_sources (proposition_id, file_path, content_hash) VALUES (?, ?, ?)",
      );
      for (const [propositionId, hash] of latest) insert.run(propositionId, to, hash);
    }
  });
}

/**
 * FTS5 external-content shadow tables persist on disk; the
 * `propositions_ai` / `propositions_ad` triggers keep them in sync.
 * The one exception is a database that had `propositions` rows before
 * the FTS table existed (or whose FTS was dropped) — `CREATE VIRTUAL
 * TABLE IF NOT EXISTS` made an empty FTS table and the triggers will
 * only fire on future inserts, not the existing rows. Detect that one
 * case via an empty `propositions_fts_idx` against a non-empty
 * `propositions` and rebuild once. Replaces the prior unconditional
 * rebuild on every open, which paid O(rows × content-length)
 * tokenization for nothing on the steady-state path.
 */
function migrateRebuildFtsIfEmpty(db: Db): void {
  if (countQuery(db, "SELECT COUNT(*) FROM propositions_fts_idx") > 0) return;
  if (countQuery(db, "SELECT COUNT(*) FROM propositions") === 0) return;
  db.exec("INSERT INTO propositions_fts(propositions_fts) VALUES ('rebuild')");
}

/**
 * SQLITE_BUSY detection across node:sqlite's error shape. Matches both
 * "database is locked" (short timeout / immediate) and "database is
 * busy" (long-held writer) variants.
 */
function isSqliteBusy(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const code = (e as { code?: unknown }).code;
  return code === "ERR_SQLITE_ERROR" && /database is (locked|busy)/i.test(e.message);
}

/**
 * Pause the event loop without pinning a core. Atomics.wait is the only
 * sync-sleep available to node that's neither a busy loop nor a shell
 * subprocess. The SharedArrayBuffer is allocated per call — allocation
 * cost is negligible next to the ms-scale sleep we're timing.
 */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Retry profile for open-time contention. busy_timeout covers in-query
// waits (5s of internal retry), but a handful of code paths bypass it:
// last-connection WAL checkpoint, crash recovery, and deadlock-avoid.
// https://www.sqlite.org/wal.html §5, https://sqlite.org/forum/forumpost/4350638e78869137.
// Three 50 ms retries = 150 ms worst-case added latency; low enough to
// absorb into a CLI invocation, high enough to clear typical sibling-
// process contention.
const BUSY_RETRY_DELAYS_MS = [50, 50, 50];

/**
 * Run `fn`, retrying on SQLITE_BUSY up to BUSY_RETRY_DELAYS_MS.length
 * extra times. Non-busy errors propagate immediately (no retry). When
 * every attempt is busy, throws `EngineError(DATABASE_BUSY)` so the
 * CLI error envelope replaces the raw `ERR_SQLITE_ERROR` stack trace.
 */
export function retryOnSqliteBusy<T>(fn: () => T, context: string): T {
  let lastBusyError: Error | undefined;
  for (let attempt = 0; attempt <= BUSY_RETRY_DELAYS_MS.length; attempt++) {
    try {
      return fn();
    } catch (e) {
      if (!isSqliteBusy(e)) throw e;
      lastBusyError = e as Error;
      if (attempt < BUSY_RETRY_DELAYS_MS.length) {
        sleepSync(BUSY_RETRY_DELAYS_MS[attempt]);
      }
    }
  }
  throw new EngineError(
    `Memory database is busy — another Freelance process has a conflicting lock on ` +
      `${context}. Re-run the command; contention usually clears in <1s. ` +
      `(Underlying: ${lastBusyError?.message ?? "SQLITE_BUSY"})`,
    EC.DATABASE_BUSY,
  );
}

export function openDatabase(dbPath: string): Db {
  return retryOnSqliteBusy(() => openDatabaseOnce(dbPath), dbPath);
}

/** `"?,?,?"` for `n=3`. Use to bind variadic `IN (…)` clauses. */
export function sqlPlaceholders(n: number): string {
  return Array(n).fill("?").join(",");
}

/**
 * Run a single-scalar `SELECT` (typically `COUNT(*)`) and return the
 * value as a number. Picks the first column off the returned row so
 * the SQL doesn't have to standardise on a particular alias. Throws
 * if the first column isn't numeric — that's a typo in the caller's
 * SQL, not a runtime miss to swallow.
 */
export function countQuery(db: Db, sql: string, ...params: unknown[]): number {
  const row = db.prepare(sql).get(...params) as Record<string, unknown>;
  const v = Object.values(row)[0];
  if (typeof v !== "number") {
    throw new Error(`countQuery expected numeric first column; got ${typeof v} from: ${sql}`);
  }
  return v;
}

/**
 * Run a count + a paginated row SELECT and return `{ rows, total }`.
 * The single count+rows+limit/offset glue shared by `browse` /
 * `inspect` / `bySource` / `related` — each keeps its OWN staleness
 * priming, SQL bodies, and projection; only this mechanical glue moves.
 *
 * STOP-LINE (#253): no per-method flags (HAVING / neighbors / sample /
 * includeOrphans knobs). If a method's count+rows glue would need a
 * flag here, keep that method's glue inline instead. `rowsSql` must
 * carry its own trailing `LIMIT ? OFFSET ?`; the caller appends `limit`
 * and `offset` to `rowsParams`.
 */
export function paginate<R>(
  db: Db,
  countSql: string,
  countParams: readonly unknown[],
  rowsSql: string,
  rowsParams: readonly unknown[],
): { rows: R[]; total: number } {
  const total = countQuery(db, countSql, ...countParams);
  const rows = db.prepare(rowsSql).all(...rowsParams) as R[];
  return { rows, total };
}

/**
 * Run `fn` inside a SQLite transaction. Commits on return, rolls back
 * on throw. Sync-only — every current caller is sync (`prepare().run()`
 * / `prepare().get()`) and `node:sqlite` is sync top-to-bottom; matching
 * that keeps failure modes symmetric and rules out an `await` inside a
 * transaction interleaving with WAL checkpoint work.
 */
export function withTransaction<T>(db: Db, fn: () => T): T {
  db.exec("BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

function openDatabaseOnce(dbPath: string): Db {
  const inner = new DatabaseSync(dbPath);
  // busy_timeout must be set before journal_mode: switching to WAL takes
  // a write lock, and without busy_timeout the SQLite C layer returns
  // SQLITE_BUSY immediately on contention instead of retrying for 5s.
  // Default busy handling is 0 ms — per-connection, reset on every open.
  inner.exec("PRAGMA busy_timeout = 5000");
  inner.exec("PRAGMA journal_mode = WAL");
  inner.exec("PRAGMA foreign_keys = ON");
  // Default auto-checkpoint is 1000 pages (≈4 MB at 4 KB pages). We saw a
  // 385 KB database with a 4.25 MB WAL in the wild, which is exactly that
  // threshold. Tighten to 200 pages (≈800 KB) so the WAL is recycled more
  // aggressively during long-running sessions.
  inner.exec("PRAGMA wal_autocheckpoint = 200");
  const db = wrap(inner);
  checkSchemaCompatibility(db);
  inner.exec(SCHEMA_SQL);
  migrateDropCollectionColumn(db);
  migrateDropMtimeColumn(db);
  migrateNormalizeSourcePaths(db);

  // Converge older databases that were created with the propositions_au
  // AFTER UPDATE trigger. memory_emit's ON CONFLICT DO NOTHING means
  // UPDATE never happens on the propositions row, so the trigger was
  // dormant — this drop just makes the schema deterministic across
  // freshly-opened databases.
  inner.exec("DROP TRIGGER IF EXISTS propositions_au");
  migrateRebuildFtsIfEmpty(db);

  return db;
}
