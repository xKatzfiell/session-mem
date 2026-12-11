// OpenCode sessions and their SQLite and legacy JSON helpers.
// opencode.db is read-only (sqliteRows → openReadOnly); the legacy storage tree is only read.

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { sessionLocations } from '../platform.ts';
import { type Message, type Session } from '../models.ts';
import {
  asString, extractTextContent, fileExists, listDir, makeMessage, makeSession, modificationDate, num,
  parseFlexibleTimestamp, parseObject, sqliteRows, type JSONObject,
} from '../session-helpers.ts';

/** `opencodeSessions`: the SQLite DB when present, otherwise the legacy JSON storage tree. */
export function opencodeSessions(
  dbPath: string = sessionLocations().opencodeDBPath,
  storageDir: string = sessionLocations().opencodeStorageDir,
): Session[] {
  if (fileExists(dbPath)) return opencodeSQLiteSessions(dbPath);
  return opencodeLegacyJSONSessions(storageDir);
}

function opencodeSQLiteSessions(dbPath: string): Session[] {
  const sessionRows = sqliteRows(dbPath, `
    SELECT id, COALESCE(directory, '') AS directory, COALESCE(title, '') AS title,
           COALESCE(time_updated, time_created, 0) AS updated
    FROM session
    WHERE time_archived IS NULL
    ORDER BY COALESCE(time_updated, time_created, 0) DESC
  `);
  if (sessionRows.length === 0) return [];

  // Text parts per message, in creation order.
  const partsByMessage = new Map<string, string[]>();
  for (const row of sqliteRows(dbPath, 'SELECT message_id, data FROM part ORDER BY time_created')) {
    if (row.length < 2) continue;
    const obj = parseObject(row[1] ?? '');
    if (!obj) continue;
    const kind = (asString(obj.type) ?? 'text').toLowerCase();
    if (kind !== 'text') continue;
    const text = asString(obj.text);
    if (text === undefined || text.trim() === '') continue;
    const msgId = row[0] ?? '';
    const list = partsByMessage.get(msgId) ?? [];
    list.push(text);
    partsByMessage.set(msgId, list);
  }

  const messagesBySession = new Map<string, Message[]>();
  for (const row of sqliteRows(dbPath, 'SELECT id, session_id, data FROM message ORDER BY time_created')) {
    if (row.length < 3) continue;
    const msgId = row[0] ?? '';
    const sid = row[1] ?? '';
    const obj = parseObject(row[2] ?? '');
    if (!obj) continue;
    const rawRole = (asString(obj.role) ?? '').toLowerCase();
    if (rawRole !== 'user' && rawRole !== 'assistant') continue;

    const partText = (partsByMessage.get(msgId) ?? []).join('\n');
    const text = partText === '' ? extractTextContent(obj.content !== undefined ? obj.content : obj.text) : partText;
    if (text.trim() === '') continue;

    const list = messagesBySession.get(sid) ?? [];
    list.push(makeMessage(list.length, rawRole, text));
    messagesBySession.set(sid, list);
  }

  const out: Session[] = [];
  for (const row of sessionRows) {
    if (row.length < 4 || (row[0] ?? '') === '') continue;
    const sid = row[0] as string;
    const title = row[2] ?? '';
    const modified = parseFlexibleTimestamp(row[3] ?? '') ?? modificationDate(dbPath);
    out.push(makeSession({
      tool: 'opencode',
      sessionId: sid,
      origin: 'opencodeDB',
      path: dbPath,
      cwd: row[1] ?? '',
      messages: messagesBySession.get(sid) ?? [],
      modified,
      nativeTitle: title === '' ? undefined : title,
    }));
  }
  return out;
}

/** `NSNumber.stringValue` as used for `time.updated` / `time.created` (numbers and booleans only). */
function numberString(value: unknown): string | undefined {
  const n = num(value);
  return n === undefined ? undefined : String(n);
}

function readJSONObject(path: string): JSONObject | undefined {
  try {
    return parseObject(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

/** Sorted `.json` file names directly inside `dir` (`filter(...).sorted()`). */
function jsonFilesSorted(dir: string): string[] {
  return (listDir(dir) ?? []).filter((name) => name.endsWith('.json')).sort();
}

function opencodeLegacyJSONSessions(storageDir: string): Session[] {
  const sessionsRoot = join(storageDir, 'session');
  const rel = listRecursive(sessionsRoot);

  const out: Session[] = [];
  for (const item of rel.filter((name) => name.endsWith('.json'))) {
    const path = join(sessionsRoot, item);
    const obj = readJSONObject(path);
    const sid = asString(obj?.id);
    if (!obj || sid === undefined) continue;

    const cwd = asString(obj.directory) ?? '';
    const title = asString(obj.title);
    const time = obj.time;
    const timeDict = time !== null && typeof time === 'object' && !Array.isArray(time) ? time as JSONObject : undefined;
    const updatedNum = numberString(timeDict?.updated) ?? numberString(timeDict?.created) ?? '';
    const modified = parseFlexibleTimestamp(updatedNum) ?? modificationDate(path);

    // Legacy messages: storage/message/<sid>/*.json, with text parts under storage/part/<msgId>/.
    const messages: Message[] = [];
    const msgDir = join(storageDir, 'message', sid);
    for (const mf of jsonFilesSorted(msgDir)) {
      const mObj = readJSONObject(join(msgDir, mf));
      const role = asString(mObj?.role);
      if (!mObj || (role !== 'user' && role !== 'assistant')) continue;
      const msgId = asString(mObj.id) ?? mf.slice(0, -'.json'.length);
      let text = extractTextContent(mObj.content !== undefined ? mObj.content : mObj.text);
      if (text === '') {
        const partDir = join(storageDir, 'part', msgId);
        const chunks: string[] = [];
        for (const pf of jsonFilesSorted(partDir)) {
          const pObj = readJSONObject(join(partDir, pf));
          if (!pObj || (asString(pObj.type) ?? 'text') !== 'text') continue;
          const partText = asString(pObj.text);
          if (partText !== undefined) chunks.push(partText);
        }
        text = chunks.join('\n');
      }
      if (text.trim() === '') continue;
      messages.push(makeMessage(messages.length, role, text));
    }

    out.push(makeSession({
      tool: 'opencode',
      sessionId: sid,
      origin: 'opencodeJSON',
      path,
      cwd,
      messages,
      modified,
      nativeTitle: title,
    }));
  }
  return out;
}

/** `FileManager.enumerator(atPath:)`: every relative path below `root`, files and folders. */
function listRecursive(root: string): string[] {
  try {
    return readdirSync(root, { recursive: true, encoding: 'utf8' });
  } catch {
    return [];
  }
}
