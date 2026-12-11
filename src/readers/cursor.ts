// Cursor sessions: ~/.cursor/projects/<project>/agent-transcripts/*.jsonl.

import { sessionLocations } from '../platform.ts';
import type { Message, Session } from '../models.ts';
import {
  asObject, asString, extractTextContent, jsonLines, listDir, makeMessage, makeSession, modificationDate, orElse, stripExt,
} from '../session-helpers.ts';

export function cursorSessions(projectsDir: string = sessionLocations().cursorProjectsDir): Session[] {
  const projects = listDir(projectsDir);
  if (!projects) return [];

  const out: Session[] = [];
  for (const project of projects) {
    const transcriptsDir = `${projectsDir}/${project}/agent-transcripts`;
    const files = listDir(transcriptsDir);
    if (!files) continue;
    for (const file of files) {
      if (!file.endsWith('.jsonl')) continue;
      const path = `${transcriptsDir}/${file}`;
      const sid = stripExt(file);
      let cwd = '';
      const messages: Message[] = [];

      for (const obj of jsonLines(path)) {
        if (!cwd) cwd = asString(obj.cwd) || '';
        const msgDict = asObject(obj.message);
        const rawRole = (
          asString(obj.role) ?? asString(msgDict?.role) ?? asString(obj.type) ?? ''
        ).toLowerCase();
        if (rawRole !== 'user' && rawRole !== 'assistant') continue;
        const text = extractTextContent(orElse(msgDict, orElse(obj.content, obj.text)));
        if (!text.trim()) continue;
        messages.push(makeMessage(messages.length, rawRole, text));
      }
      if (messages.length === 0) continue;

      out.push(makeSession({
        tool: 'cursor',
        sessionId: sid,
        origin: 'cursorTranscript',
        path,
        cwd,
        messages,
        modified: modificationDate(path),
      }));
    }
  }
  return out;
}
