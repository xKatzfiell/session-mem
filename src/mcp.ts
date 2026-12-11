// MCP server: MCPServer, MCPSessionCache, MCPTitleSnapshot and MCPPreferencesSnapshot.
// Hand-written newline-delimited JSON-RPC 2.0 over stdio. No SDK. Read-only.
//
// Session data never comes from the readers directly: everything is injected through McpDeps so
// tests run on fake sessions and the CLI wires the real loaders.

import { createInterface } from 'node:readline';
import { AI_TOOL_INFO, AI_TOOLS, DISTANT_PAST, type AITool, type Message, type Session } from './models.ts';
import { shortHome } from './install.ts';
import { redact } from './redact.ts';
import { indexRanks, searchKey, type SearchIndex, type SearchRanks } from './search-index.ts';

export const SERVER_NAME = 'sessionmem';
export const SERVER_VERSION = '2.0.0-alpha.0';
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const FALLBACK_PROTOCOL_VERSION = '2025-03-26';
export const DEFAULT_CACHE_TTL_MS = 12_000;

/** Default preferences and the safe ceiling for one sessions_read call (~12K tokens). */
export const DEFAULT_MCP_PER_MESSAGE_MAX_CHARS = 6_000;
export const DEFAULT_MCP_MAX_CHARS = 16_000;
export const HARD_MAX_MCP_CHARS = 48_000;

export const SERVER_INSTRUCTIONS = [
  'SessionMem gives read-only access to past conversations across installed AI coding agents (Claude, Codex, Antigravity, OpenBot, OpenCode, Qwen, Cursor, Copilot, Ollama, etc.).',
  'Skip for simple standalone tasks. Minimize tool round-trips (aim for 1 call):',
  '- Recent chat ("what did we just do in X?"): sessions_list(tool="<agent>", limit=1, preview_messages=4). Answer directly if preview suffices.',
  '- Topic/decision lookup: sessions_search(query="...", limit=3, context_messages=1). Answer directly if context suffices.',
  '- Only call sessions_read when deeper/truncated turns are needed (reserve mode="outline" for long or unclear sessions; use include_tools="errors" to check failed commands).',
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
  search?: Pick<SearchIndex, 'sync' | 'query'>;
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

/** formatCompactDate: ISO8601DateFormatter defaults to GMT and omits the zone. */
function formatCompactDate(date: Date): string {
  if (date.getTime() === DISTANT_PAST.getTime()) return 'unknown';
  return date.toISOString().slice(0, 19);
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
  private cached: Session[] = [];
  /** Unfiltered `loadSessions()` result of the last load; the search index is synced from it. */
  private loaded: Session[] = [];
  private loadedAt: number | undefined;

  private readonly deps: McpDeps;
  private readonly ttlMs: number;

  constructor(deps: McpDeps, ttlMs: number) {
    this.deps = deps;
    this.ttlMs = ttlMs;
  }

  /** Enabled sessions (hidden ones included), cached for `ttlMs`. */
  private async enabled(force: boolean): Promise<Session[]> {
    if (!force && this.loadedAt !== undefined && Date.now() - this.loadedAt < this.ttlMs) {
      return this.cached;
    }
    const prefs = await this.deps.preferences();
    const all = await this.deps.loadSessions();
    this.loaded = all;
    this.cached = all.filter(
      (s) => !prefs.disabledTools.has(s.tool) && !(prefs.hideOpenBotDuplicates && s.isOpenBotManaged),
    );
    this.loadedAt = Date.now();
    return this.cached;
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
    description: "List recent local AI coding sessions across installed agents (newest first). Pass preview_messages (e.g. 4) with limit=1 to answer 'what did we just talk about in X?' in a single call.",
    inputSchema: {
      type: 'object',
      properties: {
        tool: {
          type: 'string',
          description: 'Optional agent filter: claude, codex, gemini, openbot, copilot, opencode, qwen, ollama, cursor, pi, hermes, goose.',
        },
        project: {
          type: 'string',
          description: 'Optional case-insensitive substring filter on project/workspace path.',
        },
        pinned_only: {
          type: 'boolean',
          description: 'Return only pinned sessions (default false).',
        },
        limit: {
          type: 'integer',
          description: 'Max sessions to return (default 15, max 50).',
        },
        preview_messages: {
          type: 'integer',
          description: 'Optional: include the last N visible messages inline per session (default 0, max 6) to avoid a second sessions_read round-trip.',
        },
        preview_max_chars: {
          type: 'integer',
          description: "Character budget per session's inline preview when preview_messages > 0 (default 2400, max 12000).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'sessions_search',
    description: 'Full-text search across titles, project folders, and cleaned transcripts of all local AI agent sessions. Pass context_messages (1 or 2) to include matched + neighboring turns inline and answer in a single call.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Keywords to search for (space-separated words all matched case-insensitively).',
        },
        tool: {
          type: 'string',
          description: 'Optional agent filter.',
        },
        project: {
          type: 'string',
          description: 'Optional project/workspace path substring filter.',
        },
        limit: {
          type: 'integer',
          description: 'Max matching sessions to return (default 8, max 25).',
        },
        context_messages: {
          type: 'integer',
          description: 'Optional: include matched message plus ±N neighboring turns inline per hit (default 0, max 2) to avoid an extra sessions_read call.',
        },
        context_max_chars: {
          type: 'integer',
          description: "Character budget per hit's inline context when context_messages > 0 (default 2000, max 10000).",
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'sessions_read',
    description: 'Read deeper cleaned transcript turns from a session with pagination and a safe character budget (hard ceiling 48000 chars / ~12K tokens). Only needed when sessions_list(preview_messages) or sessions_search(context_messages) isn\'t enough; reserve mode="outline" for long/unclear sessions.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: 'Composite session id from sessions_list/sessions_search, raw sessionId, or unique prefix (>= 6 chars).',
        },
        mode: {
          type: 'string',
          enum: ['tail', 'head', 'around', 'outline'],
          description: 'Window mode: tail (last N turns, default), head (from offset), around (centered on around_message), or outline (index, role, char/token size, and 80-char preview with no bodies).',
        },
        around_message: {
          type: 'integer',
          description: "0-based visible message index (from sessions_search #N or outline) to center the window around.",
        },
        offset: {
          type: 'integer',
          description: '0-based starting visible message index when mode is head or outline (default 0 for head, most recent window for outline).',
        },
        limit: {
          type: 'integer',
          description: 'Max messages to return (default 12, max 50; for mode="outline": default 30, max 100).',
        },
        max_chars: {
          type: 'integer',
          description: 'Hard character budget across returned messages (defaults to user Settings, safe hard ceiling 48000 chars / ~12K tokens).',
        },
        per_message_max_chars: {
          type: 'integer',
          description: 'Max characters per single message before truncating (0 = match total max_chars budget, still bounded by 48000 safe ceiling; defaults to user Settings).',
        },
        include_injected: {
          type: 'boolean',
          description: 'Include stripped system/XML wrapper blocks (default false).',
        },
        include_tools: {
          type: 'string',
          enum: ['none', 'errors', 'summary'],
          description: 'On-demand tool call evidence (Claude, Codex, Antigravity, OpenBot): none (default, 0 extra tokens), errors (failed commands & tool errors only), or summary (all tool calls with compact outputs).',
        },
      },
      required: ['session_id'],
      additionalProperties: false,
    },
  },
];

export class McpServer {
  private readonly cache: SessionCache;

  private readonly deps: McpDeps;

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
    switch (name) {
      case 'sessions_list':
        return this.runSessionsList(args);
      case 'sessions_search':
        return this.runSessionsSearch(args);
      case 'sessions_read':
        return this.runSessionsRead(args);
      default:
        return toolResult(`Unknown tool: ${name}`, true);
    }
  }

  private async runSessionsList(args: Args): Promise<Record<string, unknown>> {
    const { sessions, titles } = await this.cache.snapshot();
    const home = this.deps.homeDir;
    const rawTool = strArg(args.tool);
    const toolFilter = parseTool(args.tool);
    if (rawTool && toolFilter === undefined) {
      return toolResult(`Unknown agent '${rawTool}'. Valid agents: ${AI_TOOLS.join(', ')}.`, true);
    }
    const projectFilter = (strArg(args.project) ?? '').trim().toLowerCase();
    const pinnedOnly = boolArg(args.pinned_only) ?? false;
    const limit = clamp(intArg(args.limit) ?? 15, 1, 50);
    const previewMessages = clamp(intArg(args.preview_messages) ?? 0, 0, 6);
    const previewMaxChars = clamp(intArg(args.preview_max_chars) ?? 2_400, 400, 12_000);

    const matching = sessions.filter((s) => {
      if (toolFilter !== undefined && s.tool !== toolFilter) return false;
      if (projectFilter && !s.cwd.toLowerCase().includes(projectFilter)) return false;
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

  /** Syncs the index from `loaded` (titles as shown), then returns its ranks. `undefined` means scan in memory. */
  private searchRanks(loaded: Session[], titles: McpTitles, terms: string[]): SearchRanks | undefined {
    const index = this.deps.search;
    if (index === undefined) return undefined;
    try {
      index.sync(loaded, (s) => displayTitle(titles, s));
    } catch {
      return undefined;
    }
    return indexRanks(index, terms);
  }

  private async runSessionsSearch(args: Args): Promise<Record<string, unknown>> {
    const rawQuery = (strArg(args.query) ?? '').trim();
    if (!rawQuery) return toolResult("Missing required parameter 'query'.", true);
    const terms = rawQuery.split(/\s+/).map((t) => t.toLowerCase()).filter(Boolean);
    if (terms.length === 0) return toolResult('Query must contain at least one search term.', true);

    const rawTool = strArg(args.tool);
    const toolFilter = parseTool(args.tool);
    if (rawTool && toolFilter === undefined) return toolResult(`Unknown agent '${rawTool}'.`, true);
    const projectFilter = (strArg(args.project) ?? '').trim().toLowerCase();
    const limit = clamp(intArg(args.limit) ?? 8, 1, 25);
    const contextMessages = clamp(intArg(args.context_messages) ?? 0, 0, 2);
    const contextMaxChars = clamp(intArg(args.context_max_chars) ?? 2_000, 400, 10_000);

    const { sessions, titles, loaded } = await this.cache.snapshot();
    const home = this.deps.homeDir;
    // With the index, only its candidates are scanned in memory (snippets stay in-memory, so redaction applies).
    const ranks = this.searchRanks(loaded, titles, terms);
    const pool = ranks === undefined ? sessions : sessions.filter((s) => ranks.has(searchKey(s)));

    interface SearchHit {
      session: Session;
      title: string;
      score: number;
      matchedIndex: number | undefined;
      snippet: string;
    }

    const hits: SearchHit[] = [];
    for (const s of pool) {
      if (toolFilter !== undefined && s.tool !== toolFilter) continue;
      if (projectFilter && !s.cwd.toLowerCase().includes(projectFilter)) continue;

      const title = displayTitle(titles, s);
      const visible = s.messages.filter((m) => !m.isInjected);
      const titleLower = title.toLowerCase();
      const cwdLower = s.cwd.toLowerCase();
      const idLower = s.sessionId.toLowerCase();

      const matchedTerms = new Set<string>();
      let score = 0;
      for (const term of terms) {
        if (titleLower.includes(term)) {
          matchedTerms.add(term);
          score += 6;
        } else if (cwdLower.includes(term) || idLower.includes(term)) {
          matchedTerms.add(term);
          score += 3;
        }
      }

      let bestIndex: number | undefined;
      let bestScore = 0;
      let bestText = '';
      visible.forEach((msg, idx) => {
        const lower = msg.text.toLowerCase();
        let hitCount = 0;
        for (const term of terms) {
          if (lower.includes(term)) {
            matchedTerms.add(term);
            hitCount += 1;
          }
        }
        if (hitCount > bestScore) {
          bestScore = hitCount;
          bestIndex = idx;
          bestText = redact(msg.text);
        }
      });

      if (ranks !== undefined) {
        score = ranks.get(searchKey(s)) ?? 0;
      } else {
        // The distinct-term set is compared with the raw term list, so a repeated word never matches.
        // Kept as-is for parity.
        if (matchedTerms.size !== terms.length) continue;
        score += bestScore * 4;
      }

      let snippet: string;
      if (bestIndex !== undefined) {
        const msg = visible[bestIndex];
        const trimmedCount = charCount(bestText.trim());
        snippet = `#${bestIndex} (${msg.role}) [${trimmedCount} chars]: ${extractSnippet(bestText, terms, 190)}`;
      } else {
        snippet = '(matched title/folder)';
      }
      hits.push({ session: s, title, score, matchedIndex: bestIndex, snippet });
    }

    hits.sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      return b.session.modified.getTime() - a.session.modified.getTime();
    });
    if (hits.length === 0) return toolResult(`No sessions matched '${rawQuery}'.`);

    const top = hits.slice(0, limit);
    const lines: string[] = [`Search '${rawQuery}': showing ${top.length} of ${hits.length} matching sessions`];
    let totalContextBudget = 24_000;
    for (const hit of top) {
      const s = hit.session;
      const cwd = s.cwd ? shortCwd(s.cwd, home) : '-';
      const date = formatCompactDate(s.modified);
      lines.push(`- ${s.id} | ${s.tool} | ${hit.title} | ${cwd} | ${date} | ${s.visibleMessageCount} msgs`);
      lines.push(`  match: ${hit.snippet}`);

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
    const session = resolveSession(queryId, sessions);
    if (!session) {
      return toolResult(`Session not found: '${queryId}'. Call sessions_list or sessions_search first.`, true);
    }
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
      : clamp(intArg(args.limit) ?? 12, 1, 50);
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

/** `resolveSession`: exact composite id, then raw sessionId, then a unique prefix of 6+ chars. */
function resolveSession(query: string, sessions: Session[]): Session | undefined {
  const exact = sessions.find((s) => s.id === query);
  if (exact) return exact;
  const rawExact = sessions.find((s) => s.sessionId === query);
  if (rawExact) return rawExact;
  if (charCount(query) >= 6) {
    const prefixMatches = sessions.filter((s) => s.id.startsWith(query) || s.sessionId.startsWith(query));
    if (prefixMatches.length === 1) return prefixMatches[0];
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
function extractSnippet(text: string, terms: string[], maxLength: number): string {
  const collapsed = collapseWhitespace(text);
  const collapsedGraphemes = graphemes(collapsed);
  if (collapsedGraphemes.length <= maxLength) return collapsed;
  const lower = collapsed.toLowerCase();
  let firstHit: number | undefined;
  for (const term of terms) {
    const at = lower.indexOf(term);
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
