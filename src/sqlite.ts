// Read-only SQLite access for the external agent databases (openbot.db, Antigravity, OpenCode, Ollama).
// sqliteRows and immutableUri. External DBs are NEVER opened writable.
//
// What node:sqlite does (checked on Node 24.22 with a WAL database and a live writer):
// - `new DatabaseSync(path, { readOnly: true })` opens SQLITE_OPEN_READONLY. It reads WAL frames
//   when the -wal/-shm sidecars are present, and fails with "attempt to write a readonly database"
//   when they cannot be created (read-only directory, e.g. a DB copied to read-only media).
// - SQLite URI filenames ARE interpreted (SQLITE_OPEN_URI is on). A string `file:` URI with
//   `?mode=ro&immutable=1` opens and ignores the WAL, so rows that exist only in the -wal file are
//   invisible in that mode. That is the trade-off of the fallback.
// - A `URL` object is passed to SQLite as its href, so query params on a URL object also work.
//   This module passes a string to keep the behaviour explicit.
// - `timeout` (busy timeout, ms) maps to sqlite3_busy_timeout(1500). Node >= 22.16 honours it.

import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** 1500 ms busy timeout. */
const BUSY_TIMEOUT_MS = 1500;

/**
 * `file:` URI for `path` with `mode=ro&immutable=1`. Never writable. Used only as the fallback.
 * Tests assert the exact string produced for a given path.
 */
export function immutableUri(path: string): string {
  const url = pathToFileURL(path);
  url.searchParams.set('mode', 'ro');
  url.searchParams.set('immutable', '1');
  return url.href;
}

/** Probe: a real read, so a file that opens but cannot be read also triggers the fallback. */
function probe(db: DatabaseSync): void {
  db.prepare('SELECT count(*) AS n FROM sqlite_master').get();
}

/**
 * Opens `path` read-only. Tries plain read-only first (sees live WAL frames), then the immutable
 * URI form. Throws the immutable error if both fail, with the first error attached as `cause`.
 * The caller must `close()` the returned handle.
 */
export function openReadOnly(path: string): DatabaseSync {
  // A plain read-only open creates -wal/-shm next to a WAL database and leaves them behind.
  // With no sidecars present there is no live writer, so immutable mode reads the same rows and writes nothing.
  if (![`${path}-wal`, `${path}-shm`, `${path}-journal`].some((p) => existsSync(p))) {
    const db = new DatabaseSync(immutableUri(path), { readOnly: true, timeout: BUSY_TIMEOUT_MS });
    probe(db);
    return db;
  }
  let first: unknown;
  try {
    const db = new DatabaseSync(path, { readOnly: true, timeout: BUSY_TIMEOUT_MS });
    try {
      probe(db);
      return db;
    } catch (error) {
      db.close();
      first = error;
    }
  } catch (error) {
    first = error;
  }

  try {
    const db = new DatabaseSync(immutableUri(path), { readOnly: true, timeout: BUSY_TIMEOUT_MS });
    try {
      probe(db);
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  } catch (error) {
    throw new Error(`cannot open ${path} read-only`, { cause: first ?? error });
  }
}
