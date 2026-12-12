// MCP server: MCPServer, MCPSessionCache, MCPTitleSnapshot and MCPPreferencesSnapshot.
// Hand-written newline-delimited JSON-RPC 2.0 over stdio. No SDK. Read-only.
//
// Session data never comes from the readers directly: everything is injected through McpDeps so
// tests run on fake sessions and the CLI wires the real loaders.

import { createInterface } from 'node:readline';
import { addNote, deleteNote, editNote, notesForFolder, readNotes } from './notes.ts';
import { AI_TOOL_INFO, AI_TOOLS, DISTANT_PAST, type AITool, type Message, type Session } from './models.ts';
import { shortHome } from './install.ts';
import { redact } from './redact.ts';
import { containsTerm, fold, hasWord, idfWeight, indexRanks, normalizeTerms, RANK_MIN_TERMS, searchKey, splitAgentTerm, termForms, wordsOf, type SearchHits, type SearchIndex } from './search-index.ts';

export const SERVER_NAME = 'sessionmem';
export const SERVER_VERSION = '2.0.0-alpha.0';
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const FALLBACK_PROTOCOL_VERSION = '2025-03-26';
export const DEFAULT_CACHE_TTL_MS = 12_000;

/** Default preferences and the safe ceiling for one sessions_read call (~12K tokens). */
export const DEFAULT_MCP_PER_MESSAGE_MAX_CHARS = 6_000;
export const DEFAULT_MCP_MAX_CHARS = 12_000;
export const HARD_MAX_MCP_CHARS = 48_000;

export const SERVER_INSTRUCTIONS = [
  'Read-only access to past local AI coding sessions. Skip for simple standalone tasks; aim for one call:',
  '- Recent chat: sessions_list(tool, limit=1, preview_messages=4). Answer from the preview if enough.',
  '- Topic: sessions_search(query, limit=3, context_messages=1). Answer from the context if enough.',
  '- sessions_read only if still insufficient; mode="outline" for long or unclear sessions.',
  '- Time questions: use since/until.',
  '- Saved project decisions: notes(project=<folder name>). Save a lasting decision with notes(action="add", text, project).',
].join('\n');

// MARK: - Injected data

/** MCPPreferencesSnapshot. */
export interface McpPreferences {
  disabledTools: ReadonlySet<AITool>;
  hideOpenBotDuplicates: boolean;
  mcpPerMessageMaxChars: number;
  mcpMaxChars: number;
}

/** MCPTitleSnapshot. Keyed by composite session id (`tool:origin:sessionId`), never by sessionId. */
export interface McpTitles {
  custom: ReadonlyMap<string, string>;
  generated: ReadonlyMap<string, { title: string }>;
  pinned: ReadonlySet<string>;
  hidden: ReadonlySet<string>;
}

export const EMPTY_MCP_TITLES: McpTitles = {
  custom: new Map(),
  generated: new Map(),
  pinned: new Set(),
  hidden: new Set(),
};

/** One tool-call line for include_tools. `formattedLine` is the `ToolActivityEvent.formattedLine()`. */
export interface McpToolActivity {
  anchorMessageIndex: number;
  isError: boolean;
  formattedLine: string;
}

export interface McpDeps {
  /** Home directory used to shorten paths to `~` (`short`). */
  homeDir: string;
  /** Every enabled session (the cache applies disabled tools and OpenBot duplicates). */
  loadSessions(): Promise<Session[]>;
  /** Live titles.json snapshot, read on every call. */
  loadTitles(): Promise<McpTitles>;
  preferences(): Promise<McpPreferences>;
  /** Tool-call evidence for include_tools. Omitted means no tool evidence. */
  toolActivity?(session: Session): McpToolActivity[];
  /** Non-blocking self-start of the local worker, run once when stdio starts (`mcp` command). */
  startWorker?(): void;
  /** FTS5 index for sessions_search. Omitted or failing means the in-memory scan. */
  search?: Pick<SearchIndex, 'sync' | 'search'> & Partial<Pick<SearchIndex, 'close'>>;
  /** notes.json path for the `notes` tool. Omitted means the tool answers that notes are unavailable. */
  notesFile?: string;
  /** Called after each tool call: characters sent, and the transcript characters the answer covered. */
  recordCall?(tool: string, sentChars: number, coveredChars: number): void;
}

export interface McpServerOptions {
  cacheTtlMs?: number;
}

// MARK: - Argument helpers (parseInt / parseBool / parseTool / clampInt)

type Args = Record<string, unknown>;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function strArg(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

/** `Int(s)` for strings, integral JSON numbers for numbers. */
function intArg(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.trunc(v) : undefined;
  if (typeof v === 'string' && /^[+-]?\d+$/.test(v)) return Number(v);
  return undefined;
}

const TIME_ARG = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/;

/** A date (whole local day) or datetime (its minute/second); no offset means local time. `end` is exclusive. */
function parseTimeArg(v: unknown): { start: number; end: number } | undefined {
  const m = typeof v === 'string' ? TIME_ARG.exec(v) : null;
  if (!m) return undefined;
  const [y, mo, d] = [m[1], m[2], m[3]].map(Number);
  const cal = new Date(Date.UTC(y, mo - 1, d)); // calendar check is zone-free and rejects 2026-02-30
  if (cal.getUTCFullYear() !== y || cal.getUTCMonth() !== mo - 1 || cal.getUTCDate() !== d) return undefined;
  if (m[4] === undefined) {
    return { start: new Date(y, mo - 1, d).getTime(), end: new Date(y, mo - 1, d + 1).getTime() };
  }
  const [h, mi, s] = [m[4], m[5], m[6] ?? '0'].map(Number);
  if (h > 23 || mi > 59 || s > 59) return undefined;
  const ms = m[7] === undefined ? 0 : Number(m[7].slice(1).padEnd(3, '0'));
  const start = m[8] === undefined ? new Date(y, mo - 1, d, h, mi, s, ms).getTime() : Date.parse(v as string);
  if (Number.isNaN(start)) return undefined;
  const unit = m[7] !== undefined ? 1 : m[6] !== undefined ? 1_000 : 60_000;
  return { start, end: start + unit };
}

/** since/until window on `Session.modified` (the only time field a session has). Inclusive of both ends' units. */
function timeFilter(args: Args): { from: number; to: number; error?: string } {
  const bad = (name: string) => `Invalid '${name}': use a local ISO date or datetime, e.g. 2026-12-11 or 2026-12-11T02:00.`;
  const out = { from: -Infinity, to: Infinity };
  if (args.since !== undefined) {
    const t = parseTimeArg(args.since);
    if (!t) return { ...out, error: bad('since') };
    out.from = t.start;
  }
  if (args.until !== undefined) {
    const t = parseTimeArg(args.until);
    if (!t) return { ...out, error: bad('until') };
    out.to = t.end;
  }
  if (out.from >= out.to) return { ...out, error: "'since' must be earlier than 'until'." };
  return out;
}

function boolArg(v: unknown): boolean | undefined {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  return undefined;
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(Math.max(value, lo), hi);
}

function parseTool(v: unknown): AITool | undefined {
  const s = strArg(v);
  if (s === undefined) return undefined;
  const cleaned = s.trim().toLowerCase();
  if (!cleaned) return undefined;
  return (AI_TOOLS as readonly string[]).includes(cleaned) ? (cleaned as AITool) : undefined;
}

type IncludeToolsMode = 'none' | 'errors' | 'summary';

/** MCPToolIncludeMode(parsing:): strings, or `true` for summary. */
function parseIncludeTools(v: unknown): IncludeToolsMode {
  const s = strArg(v)?.trim().toLowerCase();
  if (s === 'none' || s === 'errors' || s === 'summary') return s;
  if (typeof v === 'boolean') return v ? 'summary' : 'none';
  return 'none';
}

// MARK: - Character helpers (String.count counts grapheme clusters)

// ASCII without CR: every code unit is one grapheme. CR is excluded because "\r\n" is one grapheme.
const SIMPLE_ASCII = /^[\x00-\x0c\x0e-\x7f]*$/;
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function graphemes(s: string): string[] {
  if (SIMPLE_ASCII.test(s)) return s.split('');
  return Array.from(graphemeSegmenter.segment(s), (seg) => seg.segment);
}

function charCount(s: string): number {
  return SIMPLE_ASCII.test(s) ? s.length : graphemes(s).length;
}

function prefixChars(s: string, n: number): string {
  if (n <= 0) return '';
  if (SIMPLE_ASCII.test(s)) return s.slice(0, n);
  return graphemes(s).slice(0, n).join('');
}

/** `split(whereSeparator: \.isWhitespace).joined(separator: " ")`. */
function collapseWhitespace(s: string): string {
  return s.split(/\s+/).filter(Boolean).join(' ');
}

/** Local wall-clock time with its UTC offset (`2026-12-11T10:54:46-06:00`), so agents can't misread it as local time. */
function formatCompactDate(date: Date): string {
  if (date.getTime() === DISTANT_PAST.getTime()) return 'unknown';
  const p = (n: number): string => String(n).padStart(2, '0');
  const east = -date.getTimezoneOffset(); // minutes east of UTC
  const abs = Math.abs(east);
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`
    + `T${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`
    + `${east < 0 ? '-' : '+'}${p(Math.floor(abs / 60))}:${p(abs % 60)}`;
}

function shortCwd(cwd: string, home: string): string {
  return shortHome(cwd, home);
}

function displayTitle(titles: McpTitles, s: Session): string {
  const custom = titles.custom.get(s.id);
  if (custom) return custom;
  const generated = titles.generated.get(s.id)?.title;
  if (generated) return generated;
  return s.title;
}

// MARK: - Session cache (MCPSessionCache)

class SessionCache {
  /** Unfiltered `loadSessions()` result of the last load; the search index is synced from it. */
  private loaded: Session[] = [];
  private loadedAt: number | undefined;

  private readonly deps: McpDeps;
  private readonly ttlMs: number;

  constructor(deps: McpDeps, ttlMs: number) {
    this.deps = deps;
    this.ttlMs = ttlMs;
  }

  /** Enabled sessions (hidden ones included). Loads are cached for `ttlMs`; preferences apply on every call. */
  private async enabled(force: boolean): Promise<Session[]> {
    const prefs = await this.deps.preferences();
    if (force || this.loadedAt === undefined || Date.now() - this.loadedAt >= this.ttlMs) {
      this.loaded = await this.deps.loadSessions();
      this.loadedAt = Date.now();
    }
    return this.loaded.filter(
      (s) => !prefs.disabledTools.has(s.tool) && !(prefs.hideOpenBotDuplicates && s.isOpenBotManaged),
    );
  }

  /** Visible sessions (hidden removed) plus the live titles. Hidden state is always read fresh. */
  async snapshot(force = false): Promise<{ sessions: Session[]; titles: McpTitles; loaded: Session[] }> {
    const titles = await this.deps.loadTitles();
    const all = await this.enabled(force);
    return { sessions: all.filter((s) => !titles.hidden.has(s.id)), titles, loaded: this.loaded };
  }
}

// MARK: - Server

type JsonRpcId = string | number | null;

function toolResult(text: string, isError = false): Record<string, unknown> {
  // Single egress for every MCP tool result: titles, folders, previews, snippets and tool lines.
  const result: Record<string, unknown> = { content: [{ type: 'text', text: redact(text) }] };
  if (isError) result.isError = true;
  return result;
}

function successResponse(id: unknown, result: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id, result };
}

function errorResponse(id: JsonRpcId | undefined, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function encode(obj: Record<string, unknown>): string {
  return JSON.stringify(obj);
}

const tools = [
  {
    name: 'sessions_list',
    description: 'Recent sessions, newest first.',
    inputSchema: {
      type: 'object',
      properties: {
        tool: {
          type: 'string',
          description: 'Agent filter, e.g. claude.',
        },
        project: {
          type: 'string',
        },
        since: {
          type: 'string',
          description: 'ISO, local.',
        },
        until: {
          type: 'string',
          description: 'ISO, local.',
        },
        pinned_only: {
          type: 'boolean',
        },
        limit: {
          type: 'integer',
          description: 'Max 50.',
        },
        preview_messages: {
          type: 'integer',
          description: 'Inline last N messages (max 6).',
        },
        preview_max_chars: {
          type: 'integer',
          description: 'Budget per session (max 12000).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'sessions_search',
    description: 'Full-text search over titles, paths and transcripts.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'All words must match.',
        },
        tool: {
          type: 'string',
        },
        project: {
          type: 'string',
        },
        since: {
          type: 'string',
        },
        until: {
          type: 'string',
        },
        limit: {
          type: 'integer',
          description: 'Max 25.',
        },
        context_messages: {
          type: 'integer',
          description: 'Hit plus N neighbors inline (max 2).',
        },
        context_max_chars: {
          type: 'integer',
          description: 'Budget per hit (max 10000).',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'sessions_read',
    description: 'Read one session when previews fall short.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: 'Composite id, raw id, or 6+ char prefix.',
        },
        mode: {
          type: 'string',
          enum: ['tail', 'head', 'around', 'outline'],
          description: 'outline: index, size, preview; no bodies.',
        },
        around_message: {
          type: 'integer',
          description: 'From search #N or outline.',
        },
        offset: {
          type: 'integer',
          description: 'Start index for head or outline.',
        },
        limit: {
          type: 'integer',
          description: 'Max 50; outline max 100.',
        },
        max_chars: {
          type: 'integer',
          description: 'Max 48000.',
        },
        per_message_max_chars: {
          type: 'integer',
          description: '0 = whole budget.',
        },
        include_injected: {
          type: 'boolean',
        },
        include_tools: {
          type: 'string',
          enum: ['none', 'errors', 'summary'],
          description: 'errors (failures) or summary (all calls).',
        },
      },
      required: ['session_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'notes',
    description: 'Saved notes/decisions. Default lists (project, query); add needs text.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { enum: ['list', 'add', 'edit', 'delete'] },
        text: { type: 'string' },
        id: { type: 'string' },
        project: { type: 'string' },
        query: { type: 'string' },
        expires_days: { type: 'integer' },
      },
      additionalProperties: false,
    },
  },
];

export class McpServer {
  private readonly cache: SessionCache;

  private readonly deps: McpDeps;

  /** Sessions the current tool call listed or read (for the token stats). */
  private touched = new Set<Session>();

  constructor(deps: McpDeps, options: McpServerOptions = {}) {
    this.deps = deps;
    this.cache = new SessionCache(deps, options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
  }

  /** Runs `startWorker` once. Failures never stop the MCP server (detached start). */
  start(): void {
    try {
      this.deps.startWorker?.();
    } catch {
      // Ignored: MCP reads session files directly and does not need the worker.
    }
  }

  /** Releases the search index handle (an open file blocks deleting its folder on Windows). */
  close(): void {
    this.deps.search?.close?.();
  }

  /** Processes one JSON-RPC line. Returns the serialized response, or null for notifications. */
  async handleRawLine(line: string): Promise<string | null> {
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      return encode(errorResponse(null, -32700, 'Parse error'));
    }
    if (!isPlainObject(obj)) return encode(errorResponse(null, -32700, 'Parse error'));

    const id = obj.id as JsonRpcId | undefined;
    const isNotification = id === undefined;
    if (typeof obj.method !== 'string') {
      if (isNotification) return null;
      return encode(errorResponse(id, -32600, 'Invalid Request: missing method'));
    }
    const method = obj.method;
    const params: Args = isPlainObject(obj.params) ? obj.params : {};
    const reply = (result: unknown): string | null =>
      isNotification ? null : encode(successResponse(id, result));

    switch (method) {
      case 'initialize': {
        const requested = strArg(params.protocolVersion) ?? FALLBACK_PROTOCOL_VERSION;
        const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : FALLBACK_PROTOCOL_VERSION;
        return reply({
          protocolVersion: negotiated,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: SERVER_INSTRUCTIONS,
        });
      }
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return null;
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools });
      case 'resources/list':
        return reply({ resources: [] });
      case 'prompts/list':
        return reply({ prompts: [] });
      case 'tools/call': {
        const name = strArg(params.name);
        if (name === undefined) {
          return isNotification ? null : encode(errorResponse(id, -32602, 'Missing tool name'));
        }
        const args: Args = isPlainObject(params.arguments) ? params.arguments : {};
        const result = await this.executeTool(name, args);
        return reply(result);
      }
      default:
        if (isNotification) return null;
        return encode(errorResponse(id, -32601, `Method not found: ${method}`));
    }
  }

  private async executeTool(name: string, args: Args): Promise<Record<string, unknown>> {
    this.touched = new Set();
    const result = await this.dispatchTool(name, args);
    if (this.deps.recordCall && name.startsWith('sessions_') && result.isError !== true) {
      const sent = (result.content as Array<{ text?: string }>).reduce((n, c) => n + (c.text?.length ?? 0), 0);
      let covered = 0;
      for (const s of this.touched) for (const m of s.messages) if (!m.isInjected) covered += m.text.length;
      this.deps.recordCall(name, sent, covered);
    }
    return result;
  }

  private async dispatchTool(name: string, args: Args): Promise<Record<string, unknown>> {
    switch (name) {
      case 'sessions_list':
        return this.runSessionsList(args);
      case 'sessions_search':
        return this.runSessionsSearch(args);
      case 'sessions_read':
        return this.runSessionsRead(args);
      case 'notes':
        return this.runNotes(args);
      default:
        return toolResult(`Unknown tool: ${name}`, true);
    }
  }

  private runNotes(args: Args): Record<string, unknown> {
    const file = this.deps.notesFile;
    if (!file) return toolResult('Notes are not available.', true);
    const action = strArg(args.action) ?? 'list';
    const id = strArg(args.id) ?? '';
    switch (action) {
      case 'add': {
        const res = addNote(file, { text: strArg(args.text) ?? '', project: strArg(args.project) ?? null, expiresDays: intArg(args.expires_days) ?? null });
        return res.ok ? toolResult(`Saved note ${res.note.id}.`) : toolResult(res.error, true);
      }
      case 'edit': {
        const res = editNote(file, id, args.text);
        return res.ok ? toolResult(`Updated note ${id}.`) : toolResult(res.error, true);
      }
      case 'delete':
        return deleteNote(file, id) ? toolResult(`Deleted note ${id}.`) : toolResult(`Note not found: '${id}'`, true);
      case 'list': {
        const project = strArg(args.project)?.trim();
        const query = strArg(args.query)?.trim().toLowerCase();
        let notes = readNotes(file);
        if (project) notes = notesForFolder(notes, project);
        if (query) notes = notes.filter((n) => n.text.toLowerCase().includes(query));
        if (notes.length === 0) return toolResult('No notes found.');
        const shown = notes.slice(0, 30);
        const lines = [`Notes: showing ${shown.length} of ${notes.length}`];
        for (const n of shown) lines.push(`- ${n.id} | ${n.project ?? 'all projects'} | ${n.updatedAt.slice(0, 10)} | ${n.text.replace(/\s+/g, ' ')}`);
        return toolResult(lines.join('\n'));
      }
      default:
        return toolResult(`Unknown action '${action}'. Use list, add, edit or delete.`, true);
    }
  }

  private async runSessionsList(args: Args): Promise<Record<string, unknown>> {
    const snapshot = await this.cache.snapshot();
    const titles = snapshot.titles;
    // Sessions with no visible messages stay readable by id (sessions_read) but are not listed.
    const sessions = snapshot.sessions.filter((s) => s.visibleMessageCount > 0);
    const home = this.deps.homeDir;
    const rawTool = strArg(args.tool);
    const toolFilter = parseTool(args.tool);
    if (rawTool && toolFilter === undefined) {
      return toolResult(`Unknown agent '${rawTool}'. Valid agents: ${AI_TOOLS.join(', ')}.`, true);
    }
    const time = timeFilter(args);
    if (time.error) return toolResult(time.error, true);
    const projectFilter = (strArg(args.project) ?? '').trim().toLowerCase();
    const pinnedOnly = boolArg(args.pinned_only) ?? false;
    const limit = clamp(intArg(args.limit) ?? 8, 1, 50);
    const previewMessages = clamp(intArg(args.preview_messages) ?? 0, 0, 6);
    const previewMaxChars = clamp(intArg(args.preview_max_chars) ?? 1_200, 400, 12_000);

    const matching = sessions.filter((s) => {
      if (toolFilter !== undefined && s.tool !== toolFilter) return false;
      if (projectFilter && !s.cwd.toLowerCase().includes(projectFilter)) return false;
      if (s.modified.getTime() < time.from || s.modified.getTime() >= time.to) return false;
      if (pinnedOnly && !titles.pinned.has(s.id)) return false;
      return true;
    });
    if (matching.length === 0) return toolResult('No matching sessions found.');

    const slice = matching.slice(0, limit);
    const lines: string[] = [`Sessions: showing ${slice.length} of ${matching.length}`];
    let totalPreviewBudget = 24_000;
    for (const s of slice) {
      const title = displayTitle(titles, s);
      const cwd = s.cwd ? shortCwd(s.cwd, home) : '-';
      const date = formatCompactDate(s.modified);
      const pinTag = titles.pinned.has(s.id) ? ' [pinned]' : '';
      lines.push(`- ${s.id} | ${s.tool} | ${title}${pinTag} | ${cwd} | ${date} | ${s.visibleMessageCount} msgs`);
      this.touched.add(s);

      if (previewMessages > 0 && totalPreviewBudget > 120) {
        const visible = s.messages.filter((m) => !m.isInjected);
        if (visible.length > 0) {
          const start = Math.max(0, visible.length - previewMessages);
          const budget = Math.min(previewMaxChars, totalPreviewBudget);
          const rendered = renderInlineTurnPreview(visible, start, visible.length, budget);
          lines.push(...rendered.lines);
          totalPreviewBudget -= rendered.usedChars;
        }
      }
    }
    return toolResult(lines.join('\n'));
  }

  /** Syncs the index from `loaded` (titles as shown), then returns its hits. `undefined` means scan in memory. */
  private searchRanks(loaded: Session[], titles: McpTitles, terms: string[], keep: (key: string) => boolean, ranked: boolean): SearchHits | undefined {
    const index = this.deps.search;
    if (index === undefined) return undefined;
    try {
      index.sync(loaded, (s) => displayTitle(titles, s));
    } catch {
      return undefined;
    }
    return indexRanks(index, terms, keep, ranked);
  }

  private async runSessionsSearch(args: Args): Promise<Record<string, unknown>> {
    const rawQuery = (strArg(args.query) ?? '').trim();
    if (!rawQuery) return toolResult("Missing required parameter 'query'.", true);
    const words = normalizeTerms(rawQuery);
    if (words.length === 0) return toolResult('Query must contain at least one search term.', true);

    const rawTool = strArg(args.tool);
    const toolArg = parseTool(args.tool);
    if (rawTool && toolArg === undefined) return toolResult(`Unknown agent '${rawTool}'.`, true);
    // A named agent ("claude ile logoyu") filters by tool, unless the caller already passed `tool`.
    const agent: { tool?: AITool; terms: string[] } = toolArg === undefined ? splitAgentTerm(words) : { terms: words };
    const toolFilter = toolArg ?? agent.tool;
    const terms = agent.terms;
    // Sentence-ness counts the agent name too: "claude ile logoyu yaptık" is a sentence even with claude as the filter.
    const ranked = words.length >= RANK_MIN_TERMS && terms.length >= 2;
    const time = timeFilter(args);
    if (time.error) return toolResult(time.error, true);
    const projectFilter = (strArg(args.project) ?? '').trim().toLowerCase();
    const limit = clamp(intArg(args.limit) ?? 5, 1, 25);
    const contextMessages = clamp(intArg(args.context_messages) ?? 0, 0, 2);
    const contextMaxChars = clamp(intArg(args.context_max_chars) ?? 900, 400, 10_000);

    const snapshot = await this.cache.snapshot();
    const titles = snapshot.titles;
    const loaded = snapshot.loaded;
    const sessions = snapshot.sessions.filter((s) => s.visibleMessageCount > 0);
    const home = this.deps.homeDir;
    // Scope (agent, folder, dates) is applied to the index hits before AND-vs-OR, so out-of-scope sessions cannot
    // satisfy an AND and hide the fallback. With the index, only its candidates are scanned in memory (snippets stay
    // in-memory, so redaction applies).
    const inScope = (s: Session): boolean => (toolFilter === undefined || s.tool === toolFilter)
      && (!projectFilter || s.cwd.toLowerCase().includes(projectFilter))
      && s.modified.getTime() >= time.from && s.modified.getTime() < time.to;
    const eligible = new Set(sessions.filter(inScope).map(searchKey));
    const indexed = this.searchRanks(loaded, titles, terms, (key) => eligible.has(key), ranked);
    const pool = indexed === undefined ? sessions : sessions.filter((s) => indexed.ranks.has(searchKey(s)));

    /** Per term: in the title, in the folder or id, and how many visible messages hold it. */
    /** `exact`: the term is a whole word somewhere (not only a prefix or stem inside a longer word). */
    interface TermWeight {
      title: boolean;
      folder: boolean;
      body: number;
      exact: boolean;
    }
    interface Candidate {
      session: Session;
      title: string;
      score: number;
      matched: number;
      exact: number;
      matchedIndex: number | undefined;
      matchedRole: string;
      matchedText: string;
      weights: TermWeight[];
    }
    interface SearchHit {
      session: Session;
      title: string;
      score: number;
      matched: number;
      exact: number;
      matchedIndex: number | undefined;
      snippet: string;
    }

    // Every candidate is scored first, so the scan can tell whether any session had all terms (AND).
    const candidates: Candidate[] = [];
    for (const s of pool) {
      if (toolFilter !== undefined && s.tool !== toolFilter) continue;
      if (projectFilter && !s.cwd.toLowerCase().includes(projectFilter)) continue;
      if (s.modified.getTime() < time.from || s.modified.getTime() >= time.to) continue;

      const title = displayTitle(titles, s);
      const visible = s.messages.filter((m) => !m.isInjected);
      const titleLower = fold(title);
      const cwdLower = fold(s.cwd);
      const idLower = fold(s.sessionId);

      const matchedTerms = new Set<string>();
      const weights: TermWeight[] = [];
      const titleWords = wordsOf(titleLower);
      const folderWords = wordsOf(`${cwdLower} ${idLower}`);
      let score = 0;
      for (const term of terms) {
        const inTitle = containsTerm(titleLower, term);
        const inFolder = containsTerm(cwdLower, term) || containsTerm(idLower, term);
        const exact = hasWord(titleWords, term) || hasWord(folderWords, term);
        weights.push({ title: inTitle, folder: inFolder, body: 0, exact });
        if (inTitle || inFolder) matchedTerms.add(term);
        if (inTitle) score += 6;
        else if (inFolder) score += 3;
      }

      let bestIndex: number | undefined;
      let bestScore = 0;
      let bestRole = '';
      let bestText = '';
      visible.forEach((msg, idx) => {
        const lower = fold(msg.text);
        const words = wordsOf(lower);
        let hitCount = 0;
        for (const [i, term] of terms.entries()) {
          if (containsTerm(lower, term)) {
            matchedTerms.add(term);
            weights[i].body += 1;
            hitCount += 1;
          }
          if (hasWord(words, term)) weights[i].exact = true;
        }
        if (hitCount > bestScore) {
          bestScore = hitCount;
          bestIndex = idx;
          bestRole = msg.role;
          bestText = redact(msg.text);
        }
      });

      if (!ranked) score += bestScore * 4;
      const exact = weights.filter((w) => w.exact).length;
      candidates.push({ session: s, title, score, matched: matchedTerms.size, exact, matchedIndex: bestIndex, matchedRole: bestRole, matchedText: bestText, weights });
    }

    if (indexed !== undefined) {
      // The index already scored every candidate (weighted bm25), so the in-memory bonuses are replaced.
      for (const c of candidates) c.score = indexed.ranks.get(searchKey(c.session)) ?? 0;
    } else if (ranked) {
      // No index: approximate bm25's columns (title 10, folder 4, body 1), each term weighted by its IDF over the candidates.
      for (const c of candidates) c.score = 0;
      for (const [i] of terms.entries()) {
        const withTerm = candidates.filter((c) => c.weights[i].title || c.weights[i].folder || c.weights[i].body > 0).length;
        const idf = idfWeight(candidates.length, withTerm);
        for (const c of candidates) {
          const w = c.weights[i];
          c.score += idf * (10 * Number(w.title) + 4 * Number(w.folder) + w.body);
        }
      }
    }

    // AND unless no session had every term, then OR: the index decides for itself, the scan checks its own candidates.
    // Ranked queries (three or more terms) are always OR.
    const orMode = indexed !== undefined ? indexed.or : ranked || !candidates.some((c) => c.matched === terms.length);
    const hits = candidates
      // The index's AND set is trusted as-is; the in-memory AND needs every term itself.
      .filter((c) => (indexed !== undefined && !orMode) || (orMode ? c.matched > 0 : c.matched === terms.length))
      .map((c): SearchHit => {
        const snippet = c.matchedIndex !== undefined
          ? `#${c.matchedIndex} (${c.matchedRole}) [${charCount(c.matchedText.trim())} chars]: ${extractSnippet(c.matchedText, terms, 190)}`
          : '(matched title/folder)';
        return { session: c.session, title: c.title, score: c.score, matched: c.matched, exact: c.exact, matchedIndex: c.matchedIndex, snippet };
      });

    // Whole-word hits first, so "logo" does not rank "Logout" (a prefix hit) above a session that says "logo".
    hits.sort((a, b) => {
      if (a.exact !== b.exact) return b.exact - a.exact;
      if (ranked && a.score !== b.score) return b.score - a.score;
      if (orMode && a.matched !== b.matched) return b.matched - a.matched;
      if (a.score !== b.score) return b.score - a.score;
      return b.session.modified.getTime() - a.session.modified.getTime();
    });
    if (hits.length === 0) {
      const closest = closestTitles(sessions, titles, terms);
      return toolResult(`No sessions matched '${rawQuery}'.${closest}`);
    }

    const top = hits.slice(0, limit);
    const agentTag = agent.tool !== undefined ? ` (agent: ${agent.tool})` : '';
    let header = '';
    if (ranked) header = ` (ranked by relevance over ${terms.length} terms)`;
    else if (orMode) header = ` (no session had all ${terms.length} terms; OR fallback, ranked by terms matched)`;
    const lines: string[] = [`Search '${rawQuery}'${agentTag}${header}: showing ${top.length} of ${hits.length} matching sessions`];
    let totalContextBudget = 24_000;
    for (const hit of top) {
      const s = hit.session;
      const cwd = s.cwd ? shortCwd(s.cwd, home) : '-';
      const date = formatCompactDate(s.modified);
      lines.push(`- ${s.id} | ${s.tool} | ${hit.title} | ${cwd} | ${date} | ${s.visibleMessageCount} msgs`);
      this.touched.add(s);
      lines.push(`  match: ${hit.snippet}${orMode ? ` [matched ${hit.matched} of ${terms.length} terms]` : ''}`);

      if (contextMessages > 0 && totalContextBudget > 120) {
        const visible = s.messages.filter((m) => !m.isInjected);
        if (visible.length > 0) {
          let start: number;
          let end: number;
          if (hit.matchedIndex !== undefined) {
            start = Math.max(0, hit.matchedIndex - contextMessages);
            end = Math.min(visible.length, hit.matchedIndex + contextMessages + 1);
          } else {
            const count = Math.min(visible.length, contextMessages + 1);
            start = visible.length - count;
            end = visible.length;
          }
          const budget = Math.min(contextMaxChars, totalContextBudget);
          const rendered = renderInlineTurnPreview(visible, start, end, budget);
          lines.push(...rendered.lines);
          totalContextBudget -= rendered.usedChars;
        }
      }
    }
    return toolResult(lines.join('\n'));
  }

  private async runSessionsRead(args: Args): Promise<Record<string, unknown>> {
    const queryId = (strArg(args.session_id) ?? '').trim();
    if (!queryId) return toolResult("Missing required parameter 'session_id'.", true);

    const { sessions, titles } = await this.cache.snapshot();
    const resolved = resolveSession(queryId, sessions);
    if (!resolved) {
      return toolResult(`Session not found: '${queryId}'. Call sessions_list or sessions_search first.`, true);
    }
    if ('ambiguous' in resolved) {
      const ids = resolved.ambiguous.map((s) => s.id).join(', ');
      return toolResult(`Ambiguous session '${queryId}' matches ${resolved.ambiguous.length} sessions: ${ids}. Pass one full id.`, true);
    }
    const session = resolved.session;
    this.touched.add(session);
    const home = this.deps.homeDir;
    const prefs = await this.deps.preferences();

    const includeInjected = boolArg(args.include_injected) ?? false;
    const includeTools = parseIncludeTools(args.include_tools);
    const aroundMsg = intArg(args.around_message);
    const rawMode = strArg(args.mode)?.toLowerCase();
    const mode = aroundMsg !== undefined ? 'around' : (rawMode ?? 'tail');
    const explicitOffset = intArg(args.offset);
    const offsetArg = Math.max(0, explicitOffset ?? 0);
    const isOutline = mode === 'outline';
    const limit = isOutline
      ? clamp(intArg(args.limit) ?? 30, 1, 100)
      : clamp(intArg(args.limit) ?? 8, 1, 50);
    const rawPerMsg = intArg(args.per_message_max_chars) ?? prefs.mcpPerMessageMaxChars;
    const perMsgCap = rawPerMsg <= 0 ? undefined : clamp(rawPerMsg, 200, HARD_MAX_MCP_CHARS);
    const explicitMaxChars = intArg(args.max_chars);
    const baseMaxChars = explicitMaxChars ?? Math.max(prefs.mcpMaxChars, perMsgCap ?? prefs.mcpMaxChars);
    const maxChars = clamp(baseMaxChars, 500, HARD_MAX_MCP_CHARS);

    const msgs: Message[] = includeInjected ? session.messages : session.messages.filter((m) => !m.isInjected);
    const total = msgs.length;

    let startIdx = 0;
    let endIdx = 0;
    if (total > 0) {
      switch (mode) {
        case 'head':
          startIdx = Math.min(offsetArg, total);
          endIdx = Math.min(startIdx + limit, total);
          break;
        case 'outline':
          if (explicitOffset !== undefined) {
            startIdx = Math.min(offsetArg, total);
            endIdx = Math.min(startIdx + limit, total);
          } else {
            endIdx = total;
            startIdx = Math.max(0, total - limit);
          }
          break;
        case 'around': {
          const center = Math.min(Math.max(aroundMsg ?? 0, 0), total - 1);
          const halfBefore = Math.floor(limit / 2);
          const rawStart = Math.max(0, center - halfBefore);
          const rawEnd = Math.min(total, rawStart + limit);
          startIdx = Math.max(0, rawEnd - limit);
          endIdx = rawEnd;
          break;
        }
        default: // tail
          endIdx = total;
          startIdx = Math.max(0, total - limit);
      }
    }

    const allToolEvents: McpToolActivity[] =
      includeTools === 'none' ? [] : (this.deps.toolActivity?.(session) ?? []);
    const selectedToolEvents =
      includeTools === 'errors' ? allToolEvents.filter((e) => e.isError)
        : includeTools === 'summary' ? allToolEvents
          : [];
    const toolsByAnchor = new Map<number, McpToolActivity[]>();
    for (const ev of selectedToolEvents) {
      const bucket = toolsByAnchor.get(ev.anchorMessageIndex);
      if (bucket) bucket.push(ev);
      else toolsByAnchor.set(ev.anchorMessageIndex, [ev]);
    }

    const lines: string[] = [
      `Title: ${displayTitle(titles, session)}`,
      `Tool: ${AI_TOOL_INFO[session.tool].displayName} (${session.tool})`,
      `ID: ${session.id}`,
      `Folder: ${session.cwd ? shortCwd(session.cwd, home) : '-'}`,
      `Modified: ${formatCompactDate(session.modified)}`,
      `Messages: ${total === 0 ? '0' : `#${startIdx}..#${Math.max(startIdx, endIdx - 1)} of ${total}`}${includeInjected ? ' (including system)' : ''}${isOutline ? ' [outline]' : ''}`,
    ];
    if (includeTools !== 'none') {
      const errCount = allToolEvents.filter((e) => e.isError).length;
      lines.push(`Tools (${includeTools}): ${selectedToolEvents.length} shown-scope event(s) (${errCount} error(s) / ${allToolEvents.length} total calls)`);
    }
    lines.push('');

    if (total === 0) {
      lines.push('(No readable messages in this session.)');
      return toolResult(lines.join('\n'));
    }

    if (isOutline) {
      for (let idx = startIdx; idx < endIdx; idx++) {
        const m = msgs[idx];
        const roleLabel = m.isInjected ? `${m.role}/system` : m.role;
        const trimmed = redact(m.text).trim();
        const count = charCount(trimmed);
        const estTok = Math.max(1, Math.floor((count + 3) / 4));
        const collapsed = collapseWhitespace(trimmed);
        const preview = charCount(collapsed) > 80 ? `${prefixChars(collapsed, 80)}…` : collapsed;
        let suffix = '';
        const anchored = toolsByAnchor.get(idx);
        if (includeTools !== 'none' && anchored && anchored.length > 0) {
          const errs = anchored.filter((e) => e.isError).length;
          suffix = errs > 0 ? ` | ${anchored.length} tool(s), ${errs} err` : ` | ${anchored.length} tool(s)`;
        }
        lines.push(`#${idx} ${roleLabel} | ${count} chars (~${estTok} tok)${suffix} | ${preview}`);
      }
      if (includeTools === 'errors') {
        const errorAnchors = [...new Set(selectedToolEvents.map((e) => e.anchorMessageIndex))].sort((a, b) => a - b);
        if (errorAnchors.length > 0) {
          const list = errorAnchors.slice(0, 20).map((i) => `#${i}`).join(', ');
          lines.push('', `Error turns: ${list}`);
        }
      }
      if (startIdx > 0 || endIdx < total) {
        const hints: string[] = [];
        if (startIdx > 0) hints.push(`earlier: mode="outline", offset=${Math.max(0, startIdx - limit)}, limit=${limit}`);
        if (endIdx < total) hints.push(`next: mode="outline", offset=${endIdx}, limit=${limit}`);
        lines.push('', `Pagination: ${hints.join(' | ')}`);
      }
      return toolResult(lines.join('\n'));
    }

    let usedChars = 0;
    let renderedCount = 0;
    let stoppedForBudget = false;

    for (let idx = startIdx; idx < endIdx; idx++) {
      const m = msgs[idx];
      const roleLabel = m.isInjected ? `${m.role}/system` : m.role;
      let body = redact(m.text).trim();
      const originalLen = charCount(body);
      if (perMsgCap !== undefined && originalLen > perMsgCap) {
        if (originalLen <= HARD_MAX_MCP_CHARS) {
          const suggestedMax = Math.min(HARD_MAX_MCP_CHARS, originalLen + 200);
          body = `${prefixChars(body, perMsgCap)}… [truncated ${perMsgCap}/${originalLen} chars — pass around_message=${idx}, limit=1, per_message_max_chars=0, max_chars=${suggestedMax} for full]`;
        } else {
          body = `${prefixChars(body, perMsgCap)}… [truncated ${perMsgCap}/${originalLen} chars — exceeds ${HARD_MAX_MCP_CHARS}-char safe cap]`;
        }
      }
      const remaining = maxChars - usedChars;
      if (remaining <= 80) {
        stoppedForBudget = true;
        break;
      }
      if (charCount(body) > remaining) {
        body = `${prefixChars(body, Math.max(40, remaining - 20))}… [budget reached ${maxChars} chars]`;
        stoppedForBudget = true;
      }
      lines.push(`[#${idx} ${roleLabel}]`, body);
      usedChars += charCount(body) + 20;
      renderedCount += 1;

      const anchored = toolsByAnchor.get(idx);
      if (!stoppedForBudget && includeTools !== 'none' && anchored && anchored.length > 0) {
        for (const ev of anchored) {
          let evLine = ev.formattedLine;
          const evRemaining = maxChars - usedChars;
          if (evRemaining <= 60) {
            stoppedForBudget = true;
            break;
          }
          if (charCount(evLine) > evRemaining) {
            evLine = `${prefixChars(evLine, Math.max(40, evRemaining - 20))}… [budget reached ${maxChars} chars]`;
            stoppedForBudget = true;
          }
          lines.push(`  ${evLine}`);
          usedChars += charCount(evLine) + 4;
          if (stoppedForBudget) break;
        }
      }

      lines.push('');
      if (stoppedForBudget) break;
    }

    if (includeTools === 'errors') {
      const shown = startIdx + renderedCount;
      const outside = [...new Set(selectedToolEvents.map((e) => e.anchorMessageIndex))]
        .filter((i) => i < startIdx || i >= shown)
        .sort((a, b) => a - b);
      if (outside.length > 0) {
        const list = outside.slice(0, 20).map((i) => `#${i}`).join(', ');
        lines.push(`Other error turns: ${list} (pass around_message=N, include_tools="errors")`);
      }
    }

    if (startIdx > 0 || startIdx + renderedCount < total) {
      const hints: string[] = [];
      if (startIdx > 0) hints.push(`earlier: mode="head", offset=${Math.max(0, startIdx - limit)}, limit=${limit}`);
      if (startIdx + renderedCount < total) hints.push(`next: mode="head", offset=${startIdx + renderedCount}, limit=${limit}`);
      lines.push(`Pagination: ${hints.join(' | ')}`);
    }

    return toolResult(lines.join('\n'));
  }
}

/**
 * `resolveSession`: exact composite id, then raw sessionId, then a prefix of 6+ chars. The first level
 * with any match decides; more than one match there is ambiguous, never a silent pick.
 */
function resolveSession(
  query: string,
  sessions: Session[],
): { session: Session } | { ambiguous: Session[] } | undefined {
  const levels = [
    sessions.filter((s) => s.id === query),
    sessions.filter((s) => s.sessionId === query),
    charCount(query) >= 6 ? sessions.filter((s) => s.id.startsWith(query) || s.sessionId.startsWith(query)) : [],
  ];
  for (const matches of levels) {
    if (matches.length === 1) return { session: matches[0] };
    if (matches.length > 1) return { ambiguous: matches };
  }
  return undefined;
}

/** renderInlineTurnPreview over messages[start..<end]. */
function renderInlineTurnPreview(
  visible: Message[],
  start: number,
  end: number,
  maxChars: number,
): { lines: string[]; usedChars: number } {
  const count = end - start;
  if (count <= 0) return { lines: [], usedChars: 0 };
  const perTurnCap = Math.max(240, Math.floor(maxChars / Math.max(1, count)));
  const out: string[] = [];
  let used = 0;
  for (let idx = start; idx < end; idx++) {
    const m = visible[idx];
    let body = collapseWhitespace(redact(m.text).trim());
    const origLen = charCount(body);
    if (origLen > perTurnCap) {
      body = `${prefixChars(body, perTurnCap)}… [truncated ${perTurnCap}/${origLen} chars]`;
    }
    const remaining = maxChars - used;
    if (remaining <= 60) {
      out.push('  … [preview budget reached]');
      break;
    }
    if (charCount(body) > remaining) {
      const keep = Math.max(40, remaining - 24);
      body = `${prefixChars(body, keep)}… [truncated ${keep}/${origLen} chars]`;
    }
    out.push(`  [#${idx} ${m.role}] ${body}`);
    used += charCount(body) + 16;
  }
  return { lines: out, usedChars: used };
}

/** extractSnippet: collapsed text, a ~190 char window starting 50 chars before the first hit. */
/** Titles of up to 3 sessions sharing the most query words (prefix match), else the most recent ones. */
function closestTitles(sessions: Session[], titles: McpTitles, terms: string[]): string {
  const ranked = sessions.map((s) => {
    const words = fold(displayTitle(titles, s)).split(/[^\p{L}\p{N}]+/u);
    const shared = terms.filter((term) => words.some((w) => w.startsWith(term))).length;
    return { s, shared };
  });
  ranked.sort((a, b) => b.shared - a.shared || b.s.modified.getTime() - a.s.modified.getTime());
  const picked = ranked.slice(0, 3).map(({ s }) => `"${displayTitle(titles, s).slice(0, 60)}"`);
  return picked.length > 0 ? ` Closest: ${picked.join(', ')}` : '';
}

function extractSnippet(text: string, terms: string[], maxLength: number): string {
  const collapsed = collapseWhitespace(text);
  const collapsedGraphemes = graphemes(collapsed);
  if (collapsedGraphemes.length <= maxLength) return collapsed;
  const lower = fold(collapsed);
  let firstHit: number | undefined;
  for (const form of terms.flatMap(termForms)) {
    const at = lower.indexOf(form);
    if (at >= 0 && (firstHit === undefined || at < firstHit)) firstHit = at;
  }
  if (firstHit === undefined) {
    return `${collapsedGraphemes.slice(0, maxLength).join('')}…`;
  }
  const hitOffset = graphemes(lower.slice(0, firstHit)).length;
  const startOffset = Math.max(0, hitOffset - 50);
  const endOffset = Math.min(collapsedGraphemes.length, startOffset + maxLength);
  const prefix = startOffset > 0 ? '…' : '';
  const suffix = endOffset < collapsedGraphemes.length ? '…' : '';
  return `${prefix}${collapsedGraphemes.slice(startOffset, endOffset).join('')}${suffix}`;
}

/**
 * `handleRawLine` loop: reads stdin line by line, writes one response per line to stdout.
 * Resolves at EOF. A final line without a newline is still processed.
 */
export async function runStdio(
  server: McpServer,
  input: NodeJS.ReadableStream = process.stdin,
  output: { write(chunk: string): unknown } = process.stdout,
): Promise<void> {
  server.start();
  const rl = createInterface({ input, crlfDelay: Infinity });
  for await (const raw of rl) {
    const line = raw.trim();
    if (!line) continue;
    const response = await server.handleRawLine(line);
    if (response !== null) output.write(`${response}\n`);
  }
}
