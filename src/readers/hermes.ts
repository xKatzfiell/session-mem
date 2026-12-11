// Hermes sessions: ~/.hermes/state.db (read-only) and ~/.hermes/sessions/*.json[l].

import { readFileSync } from 'node:fs';
import { sessionLocations } from '../platform.ts';
import type { Message, Session } from '../models.ts';
import {
  asObject, asString, extractTextContent, jsonLines, listDir, makeMessage, makeSession, modificationDate,
  orElse, parseFlexibleTimestamp, sqliteRows, stripExt,
} from '../session-helpers.ts';

export function hermesSessions(hermesDir: string = sessionLocations().hermesDir): Session[] {
  const out: Session[] = [];

  const dbPath = `${hermesDir}/state.db`;
  const sessionRows = sqliteRows(dbPath, `
    SELECT id, COALESCE(title, ''), COALESCE(started_at, '')
    FROM sessions
    `);
  const msgRows = sqliteRows(dbPath, `
    SELECT session_id, role, content
    FROM messages
    WHERE role IN ('user', 'assistant') AND content != ''
    ORDER BY id
    `);
  const grouped = new Map<string, string[][]>();
  for (const m of msgRows) {
    const list = grouped.get(m[0]) ?? [];
    list.push(m);
    grouped.set(m[0], list);
  }
  for (const row of sessionRows) {
    if (row.length < 3 || !row[0]) continue;
    const msgs = (grouped.get(row[0]) ?? []).map((m, idx) => makeMessage(idx, m[1], m[2]));
    if (msgs.length === 0) continue;
    out.push(makeSession({
      tool: 'hermes',
      sessionId: row[0],
      origin: 'hermesDB',
      path: dbPath,
      cwd: '',
      messages: msgs,
      modified: parseFlexibleTimestamp(row[2]) ?? modificationDate(dbPath),
      nativeTitle: row[1] || null,
    }));
  }

  const sessionsDir = `${hermesDir}/sessions`;
  const files = listDir(sessionsDir) ?? [];
  for (const f of files) {
    if (!f.endsWith('.jsonl') && !f.endsWith('.json')) continue;
    const path = `${sessionsDir}/${f}`;
    const sid = stripExt(f);
    let cwd = '';
    let title: string | undefined;
    const messages: Message[] = [];

    if (f.endsWith('.jsonl')) {
      for (const obj of jsonLines(path)) {
        if (!cwd) cwd = asString(obj.cwd) ?? '';
        if (title === undefined) title = asString(obj.title);
        const role = (asString(obj.role) ?? '').toLowerCase();
        if (role !== 'user' && role !== 'assistant') continue;
        const text = extractTextContent(orElse(obj.content, obj.text));
        if (text.trim()) messages.push(makeMessage(messages.length, role, text));
      }
    } else {
      let obj;
      try {
        obj = asObject(JSON.parse(readFileSync(path, 'utf8')));
      } catch {
        obj = undefined;
      }
      if (obj) {
        cwd = asString(obj.cwd) ?? '';
        title = asString(obj.title);
        const items = Array.isArray(obj.messages) && obj.messages.every((i) => asObject(i) !== undefined)
          ? (obj.messages as Record<string, unknown>[])
          : [];
        for (const item of items) {
          const role = (asString(item.role) ?? '').toLowerCase();
          if (role !== 'user' && role !== 'assistant') continue;
          const text = extractTextContent(orElse(item.content, item.text));
          if (text.trim()) messages.push(makeMessage(messages.length, role, text));
        }
      }
    }
    if (messages.length === 0) continue;

    out.push(makeSession({
      tool: 'hermes',
      sessionId: sid,
      origin: 'hermesFile',
      path,
      cwd,
      messages,
      modified: modificationDate(path),
      nativeTitle: title,
    }));
  }
  return out;
}
