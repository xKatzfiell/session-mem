// Antigravity and Gemini CLI sessions. AITool stays
// "gemini" (displayed as Antigravity). External DBs are opened read-only through sqliteRows.

import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { basename, extname, join } from 'node:path';
import { sessionLocations } from '../platform.ts';
import { type Message, type Session } from '../models.ts';
import { openReadOnly } from '../sqlite.ts';
import {
  appendUserMessages, asString, extractTextContent, fileExists, firstDefined, isObject, jsonLines, listDir,
  makeMessage, makeSession, modificationDate, objectArray, parseFlexibleTimestamp, parseObject,
  sqliteRows, type JSONObject,
} from '../session-helpers.ts';

interface AntigravitySummary {
  title: string;
  cwd: string;
}

/** `parseWorkspaceURI`: first workspace URI as a file path, or the raw value. */
export function parseWorkspaceURI(rawJSON: string): string {
  let uris: unknown;
  try {
    uris = JSON.parse(rawJSON);
  } catch {
    return '';
  }
  // One non-string element fails the whole [String] array.
  if (!Array.isArray(uris) || !uris.every((u) => typeof u === 'string')) return '';
  const first = uris[0] as string | undefined;
  if (first === undefined || first === '') return '';
  try {
    const url = new URL(first);
    if (url.protocol === 'file:') return decodeURIComponent(url.pathname);
  } catch {
    // Not a URL: fall through and return it as-is.
  }
  return first;
}

function antigravitySummaries(dbPath: string): Map<string, AntigravitySummary> {
  const map = new Map<string, AntigravitySummary>();
  if (!fileExists(dbPath)) return map;
  const rows = sqliteRows(dbPath, `
    SELECT conversation_id, COALESCE(title, '') AS title, COALESCE(workspace_uris, '') AS uris
    FROM conversation_summaries
  `);
  for (const row of rows) {
    const cid = row[0] ?? '';
    if (cid === '') continue;
    map.set(cid, { title: row[1] ?? '', cwd: parseWorkspaceURI(row[2] ?? '') });
  }
  return map;
}

/** `extractAntigravityUserText`: the clean prompt inside `<USER_REQUEST>`, or the text minus envelopes. */
export function extractAntigravityUserText(raw: string): string {
  const openTag = '<USER_REQUEST>';
  const closeTag = '</USER_REQUEST>';
  const openAt = raw.indexOf(openTag);
  const closeAt = raw.lastIndexOf(closeTag);
  if (openAt >= 0 && closeAt >= 0 && openAt + openTag.length <= closeAt) {
    return raw.slice(openAt + openTag.length, closeAt).trim();
  }

  // Fallback: strip known envelope blocks.
  let cleaned = raw;
  for (const tag of ['ADDITIONAL_METADATA', 'USER_SETTINGS_CHANGE', 'SKILL', 'CONTEXT_SUMMARY']) {
    for (;;) {
      const start = cleaned.indexOf(`<${tag}>`);
      if (start < 0) break;
      const endTag = `</${tag}>`;
      const end = cleaned.indexOf(endTag, start + tag.length + 2);
      if (end < 0) break;
      cleaned = cleaned.slice(0, start) + cleaned.slice(end + endTag.length);
    }
  }
  return cleaned.trim();
}

/** Adds a user prompt from Antigravity: `<USER_REQUEST>` turns are kept whole, others are split. */
function appendAntigravityUserInput(raw: string, msgs: Message[]): void {
  const cleaned = extractAntigravityUserText(raw);
  if (cleaned === '') return;
  if (raw.includes('<USER_REQUEST>')) {
    msgs.push(makeMessage(msgs.length, 'user', cleaned, false));
  } else {
    appendUserMessages([cleaned], msgs);
  }
}

/** `AntigravityTranscriptLine` decode: a bad field type makes the whole line unusable. */
function decodeTranscriptLine(line: string): JSONObject | undefined {
  const entry = parseObject(line);
  if (!entry) return undefined;
  const { type, content, media } = entry;
  if (type !== undefined && type !== null && typeof type !== 'string') return undefined;
  if (content !== undefined && content !== null && typeof content !== 'string') return undefined;
  if (media !== undefined && media !== null && !(Array.isArray(media) && media.every(isObject))) return undefined;
  return entry;
}

/** `antigravityTranscriptMessages`: the structured JSONL transcript in the brain folder. */
export function antigravityTranscriptMessages(brainDir: string, conversationId: string): Message[] {
  const base = join(brainDir, conversationId, '.system_generated', 'logs');
  const logPath = [join(base, 'transcript_full.jsonl'), join(base, 'transcript.jsonl')].find(fileExists);
  if (logPath === undefined) return [];

  let text: string;
  try {
    text = readFileSync(logPath, 'utf8');
  } catch {
    return [];
  }

  const msgs: Message[] = [];
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const entry = decodeTranscriptLine(line);
    const type = asString(entry?.type);
    if (!entry || type === undefined) continue;
    switch (type) {
      case 'USER_INPUT': {
        const raw = asString(entry.content) ?? '';
        const cleaned = extractAntigravityUserText(raw);
        if (cleaned !== '') {
          appendAntigravityUserInput(raw, msgs);
        } else if (Array.isArray(entry.media) && entry.media.length > 0) {
          msgs.push(makeMessage(msgs.length, 'user', '[Attachment]', false));
        }
        break;
      }
      case 'PLANNER_RESPONSE': {
        const text2 = (asString(entry.content) ?? '').trim();
        if (text2 !== '') msgs.push(makeMessage(msgs.length, 'assistant', text2, false));
        break;
      }
      default:
        break;
    }
  }
  return msgs;
}

const UINT64_MASK = (1n << 64n) - 1n;

/**
 * `protobufLengthDelimitedField`: bounds-checked wire reader for one length-delimited field.
 * Tags and varints are BigInt so values above 2^53 keep their wire type and field number.
 */
export function protobufLengthDelimitedField(data: Uint8Array, fieldNumber: number): Uint8Array | undefined {
  let i = 0;
  const count = data.length;

  const readVarint = (): bigint | undefined => {
    let result = 0n;
    let shift = 0n;
    while (i < count) {
      const b = data[i++] as number;
      if (shift < 64n) result |= (BigInt(b & 0x7f) << shift) & UINT64_MASK;
      if ((b & 0x80) === 0) return result;
      shift += 7n;
      if (shift > 70n) return undefined;
    }
    return undefined;
  };

  while (i < count) {
    const tag = readVarint();
    if (tag === undefined) return undefined;
    const field = Number(tag >> 3n);
    const wireType = Number(tag & 7n);
    switch (wireType) {
      case 0: // varint
        if (readVarint() === undefined) return undefined;
        break;
      case 1: // 64-bit
        if (i + 8 > count) return undefined;
        i += 8;
        break;
      case 2: { // length-delimited
        const len = readVarint();
        if (len === undefined || len > BigInt(count - i)) return undefined;
        const start = i;
        i += Number(len);
        if (field === fieldNumber) return data.slice(start, i);
        break;
      }
      case 5: // 32-bit
        if (i + 4 > count) return undefined;
        i += 4;
        break;
      default:
        return undefined;
    }
  }
  return undefined;
}

function utf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/** `antigravityProtobufMessages`: decodes USER_INPUT (step 14) and PLANNER_RESPONSE (step 15) blobs. */
export function antigravityProtobufMessages(dbPath: string): Message[] {
  if (!fileExists(dbPath)) return [];
  const rows = blobSteps(dbPath);
  const msgs: Message[] = [];
  for (const [stepType, blob] of rows) {
    if (stepType === 14) {
      const f19 = protobufLengthDelimitedField(blob, 19);
      const f2 = f19 && protobufLengthDelimitedField(f19, 2);
      const raw = f2 && utf8(f2);
      if (raw === undefined) continue;
      appendAntigravityUserInput(raw, msgs);
    } else if (stepType === 15) {
      const f20 = protobufLengthDelimitedField(blob, 20);
      if (!f20) continue;
      const bytes = protobufLengthDelimitedField(f20, 1) ?? protobufLengthDelimitedField(f20, 8);
      const text = bytes && utf8(bytes)?.trim();
      if (!text) continue;
      msgs.push(makeMessage(msgs.length, 'assistant', text, false));
    }
  }
  return msgs;
}

/** Blob rows of the `steps` table (types 14 and 15, in index order). Empty blobs are skipped. */
function blobSteps(dbPath: string): [number, Uint8Array][] {
  // sqliteRows returns text, which would corrupt protobuf bytes, so this reads the blobs directly.
  let db: DatabaseSync | undefined;
  try {
    db = openReadOnly(dbPath);
    const rows = db.prepare('SELECT step_type AS t, step_payload AS p FROM steps WHERE step_type IN (14, 15) ORDER BY idx')
      .all() as { t: number | bigint; p: unknown }[];
    const out: [number, Uint8Array][] = [];
    for (const row of rows) {
      if (row.p instanceof Uint8Array && row.p.length > 0) out.push([Number(row.t), row.p]);
    }
    return out;
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

/** `geminiSessions`: Antigravity app and CLI conversations, plus CLI history and Gemini CLI chats. */
export function geminiSessions(geminiDir: string = sessionLocations().geminiDir): Session[] {
  // Full logs: brain/<id>/.system_generated/logs/transcript_full.jsonl, protobuf steps as fallback,
  // titles and workspaces in conversation_summaries.db, CLI prompts in history.jsonl.
  const hist = join(geminiDir, 'antigravity-cli', 'history.jsonl');
  const prompts = new Map<string, Message[]>();
  const cwds = new Map<string, string>();
  for (const d of jsonLines(hist)) {
    const cid = asString(d.conversationId);
    if (cid === undefined) continue;
    const display = asString(d.display) ?? '';
    if (display !== '') {
      const list = prompts.get(cid) ?? [];
      list.push(makeMessage(list.length, 'user', display));
      prompts.set(cid, list);
    }
    const workspace = asString(d.workspace);
    if (workspace) cwds.set(cid, workspace);
  }

  const sources: { subdir: string; origin: Session['origin'] }[] = [
    { subdir: 'antigravity', origin: 'antigravityApp' },
    { subdir: 'antigravity-cli', origin: 'antigravityCLI' },
  ];
  const out: Session[] = [];
  const seenIds = new Set<string>();
  const allSummaries = new Map<string, AntigravitySummary>();
  for (const { subdir, origin } of sources) {
    const summaries = antigravitySummaries(join(geminiDir, subdir, 'conversation_summaries.db'));
    for (const [k, v] of summaries) {
      if (!allSummaries.has(k)) allSummaries.set(k, v);
    }

    const dir = join(geminiDir, subdir, 'conversations');
    const brainDir = join(geminiDir, subdir, 'brain');
    for (const f of (listDir(dir) ?? []).filter((name) => name.endsWith('.db'))) {
      const cid = f.slice(0, -extname(f).length);
      const path = join(dir, f);
      seenIds.add(cid);
      const summary = summaries.get(cid);
      const resolvedCwd = nonEmpty(cwds.get(cid)) ?? summary?.cwd ?? '';
      const nativeTitle = summary && summary.title !== '' ? summary.title : undefined;
      const transcriptMsgs = antigravityTranscriptMessages(brainDir, cid);
      let resolvedMsgs: Message[];
      if (transcriptMsgs.length > 0) {
        resolvedMsgs = transcriptMsgs;
      } else {
        const dbMsgs = antigravityProtobufMessages(path);
        resolvedMsgs = dbMsgs.length === 0 ? (prompts.get(cid) ?? []) : dbMsgs;
      }
      out.push(makeSession({
        tool: 'gemini', sessionId: cid, origin, path, cwd: resolvedCwd, messages: resolvedMsgs,
        modified: modificationDate(path), nativeTitle,
      }));
    }
  }

  const histModified = modificationDate(hist);
  for (const [cid, msgs] of prompts) {
    if (seenIds.has(cid)) continue;
    const summary = allSummaries.get(cid);
    const resolvedCwd = nonEmpty(cwds.get(cid)) ?? summary?.cwd ?? '';
    const nativeTitle = summary && summary.title !== '' ? summary.title : undefined;
    out.push(makeSession({
      tool: 'gemini', sessionId: cid, origin: 'antigravityHistory', path: hist, cwd: resolvedCwd,
      messages: msgs, modified: histModified, nativeTitle,
    }));
  }
  out.push(...geminiCLISessions(geminiDir));
  return out;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value;
}

/** `geminiCLISessions`: standard Gemini CLI chats at ~/.gemini/tmp/<project>/chats/*.json. */
export function geminiCLISessions(geminiDir: string = sessionLocations().geminiDir): Session[] {
  const tmpDir = join(geminiDir, 'tmp');
  const out: Session[] = [];
  for (const project of (listDir(tmpDir) ?? [])) {
    const chatsDir = join(tmpDir, project, 'chats');
    for (const file of (listDir(chatsDir) ?? []).filter((name) => name.endsWith('.json'))) {
      const path = join(chatsDir, file);
      let obj: JSONObject | undefined;
      try {
        obj = parseObject(readFileSync(path, 'utf8'));
      } catch {
        continue;
      }
      const rawMessages = objectArray(obj?.messages);
      if (!obj || !rawMessages) continue;

      const sid = asString(obj.sessionId) ?? basename(file, extname(file));
      const cwd = asString(obj.cwd) ?? asString(obj.projectPath) ?? '';
      const messages: Message[] = [];
      for (const item of rawMessages) {
        const rawType = (asString(item.type) ?? asString(item.role) ?? '').toLowerCase();
        let role: string;
        if (rawType === 'user') {
          role = 'user';
        } else if (rawType === 'gemini' || rawType === 'assistant' || rawType === 'model') {
          role = 'assistant';
        } else {
          continue;
        }
        const text = extractTextContent(firstDefined(item.content, item.parts, item.text));
        if (text.trim() === '') continue;
        messages.push(makeMessage(messages.length, role, text));
      }
      if (messages.length === 0) continue;

      const lastUpdated = asString(obj.lastUpdated);
      const startTime = asString(obj.startTime);
      const modified = (lastUpdated !== undefined ? parseFlexibleTimestamp(lastUpdated) : undefined)
        ?? (startTime !== undefined ? parseFlexibleTimestamp(startTime) : undefined)
        ?? modificationDate(path);

      out.push(makeSession({
        tool: 'gemini', sessionId: sid, origin: 'geminiCLI', path, cwd, messages, modified,
        nativeTitle: asString(obj.title) ?? asString(obj.summary),
      }));
    }
  }
  return out;
}
