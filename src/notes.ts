// notes.json: short notes and decisions saved by the user (web UI) or an agent (MCP `notes` tool).
// SessionMem's own data, in the support dir; mode 0600, atomic writes. Text is redacted before it is stored.
// Expired notes are dropped on read and pruned on the next write.

import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { redact } from './redact.ts';

export const NOTE_MAX_CHARS = 2000;
export const NOTES_MAX = 500;
const PROJECT_MAX_CHARS = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface Note {
  id: string;
  text: string;
  /** Folder path or project name the note belongs to; null = every project. */
  project: string | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
}

export interface NoteInput {
  text: string;
  project?: string | null;
  /** Whole days until the note expires (1–3650); omitted or null = never. */
  expiresDays?: number | null;
}

export type NoteResult = { ok: true; note: Note } | { ok: false; error: string };

function isNote(v: unknown): v is Note {
  if (typeof v !== 'object' || v === null) return false;
  const n = v as Record<string, unknown>;
  return typeof n.id === 'string' && typeof n.text === 'string' && (n.project === null || typeof n.project === 'string')
    && typeof n.createdAt === 'string' && typeof n.updatedAt === 'string' && (n.expiresAt === null || typeof n.expiresAt === 'string');
}

const live = (now: Date) => (n: Note) => n.expiresAt === null || Date.parse(n.expiresAt) > now.getTime();

/** Every unexpired note, newest change first. A missing or corrupt file reads as none. */
export function readNotes(file: string, now = new Date()): Note[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
  const list = Array.isArray(raw) ? raw.filter(isNote) : [];
  return list.filter(live(now)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function write(file: string, notes: Note[]): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(notes, null, 2)}\n`, { mode: 0o600 });
    if (process.platform !== 'win32') chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

function cleanText(text: unknown): string | { error: string } {
  if (typeof text !== 'string' || text.trim() === '') return { error: 'Note text is required' };
  if (text.length > NOTE_MAX_CHARS) return { error: `Note text is limited to ${NOTE_MAX_CHARS} characters` };
  return redact(text.trim());
}

/** Strict check of untrusted input (worker body or MCP arguments). */
export function validateNoteInput(input: unknown): { ok: true; value: NoteInput } | { ok: false; error: string } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return { ok: false, error: 'Note must be a JSON object' };
  const o = input as Record<string, unknown>;
  const text = cleanText(o.text);
  if (typeof text !== 'string') return { ok: false, error: text.error };
  const project = o.project === undefined || o.project === null || o.project === '' ? null : o.project;
  if (project !== null && (typeof project !== 'string' || project.length > PROJECT_MAX_CHARS)) {
    return { ok: false, error: `project must be a string of at most ${PROJECT_MAX_CHARS} characters` };
  }
  const days = o.expiresDays ?? null;
  if (days !== null && (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 3650)) {
    return { ok: false, error: 'expiresDays must be a whole number from 1 to 3650' };
  }
  return { ok: true, value: { text, project: project === null ? null : project.trim(), expiresDays: days } };
}

export function addNote(file: string, input: NoteInput, now = new Date()): NoteResult {
  const checked = validateNoteInput(input);
  if (!checked.ok) return checked;
  const notes = readNotes(file, now);
  if (notes.length >= NOTES_MAX) return { ok: false, error: `At most ${NOTES_MAX} notes; delete some first` };
  const stamp = now.toISOString();
  const days = checked.value.expiresDays ?? null;
  const note: Note = {
    id: `n${randomBytes(4).toString('hex')}`,
    text: checked.value.text,
    project: checked.value.project ?? null,
    createdAt: stamp,
    updatedAt: stamp,
    expiresAt: days === null ? null : new Date(now.getTime() + days * DAY_MS).toISOString(),
  };
  write(file, [note, ...notes]);
  return { ok: true, note };
}

export function editNote(file: string, id: string, text: unknown, now = new Date()): NoteResult {
  const clean = cleanText(text);
  if (typeof clean !== 'string') return { ok: false, error: clean.error };
  const notes = readNotes(file, now);
  const note = notes.find((n) => n.id === id);
  if (!note) return { ok: false, error: `Note not found: '${id}'` };
  note.text = clean;
  note.updatedAt = now.toISOString();
  write(file, notes);
  return { ok: true, note };
}

export function deleteNote(file: string, id: string, now = new Date()): boolean {
  const notes = readNotes(file, now);
  const rest = notes.filter((n) => n.id !== id);
  if (rest.length === notes.length) return false;
  write(file, rest);
  return true;
}

/** Notes for a working folder: its own path, its folder name, or notes with no project. Case-insensitive. */
export function notesForFolder(notes: Note[], cwd: string): Note[] {
  const path = cwd.replace(/[\\/]+$/, '').toLowerCase();
  const name = basename(path);
  return notes.filter((n) => {
    if (n.project === null) return true;
    const p = n.project.replace(/[\\/]+$/, '').toLowerCase();
    return p === path || p === name;
  });
}
