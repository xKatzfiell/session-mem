// On-demand, read-only extraction of tool calls,
// commands and errors for `sessions_read` with include_tools = "errors" | "summary".
// Only runs when a caller asks for it, so normal reads pay nothing.
//
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { AITool, SessionOrigin, type Session } from './models.ts';
import { openReadOnly } from './sqlite.ts';
import { asObject, isObject, parseObject, splitInjectedUserText } from './session-helpers.ts';
import { extractAntigravityUserText } from './readers/gemini.ts';

export type ToolIncludeMode = 'none' | 'errors' | 'summary';

/** `MCPToolIncludeMode(parsing:)`: "none" | "errors" | "summary" (trimmed, any case), booleans map to summary/none. */
export function parseToolIncludeMode(raw: unknown): ToolIncludeMode {
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    return s === 'errors' || s === 'summary' ? s : 'none';
  }
  if (typeof raw === 'boolean') return raw ? 'summary' : 'none';
  return 'none';
}

/** `ToolActivityEvent`. `anchorMessageIndex` is the 0-based visible message the event belongs to. */
export interface ToolActivityEvent {
  anchorMessageIndex: number;
  toolName: string;
  target: string;
  isError: boolean;
  outputSnippet: string;
}

/** `ToolActivityEvent.formattedLine()`. */
export function formatToolActivityLine(ev: ToolActivityEvent): string {
  const status = ev.isError ? 'tool ERROR' : 'tool';
  let line = `[${status}] ${ev.toolName}`;
  if (ev.target !== '') line += `: ${ev.target}`;
  if (ev.outputSnippet !== '') line += ` -> ${ev.outputSnippet}`;
  return line;
}

/** `ToolActivityExtractor.extract(for:)`: dispatches by agent. Unknown agents yield []. */
export function extractToolActivity(session: Session): ToolActivityEvent[] {
  switch (session.tool) {
    case AITool.claude: return extractClaude(session.path);
    case AITool.codex: return extractCodex(session.path);
    case AITool.gemini: return extractAntigravity(session);
    case AITool.openbot: return extractOpenBot(session.path, session.sessionId);
    default: return [];
  }
}

// MARK: - Claude Code (.jsonl)

function extractClaude(path: string): ToolActivityEvent[] {
  const lines = readLines(path);
  const events: ToolActivityEvent[] = [];
  const indexByCallId = new Map<string, number>();
  let visibleMsgCount = 0;

  for (const line of lines) {
    const obj = parseObject(line);
    if (!obj || (obj.type !== 'user' && obj.type !== 'assistant') || obj.isMeta === true) continue;
    const type = obj.type;
    const message = asObject(obj.message);
    const content = message?.content;
    if (!message || content === undefined || content === null) continue;

    const anchor = Math.max(0, visibleMsgCount - 1);

    if (typeof content === 'string') {
      const cleaned = content.trim();
      if (cleaned !== '') {
        if (type === 'user') visibleMsgCount += countVisibleUserTurns([cleaned]);
        else visibleMsgCount += 1;
      }
      continue;
    }

    // The whole array is cast to objects; a non-object element makes the line a no-op.
    if (!Array.isArray(content) || !content.every(isObject)) continue;
    const textParts: string[] = [];

    for (const part of content as Record<string, unknown>[]) {
      const partType = typeof part.type === 'string' ? part.type : '';
      switch (partType) {
        case 'text': {
          if (typeof part.text === 'string' && part.text.trim() !== '') textParts.push(part.text);
          break;
        }
        case 'tool_use': {
          const callId = typeof part.id === 'string' ? part.id : '';
          const ev: ToolActivityEvent = {
            anchorMessageIndex: anchor,
            toolName: typeof part.name === 'string' ? part.name : 'tool',
            target: summarizeToolInput(part.input),
            isError: false,
            outputSnippet: '',
          };
          if (callId !== '') indexByCallId.set(callId, events.length);
          events.push(ev);
          break;
        }
        case 'tool_result': {
          const callId = typeof part.tool_use_id === 'string' ? part.tool_use_id : '';
          const rawOut = extractRawText(part.content);
          const isErr = part.is_error === true || looksLikeErrorOutput(rawOut);
          const snippet = compactSnippet(rawOut, isErr ? 520 : 220);
          const idx = indexByCallId.get(callId);
          if (idx !== undefined && idx < events.length) {
            const prev = events[idx];
            events[idx] = { ...prev, isError: prev.isError || isErr, outputSnippet: snippet };
          } else if (isErr || snippet !== '') {
            events.push({ anchorMessageIndex: anchor, toolName: 'tool_result', target: '', isError: isErr, outputSnippet: snippet });
          }
          break;
        }
        default:
          break;
      }
    }

    if (textParts.length > 0) {
      if (type === 'user') visibleMsgCount += countVisibleUserTurns(textParts);
      else visibleMsgCount += 1;
    }
  }
  return events;
}

// MARK: - OpenAI Codex (.jsonl)

function extractCodex(path: string): ToolActivityEvent[] {
  const events: ToolActivityEvent[] = [];
  const indexByCallId = new Map<string, number>();
  let visibleMsgCount = 0;

  for (const line of readLines(path)) {
    const obj = parseObject(line);
    const payload = asObject(obj?.payload);
    const plType = typeof payload?.type === 'string' ? payload.type : undefined;
    if (!payload || plType === undefined) continue;

    const anchor = Math.max(0, visibleMsgCount - 1);

    switch (plType) {
      case 'message': {
        if (payload.role !== 'user' && payload.role !== 'assistant') break;
        const parts = extractCodexTextParts(payload.content);
        if (parts.length > 0) {
          if (payload.role === 'user') visibleMsgCount += countVisibleUserTurns(parts);
          else visibleMsgCount += 1;
        }
        break;
      }

      case 'function_call':
      case 'custom_tool_call': {
        const name = typeof payload.name === 'string' ? payload.name : plType;
        const callId = typeof payload.call_id === 'string' ? payload.call_id : '';
        const rawArgs = payload.arguments !== undefined ? payload.arguments : payload.input;
        const parsedArgs = typeof rawArgs === 'string' ? tryParseJson(rawArgs, rawArgs) : rawArgs;
        const ev: ToolActivityEvent = {
          anchorMessageIndex: anchor,
          toolName: name,
          target: summarizeToolInput(parsedArgs),
          isError: false,
          outputSnippet: '',
        };
        if (callId !== '') indexByCallId.set(callId, events.length);
        events.push(ev);
        break;
      }

      case 'function_call_output':
      case 'custom_tool_call_output': {
        const callId = typeof payload.call_id === 'string' ? payload.call_id : '';
        const rawOut = extractRawText(payload.output);
        const isErr = looksLikeErrorOutput(rawOut);
        const snippet = compactSnippet(rawOut, isErr ? 520 : 220);
        const idx = indexByCallId.get(callId);
        if (idx !== undefined && idx < events.length) {
          const prev = events[idx];
          events[idx] = { ...prev, isError: prev.isError || isErr, outputSnippet: snippet };
        } else if (isErr || snippet !== '') {
          events.push({ anchorMessageIndex: anchor, toolName: 'tool_output', target: '', isError: isErr, outputSnippet: snippet });
        }
        break;
      }

      default:
        break;
    }
  }
  return events;
}

function extractCodexTextParts(raw: unknown): string[] {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed === '' ? [] : [trimmed];
  }
  if (!Array.isArray(raw) || !raw.every(isObject)) return [];
  const out: string[] = [];
  for (const part of raw as Record<string, unknown>[]) {
    const text = (typeof part.text === 'string' ? part.text : '').trim();
    if (text !== '') out.push(text);
  }
  return out;
}

// MARK: - Antigravity (brain/<cid>/.system_generated/logs/transcript_full.jsonl)

function extractAntigravity(session: Session): ToolActivityEvent[] {
  if (session.origin !== SessionOrigin.antigravityApp && session.origin !== SessionOrigin.antigravityCLI) return [];
  const convDir = dirname(session.path);
  const baseDir = dirname(convDir);
  const brainDir = join(baseDir, 'brain', session.sessionId, '.system_generated', 'logs');
  const logPath = [join(brainDir, 'transcript_full.jsonl'), join(brainDir, 'transcript.jsonl')]
    .find((p) => existsSync(p));
  if (!logPath) return [];
  const lines = readLines(logPath);

  const events: ToolActivityEvent[] = [];
  const pendingToolIndices: number[] = [];
  let visibleMsgCount = 0;

  for (const line of lines) {
    const obj = parseObject(line);
    if (typeof obj?.type !== 'string') continue;
    const anchor = Math.max(0, visibleMsgCount - 1);

    switch (obj.type) {
      case 'USER_INPUT': {
        const raw = typeof obj.content === 'string' ? obj.content : '';
        const cleaned = extractAntigravityUserText(raw);
        const hasMedia = Array.isArray(obj.media) && obj.media.length > 0;
        if (cleaned !== '' || hasMedia) visibleMsgCount += 1;
        pendingToolIndices.length = 0;
        break;
      }

      case 'PLANNER_RESPONSE': {
        if (typeof obj.content === 'string' && obj.content.trim() !== '') visibleMsgCount += 1;
        const calls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
        const callAnchor = Math.max(0, visibleMsgCount - 1);
        for (const call of calls) {
          const c = asObject(call);
          if (!c) continue;
          const name = typeof c.name === 'string' ? c.name : 'tool';
          // Pure status-UI calls would drown the trace.
          if (name === 'update_focus' || name === 'update_steps') continue;
          pendingToolIndices.push(events.length);
          events.push({
            anchorMessageIndex: callAnchor,
            toolName: name,
            target: summarizeToolInput(c.args),
            isError: false,
            outputSnippet: '',
          });
        }
        break;
      }

      case 'GENERIC': {
        const rawContent = typeof obj.content === 'string' ? obj.content : '';
        const errField = (typeof obj.error === 'string' ? obj.error : '').trim();
        const status = (typeof obj.status === 'string' ? obj.status : '').toUpperCase();
        const isErr = errField !== '' || status.includes('ERROR') || status.includes('FAIL') || looksLikeErrorOutput(rawContent);
        const combined = errField === '' ? rawContent : `${errField} ${rawContent}`;
        const snippet = compactSnippet(combined, isErr ? 520 : 200);

        const idx = pendingToolIndices.shift();
        if (idx !== undefined) {
          const prev = events[idx];
          events[idx] = { ...prev, isError: prev.isError || isErr, outputSnippet: snippet };
        } else if (isErr) {
          events.push({ anchorMessageIndex: anchor, toolName: 'step', target: '', isError: true, outputSnippet: snippet });
        }
        break;
      }

      default:
        break;
    }
  }
  return events;
}

// MARK: - OpenBot (openbot.db projection_thread_messages)

function extractOpenBot(dbPath: string, threadId: string): ToolActivityEvent[] {
  if (!existsSync(dbPath) || threadId === '') return [];
  let rows: { author: string; itemType: string; text: string }[];
  try {
    const db = openReadOnly(dbPath);
    try {
      rows = db.prepare(`
        SELECT author, COALESCE(item_type, '') AS item_type, COALESCE(json_extract(message_json, '$.text'), '') AS text
        FROM projection_thread_messages
        WHERE thread_id = ?
        ORDER BY created_at, ordinal
      `).all(threadId).map((r) => ({
        author: String(r.author ?? ''),
        itemType: String(r.item_type ?? ''),
        text: String(r.text ?? ''),
      }));
    } finally {
      db.close();
    }
  } catch {
    // sqliteRows returns [] on any open or query failure.
    return [];
  }

  const events: ToolActivityEvent[] = [];
  let visibleMsgCount = 0;

  for (const row of rows) {
    const text = row.text.trim();
    const isVisibleTurn = (row.author === 'user' && row.itemType === '')
      || row.itemType === 'agentMessage'
      || row.itemType === 'final_answer';

    if (isVisibleTurn) {
      if (text !== '') {
        if (row.author === 'user') visibleMsgCount += countVisibleUserTurns([text]);
        else visibleMsgCount += 1;
      }
      continue;
    }

    const kept = row.itemType === 'commentary' || row.itemType === 'plan'
      || row.itemType === 'no-answer-notice' || row.itemType === 'agent_attachment';
    if (!kept) continue;
    if (text === '' && row.itemType !== 'no-answer-notice') continue;

    const isErr = row.itemType === 'no-answer-notice' || looksLikeErrorOutput(text);
    events.push({
      anchorMessageIndex: Math.max(0, visibleMsgCount - 1),
      toolName: row.itemType,
      target: '',
      isError: isErr,
      outputSnippet: compactSnippet(text === '' ? row.itemType : text, isErr ? 480 : 220),
    });
  }
  return events;
}

// MARK: - Compact formatting and error detection

/** `summarizeToolInput`: a string, or the first preferred key, or the first string field as key=value. */
function summarizeToolInput(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw === 'string') return compactSnippet(raw, 140);
  const dict = asObject(raw);
  if (!dict) return '';
  const preferredKeys = [
    'command', 'CommandLine', 'cmd',
    'file_path', 'path', 'Path', 'TargetFile',
    'pattern', 'query', 'Query', 'url', 'toolSummary',
    'session_id', 'description', 'Prompt',
  ];
  for (const key of preferredKeys) {
    const val = dict[key];
    if (typeof val === 'string') {
      const cleaned = compactSnippet(val, 140);
      if (cleaned !== '') return cleaned;
    }
  }
  for (const key of Object.keys(dict).sort()) {
    const val = dict[key];
    if (typeof val === 'string') {
      const cleaned = compactSnippet(val, 110);
      if (cleaned !== '') return `${key}=${cleaned}`;
    }
  }
  return '';
}

/** `extractRawText`: a string, text parts joined by newlines, or an object with text. */
function extractRawText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw) && raw.every(isObject)) {
    return (raw as Record<string, unknown>[])
      .map((p) => p.text)
      .filter((t): t is string => typeof t === 'string')
      .join('\n');
  }
  const dict = asObject(raw);
  if (dict && typeof dict.text === 'string') return dict.text;
  return '';
}

/** `ToolActivityExtractor.looksLikeErrorOutput`. Success phrases win over error markers. */
export function looksLikeErrorOutput(text: string): boolean {
  if (text === '') return false;
  const lower = text.toLowerCase();
  if (lower.includes('command exited with code 0') || lower.includes('exit code: 0') || lower.includes('exited with code 0')) {
    return false;
  }
  const markers = [
    'command exited with code ',
    'process exited with code ',
    'exit code:',
    'traceback (most recent call last)',
    'error: build failed',
    'failed with a nonzero exit code',
    'expectation failed:',
    'fatalerror',
    'permissionerror:',
    'syntaxerror:',
    'modulenotfounderror:',
    'encountered error in tool execution',
    'sqlite_cantopen',
  ];
  return markers.some((m) => lower.includes(m));
}

/**
 * `compactSnippet`: collapses whitespace, then cuts to `maxLength` characters (grapheme clusters,
 * as String.count counts them) with an ellipsis.
 */
function compactSnippet(text: string, maxLength: number): string {
  const collapsed = text.split(/\s+/).filter((w) => w !== '').join(' ');
  const graphemes = [...new Intl.Segmenter().segment(collapsed)].map((s) => s.segment);
  if (graphemes.length <= maxLength) return collapsed;
  return `${graphemes.slice(0, maxLength).join('')}…`;
}

// MARK: - User turns (helpers live in session-helpers.ts)

/**
 * `appendUserMessages` followed by `filter { !isInjected }.count`: a user turn yields one visible
 * message when any part has non-injected text, otherwise none.
 */
function countVisibleUserTurns(rawParts: readonly string[]): number {
  let anyVisible = false;
  for (const part of rawParts) {
    const trimmed = part.trim();
    if (trimmed === '') continue;
    if (splitInjectedUserText(trimmed).visible !== '') anyVisible = true;
  }
  return anyVisible ? 1 : 0;
}

// MARK: - Small helpers

function readLines(path: string): string[] {
  let data: string;
  try {
    data = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  return data.split('\n').filter((l) => l !== '');
}

function tryParseJson(text: string, fallback: unknown): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}
