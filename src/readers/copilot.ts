// Copilot CLI session-state folders and
// VS Code chat sessions. Read-only; nothing is written to the Copilot or VS Code storage.

import { readFileSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { sessionLocations } from '../platform.ts';
import { type Message, type Session } from '../models.ts';
import {
  asString, extractTextContent, fileExists, fileURLPath, firstDefined, jsonLines, listDir, makeMessage,
  makeSession, modificationDate, num, objectArray, parseFlexibleTimestamp, parseObject, type JSONObject,
} from '../session-helpers.ts';

/** `copilotSessions`: CLI sessions first, then VS Code chat sessions. */
export function copilotSessions(
  sessionStateDir: string = sessionLocations().copilotSessionStateDir,
  vscodeUserDir: string = sessionLocations().vscodeUserDir,
): Session[] {
  return [...copilotCLISessions(sessionStateDir), ...vscodeCopilotChatSessions(vscodeUserDir)];
}

/** `parseFlatYAML`: top-level `key: value` pairs; indented and comment lines are skipped. */
function parseFlatYAML(text: string): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  for (const line of text.split('\n')) {
    if (line === '') continue;
    if (line.startsWith(' ') || line.startsWith('\t') || line.startsWith('#')) continue;
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const key = line.slice(0, colon).replace(/^[ \t]+|[ \t]+$/g, '');
    let value = line.slice(colon + 1).replace(/^[ \t]+|[ \t]+$/g, '');
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key !== '' && value !== '') result[key] = value;
  }
  return result;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function readUtf8(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

function copilotCLISessions(sessionStateDir: string): Session[] {
  const out: Session[] = [];
  for (const entry of (listDir(sessionStateDir) ?? [])) {
    const dir = join(sessionStateDir, entry);
    if (!isDirectory(dir)) continue;

    const yamlPath = join(dir, 'workspace.yaml');
    const eventsPath = join(dir, 'events.jsonl');
    const hasYaml = fileExists(yamlPath);
    const hasEvents = fileExists(eventsPath);
    if (!hasYaml && !hasEvents) continue;

    const yaml = readUtf8(yamlPath);
    const meta = yaml === undefined ? {} : parseFlatYAML(yaml);
    const sid = meta.id ?? entry;
    const cwd = meta.cwd ?? meta.git_root ?? '';
    let nativeTitle: string | undefined = meta.summary ?? meta.title;

    const messages: Message[] = [];
    if (hasEvents) {
      for (const obj of jsonLines(eventsPath)) {
        const kind = asString(obj.type) ?? '';
        const data = obj.data !== null && typeof obj.data === 'object' && !Array.isArray(obj.data)
          ? obj.data as JSONObject : undefined;
        if (kind === 'user.message') {
          const text = extractTextContent(firstDefined(data?.content, data?.transformedContent, obj.content));
          if (text.trim() !== '') messages.push(makeMessage(messages.length, 'user', text));
        } else if (kind === 'assistant.message') {
          const text = extractTextContent(firstDefined(data?.content, obj.content));
          if (text.trim() !== '') messages.push(makeMessage(messages.length, 'assistant', text));
        } else if (kind === 'session.summary' && nativeTitle === undefined) {
          const summary = asString(data?.summary);
          if (summary) nativeTitle = summary;
        }
      }
    }

    const modified = (meta.updated_at !== undefined ? parseFlexibleTimestamp(meta.updated_at) : undefined)
      ?? (meta.created_at !== undefined ? parseFlexibleTimestamp(meta.created_at) : undefined)
      ?? modificationDate(hasEvents ? eventsPath : yamlPath);

    out.push(makeSession({
      tool: 'copilot', sessionId: sid, origin: 'copilotCLI', path: dir, cwd, messages, modified, nativeTitle,
    }));
  }
  return out;
}

function vscodeCopilotChatSessions(vscodeUserDir: string): Session[] {
  const candidates: { path: string; cwd: string }[] = [];

  const emptyDir = join(vscodeUserDir, 'globalStorage', 'emptyWindowChatSessions');
  for (const f of (listDir(emptyDir) ?? [])) {
    if (f.endsWith('.json') || f.endsWith('.jsonl')) candidates.push({ path: join(emptyDir, f), cwd: '' });
  }

  const wsRoot = join(vscodeUserDir, 'workspaceStorage');
  for (const ws of (listDir(wsRoot) ?? [])) {
    const chatDir = join(wsRoot, ws, 'chatSessions');
    const files = (listDir(chatDir) ?? []);
    if (files.length === 0) continue;
    const wsObj = parseObject(readUtf8(join(wsRoot, ws, 'workspace.json')) ?? '');
    const folder = asString(wsObj?.folder);
    const wsCwd = folder === undefined ? '' : fileURLPath(folder);
    for (const f of files) {
      if (f.endsWith('.json') || f.endsWith('.jsonl')) candidates.push({ path: join(chatDir, f), cwd: wsCwd });
    }
  }

  const out: Session[] = [];
  for (const c of candidates) {
    const session = parseVSCodeChatSession(c.path, c.cwd);
    if (session) out.push(session);
  }
  return out;
}

/** `parseVSCodeChatSession`: JSON or JSONL patch log; a session with no messages is dropped. */
function parseVSCodeChatSession(path: string, cwd: string): Session | undefined {
  let sessionId = basename(path, extname(path));
  let customTitle: string | undefined;
  let requests: JSONObject[] = [];
  let lastTimestamp: number | undefined;

  // Shared between the JSON and JSONL forms: the `v` payload of a session header.
  const applyHeader = (v: JSONObject): void => {
    const sid = asString(v.sessionId);
    if (sid) sessionId = sid;
    const title = asString(v.customTitle);
    if (title) customTitle = title;
    const reqs = objectArray(v.requests);
    if (reqs) requests = reqs;
    const ts = num(v.lastMessageDate) ?? num(v.creationDate);
    if (ts !== undefined) lastTimestamp = ts;
  };

  if (path.endsWith('.jsonl')) {
    for (const obj of jsonLines(path)) {
      const kind = typeof obj.kind === 'number' && Number.isInteger(obj.kind) ? obj.kind : undefined;
      const v = obj.v !== null && typeof obj.v === 'object' && !Array.isArray(obj.v) ? obj.v as JSONObject : undefined;
      const k = Array.isArray(obj.k) && obj.k.every((x) => typeof x === 'string') ? obj.k as string[] : undefined;
      if (kind === 0 && v) {
        applyHeader(v);
      } else if (k) {
        if (k.length === 1 && k[0] === 'customTitle' && asString(obj.v)) {
          customTitle = obj.v as string;
        } else if (k.length === 1 && k[0] === 'requests') {
          const reqs = objectArray(obj.v);
          if (reqs && kind === 2) {
            requests.push(...reqs);
          } else if (reqs) {
            requests = reqs;
          }
        }
      }
    }
  } else {
    const data = readUtf8(path);
    const v = data === undefined ? undefined : parseObject(data);
    if (v) applyHeader(v);
  }

  const messages: Message[] = [];
  for (const req of requests) {
    const msgDict = req.message !== null && typeof req.message === 'object' && !Array.isArray(req.message)
      ? req.message as JSONObject : undefined;
    const userText = asString(msgDict?.text);
    if (userText !== undefined && userText.trim() !== '') {
      messages.push(makeMessage(messages.length, 'user', userText));
    }
    const respParts = objectArray(req.response);
    if (respParts) {
      const assistantText = respParts
        .filter((part) => part.kind === undefined || part.kind === 'markdownContent')
        .map((part) => asString(part.value))
        .filter((value): value is string => value !== undefined)
        .join('\n');
      if (assistantText.trim() !== '') {
        messages.push(makeMessage(messages.length, 'assistant', assistantText));
      }
    }
  }
  if (messages.length === 0) return undefined;

  const modified = lastTimestamp !== undefined && lastTimestamp > 0
    ? new Date((lastTimestamp > 1_000_000_000_000 ? lastTimestamp / 1000 : lastTimestamp) * 1000)
    : modificationDate(path);

  return makeSession({
    tool: 'copilot', sessionId, origin: 'copilotVSCode', path, cwd, messages, modified, nativeTitle: customTitle,
  });
}
