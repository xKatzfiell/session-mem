// Shared helpers for every agent reader: text extraction, injected-context detection, title derivation
// and the session constructor. String.count and prefix count grapheme clusters, so the helpers below
// use Intl.Segmenter.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { DISTANT_PAST, type AITool, type Message, type Session, type SessionOrigin } from './models.ts';
import { openReadOnly } from './sqlite.ts';

// MARK: - Strings

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function graphemes(s: string): string[] {
  return Array.from(segmenter.segment(s), (part) => part.segment);
}

export function graphemeCount(s: string): number {
  let n = 0;
  for (const _ of segmenter.segment(s)) n += 1;
  return n;
}

/** `CharacterSet.whitespaces` (spaces and tabs, no newlines). */
const WHITESPACES = /^[\t\p{Zs}]+|[\t\p{Zs}]+$/gu;
/** `.whitespacesAndNewlines`. */
const WHITESPACES_AND_NEWLINES = /^\s+|\s+$/g;

export function trimWs(s: string): string {
  return s.replace(WHITESPACES, '');
}

export function trimWsNl(s: string): string {
  return s.replace(WHITESPACES_AND_NEWLINES, '');
}

/** `split(whereSeparator: \.isWhitespace).joined(separator: " ")`. */
function collapseWs(s: string): string {
  return s.split(/\s+/).filter((part) => part !== '').join(' ');
}

/** `trimAtWordBoundary`. */
export function trimAtWordBoundary(text: string, maxLength: number): string {
  // Fast path: grapheme count never exceeds the UTF-16 length.
  if (text.length <= maxLength) return text;
  const g = graphemes(text);
  if (g.length <= maxLength) return text;
  const head = g.slice(0, maxLength);
  const lastSpace = head.lastIndexOf(' ');
  if (lastSpace >= 0 && lastSpace >= Math.floor(maxLength / 2)) {
    return trimChars(head.slice(0, lastSpace).join(''), ' ,;:-') + '…';
  }
  return trimWs(head.join('')) + '…';
}

/** Trims any of `chars` from both ends (`trimmingCharacters(in: CharacterSet(charactersIn:))`). */
export function trimChars(s: string, chars: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && chars.includes(s[start])) start += 1;
  while (end > start && chars.includes(s[end - 1])) end -= 1;
  return s.slice(start, end);
}

/** `(path as NSString).lastPathComponent`, treating `/` and `\` as separators. */
export function lastPathComponent(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '');
  if (trimmed === '') return path.startsWith('/') ? '/' : '';
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return idx < 0 ? trimmed : trimmed.slice(idx + 1);
}

const ISO8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;

/** `parseISO8601Date`: fractional or whole-second ISO8601 with a zone; anything else is nil. */
export function parseISO8601Date(raw: string): Date | undefined {
  if (!ISO8601_RE.test(raw)) return undefined;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? undefined : new Date(ms);
}

const NUMERIC_RE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/** `parseFlexibleTimestamp`: epoch seconds or ms, ISO 8601, or SQLite "YYYY-MM-DD HH:MM:SS" (UTC). */
export function parseFlexibleTimestamp(raw: string): Date | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (NUMERIC_RE.test(trimmed)) {
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric > 0) return new Date((numeric > 1_000_000_000_000 ? numeric / 1000 : numeric) * 1000);
  }
  const iso = parseISO8601Date(trimmed);
  if (iso) return iso;
  return parseISO8601Date(`${trimmed.replaceAll(' ', 'T')}Z`);
}

// MARK: - Files

/** `modificationDate(of:)`: distant past when the file cannot be stat'ed. */
export function modificationDate(path: string): Date {
  try {
    return statSync(path).mtime;
  } catch {
    return DISTANT_PAST;
  }
}

/** `jsonLines`: each line that parses to a JSON object. Missing file gives []. */
export function jsonLines(path: string): Record<string, unknown>[] {
  let data: string;
  try {
    data = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  const out: Record<string, unknown>[] = [];
  for (const line of data.split('\n')) {
    if (line === '') continue;
    try {
      const value: unknown = JSON.parse(line);
      if (isObject(value)) out.push(value);
    } catch {
      // Malformed lines are skipped.
    }
  }
  return out;
}

/**
 * `jsonlFiles(dir, depth:)`: `.jsonl` entries under `dir`, optionally only at an exact relative
 * depth (1 = directly inside `dir`). Does not follow symlinked directories, like FileManager.enumerator.
 */
export function jsonlFiles(dir: string, depth?: number): string[] {
  const out: string[] = [];
  const walk = (rel: string[]): void => {
    let entries;
    try {
      entries = readdirSync(join(dir, ...rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const parts = [...rel, entry.name];
      if (entry.isDirectory()) walk(parts);
      if (entry.name.endsWith('.jsonl') && (depth === undefined || parts.length === depth)) {
        out.push(join(dir, ...parts));
      }
    }
  };
  walk([]);
  return out;
}

// MARK: - JSON value helpers

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reads an optional string field the way Codable decoding does: absent or null gives undefined,
 * any other type throws (the whole line is then skipped by the caller).
 */
export function optString(obj: Record<string, unknown>, key: string): string | undefined {
  const v = obj[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new TypeError(`${key} is not a string`);
  return v;
}

export function optBool(obj: Record<string, unknown>, key: string): boolean | undefined {
  const v = obj[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') throw new TypeError(`${key} is not a bool`);
  return v;
}

/** Optional nested object: absent or null gives undefined, a non-object throws. */
export function optObject(obj: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const v = obj[key];
  if (v === undefined || v === null) return undefined;
  if (!isObject(v)) throw new TypeError(`${key} is not an object`);
  return v;
}

/**
 * `textOf`: a plain string as-is, or the non-empty `text` fields of an array of parts joined by
 * newlines. Anything else is "".
 */
export function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content) {
    if (isObject(part) && typeof part.text === 'string' && part.text !== '') parts.push(part.text);
  }
  return parts.join('\n');
}

/**
 * The `content` field of a transcript message (`ClaudeLine.Content.rawParts` and its Codex twin).
 * A string gives one part. An array gives its non-empty `text` fields, but if any element is not an
 * object or has a non-string `text`, the whole array is dropped (the array decodes all-or-nothing).
 */
export function contentRawParts(content: unknown): string[] {
  if (typeof content === 'string') return content === '' ? [] : [content];
  if (!Array.isArray(content)) return [];
  const parts: string[] = [];
  for (const element of content) {
    if (!isObject(element)) return [];
    const text = element.text;
    if (text !== undefined && text !== null && typeof text !== 'string') return [];
    if (typeof text === 'string' && text !== '') parts.push(text);
  }
  return parts;
}

// MARK: - Injected context

const INJECTED_TAG_PREFIXES = [
  '<system-reminder',
  '<local-command',
  '<command-name',
  '<command-message',
  '<command-stdout',
  '<command-args',
  '<user_instructions',
  '<environment_context',
  '<ENVIRONMENT_CONTEXT',
  '<INSTRUCTIONS',
  '<turn_aborted',
  '<claude-mem',
  '<task-notification',
  '<EXTREMELY_IMPORTANT',
  '<permissions',
  '<collaboration_mode',
  '<skills_instructions',
  '<user_shell_command',
  '<ide_opened_file',
  '<ide_selection',
  '<openbot_',
];

const INJECTED_TEXT_PREFIXES = [
  '# AGENTS.md',
  '# Files mentioned',
  'Base directory for this skill:',
];

/** System/context blocks that AI tools prepend to user turns. */
export function isInjected(text: string): boolean {
  const trimmed = trimWsNl(text);
  if (trimmed === '') return true;
  if (INJECTED_TEXT_PREFIXES.some((p) => trimmed.startsWith(p))) return true;
  return INJECTED_TAG_PREFIXES.some((p) => trimmed.startsWith(p));
}

/**
 * Peels leading matched `<tag>...</tag>` injected blocks off one user string. Returns the blocks and
 * the visible remainder, so embedded wrappers never hide or pollute the real prompt.
 */
export function splitInjectedUserText(raw: string): { injected: string[]; visible: string } {
  let remaining = trimWsNl(raw);
  if (remaining === '') return { injected: [], visible: '' };

  const injected: string[] = [];
  while (remaining !== '') {
    if (!INJECTED_TAG_PREFIXES.some((p) => remaining.startsWith(p))) break;
    const openEnd = remaining.indexOf('>');
    if (openEnd < 0) {
      injected.push(remaining);
      return { injected, visible: '' };
    }
    const header = remaining.slice(1, openEnd);
    const tagName = /^[^\s/]*/.exec(header)?.[0] ?? '';
    if (tagName === '') {
      injected.push(remaining);
      return { injected, visible: '' };
    }
    const closingTag = `</${tagName}>`;
    const closeIdx = remaining.indexOf(closingTag, openEnd);
    if (closeIdx < 0) {
      // Unclosed injected block: the rest is injected context.
      injected.push(remaining);
      return { injected, visible: '' };
    }
    const end = closeIdx + closingTag.length;
    const block = trimWsNl(remaining.slice(0, end));
    if (block !== '') injected.push(block);
    remaining = trimWsNl(remaining.slice(end));
  }

  if (remaining !== '' && isInjected(remaining)) {
    injected.push(remaining);
    return { injected, visible: '' };
  }
  return { injected, visible: remaining };
}

/** `appendUserMessages`: splits user parts into an injected message and a visible message. */
export function appendUserMessages(rawParts: string[], msgs: Message[]): void {
  const injectedParts: string[] = [];
  const visibleParts: string[] = [];
  for (const part of rawParts) {
    const trimmed = trimWsNl(part);
    if (trimmed === '') continue;
    const split = splitInjectedUserText(trimmed);
    injectedParts.push(...split.injected);
    if (split.visible !== '') visibleParts.push(split.visible);
  }
  if (injectedParts.length > 0) {
    msgs.push({ id: msgs.length, role: 'user', text: injectedParts.join('\n\n'), isInjected: true });
  }
  if (visibleParts.length > 0) {
    msgs.push({ id: msgs.length, role: 'user', text: visibleParts.join('\n'), isInjected: false });
  }
}

// MARK: - Titles

const GENERIC_NATIVE_TITLES = new Set([
  'new thread', 'new chat', 'new session', 'untitled', 'claude', 'chatgpt', 'codex', 'gemini',
  'openbot', 'copilot', 'opencode', 'qwen', 'ollama', 'cursor', 'pi', 'hermes', 'goose',
]);

/** `cleanNativeTitle`: nil for empty, injected, or (with messages) generic titles. */
export function cleanNativeTitle(raw: string | null | undefined, hasMessages: boolean): string | null {
  if (raw === null || raw === undefined) return null;
  const collapsed = collapseWs(raw.replace(/\r\n/g, ' ').replace(/\n/g, ' '));
  if (collapsed === '') return null;
  if (isInjected(collapsed)) return null;
  if (hasMessages && GENERIC_NATIVE_TITLES.has(collapsed.toLowerCase())) return null;
  return trimAtWordBoundary(collapsed, 72);
}

const TRIVIAL_GREETINGS = new Set([
  'hi', 'hey', 'hello', 'yo', 'sup', 'test', 'ping',
  'merhaba', 'selam', 'slm', 'mrb', 'nbr', 'sa',
]);

const FILLER_PREFIXES = [
  'hey, ', 'hey ', 'hi, ', 'hi ', 'hello, ', 'hello ',
  'please ', 'pls ', 'can you please ', 'could you please ',
  'can you ', 'could you ', 'would you ', 'i want you to ',
  'i need you to ', 'help me ', "let's ", 'lets ',
  'merhaba, ', 'merhaba ', 'selam, ', 'selam ', 'lütfen ', 'lutfen ',
  'şimdi ', 'simdi ', 'şunu ', 'sunu ', 'bunu ', 'bana ',
];

/** `smartFallbackTitle(from:cwd:)`. */
export function smartFallbackTitle(messages: Message[], cwd: string): string {
  const userMessages = messages.filter((m) => m.role === 'user');
  if (userMessages.length === 0) {
    const folder = lastPathComponent(cwd);
    return folder === '' ? '(no messages)' : `Session in ${folder}`;
  }
  const realUsers = userMessages.filter((m) => !m.isInjected);
  if (realUsers.length === 0) return '(context only, no prompt)';

  // Skip trivial slash-command-only turns or bare greetings when a substantive prompt follows.
  const preferred = realUsers.find((m) => !isTrivialTurn(m.text)) ?? realUsers[0];
  const cleaned = cleanPromptForTitle(preferred.text);
  if (cleaned !== '') return cleaned;
  return trimAtWordBoundary(collapseWs(preferred.text), 60);
}

/** `titleOf`: the fallback title with no folder. */
export function titleOf(messages: Message[]): string {
  return smartFallbackTitle(messages, '');
}

function isTrivialTurn(text: string): boolean {
  const trimmed = trimWsNl(text);
  if (trimmed === '') return true;
  const lower = trimmed.toLowerCase().replace(/^\p{P}+|\p{P}+$/gu, '');
  if (TRIVIAL_GREETINGS.has(lower)) return true;
  if (trimmed.startsWith('/') && !trimmed.includes(' ') && graphemeCount(trimmed) < 24) return true;
  return false;
}

/** `cleanPromptForTitle`: turns a raw prompt into a short, readable title. */
export function cleanPromptForTitle(raw: string): string {
  // 1. Remove fenced code blocks; remember the first language if the prompt is code-only.
  const detected = { language: '' };
  const withoutCode = stripFencedCodeBlocks(raw, detected);

  // 2. Pick the first substantive line.
  const lines = withoutCode
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(trimWs)
    .filter((l) => l !== '' && l !== '---' && l !== '***');

  if (lines.length === 0) {
    return detected.language !== '' ? `${capitalize(detected.language)} code snippet` : 'Code snippet';
  }

  // 3. Strip markdown headings, bullets, blockquotes, and markdown links.
  let line = lines[0];
  while (line.startsWith('#') || line.startsWith('>') || line.startsWith('- ') || line.startsWith('* ')) {
    line = line.startsWith('- ') || line.startsWith('* ') ? trimWs(line.slice(2)) : trimWs(line.slice(1));
  }
  line = line.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  line = line.replaceAll('**', '').replaceAll('__', '').replaceAll('`', '');

  // 4. Compact long file paths and raw URLs.
  line = compactFilePathsAndURLs(line);

  // 5. Collapse whitespace.
  line = collapseWs(line);

  // 6. Strip conversational filler prefixes if substantial text remains.
  line = stripFillerPrefixes(line);

  // 7. Take the first sentence if the line is long and has a clear boundary.
  if (graphemeCount(line) > 64) {
    for (const sep of ['. ', '? ', '! ', ' — ', ' - ']) {
      const idx = line.indexOf(sep);
      if (idx < 0) continue;
      const candidate = trimWs(line.slice(0, idx));
      if (graphemeCount(candidate) >= 14) {
        line = sep === '? ' ? `${candidate}?` : candidate;
        break;
      }
    }
  }

  // 8. Trim trailing punctuation noise and cap cleanly at a word boundary.
  line = trimChars(line, ' \t\n.,;:');
  line = trimAtWordBoundary(line, 60);

  // 9. Capitalize the first letter unless the first word looks like a path, file or command.
  const firstWord = line.split(' ').find((w) => w !== '') ?? '';
  const first = graphemes(line)[0] ?? '';
  if (first !== '' && /\p{Ll}/u.test(first) && !firstWord.includes('/') && !firstWord.includes('.') && !line.startsWith('git ')) {
    line = first.toUpperCase() + line.slice(first.length);
  }
  return line;
}

function capitalize(word: string): string {
  return word.toLowerCase().replace(/(^|[^\p{L}\p{N}'’])(\p{L})/gu, (_m, sep: string, c: string) => sep + c.toUpperCase());
}

function stripFencedCodeBlocks(text: string, detected: { language: string }): string {
  const kept: string[] = [];
  let inFence = false;
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = trimWs(line);
    if (trimmed.startsWith('```')) {
      if (!inFence) {
        const lang = trimWs(trimmed.slice(3));
        if (detected.language === '' && lang !== '') detected.language = lang;
      }
      inFence = !inFence;
      continue;
    }
    if (!inFence) kept.push(line);
  }
  return kept.join('\n');
}

function compactFilePathsAndURLs(input: string): string {
  // URLs like https://github.com/org/repo/pull/123 become github.com/org/repo.
  let result = input.replace(/https?:\/\/[^\s)\]]+/g, (rawURL) => {
    let url: URL;
    try {
      url = new URL(rawURL);
    } catch {
      return rawURL;
    }
    if (url.hostname === '') return rawURL;
    const parts = url.pathname
      .split('/')
      .filter((p) => p !== '')
      .slice(0, 2)
      .map(safeDecode);
    return parts.length === 0 ? url.hostname : `${url.hostname}/${parts.join('/')}`;
  });
  // Absolute paths like /Users/foo/Desktop/Coding/App.ts become App.ts.
  result = result.replace(/(?:~|\/Users|\/Applications|\/var|\/tmp)\/[^\s,:;"')\]]+/g, (rawPath) => {
    const last = lastPathComponent(rawPath);
    return last !== '' && last !== '/' ? last : rawPath;
  });
  return result;
}

function safeDecode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

function stripFillerPrefixes(text: string): string {
  let current = text;
  let changed = true;
  while (changed) {
    changed = false;
    const lower = current.toLowerCase();
    for (const prefix of FILLER_PREFIXES) {
      if (!lower.startsWith(prefix)) continue;
      const rest = trimWs(current.slice(prefix.length));
      if (graphemeCount(rest) >= 10) {
        current = rest;
        changed = true;
        break;
      }
    }
  }
  return current;
}

// MARK: - Session construction

export interface SessionInit {
  tool: AITool;
  sessionId: string;
  origin?: SessionOrigin;
  path: string;
  cwd: string;
  messages: Message[];
  modified?: Date;
  nativeTitle?: string | null;
  readRefs?: string[];
}

/**
 * `Session.init`: composite `id`, cleaned native title, derived display title and the visible /
 * injected counts. Readers build sessions only through this, so the rules live in one place.
 */
export function makeSession(init: SessionInit): Session {
  const origin: SessionOrigin = init.origin ?? 'standard';
  const messages = init.messages;
  const nativeTitle = cleanNativeTitle(init.nativeTitle, messages.some((m) => !m.isInjected));
  let visible = 0;
  let injected = 0;
  for (const m of messages) {
    if (m.isInjected) injected += 1;
    else visible += 1;
  }
  const hasOpenBotWrapper = messages.some((m) => m.isInjected && m.text.includes('<openbot_'));
  return {
    id: `${init.tool}:${origin}:${init.sessionId}`,
    sessionId: init.sessionId,
    tool: init.tool,
    origin,
    path: init.path,
    cwd: init.cwd,
    messages,
    modified: init.modified ?? DISTANT_PAST,
    nativeTitle,
    title: nativeTitle ?? smartFallbackTitle(messages, init.cwd),
    visibleMessageCount: visible,
    injectedMessageCount: injected,
    isOpenBotManaged: (init.tool === 'claude' || init.tool === 'codex')
      && (init.cwd.includes('/OpenBot/Agents') || hasOpenBotWrapper),
    readRefs: init.readRefs ?? [],
  };
}

// MARK: - SessionMem read links

/**
 * SessionMem's `sessions_read` tool name as agents write it: `mcp__sessionmem__sessions_read` (Claude),
 * `mcp_sessionmem_sessions_read` (Gemini CLI style), `sessionmem__sessions_read` or `sessionmem.sessions_read`.
 * Codex passes `server__tool`.
 */
const SESSIONS_READ_TOOL = /^(?:mcp__|mcp_)?sessionmem(?:__|[_./])sessions_read$/;

/**
 * `session_id` argument of a SessionMem `sessions_read` call, or undefined for any other tool.
 * `args` is the arguments object or its JSON text. Used by the readers that record tool calls.
 */
export function sessionsReadRef(toolName: unknown, args: unknown): string | undefined {
  if (typeof toolName !== 'string' || !SESSIONS_READ_TOOL.test(toolName)) return undefined;
  let input = args;
  if (typeof input === 'string') {
    try {
      input = JSON.parse(input);
    } catch {
      return undefined;
    }
  }
  const id = isObject(input) ? input.session_id : undefined;
  return typeof id === 'string' && id !== '' ? id : undefined;
}

/** `Session.folderName`. */
export function folderName(session: Pick<Session, 'cwd'>): string {
  return session.cwd === '' ? '' : lastPathComponent(session.cwd);
}

/** `prefix(n)` on characters. */
export function prefixGraphemes(s: string, n: number): string {
  if (s.length <= n) return s;
  return graphemes(s).slice(0, n).join('');
}

// MARK: - Extra JSON access (`as?` casts used by the readers)

/** JSON with object keys sorted at every level (`.sortedKeys`). Dates are left as values. */
export function stringifySorted(value: unknown, indent?: number): string {
  return JSON.stringify(sortKeys(value), null, indent);
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

export type JSONObject = Record<string, unknown>;

/** `as? [String: Any]`: the object, or undefined (also for a missing value). */
export function asObject(value: unknown): JSONObject | undefined {
  return isObject(value) ? value : undefined;
}

/** `as? String`. */
export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** `as? NSNumber` (JSON booleans bridge to NSNumber too). */
export function num(value: unknown): number | undefined {
  if (typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return undefined;
}

/** `as? [[String: Any]]`: every element must be an object, else nil. */
export function objectArray(value: unknown): JSONObject[] | undefined {
  if (!Array.isArray(value) || !value.every(isObject)) return undefined;
  return value as JSONObject[];
}

/** `a ?? b` on optionals: JSON null counts as present (NSNull), so only `undefined` falls through. */
export function orElse<T>(a: T | undefined, b: T | undefined): T | undefined {
  return a !== undefined ? a : b;
}

/** `a ?? b` on `Any?`: the first value that is not `undefined`. */
export function firstDefined(...values: unknown[]): unknown {
  return values.find((v) => v !== undefined);
}

/** `dict["key"]` on an optional dictionary: undefined when the dictionary is nil. */
export function field(dict: JSONObject | undefined, key: string): unknown {
  return dict?.[key];
}

/** `JSONSerialization.jsonObject(with:) as? [String: Any]` on a string. */
export function parseObject(text: string): JSONObject | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** `extractTextContent`: plain string, parts array (thinking/tool blocks skipped), or dict. */
export function extractTextContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts = objectArray(value);
    if (!parts) return '';
    return parts
      .flatMap((part) => {
        const type = asString(part.type);
        if (type === 'thinking' || type === 'reasoning' || type === 'tool_use' || type === 'tool_result') return [];
        const text = asString(part.text);
        if (text) return [text];
        const v = asString(part.value);
        if (v) return [v];
        return [];
      })
      .join('\n');
  }
  if (isObject(value)) {
    if (value.parts !== undefined) return extractTextContent(value.parts);
    if (value.content !== undefined) return extractTextContent(value.content);
    const text = asString(value.text);
    if (text !== undefined) return text;
  }
  return '';
}

// MARK: - Files (extra)

/** `contentsOfDirectory(atPath:)` (non-recursive); undefined when the directory cannot be read. */
export function listDir(dir: string): string[] | undefined {
  try {
    return readdirSync(dir);
  } catch {
    return undefined;
  }
}

/** `FileManager.fileExists` (files and directories alike). */
export function fileExists(path: string): boolean {
  return existsSync(path);
}

/** `(file as NSString).deletingPathExtension`. */
export function stripExt(name: string): string {
  return name.slice(0, name.length - extname(name).length);
}

/** `URL(string:)` + `isFileURL` → `url.path`. Empty string when not a file URL. */
export function fileURLPath(raw: string): string {
  try {
    const url = new URL(raw);
    return url.protocol === 'file:' ? fileURLToPath(url) : '';
  } catch {
    return '';
  }
}

// MARK: - Messages (extra)

/** `Message(id:role:text:isInjected:)`: an unset isInjected means "user turn that looks injected". */
export function makeMessage(id: number, role: string, text: string, injected?: boolean): Message {
  return { id, role, text, isInjected: injected ?? (role === 'user' && isInjected(text)) };
}

// MARK: - SQLite

/**
 * `sqliteRows`: every column as text (NULL becomes ""), read-only. Any failure yields [].
 * Goes through openReadOnly, so an external DB is never opened writable. The handle is always closed.
 */
export function sqliteRows(path: string, sql: string): string[][] {
  let db: DatabaseSync | undefined;
  try {
    db = openReadOnly(path);
    const stmt = db.prepare(sql);
    const out: string[][] = [];
    // Read by column name; every query here aliases its columns to unique names.
    const names = stmt.columns().map((c) => c.name);
    for (const row of stmt.all() as Record<string, unknown>[]) {
      out.push(names.map((name) => textOfColumn(row[name])));
    }
    return out;
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

function textOfColumn(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return new TextDecoder().decode(value);
  return String(value);
}
