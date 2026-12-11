// Claude Code transcript reading (ClaudeLine,
// parseClaudeSession, isClaudeMemObserverPath, claudeSessions). Transcripts live at
// <projects>/<project-folder>/<session>.jsonl; subagent transcripts one level deeper are ignored.

import { readFileSync } from 'node:fs';
import { basename, dirname, extname } from 'node:path';
import { FileMemoCache } from '../memo-cache.ts';
import type { Message, Session } from '../models.ts';
import { sessionLocations } from '../platform.ts';
import {
  appendUserMessages,
  contentRawParts,
  isObject,
  jsonlFiles,
  makeSession,
  modificationDate,
  optBool,
  optObject,
  optString,
  lastPathComponent,
} from '../session-helpers.ts';

const claudeSessionCache = new FileMemoCache<Session>();

/** The SessionMem MCP tool that reads one session; its `session_id` argument links the two chats. */
const SESSIONMEM_READ_TOOL = 'mcp__sessionmem__sessions_read';

/** `session_id` arguments of the SessionMem `sessions_read` tool_use blocks in an assistant turn. */
function sessionsReadRefs(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const refs: string[] = [];
  for (const part of content) {
    if (!isObject(part) || part.type !== 'tool_use' || part.name !== SESSIONMEM_READ_TOOL) continue;
    const id = isObject(part.input) ? part.input.session_id : undefined;
    if (typeof id === 'string' && id !== '') refs.push(id);
  }
  return refs;
}

/** Detects claude-mem background observer sessions (never user conversations). */
export function isClaudeMemObserverPath(pathOrCwd: string): boolean {
  if (pathOrCwd === '') return false;
  const lower = pathOrCwd.toLowerCase();
  return lower.includes('claude-mem-observer-sessions')
    || lower.includes('/.claude-mem/observer-sessions')
    || lower.includes('/claude-mem/observer-sessions');
}

/** `ClaudeLine`: the fields we read. Throws (line skipped) when a read field has the wrong type. */
interface ClaudeLine {
  type: string | undefined;
  cwd: string | undefined;
  isMeta: boolean | undefined;
  customTitle: string | undefined;
  aiTitle: string | undefined;
  summary: string | undefined;
  content: unknown;
}

function decodeClaudeLine(raw: string): ClaudeLine | null {
  const value: unknown = JSON.parse(raw);
  if (!isObject(value)) return null;
  const message = optObject(value, 'message');
  return {
    type: optString(value, 'type'),
    cwd: optString(value, 'cwd'),
    isMeta: optBool(value, 'isMeta'),
    customTitle: optString(value, 'customTitle'),
    aiTitle: optString(value, 'aiTitle'),
    summary: optString(value, 'summary'),
    content: message?.content,
  };
}

export function parseClaudeSession(path: string): Session {
  const msgs: Message[] = [];
  const readRefs: string[] = [];
  let cwd = '';
  let customTitle: string | undefined;
  let aiTitle: string | undefined;
  let summary: string | undefined;

  let data = '';
  try {
    data = readFileSync(path, 'utf8');
  } catch {
    // Missing or unreadable transcript: an empty session.
  }
  for (const line of data.split('\n')) {
    if (line === '') continue;
    let d: ClaudeLine | null;
    try {
      d = decodeClaudeLine(line);
    } catch {
      continue;
    }
    if (d === null) continue;
    if (cwd === '' && d.cwd) cwd = d.cwd;
    if (d.customTitle) customTitle = d.customTitle;
    if (d.aiTitle) aiTitle = d.aiTitle;
    if (d.type === 'summary' && d.summary) summary = d.summary;
    if (!(d.type === 'user' || d.type === 'assistant') || d.isMeta === true || d.content === undefined || d.content === null) {
      continue;
    }
    if (d.type === 'user') {
      appendUserMessages(contentRawParts(d.content), msgs);
    } else {
      readRefs.push(...sessionsReadRefs(d.content));
      const text = contentRawParts(d.content).join('\n');
      if (text !== '') msgs.push({ id: msgs.length, role: 'assistant', text, isInjected: false });
    }
  }

  const sessionId = basename(path, extname(path));
  return makeSession({
    tool: 'claude',
    sessionId,
    path,
    cwd,
    messages: msgs,
    modified: modificationDate(path),
    nativeTitle: customTitle ?? aiTitle ?? summary ?? null,
    readRefs,
  });
}

/**
 * All Claude sessions under `projectsDir`. Observer sessions are dropped by project folder name and
 * by cwd. Each file is re-parsed only when its mtime or size changes.
 */
/** `folderFilter` sees the project folder name (e.g. `-Users-me-proj`) before any file is parsed. */
export function claudeSessions(
  projectsDir: string = sessionLocations().claudeProjectsDir,
  folderFilter: (folder: string) => boolean = () => true,
): Session[] {
  const files = jsonlFiles(projectsDir, 2)
    .filter((file) => folderFilter(lastPathComponent(dirname(file))))
    .filter((file) => !isClaudeMemObserverPath(lastPathComponent(dirname(file))));
  claudeSessionCache.retain(files);
  const results: Session[] = [];
  for (const file of files) {
    const session = claudeSessionCache.value(file, () => parseClaudeSession(file));
    if (!isClaudeMemObserverPath(session.cwd)) results.push(session);
  }
  return results;
}
