// titles.json handling: TitleCacheStore (file-level
// hide/unhide/remove used by the worker) and TitleStore (custom and generated titles, pins, hidden set),
// plus the pure title-sanitising helpers. File format: TitleCacheFile.
//
// Dates are written as seconds since 2001-01-01 (reference date). `updatedAt` keeps that
// encoding so existing titles.json files stay readable.
// Node runs synchronously on one thread, so no lock is needed. Every write goes to a temp file and renames.

import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Session, TitleSource } from './models.ts';
import {
  folderName,
  isInjected,
  prefixGraphemes,
  trimAtWordBoundary,
  trimChars,
  trimWs,
  trimWsNl,
} from './session-helpers.ts';

/** Seconds between the Unix epoch and the reference date (2001-01-01T00:00:00Z). */
const REFERENCE_DATE_EPOCH_SECONDS = 978_307_200;

export interface GeneratedTitleEntry {
  title: string;
  provider: string;
  updatedAt: Date;
}

/** Parsed titles.json. Maps and sets, because session IDs are arbitrary strings. */
export interface TitleCacheFile {
  custom: Map<string, string>;
  generated: Map<string, GeneratedTitleEntry>;
  pinned: Set<string>;
  hidden: Set<string>;
}

export function emptyTitleFile(): TitleCacheFile {
  return { custom: new Map(), generated: new Map(), pinned: new Set(), hidden: new Set() };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** `decodeIfPresent([String]) ?? []`: absent or null is empty, any other type is a decode error. */
function stringArray(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) throw new TypeError('expected string array');
  return v as string[];
}

/**
 * Parses titles.json. Like `try? JSONDecoder().decode`, any type error makes the whole file
 * read as empty. The next save then rewrites it.
 */
export function parseTitleFile(text: string): TitleCacheFile {
  try {
    const value: unknown = JSON.parse(text);
    if (!isPlainObject(value)) return emptyTitleFile();
    const file = emptyTitleFile();
    if (value.custom !== undefined && value.custom !== null) {
      if (!isPlainObject(value.custom)) throw new TypeError('custom');
      for (const [id, title] of Object.entries(value.custom)) {
        if (typeof title !== 'string') throw new TypeError('custom value');
        file.custom.set(id, title);
      }
    }
    if (value.generated !== undefined && value.generated !== null) {
      if (!isPlainObject(value.generated)) throw new TypeError('generated');
      for (const [id, entry] of Object.entries(value.generated)) {
        if (!isPlainObject(entry) || typeof entry.title !== 'string' || typeof entry.provider !== 'string' || typeof entry.updatedAt !== 'number') {
          throw new TypeError('generated entry');
        }
        file.generated.set(id, {
          title: entry.title,
          provider: entry.provider,
          updatedAt: new Date((entry.updatedAt + REFERENCE_DATE_EPOCH_SECONDS) * 1000),
        });
      }
    }
    file.pinned = new Set(stringArray(value.pinned));
    file.hidden = new Set(stringArray(value.hidden));
    return file;
  } catch {
    return emptyTitleFile();
  }
}

function sortedKeys<T>(map: Map<string, T>): string[] {
  return [...map.keys()].sort();
}

/** Serializes with sorted keys (2-space indent, key order fixed). */
export function serializeTitleFile(file: TitleCacheFile): string {
  const custom: Record<string, string> = {};
  for (const id of sortedKeys(file.custom)) custom[id] = file.custom.get(id) as string;
  const generated: Record<string, { provider: string; title: string; updatedAt: number }> = {};
  for (const id of sortedKeys(file.generated)) {
    const entry = file.generated.get(id) as GeneratedTitleEntry;
    generated[id] = {
      provider: entry.provider,
      title: entry.title,
      updatedAt: entry.updatedAt.getTime() / 1000 - REFERENCE_DATE_EPOCH_SECONDS,
    };
  }
  return JSON.stringify({
    custom,
    generated,
    hidden: [...file.hidden].sort(),
    pinned: [...file.pinned].sort(),
  }, null, 2);
}

/** Reads titles.json; a missing file is empty. */
export function readTitleFile(path: string): TitleCacheFile {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return emptyTitleFile();
  }
  return parseTitleFile(text);
}

/** Atomic write: temp file in the same directory, then rename over the target. */
export function writeTitleFile(path: string, file: TitleCacheFile): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(tmp, serializeTitleFile(file));
  renameSync(tmp, path);
}

// MARK: - TitleCacheStore (file-level, used by the worker)

/** `TitleCacheStore.setHidden`. Hiding also clears the pin. Returns how many IDs changed. */
export function setHidden(hidden: boolean, sessionIds: readonly string[], path: string): number {
  if (sessionIds.length === 0) return 0;
  const file = readTitleFile(path);
  let changed = 0;
  for (const id of sessionIds) {
    if (hidden) {
      if (!file.hidden.has(id)) {
        file.hidden.add(id);
        changed += 1;
      }
      file.pinned.delete(id);
    } else if (file.hidden.delete(id)) {
      changed += 1;
    }
  }
  writeTitleFile(path, file);
  return changed;
}

/** `TitleCacheStore.setPinned`. Pins only; hidden sessions are never pinned. Returns how many IDs changed. */
export function setPinned(pinned: boolean, sessionIds: readonly string[], path: string): number {
  if (sessionIds.length === 0) return 0;
  const file = readTitleFile(path);
  let changed = 0;
  for (const id of sessionIds) {
    if (pinned) {
      if (!file.pinned.has(id)) {
        file.pinned.add(id);
        changed += 1;
      }
    } else if (file.pinned.delete(id)) {
      changed += 1;
    }
  }
  if (changed > 0) writeTitleFile(path, file);
  return changed;
}

/** `TitleCacheStore.unhideAll`. Returns the number of hidden IDs cleared. */
export function unhideAll(path: string): number {
  const file = readTitleFile(path);
  const count = file.hidden.size;
  if (count === 0) return 0;
  file.hidden.clear();
  writeTitleFile(path, file);
  return count;
}

/** `TitleCacheStore.removeSessionStates`: drops every title, pin and hide for the IDs. Writes only on change. */
export function removeSessionStates(sessionIds: readonly string[], path: string): void {
  if (sessionIds.length === 0) return;
  const file = readTitleFile(path);
  let modified = false;
  for (const id of sessionIds) {
    if (file.custom.delete(id)) modified = true;
    if (file.generated.delete(id)) modified = true;
    if (file.pinned.delete(id)) modified = true;
    if (file.hidden.delete(id)) modified = true;
  }
  if (modified) writeTitleFile(path, file);
}

// MARK: - TitleStore (custom and generated titles, pins, hidden set)

/** Generated titles that came from raw injected XML wrappers are dropped on load. */
function isBadGeneratedTitle(title: string): boolean {
  const lower = title.toLowerCase();
  return isInjected(title)
    || lower.includes('openbot_saved_memories')
    || lower.includes('openbot_turn_style')
    || lower.includes('openbot_agent_')
    || lower.includes('openbot_section_');
}

/**
 * `TitleStore`. Each mutation re-reads titles.json first, so writes made by the worker
 * (TitleCacheStore) are never overwritten by a stale copy. Reads use the copy loaded at the last
 * mutation or `reload()`.
 */
export class TitleStore {
  readonly path: string;
  private state: TitleCacheFile;

  constructor(path: string) {
    this.path = path;
    this.state = this.loadClean();
  }

  /** Re-reads titles.json, dropping bad generated titles and saving if any were removed. */
  reload(): void {
    this.state = this.loadClean();
  }

  private loadClean(): TitleCacheFile {
    const file = readTitleFile(this.path);
    const before = file.generated.size;
    for (const [id, entry] of [...file.generated]) {
      if (isBadGeneratedTitle(entry.title)) file.generated.delete(id);
    }
    if (file.generated.size !== before) writeTitleFile(this.path, file);
    return file;
  }

  private mutate(change: (file: TitleCacheFile) => void): void {
    const file = readTitleFile(this.path);
    change(file);
    writeTitleFile(this.path, file);
    this.state = file;
  }

  displayTitle(session: Session): string {
    const custom = this.state.custom.get(session.id);
    if (custom) return custom;
    const generated = this.state.generated.get(session.id)?.title;
    if (generated) return generated;
    return session.title;
  }

  titleSource(session: Session): TitleSource {
    if (this.state.custom.get(session.id)) return 'custom';
    if (this.state.generated.get(session.id)?.title) return 'ai';
    if (session.nativeTitle !== null) return 'native';
    if (session.visibleMessageCount === 0) return 'empty';
    return 'heuristic';
  }

  providerLabel(session: Session): string | undefined {
    return this.state.generated.get(session.id)?.provider;
  }

  hasOverride(session: Session): boolean {
    return this.state.custom.has(session.id) || this.state.generated.has(session.id);
  }

  needsAutoNaming(session: Session): boolean {
    return !this.state.custom.has(session.id)
      && !this.state.generated.has(session.id)
      && session.nativeTitle === null
      && session.visibleMessageCount > 0;
  }

  setCustomTitle(raw: string, sessionId: string): void {
    const trimmed = trimWsNl(raw);
    this.mutate((file) => {
      if (trimmed === '') file.custom.delete(sessionId);
      else file.custom.set(sessionId, trimAtWordBoundary(trimmed, 80));
    });
  }

  setGeneratedTitle(raw: string, provider: string, sessionId: string): void {
    const cleaned = sanitizeGeneratedTitle(raw);
    if (cleaned === '') return;
    this.mutate((file) => {
      file.generated.set(sessionId, { title: cleaned, provider, updatedAt: new Date() });
    });
  }

  resetTitle(sessionId: string): void {
    this.mutate((file) => {
      file.custom.delete(sessionId);
      file.generated.delete(sessionId);
    });
  }

  isPinned(sessionId: string): boolean {
    return this.state.pinned.has(sessionId);
  }

  /** Returns true when the session is pinned after the toggle. */
  togglePin(sessionId: string): boolean {
    let nowPinned = false;
    this.mutate((file) => {
      if (file.pinned.delete(sessionId)) {
        nowPinned = false;
      } else {
        file.pinned.add(sessionId);
        nowPinned = true;
      }
    });
    return nowPinned;
  }

  isHidden(sessionId: string): boolean {
    return this.state.hidden.has(sessionId);
  }

  setHidden(hidden: boolean, sessionIds: readonly string[]): void {
    if (sessionIds.length === 0) return;
    this.mutate((file) => {
      for (const id of sessionIds) {
        if (hidden) {
          file.hidden.add(id);
          file.pinned.delete(id);
        } else {
          file.hidden.delete(id);
        }
      }
    });
  }

  /** Returns the number of hidden IDs cleared. */
  unhideAll(): number {
    const count = readTitleFile(this.path).hidden.size;
    if (count === 0) return 0;
    this.mutate((file) => file.hidden.clear());
    return count;
  }

  removeSessionState(sessionId: string): void {
    this.mutate((file) => {
      file.custom.delete(sessionId);
      file.generated.delete(sessionId);
      file.pinned.delete(sessionId);
      file.hidden.delete(sessionId);
    });
  }

  /** Returns the number of generated titles cleared (custom titles are kept). */
  clearGeneratedTitles(): number {
    const count = readTitleFile(this.path).generated.size;
    this.mutate((file) => file.generated.clear());
    return count;
  }
}

// MARK: - Generated-title text (helpers)

/** `buildNamingPrompt`: the context sent to a model to name a session. */
export function buildNamingPrompt(session: Session): string {
  const lines: string[] = [];
  const folder = folderName(session);
  if (folder !== '') lines.push(`Project folder: ${folder}`);
  const visible = session.messages.filter((m) => !m.isInjected);
  const userSnippets = visible.filter((m) => m.role === 'user').slice(0, 3);
  userSnippets.forEach((msg, idx) => {
    const cleaned = msg.text.split(/\s+/).filter((p) => p !== '').join(' ');
    lines.push(`User ${idx + 1}: ${prefixGraphemes(cleaned, 380)}`);
  });
  const firstAssistant = visible.find((m) => m.role !== 'user');
  if (firstAssistant) {
    const cleaned = firstAssistant.text.split(/\s+/).filter((p) => p !== '').join(' ');
    lines.push(`Assistant: ${prefixGraphemes(cleaned, 260)}`);
  }
  return lines.join('\n');
}

const TITLE_PREFIXES = ['title:', 'başlık:', 'baslik:', 'summary:', 'özet:', 'ozet:', 'session:'];

/** `sanitizeGeneratedTitle`: turns raw model output into one short title line. */
export function sanitizeGeneratedTitle(raw: string): string {
  let text = raw.replace(/<think>[\s\S]*?<\/think>/g, '');
  const openThink = text.indexOf('<think>');
  if (openThink >= 0) text = text.slice(0, openThink);

  const firstLine = text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(trimWsNl)
    .find((l) => l !== '') ?? '';

  let cleaned = firstLine;
  const lower = cleaned.toLowerCase();
  for (const prefix of TITLE_PREFIXES) {
    if (lower.startsWith(prefix)) {
      cleaned = trimWsNl(cleaned.slice(prefix.length));
      break;
    }
  }

  // Strip leading markdown bullets, headings and quotes, then wrapping quotes and a trailing period.
  while (cleaned.startsWith('#') || cleaned.startsWith('-') || cleaned.startsWith('*')) {
    cleaned = trimWs(cleaned.slice(1));
  }
  cleaned = cleaned.replaceAll('**', '');
  cleaned = trimChars(cleaned, `"'“”‘’\``);
  if (cleaned.endsWith('.')) cleaned = cleaned.slice(0, -1);
  cleaned = cleaned.split(/\s+/).filter((p) => p !== '').join(' ');
  return trimAtWordBoundary(cleaned, 64);
}
