// Codex session reading (CodexIndexEntry,
// codexSessionTitles, CodexLine, parseCodexSession, codexSessions). Rollouts live under
// ~/.codex/sessions; titles come from ~/.codex/session_index.jsonl (thread_name per id).

import { readFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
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
  optObject,
  optString,
  sessionsReadRef,
} from '../session-helpers.ts';

/** Value and indexed title at build time. The title is part of validity, so a renamed thread refreshes. */
interface CachedCodex {
  session: Session;
  title: string | undefined;
}

const codexSessionCache = new FileMemoCache<CachedCodex>();

/** Thread id -> thread_name from the Codex session index. Later lines win. */
export function codexSessionTitles(indexPath: string = sessionLocations().codexIndexPath): Map<string, string> {
  const titles = new Map<string, string>();
  let data: string;
  try {
    data = readFileSync(indexPath, 'utf8');
  } catch {
    return titles;
  }
  for (const line of data.split('\n')) {
    if (line === '') continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(value)) continue;
    let id: string | undefined;
    let name: string | undefined;
    try {
      id = optString(value, 'id');
      name = optString(value, 'thread_name');
    } catch {
      continue;
    }
    if (id && name) titles.set(id, name);
  }
  return titles;
}

export function parseCodexSession(path: string, indexedTitles: Map<string, string> = new Map()): Session {
  const msgs: Message[] = [];
  let cwd = '';
  const readRefs: string[] = [];
  const stem = basename(path, extname(path));
  let sessionId = [...stem].slice(-36).join('');

  let data = '';
  try {
    data = readFileSync(path, 'utf8');
  } catch {
    // Missing or unreadable rollout: an empty session.
  }
  for (const line of data.split('\n')) {
    if (line === '') continue;
    let type: string | undefined;
    let payload: Record<string, unknown> | undefined;
    let payloadType: string | undefined;
    let payloadId: string | undefined;
    let payloadCwd: string | undefined;
    let role: string | undefined;
    let content: unknown;
    try {
      const value: unknown = JSON.parse(line);
      if (!isObject(value)) continue;
      type = optString(value, 'type');
      payload = optObject(value, 'payload');
      if (payload === undefined) continue;
      payloadType = optString(payload, 'type');
      payloadId = optString(payload, 'id');
      payloadCwd = optString(payload, 'cwd');
      role = optString(payload, 'role');
      content = payload.content;
      // Completed MCP calls: { type: 'McpToolCall', server, tool, arguments } under event_msg.
      const item = payloadType === 'item_completed' ? optObject(payload, 'item') : undefined;
      if (item?.type === 'McpToolCall') {
        const id = sessionsReadRef(`${optString(item, 'server') ?? ''}__${optString(item, 'tool') ?? ''}`, item.arguments);
        if (id !== undefined) readRefs.push(id);
      }
    } catch {
      continue;
    }

    if (type === 'session_meta') {
      if (payloadCwd) cwd = payloadCwd;
      if (payloadId) sessionId = payloadId;
    } else if (payloadType === 'message' && (role === 'user' || role === 'assistant') && content !== undefined && content !== null) {
      if (role === 'user') {
        appendUserMessages(contentRawParts(content), msgs);
      } else {
        const text = contentRawParts(content).join('\n');
        if (text !== '') msgs.push({ id: msgs.length, role: 'assistant', text, isInjected: false });
      }
    }
  }

  return makeSession({
    tool: 'codex',
    sessionId,
    path,
    cwd,
    messages: msgs,
    modified: modificationDate(path),
    nativeTitle: indexedTitles.get(sessionId) ?? null,
    readRefs,
  });
}

export function codexSessions(
  sessionsDir: string = sessionLocations().codexSessionsDir,
  indexPath?: string,
): Session[] {
  const files = jsonlFiles(sessionsDir);
  codexSessionCache.retain(files);
  if (files.length === 0) return [];
  const titles = codexSessionTitles(indexPath ?? join(dirname(sessionsDir), 'session_index.jsonl'));
  return files.map((file) => codexSessionCache.value(
    file,
    () => {
      const session = parseCodexSession(file, titles);
      return { session, title: titles.get(session.sessionId) };
    },
    { isValid: (cached) => cached.title === titles.get(cached.session.sessionId) },
  ).session);
}
