// Pi sessions: ~/.pi/agent/sessions/**/*.jsonl.

import { basename } from 'node:path';
import { sessionLocations } from '../platform.ts';
import type { Message, Session } from '../models.ts';
import {
  asObject, asString, extractTextContent, jsonLines, jsonlFiles, makeMessage, makeSession, modificationDate, orElse, stripExt,
} from '../session-helpers.ts';

export function piSessions(sessionsDir: string = sessionLocations().piSessionsDir): Session[] {
  const out: Session[] = [];
  for (const path of jsonlFiles(sessionsDir)) {
    let sid = stripExt(basename(path));
    let cwd = '';
    let nativeTitle: string | undefined;
    const messages: Message[] = [];

    for (const obj of jsonLines(path)) {
      const kind = (asString(obj.type) ?? '').toLowerCase();
      if (kind === 'session') {
        const id = asString(obj.id);
        if (id) sid = id;
        const dir = asString(obj.cwd);
        if (dir) cwd = dir;
      } else if (kind === 'session_info') {
        const name = asString(obj.name);
        if (name) nativeTitle = name;
      } else if (kind === 'message') {
        const msg = asObject(obj.message);
        const role = asString(msg?.role);
        if (!msg || (role !== 'user' && role !== 'assistant')) continue;
        const text = extractTextContent(orElse(msg.content, msg.text));
        if (!text.trim()) continue;
        messages.push(makeMessage(messages.length, role, text));
      }
    }
    if (messages.length === 0) continue;

    out.push(makeSession({
      tool: 'pi',
      sessionId: sid,
      origin: 'piCLI',
      path,
      cwd,
      messages,
      modified: modificationDate(path),
      nativeTitle,
    }));
  }
  return out;
}
