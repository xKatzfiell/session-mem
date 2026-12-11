// SQLite FTS5 index for sessions_search and /api/search. SessionMem's own DB (search-v3.sqlite in the
// support dir), opened read-write. It only ever stores text that went through `redact()`: secrets and
// <private> blocks never reach the file. Any failure leaves the caller on the in-memory scan.

import { chmodSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { AI_TOOL_INFO, AI_TOOLS, type AITool, type Session } from './models.ts';
import { currentContext, supportDir, type PlatformContext } from './platform.ts';
import { redact } from './redact.ts';

export const SEARCH_INDEX_FILENAME = 'search-v3.sqlite';

const FOLD_MAP: Record<string, string> = { ı: 'i', ş: 's', ğ: 'g', ç: 'c', ö: 'o', ü: 'u' };

/**
 * Case and Turkish fold used for indexing AND querying. `İ` is mapped before lowercasing (JS would keep a
 * combining dot), and `ı` must become `i`: SQLite's remove_diacritics does not fold dotless i. Keeps length.
 */
export function fold(text: string): string {
  return text.replace(/İ/g, 'i').toLowerCase().replace(/[ışğçöü]/g, (c) => FOLD_MAP[c] ?? c);
}

const STOPWORDS = new Set(
  ['the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'what', 'did', 'we', 'i',
    'ile', 've', 'bir', 'bu', 'şu', 'ne', 'en', 'son', 'mı', 'da', 'de', 'ki', 'için', 'gibi', 'nasıl', 'neden']
    .concat(['how', 'why', 'when', 'where', 'which', 'do', 'does', 'is', 'are', 'was', 'it', 'this', 'that'])
    .map(fold),
);

/**
 * Query words: folded, de-duplicated, stopwords dropped. A query made only of stopwords keeps them all,
 * so "the" still searches for "the". Shared by the index and the in-memory scan so both agree.
 */
export function normalizeTerms(rawQuery: string): string[] {
  const all = [...new Set(fold(rawQuery).split(/\s+/).filter(Boolean))];
  const content = all.filter((term) => !STOPWORDS.has(term));
  return content.length > 0 ? content : all;
}

/** From this many text terms on, a query ranks sessions by relevance instead of requiring every term. */
export const RANK_MIN_TERMS = 3;

const AGENT_BY_NAME = new Map<string, AITool>(
  // Names under 3 chars ("pi") are ordinary words too often to act as a filter.
  AI_TOOLS.flatMap((tool): Array<[string, AITool]> => [[tool, tool], [fold(AI_TOOL_INFO[tool].displayName), tool]])
    .filter(([name]) => name.length >= 3),
);

/**
 * An agent named in a sentence query ("claude ile logoyu") becomes the tool filter, not a word to match. Applies
 * only when exactly one agent is named and some other word is left; otherwise the terms are returned unchanged.
 */
export function splitAgentTerm(terms: readonly string[]): { tool?: AITool; terms: string[] } {
  const named = [...new Set(terms.map((term) => AGENT_BY_NAME.get(term)).filter((tool) => tool !== undefined))];
  const rest = terms.filter((term) => !AGENT_BY_NAME.has(term));
  if (named.length !== 1 || rest.length === 0) return { terms: [...terms] };
  return { tool: named[0], terms: rest };
}

/** IDF weight for the in-memory ranking (the index uses bm25's own). Kept positive, so common terms count a little. */
export function idfWeight(docs: number, docsWithTerm: number): number {
  return Math.log(1 + docs / (1 + docsWithTerm));
}

/** Common Turkish suffixes (already folded), longest first. Turkish is agglutinative, so "logoyu" must reach "logo". */
const TURKISH_SUFFIXES = ['lerinden', 'larindan', 'lerinde', 'larinda', 'leri', 'lari', 'ler', 'lar', 'deki', 'daki',
  'teki', 'taki', 'inde', 'inda', 'unde', 'unda', 'nin', 'nun', 'in', 'un', 'yi', 'yu', 'yla', 'yle', 'la', 'le',
  'de', 'da', 'te', 'ta', 'den', 'dan', 'ten', 'tan', 'i', 'u', 'e', 'a'];

/** Stem of a folded term with one suffix stripped (stem kept at 4+ chars), or `undefined` when none applies. */
export function termStem(term: string): string | undefined {
  if (term.length < 6) return undefined;
  const suffix = TURKISH_SUFFIXES.find((s) => term.endsWith(s) && term.length - s.length >= 4);
  return suffix === undefined ? undefined : term.slice(0, -suffix.length);
}

/** English suffixes (folded words). Each stem keeps 4+ chars; "-ss" words are left alone. No lemmatizer: a stem is a prefix guess. */
const ENGLISH_SUFFIXES: ReadonlyArray<readonly [string, string]> = [['ies', 'y'], ['es', ''], ['s', ''], ['ed', ''], ['ing', '']];

/** English stems of a folded term ("failures" -> "failur", "failure"; "failed" -> "fail"), possibly none. */
export function englishStems(term: string): string[] {
  if (term.length < 6 || term.endsWith('ss')) return [];
  const stems: string[] = [];
  for (const [suffix, replacement] of ENGLISH_SUFFIXES) {
    if (term.endsWith(suffix) && term.length - suffix.length >= 4) stems.push(term.slice(0, -suffix.length) + replacement);
  }
  return stems;
}

/** Words of 2 chars or fewer ("ci") match whole words only: a prefix of them would match "cilt", "cook", etc. */
function isShortTerm(term: string): boolean {
  return term.length <= 2;
}

/** The folded term, then its Turkish and English stems when it has a suffix. A text matches the term if it holds any form. */
export function termForms(term: string): string[] {
  const turkish = termStem(term);
  const forms = [term, ...(turkish === undefined ? [] : [turkish]), ...englishStems(term)];
  return [...new Set(forms)];
}

const WORD_BREAK = /[^\p{L}\p{N}]+/u;

/** The words of folded `text`, for whole-word checks. */
export function wordsOf(text: string): Set<string> {
  return new Set(text.split(WORD_BREAK));
}

/** Whether one of the term's forms is a whole word of `words` (see wordsOf). */
export function hasWord(words: ReadonlySet<string>, term: string): boolean {
  return termForms(term).some((form) => words.has(form));
}

/**
 * Whether folded `text` holds `term`: a prefix or stem for longer terms, a whole word for terms of 2 chars or
 * fewer. Shared by the in-memory scans of sessions_search and /api/search.
 */
export function containsTerm(text: string, term: string): boolean {
  if (isShortTerm(term)) return wordsOf(text).has(term);
  return termForms(term).some((form) => text.includes(form));
}

/**
 * `or`: the ranks are for sessions that matched at least one term (no session had every term, or ranked mode).
 * `ranked`: bm25 decides the order (RANK_MIN_TERMS and up), not the number of terms matched.
 */
export interface SearchHits {
  ranks: SearchRanks;
  or: boolean;
  ranked: boolean;
}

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

/** JSON, not a NUL separator: node:sqlite on Node 22 and Windows reads TEXT back truncated at a NUL. */
export function searchKey(session: Pick<Session, 'id' | 'path'>): string {
  return JSON.stringify([session.id, session.path]);
}

/** What the search handlers need. `undefined` means "scan in memory instead". */
export interface SessionSearch {
  search(terms: string[], keep?: (key: string) => boolean, ranked?: boolean): SearchHits | undefined;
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
          const title = fold(redact(titleOf(session)));
          const row = existing.get(key);
          if (row !== undefined && row.path === session.path && row.mtime === mtime && row.size === size && row.title === title) {
            continue;
          }
          const body = fold(visibleText(session));
          const location = fold(redact(`${session.cwd} ${session.sessionId}`));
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
    const match = this.match(terms, ' AND ');
    return match === undefined ? undefined : this.run(match);
  }

  /**
   * Three or more terms: OR over the terms, ranked by bm25 (`ranked: true`), so a rare title hit can beat a
   * session that has more common words. Fewer terms: AND first; if no session has every term, OR (`or: true`).
   */
  search(terms: readonly string[], keep?: (key: string) => boolean, ranked = terms.length >= RANK_MIN_TERMS): SearchHits | undefined {
    // `keep` applies the caller's scope (agent, folder, dates) before AND-vs-OR is decided, so out-of-scope sessions
    // cannot satisfy the AND and suppress the fallback.
    const scoped = (ranks: SearchRanks): SearchRanks => (keep === undefined ? ranks : new Map([...ranks].filter(([key]) => keep(key))));
    if (ranked) {
      const ranks = this.matchRanks(terms, ' OR ');
      return ranks === undefined ? undefined : { ranks: scoped(ranks), or: true, ranked: true };
    }
    const and = this.query(terms);
    if (and === undefined) return undefined;
    const andScoped = scoped(and);
    if (andScoped.size > 0 || terms.length < 2) return { ranks: andScoped, or: false, ranked: false };
    const or = this.matchRanks(terms, ' OR ');
    return or === undefined ? undefined : { ranks: scoped(or), or: true, ranked: false };
  }

  private matchRanks(terms: readonly string[], joiner: string): SearchRanks | undefined {
    const match = this.match(terms, joiner);
    return match === undefined ? undefined : this.run(match);
  }

  /** FTS5 MATCH text for the terms, or `undefined` when the index cannot answer for them. */
  private match(terms: readonly string[], joiner: string): string | undefined {
    if (!this.synced || this.stmts === undefined || terms.length === 0) return undefined;
    const folded = terms.map(fold);
    // Terms with no letter or digit match nothing in FTS5; the in-memory scan keeps their old behavior.
    if (folded.some((term) => !/[\p{L}\p{N}]/u.test(term))) return undefined;
    // Each term is a quoted phrase, so `*`, `-`, `:`, `NEAR` and `"` are literal (a `"` is doubled). The
    // trailing `*` is ours: every term is a prefix match, closer to the old substring scan than whole words.
    // Explicit AND: FTS5 rejects a parenthesized group followed by an implicit-AND phrase.
    return folded.map(termClause).join(joiner);
  }

  private run(match: string): SearchRanks | undefined {
    if (this.stmts === undefined) return undefined;
    try {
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

function phrase(term: string, prefix: boolean): string {
  return `"${term.replaceAll('"', '""')}"${prefix ? '*' : ''}`;
}

/** A term, or `(term OR stem)` for a suffixed word (see termForms). Short terms are whole-word phrases only. */
function termClause(term: string): string {
  if (isShortTerm(term)) return phrase(term, false);
  const forms = termForms(term).map((form) => phrase(form, true));
  return forms.length === 1 ? forms[0] : `(${forms.join(' OR ')})`;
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
      // Column weights in table order (title, location, body): a title hit outranks the same word in a body.
      query: db.prepare('SELECT docs.key AS key, bm25(fts, 10, 4, 1) AS rank FROM fts JOIN docs ON docs.rid = fts.rowid WHERE fts MATCH ?'),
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
export function indexRanks(index: SessionSearch | undefined, terms: readonly string[], keep?: (key: string) => boolean, ranked?: boolean): SearchHits | undefined {
  try {
    return index?.search([...terms], keep, ranked);
  } catch {
    return undefined;
  }
}
