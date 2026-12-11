// SQLite FTS5 index for sessions_search and /api/search. SessionMem's own DB (search-v1.sqlite in the
// support dir), opened read-write. It only ever stores text that went through `redact()`: secrets and
// <private> blocks never reach the file. Any failure leaves the caller on the in-memory scan.

import { chmodSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { Session } from './models.ts';
import { currentContext, supportDir, type PlatformContext } from './platform.ts';
import { redact } from './redact.ts';

export const SEARCH_INDEX_FILENAME = 'search-v1.sqlite';

/** Same busy timeout as the telemetry index. */
const BUSY_TIMEOUT_MS = 1500;

/** shortcut: only the last 200,000 chars of a session's visible text are indexed, so older text in very long sessions is not found by the index (the in-memory scan still is). Upgrade: one row per message. */
const MAX_INDEXED_CHARS = 200_000;

const SIDECAR_SUFFIXES = ['', '-wal', '-shm'];

/**
 * Rank per `searchKey`. Higher is better (negated bm25). Keyed by id AND path: a composite id can repeat
 * across folders (it is `tool:origin:sessionId`), and each file needs its own row.
 */
export type SearchRanks = Map<string, number>;

// JSON, not a NUL separator: the key is stored as TEXT, and a NUL is read back truncated on Windows,
// which made every stored key collide with its id and broke the UNIQUE key on re-sync.
export function searchKey(session: Pick<Session, 'id' | 'path'>): string {
  return JSON.stringify([session.id, session.path]);
}

/** What the search handlers need. `undefined` means "scan in memory instead". */
export interface SessionSearch {
  query(terms: string[]): SearchRanks | undefined;
  close?(): void;
}

export function searchIndexPath(ctx: PlatformContext = currentContext()): string {
  return join(supportDir(ctx), SEARCH_INDEX_FILENAME);
}

interface Stmts {
  docs: StatementSync;
  insertDoc: StatementSync;
  updateDoc: StatementSync;
  deleteDoc: StatementSync;
  insertText: StatementSync;
  deleteText: StatementSync;
  query: StatementSync;
}

interface DocRow {
  rid: number;
  key: string;
  path: string;
  mtime: number;
  size: number;
  title: string;
}

export class SearchIndex implements SessionSearch {
  private readonly db: DatabaseSync | undefined;
  private readonly stmts: Stmts | undefined;
  /** False until the last sync finished; a failed or in-progress sync leaves queries on the in-memory scan. */
  private synced = false;

  constructor(path: string) {
    const opened = openIndex(path);
    this.db = opened?.db;
    this.stmts = opened?.stmts;
  }

  /**
   * Brings the index in line with `sessions` (the unfiltered list, so every process writes the same rows).
   * Only sessions whose source file (path, mtime, size) or display title changed are re-indexed; rows for
   * sessions that are gone are deleted. Never throws.
   */
  sync(sessions: readonly Session[], titleOf: (session: Session) => string): void {
    if (this.db === undefined || this.stmts === undefined) return;
    const { stmts } = this;
    this.synced = false;
    try {
      const existing = new Map<string, DocRow>();
      for (const row of stmts.docs.all() as unknown as DocRow[]) existing.set(row.key, row);

      this.db.exec('BEGIN IMMEDIATE');
      try {
        const seen = new Set<string>();
        for (const session of sessions) {
          const key = searchKey(session);
          if (seen.has(key)) continue;
          seen.add(key);
          const { mtime, size } = fileStamp(session);
          const title = redact(titleOf(session));
          const row = existing.get(key);
          if (row !== undefined && row.path === session.path && row.mtime === mtime && row.size === size && row.title === title) {
            continue;
          }
          const body = visibleText(session);
          const location = redact(`${session.cwd} ${session.sessionId}`);
          if (row === undefined) {
            const { rid } = stmts.insertDoc.get(key, session.id, session.path, mtime, size, title, session.modified.getTime()) as { rid: number | bigint };
            stmts.insertText.run(Number(rid), title, location, body);
          } else {
            stmts.updateDoc.run(session.path, mtime, size, title, session.modified.getTime(), row.rid);
            stmts.deleteText.run(row.rid);
            stmts.insertText.run(row.rid, title, location, body);
          }
        }
        for (const [key, row] of existing) {
          if (seen.has(key)) continue;
          stmts.deleteText.run(row.rid);
          stmts.deleteDoc.run(row.rid);
        }
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
      this.synced = true;
    } catch {
      // Left unsynced: queries return undefined until a later sync succeeds (for example, when the other process holds the write lock).
    }
  }

  /**
   * Keys matching every term (AND), ranked by bm25 and then by the caller. Returns `undefined`
   * when the index is unusable or the query has no indexable token, so the caller scans in memory.
   */
  query(terms: readonly string[]): SearchRanks | undefined {
    if (!this.synced || this.stmts === undefined || terms.length === 0) return undefined;
    // Terms with no letter or digit match nothing in FTS5; the in-memory scan keeps their old behavior.
    if (terms.some((term) => !/[\p{L}\p{N}]/u.test(term))) return undefined;
    try {
      // Each term is a quoted phrase, so `*`, `-`, `:`, `NEAR` and `"` are literal (a `"` is doubled). The
      // trailing `*` is ours: prefix match on the last token, closer to the old substring scan than whole words.
      const match = terms.map((term) => `"${term.replaceAll('"', '""')}"*`).join(' ');
      const rows = this.stmts.query.all(match) as Array<{ key: string; rank: number }>;
      const ranks: SearchRanks = new Map();
      for (const row of rows) ranks.set(row.key, -row.rank);
      return ranks;
    } catch {
      return undefined;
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

/** Source file stamp, or the session's own mtime when the file cannot be stat'ed (size -1 marks that). */
function fileStamp(session: Session): { mtime: number; size: number } {
  try {
    const stat = session.path ? statSync(session.path, { throwIfNoEntry: false }) : undefined;
    if (stat !== undefined) return { mtime: stat.mtimeMs, size: stat.size };
  } catch {
    // Fall through to the session's own mtime.
  }
  return { mtime: session.modified.getTime(), size: -1 };
}

/** Redacted visible (non-injected) text, joined per message and capped to the last MAX_INDEXED_CHARS. */
function visibleText(session: Session): string {
  const text = session.messages
    .filter((m) => !m.isInjected)
    .map((m) => redact(m.text))
    .join('\n');
  return text.length > MAX_INDEXED_CHARS ? text.slice(-MAX_INDEXED_CHARS) : text;
}

interface Opened {
  db: DatabaseSync;
  stmts: Stmts;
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
    db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS docs(
        rid INTEGER PRIMARY KEY,
        key TEXT NOT NULL UNIQUE,
        id TEXT NOT NULL,
        path TEXT NOT NULL,
        mtime REAL NOT NULL,
        size INTEGER NOT NULL,
        title TEXT NOT NULL,
        modified REAL NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(title, location, body, tokenize = 'unicode61 remove_diacritics 2');
    `);
    const stmts: Stmts = {
      docs: db.prepare('SELECT rid, key, path, mtime, size, title FROM docs'),
      insertDoc: db.prepare('INSERT INTO docs(key, id, path, mtime, size, title, modified) VALUES(?, ?, ?, ?, ?, ?, ?) RETURNING rid'),
      updateDoc: db.prepare('UPDATE docs SET path = ?, mtime = ?, size = ?, title = ?, modified = ? WHERE rid = ?'),
      deleteDoc: db.prepare('DELETE FROM docs WHERE rid = ?'),
      insertText: db.prepare('INSERT INTO fts(rowid, title, location, body) VALUES(?, ?, ?, ?)'),
      deleteText: db.prepare('DELETE FROM fts WHERE rowid = ?'),
      query: db.prepare('SELECT docs.key AS key, bm25(fts) AS rank FROM fts JOIN docs ON docs.rid = fts.rowid WHERE fts MATCH ?'),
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

/** Ranks for `terms` from the index, or `undefined` when the caller should scan in memory. Never throws. */
export function indexRanks(index: SessionSearch | undefined, terms: readonly string[]): SearchRanks | undefined {
  try {
    return index?.query([...terms]);
  } catch {
    return undefined;
  }
}
