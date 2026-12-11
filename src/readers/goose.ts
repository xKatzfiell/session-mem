// Goose sessions: sessions/sessions.db (read-only) and top-level sessions/*.jsonl.

import { basename } from 'node:path';
import { sessionLocations } from '../platform.ts';
import type { Message, Session } from '../models.ts';
import {
  asObject, asString, extractTextContent, jsonLines, jsonlFiles, makeMessage, makeSession, modificationDate,
  orElse, parseFlexibleTimestamp, sqliteRows, stripExt,
} from '../session-helpers.ts';

export function gooseSessions(sessionsDir: string = sessionLocations().gooseSessionsDir): Session[] {
  const out: Session[] = [];

  const dbPath = `${sessionsDir}/sessions.db`;
  const sessionRows = sqliteRows(dbPath, `
    SELECT id, COALESCE(working_dir, ''), COALESCE(description, ''), COALESCE(updated_at, created_at, '')
    FROM sessions
    `);
  const msgRows = sqliteRows(dbPath, `
    SELECT session_id, role, content_json
    FROM messages
    WHERE role IN ('user', 'assistant')
    ORDER BY id
    `);
  const grouped = new Map<string, string[][]>();
  for (const m of msgRows) {
    const list = grouped.get(m[0]) ?? [];
    list.push(m);
    grouped.set(m[0], list);
  }
  for (const row of sessionRows) {
    if (row.length < 4 || !row[0]) continue;
    const msgs: Message[] = [];
    for (const m of grouped.get(row[0]) ?? []) {
      // content_json is usually a JSON array or object; a bare scalar or invalid JSON is used as raw text.
      let parsed: unknown;
      try {
        const v = JSON.parse(m[2]);
        if (typeof v === 'object' && v !== null) parsed = v;
      } catch {
        parsed = undefined;
      }
      const text = extractTextContent(parsed ?? m[2]);
      if (text.trim()) msgs.push(makeMessage(msgs.length, m[1], text));
    }
    if (msgs.length === 0) continue;
    out.push(makeSession({
      tool: 'goose',
      sessionId: row[0],
      origin: 'gooseDB',
      path: dbPath,
      cwd: row[1],
      messages: msgs,
      modified: parseFlexibleTimestamp(row[3]) ?? modificationDate(dbPath),
      nativeTitle: row[2] || null,
    }));
  }

  for (const path of jsonlFiles(sessionsDir, 1)) {
    const sid = stripExt(basename(path));
    let cwd = '';
    let title: string | undefined;
    const messages: Message[] = [];

    for (const obj of jsonLines(path)) {
      if (!cwd) cwd = asString(obj.working_dir) ?? '';
      if (title === undefined) {
        const desc = asString(obj.description);
        if (desc) title = desc;
      }
      const role = (asString(obj.role) ?? '').toLowerCase();
      if (role !== 'user' && role !== 'assistant') continue;
      const text = extractTextContent(orElse(obj.content, obj.text));
      if (text.trim()) messages.push(makeMessage(messages.length, role, text));
    }
    if (messages.length === 0) continue;

    out.push(makeSession({
      tool: 'goose',
      sessionId: sid,
      origin: 'gooseFile',
      path,
      cwd,
      messages,
      modified: modificationDate(path),
      nativeTitle: title,
    }));
  }
  return out;
}
