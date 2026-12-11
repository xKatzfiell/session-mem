// Ollama sessions: Ollama Desktop chats in db.sqlite (read-only).

import { sessionLocations } from '../platform.ts';
import type { Message, Session } from '../models.ts';
import { makeMessage, makeSession, modificationDate, parseFlexibleTimestamp, sqliteRows } from '../session-helpers.ts';

export function ollamaSessions(dbPath: string = sessionLocations().ollamaDBPath): Session[] {
  const chatRows = sqliteRows(dbPath, "SELECT id, COALESCE(title, ''), COALESCE(created_at, '') FROM chats");
  if (chatRows.length === 0) return [];

  const msgRows = sqliteRows(dbPath, `
    SELECT chat_id, role, content, COALESCE(updated_at, created_at, '')
    FROM messages
    WHERE role IN ('user', 'assistant') AND content != ''
    ORDER BY id
    `);

  const messagesByChat = new Map<string, Message[]>();
  const latestByChat = new Map<string, Date>();
  for (const row of msgRows) {
    if (row.length < 4) continue;
    const cid = row[0];
    const list = messagesByChat.get(cid) ?? [];
    list.push(makeMessage(list.length, row[1], row[2]));
    messagesByChat.set(cid, list);
    const d = parseFlexibleTimestamp(row[3]);
    if (d && (!latestByChat.has(cid) || d > latestByChat.get(cid)!)) latestByChat.set(cid, d);
  }

  const out: Session[] = [];
  for (const row of chatRows) {
    if (row.length < 3 || !row[0]) continue;
    const cid = row[0];
    const msgs = messagesByChat.get(cid) ?? [];
    if (msgs.length === 0) continue;
    out.push(makeSession({
      tool: 'ollama',
      sessionId: cid,
      origin: 'ollamaDB',
      path: dbPath,
      cwd: '',
      messages: msgs,
      modified: latestByChat.get(cid) ?? parseFlexibleTimestamp(row[2]) ?? modificationDate(dbPath),
      nativeTitle: row[1] || null,
    }));
  }
  return out;
}
