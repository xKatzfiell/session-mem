// SQLite cache of numbers only (never message
// text), keyed by transcript path and validated by exact mtime and size. This is SessionMem's own DB,
// so it is opened read-write. It uses a new filename so it never collides with older caches.
// Any failure leaves the index inert: reads miss and writes are dropped.

import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { SessionTelemetry } from './models.ts';
import { currentContext, supportDir, type PlatformContext } from './platform.ts';
import type { TelemetryDiskIndex } from './telemetry.ts';

/** New name, so this build never opens the older `telemetry` cache. */
export const TELEMETRY_INDEX_FILENAME = 'telemetry-v2.sqlite';

/** Busy timeout (sqlite3_busy_timeout(1500)). */
const BUSY_TIMEOUT_MS = 1500;

export function telemetryIndexPath(ctx: PlatformContext = currentContext()): string {
  return join(supportDir(ctx), TELEMETRY_INDEX_FILENAME);
}

const SIDECAR_SUFFIXES = ['', '-wal', '-shm'];

interface Opened {
  db: DatabaseSync;
  stmts: IndexStatements;
}

interface IndexStatements {
  get: StatementSync;
  put: StatementSync;
  selectPaths: StatementSync;
  remove: StatementSync;
}

export class TelemetryIndex implements TelemetryDiskIndex {
  private readonly db: DatabaseSync | undefined;
  private readonly stmts: IndexStatements | undefined;

  constructor(path: string) {
    const opened = openIndex(path);
    this.db = opened?.db;
    this.stmts = opened?.stmts;
  }

  get(path: string, mtimeMs: number, size: number): SessionTelemetry | undefined {
    if (this.stmts === undefined) return undefined;
    try {
      const row = this.stmts.get.get(path, mtimeMs, size) as { json: string } | undefined;
      if (row === undefined) return undefined;
      const value: unknown = JSON.parse(row.json);
      return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? (value as SessionTelemetry)
        : undefined;
    } catch {
      return undefined;
    }
  }

  put(path: string, mtimeMs: number, size: number, value: SessionTelemetry): void {
    if (this.stmts === undefined) return;
    try {
      this.stmts.put.run(path, mtimeMs, size, JSON.stringify(value));
    } catch {
      // Cache only: a dropped write costs one re-extraction.
    }
  }

  /** Deletes rows whose path is not in `keeping`. */
  prune(keeping: ReadonlySet<string>): void {
    if (this.db === undefined || this.stmts === undefined) return;
    try {
      const rows = this.stmts.selectPaths.all() as { path: string }[];
      const stale = rows.map((row) => row.path).filter((path) => !keeping.has(path));
      if (stale.length === 0) return;
      this.db.exec('BEGIN');
      try {
        for (const path of stale) this.stmts.remove.run(path);
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    } catch {
      // Pruning is housekeeping; a failure leaves stale rows that are harmless.
    }
  }

  close(): void {
    try {
      this.db?.close();
    } catch {
      // Already closed.
    }
  }
}

function openIndex(path: string): Opened | undefined {
  const first = openAndSetUp(path);
  if (first !== undefined) return first;
  // Garbage or foreign file at the path: this index is only a cache, so drop it and rebuild once.
  for (const suffix of SIDECAR_SUFFIXES) rmSync(path + suffix, { force: true });
  return openAndSetUp(path);
}

function openAndSetUp(path: string): Opened | undefined {
  try {
    mkdirSync(dirname(path), { recursive: true });
    // Created owner-only up front; the chmod below also covers the -wal and -shm sidecars.
    if (!existsSync(path)) writeFileSync(path, '', { mode: 0o600, flag: 'wx' });
  } catch {
    // The open below reports the real failure.
  }

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS });
    // synchronous=NORMAL: a lost tail write only costs one re-extraction, so skip an fsync per put.
    db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS telemetry(path TEXT PRIMARY KEY, mtime REAL NOT NULL, size INTEGER NOT NULL, json TEXT NOT NULL);
    `);
    const stmts: IndexStatements = {
      get: db.prepare('SELECT json FROM telemetry WHERE path = ? AND mtime = ? AND size = ?'),
      put: db.prepare('INSERT OR REPLACE INTO telemetry(path, mtime, size, json) VALUES(?, ?, ?, ?)'),
      selectPaths: db.prepare('SELECT path FROM telemetry'),
      remove: db.prepare('DELETE FROM telemetry WHERE path = ?'),
    };
    for (const suffix of SIDECAR_SUFFIXES) {
      try {
        chmodSync(path + suffix, 0o600);
      } catch {
        // The sidecar may not exist yet; SQLite creates it on first write.
      }
    }
    return { db, stmts };
  } catch {
    try {
      db?.close();
    } catch {
      // Already failed; nothing else to release.
    }
    return undefined;
  }
}
