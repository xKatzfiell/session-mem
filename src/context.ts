// `sessionmem context`: the Claude Code SessionStart hook (opt-in via `sessionmem install --context-hook`).
// Prints recent sessions from every agent that worked in the hook's folder, as
// hookSpecificOutput.additionalContext. It must never fail the hook: any problem prints nothing.

import { redact } from './redact.ts';
import { AI_TOOL_INFO, DISTANT_PAST, type Session } from './models.ts';
import { currentContext, paths, sessionLocations, type PlatformContext } from './platform.ts';
import { loadAll } from './sessions.ts';
import { readTitleFile, type TitleCacheFile } from './titles.ts';
import { DEFAULT_SETTINGS, readSettings, type Settings } from './settings.ts';
import { notesForFolder, readNotes, type Note } from './notes.ts';
import { join } from 'node:path';

export const CONTEXT_MAX_SESSIONS = 8;
/** Hard cap on the whole additionalContext block. */
export const CONTEXT_MAX_CHARS = 1500;
const PROMPT_MAX_CHARS = 140;
const TITLE_MAX_CHARS = 100;

export interface ContextDeps {
  /** Sessions that may sit under `cwd`. The real wiring reads only the Claude folders under it. */
  loadSessions(cwd: string): Session[];
  titleFile(): TitleCacheFile;
  /** settings.json as the hook sees it. Omitted means the defaults. */
  settings?(): Settings;
  /** Saved notes (notes.json). Omitted means none. */
  notes?(): Note[];
  now?: Date;
}

/** Claude Code's project folder name is the cwd with every non-alphanumeric character turned into `-`. */
export function claudeFolderPrefix(cwd: string): string {
  return cwd.replace(/[\\/]+$/, '').replace(/[^a-zA-Z0-9]/g, '-');
}

/** The real wiring: every agent's sessions, parsing only the Claude project folders under `cwd`. */
export function defaultContextDeps(ctx: PlatformContext = currentContext()): ContextDeps {
  const locations = sessionLocations(ctx);
  const titlesPath = paths(ctx).titlesPath;
  const notesPath = join(paths(ctx).supportDir, 'notes.json');
  return {
    notes: () => readNotes(notesPath),
    // shortcut: the Claude folder name is assumed to be the encoded cwd; a folder encoded differently is skipped. Upgrade by reading the cwd from the first JSONL record.
    // shortcut: a broad cwd such as the home folder matches most Claude folders and parses them all (~1 s here). Upgrade by parsing newest files first and stopping after 8 matches.
    loadSessions: (cwd) => {
      const prefix = claudeFolderPrefix(cwd);
      return loadAll(locations, { claudeFolder: (folder) => folder.startsWith(prefix) });
    },
    titleFile: () => readTitleFile(titlesPath),
    settings: () => readSettings(paths(ctx).settingsPath),
  };
}

/** `relativeAge`-style label for the hook line. */
export function relativeAge(modified: Date, now: Date): string {
  if (modified.getTime() === DISTANT_PAST.getTime()) return 'unknown time';
  const minutes = Math.floor(Math.max(0, now.getTime() - modified.getTime()) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}


function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Clips by code point so an emoji is never split. */
function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}

/** The hook's own cwd or any folder below it (both separator styles, trailing separators ignored). */
function isUnder(path: string, cwd: string): boolean {
  const base = cwd.replace(/[\\/]+$/, '');
  return path === cwd || path === base || path.startsWith(`${base}/`) || path.startsWith(`${base}\\`);
}

function sessionLine(s: Session, titles: TitleCacheFile, now: Date): string {
  const title = clip(oneLine(redact(titles.custom.get(s.id) ?? titles.generated.get(s.id)?.title ?? s.title)), TITLE_MAX_CHARS);
  const lastPrompt = s.messages.filter((m) => m.role === 'user' && !m.isInjected && m.text.trim() !== '').at(-1)?.text ?? '';
  const prompt = clip(oneLine(redact(lastPrompt)), PROMPT_MAX_CHARS);
  const tail = prompt === '' ? '' : ` | last prompt: "${prompt}"`;
  return `- ${AI_TOOL_INFO[s.tool].displayName}, ${relativeAge(s.modified, now)}: ${title}${tail} [id ${s.id}]`;
}

/**
 * The hook's stdout for `stdin` (JSON with cwd, session_id, source), or '' when nothing should be
 * injected. Never throws: a malformed payload or a failing reader prints nothing.
 */
export function sessionStartContext(stdin: string, injected?: ContextDeps): string {
  try {
    const deps = injected ?? defaultContextDeps();
    const parsed: unknown = JSON.parse(stdin);
    if (typeof parsed !== 'object' || parsed === null) return '';
    const input = parsed as { cwd?: unknown; session_id?: unknown; source?: unknown };
    if (typeof input.cwd !== 'string' || input.cwd === '') return '';
    // Resumed and compacted sessions keep their prompt cache, so nothing is added. fork is a resume too.
    if (input.source === 'resume' || input.source === 'compact' || input.source === 'fork') return '';
    const cwd = input.cwd;
    const sessionId = typeof input.session_id === 'string' ? input.session_id : undefined;

    const titles = deps.titleFile();
    const prefs = deps.settings?.() ?? DEFAULT_SETTINGS;
    const off = new Set<string>(prefs.disabledTools);
    const picked = deps.loadSessions(cwd)
      .filter((s) => !off.has(s.tool) && !(prefs.hideOpenBotDuplicates && s.isOpenBotManaged))
      .filter((s) => !titles.hidden.has(s.id) && isUnder(s.cwd, cwd))
      .filter((s) => !(s.tool === 'claude' && s.sessionId === sessionId))
      .sort((a, b) => b.modified.getTime() - a.modified.getTime())
      .slice(0, CONTEXT_MAX_SESSIONS);
    const notes = notesForFolder(deps.notes?.() ?? [], cwd);
    if (picked.length === 0 && notes.length === 0) return '';

    const header = 'SessionMem: recent sessions from all agents in this folder (newest first):';
    const footer = 'For details, call the sessionmem MCP tool sessions_read(id) with one of the ids above.';
    const now = deps.now ?? new Date();
    // Notes first: they are decisions someone chose to keep. They share the same character cap.
    const noteLines: string[] = [];
    let used = 0;
    if (notes.length > 0) {
      used += 'Saved notes for this project:'.length + 1;
      for (const n of notes) {
        const line = `- ${clip(oneLine(n.text), 300)}`;
        if (used + line.length + 1 > CONTEXT_MAX_CHARS / 2) break;
        noteLines.push(line);
        used += line.length + 1;
      }
    }
    const lines: string[] = [];
    if (picked.length > 0) used += header.length + footer.length + 2;
    for (const s of picked) {
      const line = sessionLine(s, titles, now);
      if (used + line.length + 1 > CONTEXT_MAX_CHARS) break;
      lines.push(line);
      used += line.length + 1;
    }
    if (lines.length === 0 && noteLines.length === 0) return '';

    const block = [
      ...(noteLines.length > 0 ? ['Saved notes for this project:', ...noteLines] : []),
      ...(lines.length > 0 ? [header, ...lines, footer] : []),
    ].join('\n');
    return JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: block } });
  } catch {
    return '';
  }
}
