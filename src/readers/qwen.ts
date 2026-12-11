// Qwen sessions: ~/.qwen/projects/<project>/chats/*.jsonl.

import { readFileSync } from 'node:fs';
import { sessionLocations } from '../platform.ts';
import type { Session, Message } from '../models.ts';
import {
  asObject, asString, extractTextContent, jsonLines, listDir, makeMessage, makeSession, modificationDate,
  orElse, parseFlexibleTimestamp, stripExt,
} from '../session-helpers.ts';

export function qwenSessions(projectsDir: string = sessionLocations().qwenProjectsDir): Session[] {
  const projects = listDir(projectsDir);
  if (!projects) return [];

  const out: Session[] = [];
  for (const project of projects) {
    const chatsDir = `${projectsDir}/${project}/chats`;
    const files = listDir(chatsDir);
    if (!files) continue;
    for (const file of files) {
      if (!file.endsWith('.jsonl')) continue;
      const path = `${chatsDir}/${file}`;
      const fallbackId = stripExt(file);
      let sid = fallbackId;
      let cwd = '';
      let lastDate: Date | undefined;
      const messages: Message[] = [];

      for (const obj of jsonLines(path)) {
        const s = asString(obj.sessionId);
        if (s) sid = s;
        if (!cwd) cwd = asString(obj.cwd) || '';
        const ts = asString(obj.timestamp);
        const d = ts !== undefined ? parseFlexibleTimestamp(ts) : undefined;
        if (d) lastDate = d;

        const rawType = (asString(obj.type) ?? '').toLowerCase();
        const msgDict = asObject(obj.message);
        const rawRole = (asString(msgDict?.role) ?? rawType).toLowerCase();

        let role: string;
        if (rawType === 'user' || rawRole === 'user') {
          role = 'user';
        } else if (rawType === 'assistant' || rawType === 'model' || rawRole === 'assistant' || rawRole === 'model') {
          role = 'assistant';
        } else {
          continue;
        }

        const text = extractTextContent(orElse(msgDict, orElse(obj.content, obj.text)));
        if (!text.trim()) continue;
        messages.push(makeMessage(messages.length, role, text));
      }
      if (messages.length === 0) continue;

      // Fall back to the sibling .runtime.json for work_dir when the JSONL has no cwd.
      if (!cwd) {
        try {
          const rObj = asObject(JSON.parse(readFileSync(`${chatsDir}/${fallbackId}.runtime.json`, 'utf8')));
          cwd = asString(rObj?.work_dir) ?? cwd;
        } catch {
          // No runtime file, or not JSON: keep the empty cwd.
        }
      }

      out.push(makeSession({
        tool: 'qwen',
        sessionId: sid,
        origin: 'qwenCLI',
        path,
        cwd,
        messages,
        modified: lastDate ?? modificationDate(path),
      }));
    }
  }
  return out;
}
