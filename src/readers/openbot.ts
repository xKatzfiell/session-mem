// OpenBot sessions. openbot.db is read-only: sqliteRows opens it through openReadOnly.

import { sessionLocations } from '../platform.ts';
import { DISTANT_PAST, type Message, type Session } from '../models.ts';
import { appendUserMessages, fileExists, makeMessage, makeSession, parseISO8601Date, sqliteRows } from '../session-helpers.ts';

/** `openbotSessions`: threads, agents and their user/final messages from the OpenBot projection tables. */
export function openbotSessions(dbPath: string = sessionLocations().openbotDBPath): Session[] {
  if (!fileExists(dbPath)) return [];

  const messagesByThread = new Map<string, string[][]>();
  for (const row of sqliteRows(dbPath, `
    SELECT thread_id, author, json_extract(message_json, '$.text') AS text FROM projection_thread_messages
    WHERE ((author = 'user' AND item_type IS NULL) OR item_type IN ('agentMessage', 'final_answer'))
      AND json_extract(message_json, '$.text') != ''
    ORDER BY created_at, ordinal
  `)) {
    const list = messagesByThread.get(row[0] ?? '') ?? [];
    list.push(row);
    messagesByThread.set(row[0] ?? '', list);
  }

  return sqliteRows(dbPath, `
    SELECT t.thread_id, t.updated_at, COALESCE(json_extract(a.agent_json, '$.workspacePath'), '') AS cwd, COALESCE(t.title, '') AS title
    FROM projection_threads t LEFT JOIN projection_agents a USING (agent_id)
  `).map((r) => {
    const threadMessages: Message[] = [];
    for (const row of messagesByThread.get(r[0] ?? '') ?? []) {
      const author = row[1] ?? '';
      const text = row[2] ?? '';
      if (author === 'user') {
        appendUserMessages([text], threadMessages);
      } else {
        threadMessages.push(makeMessage(threadMessages.length, author, text, false));
      }
    }
    const rawTitle = r[3] ?? '';
    const updated = parseISO8601Date(r[1] ?? '');
    return makeSession({
      tool: 'openbot',
      sessionId: r[0] ?? '',
      origin: 'openbotDB',
      path: dbPath,
      cwd: r[2] ?? '',
      messages: threadMessages,
      modified: updated ?? DISTANT_PAST,
      nativeTitle: rawTitle === '' ? undefined : rawTitle,
    });
  });
}
