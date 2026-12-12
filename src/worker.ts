// Loopback-only HTTP/1.1 API + SSE + static web UI on node:http.
// Every route, status code, header and JSON shape is part of the contract.
//
// Security (never weaken): bind 127.0.0.1 only; Host and Origin checked on every request (403);
// Bearer token on every /api/* route (query token only for /api/events); constant-time compare;
// the API takes session IDs only, never paths or commands.
//
// Data comes in through WorkerDeps so the server runs against fakes in tests and against the real
// readers/actions when the orchestrator wires them in (src/cli.ts).

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AI_TOOLS,
  AI_TOOL_INFO,
  DISTANT_PAST,
  TERMINAL_APP_DISPLAY_NAMES,
  canDelete,
  isTerminalApp,
  type AITool,
  type ProviderQuota,
  type ProviderUsageRow,
  type Session,
  type TelemetryDTO,
  type TerminalApp,
  type TerminalOption,
  type UsageAnalyticsSnapshot,
} from './models.ts';
import { SessionWatcher } from './watcher.ts';
import { isoSeconds } from './bootstrap.ts';
import { currentPlatform, shortPath } from './platform.ts';
import { isObject, stringifySorted } from './session-helpers.ts';
import { redact } from './redact.ts';
import { containsTerm, fold, indexRanks, normalizeTerms, searchKey, type SessionSearch } from './search-index.ts';
import { validateSettingsPatch, type Settings } from './settings.ts';
import type { UpdateStatus } from './update.ts';
import type { McpStats } from './mcp-stats.ts';
import { validateNoteInput, type Note, type NoteInput, type NoteResult } from './notes.ts';
import { sessionLinks } from './links.ts';

// MARK: - Dependencies (injected; implemented by the readers, titles, actions and quota modules)

/** `TitleCacheSnapshot`/`MCPTitleSnapshot` as the worker needs it. */
export interface WorkerTitles {
  displayTitle(session: Session): string;
  isPinned(compositeId: string): boolean;
  /** Composite IDs (`tool:origin:sessionId`) hidden via titles.json. */
  readonly hidden: ReadonlySet<string>;
  /** Custom titles by composite ID. */
  readonly custom: ReadonlyMap<string, string>;
  /** Generated titles by composite ID. */
  readonly generated: ReadonlyMap<string, string>;
}

export interface SessionSnapshot {
  sessions: Session[];
  titles: WorkerTitles;
}

export interface SessionCache {
  /** Visible sessions only (hidden ones removed). `forceReload` drops the cache first. */
  snapshot(forceReload: boolean): Promise<SessionSnapshot>;
  /** Every session, including hidden ones. */
  allSessionsSnapshot(forceReload: boolean): Promise<SessionSnapshot>;
}

export interface TitleStore {
  /** `TitleCacheStore.setHidden`. Returns how many IDs changed. */
  setHidden(hidden: boolean, sessionIds: string[]): number;
  /** `TitleCacheStore.setPinned`. Returns how many IDs changed. */
  setPinned(pinned: boolean, sessionIds: string[]): number;
  /** `TitleCacheStore.unhideAll`. Returns how many were restored. */
  unhideAll(): number;
  /** `TitleCacheStore.removeSessionStates`: drops custom title, pin and hidden state. */
  removeSessionStates(sessionIds: string[]): void;
}

/** `WorkerActionExecutor`. Throws on failure (the worker answers 422 with the message). */
export interface WorkerActions {
  /** `terminal` is an installed terminal app (macOS); undefined uses the default. */
  open(session: Session, displayTitle: string, terminal?: TerminalApp): { message: string } | Promise<{ message: string }>;
  transfer(
    session: Session,
    target: AITool,
  ): { message: string; clipboardMarkdown?: string } | Promise<{ message: string; clipboardMarkdown?: string }>;
  /** `trashed` is true when the files went to the Trash (macOS). */
  delete(session: Session): { message: string; trashed: boolean } | Promise<{ message: string; trashed: boolean }>;
}

/** settings.json (src/settings.ts). `update` merges a validated patch and returns the saved settings. */
export interface SettingsStore {
  read(): Settings;
  update(patch: Partial<Settings>): Settings;
}

export interface WorkerDeps {
  cache: SessionCache;
  titles: TitleStore;
  actions: WorkerActions;
  settings: SettingsStore;
  /** Agents found on this machine (storage, CLI or app). Lists the Settings agents that have no sessions yet. */
  installedTools?: () => AITool[];
  quotas: {
    loadAll(sessions: Session[]): ProviderQuota[];
    filterToTokenSpenders(quotas: ProviderQuota[], providers: ProviderUsageRow[]): ProviderQuota[];
  };
  usage: {
    build(input: {
      sessions: Session[];
      quotas: ProviderQuota[];
      days: number;
      toolFilter: AITool | undefined;
      now: Date;
    }): UsageAnalyticsSnapshot;
  };
  /** `SessionTelemetryExtractor` mapped to the DTO. `null` when the session has no telemetry. */
  telemetry(session: Session): TelemetryDTO | null;
  resume: {
    canResume(session: Session): boolean;
    /** "Resume", "Open in ...", etc. */
    label(session: Session): string;
  };
  /** Installed agents other than `source` that a session can be transferred to. */
  transferTargets(source: AITool): AITool[];
  /** macOS terminal apps for Resume: the installed ones, and the one a plain Resume uses. Absent elsewhere. */
  terminals?: {
    installed(): TerminalApp[];
    current(): TerminalApp | undefined;
  };
  /** FTS5 index for search; synced by the session cache reload. Omitted means the in-memory scan. */
  search?: SessionSearch;
  /** Saved notes (notes.json). The project field is a label only; it is never opened as a path. */
  notes?: {
    list(): Note[];
    add(input: NoteInput): NoteResult;
    edit(id: string, text: unknown): NoteResult;
    remove(id: string): boolean;
  };
  /** Running totals of MCP output versus the transcript text it covered (mcp-stats.json). */
  mcpStats?: () => McpStats;
  /** npm update check and one-click update. `restart` runs after the response is sent. */
  update?: {
    status(): Promise<UpdateStatus>;
    apply(): Promise<string>;
    restart(): void;
  };
}

export interface WorkerConfig {
  port: number;
  token: string;
  version: string;
  /** Used to shorten paths to `~/...`. */
  homeDir: string;
  /** Folder with `app/` (the React build) and `icons/`. Defaults to the package's `web/` folder. */
  webDir?: string;
  /** Paths whose changes push `sessions_changed` while a client is connected. */
  watch: { roots: readonly string[]; files?: readonly string[] };
  /** Quiet period before a change is broadcast. */
  watchDebounceMs?: number;
  /** SSE keepalive interval. */
  heartbeatMs?: number;
}

// MARK: - Constants

const MAX_HEADER_BYTES = 16_384;
const MAX_BODY_BYTES = 65_536;
const USAGE_CACHE_MS = 30_000;
const DEFAULT_HEARTBEAT_MS = 45_000;
const MAX_SSE_BUFFER_BYTES = 1_048_576;

/** The React UI at `/` (`web/app/`): same-origin script and style files only, no inline code. */
const UI_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; "
  + "img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; "
  + "base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const API_CSP = "default-src 'none'; frame-ancestors 'none'";
/** Extensions Vite emits into `web/app/assets/`; anything else is a 404. */
const ASSET_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};
/** Icon names the UI requests that differ from the bundled file name. */

// MARK: - Security primitives (WorkerSecurity)

export function generateToken(): string {
  return randomBytes(32).toString('hex');
}

/** Constant-time comparison for secrets. Empty strings never match. */
export function constantTimeEquals(a: string, b: string): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** Host header must be exactly a loopback name on this port (DNS rebinding guard). */
export function isValidHost(host: string | undefined, port: number): boolean {
  const raw = host?.trim() ?? '';
  if (raw === '') return false;
  return new Set([`127.0.0.1:${port}`, `localhost:${port}`, '127.0.0.1', 'localhost']).has(raw.toLowerCase());
}

/** Origin is optional, but when present it must be the loopback UI origin (CSRF guard). */
export function isValidOrigin(origin: string | undefined, port: number): boolean {
  if (origin === undefined) return true;
  const lower = origin.trim().toLowerCase();
  if (lower === '') return false;
  return new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]).has(lower);
}

export function extractBearerToken(authorization: string | undefined): string | undefined {
  const raw = authorization?.trim() ?? '';
  if (raw.length <= 7 || raw.slice(0, 7).toLowerCase() !== 'bearer ') return undefined;
  const token = raw.slice(7).trim();
  return token === '' ? undefined : token;
}

/**
 * Token kept across restarts so a bookmarked URL keeps working. Reuses a valid 64-hex token, else
 * writes a new one with mode 0600. Delete the file and restart `serve` to rotate it.
 */
export function persistentToken(file: string): string {
  try {
    const saved = readFileSync(file, 'utf8').trim();
    if (/^[0-9a-fA-F]{64}$/.test(saved)) return saved;
  } catch {
    // Missing or unreadable: create a new one below.
  }
  const token = generateToken();
  try {
    mkdirSync(dirname(file), { recursive: true });
    rmSync(file, { force: true });
    writeFileSync(file, token, { mode: 0o600 });
    if (process.platform !== 'win32') chmodSync(file, 0o600);
  } catch {
    // Write errors are ignored here: the token still works for this run.
  }
  return token;
}

// MARK: - HTTP helpers

interface WorkerResponse {
  status: number;
  reason: string;
  contentType: string;
  headers: Record<string, string>;
  body: Buffer;
  /** Only HTML pages set a CSP; everything else gets the API one. */
  csp?: string;
}

/** `encodeJSONResponse`: sorted keys, slashes not escaped (JSON.stringify does not escape them). */
function jsonBody(value: unknown): string {
  return stringifySorted(value);
}

/** Masks secrets in every string of a payload (titles, previews, messages, snippets). Keys and numbers are kept. */
function redactStrings(value: unknown): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(redactStrings);
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactStrings(v)]));
  return value;
}

function jsonResponse(status: number, reason: string, value: unknown, extra: Record<string, string> = {}): WorkerResponse {
  return {
    status,
    reason,
    contentType: 'application/json; charset=utf-8',
    headers: { 'Cache-Control': 'no-store', ...extra },
    body: Buffer.from(jsonBody(redactStrings(value)), 'utf8'),
  };
}

function errorResponse(status: number, reason: string, message: string, extra: Record<string, string> = {}): WorkerResponse {
  return jsonResponse(status, reason, { error: message }, extra);
}

const WWW_AUTHENTICATE = { 'WWW-Authenticate': 'Bearer realm="SessionMem"' };
const METHOD_NOT_ALLOWED = (): WorkerResponse => errorResponse(405, 'Method Not Allowed', 'Method not allowed');

/** `Int(String)`: optional sign and ASCII digits only. */
function parseQueryInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || !/^[+-]?\d+$/.test(raw)) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : fallback;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** `splitTarget`: `+` is a space, then percent-decoding; the last duplicate key wins. `search` keeps the raw `?…`. */
function splitTarget(rawTarget: string): { path: string; query: Map<string, string>; search: string } {
  const query = new Map<string, string>();
  const q = rawTarget.indexOf('?');
  if (q < 0) return { path: rawTarget, query, search: '' };
  const decode = (value: string): string => safeDecode(value.replace(/\+/g, ' '));
  for (const pair of rawTarget.slice(q + 1).split('&')) {
    if (pair === '') continue;
    const eq = pair.indexOf('=');
    if (eq >= 0) {
      query.set(decode(pair.slice(0, eq)), decode(pair.slice(eq + 1)));
    } else {
      query.set(decode(pair), '');
    }
  }
  return { path: rawTarget.slice(0, q), query, search: rawTarget.slice(q) };
}

interface ParsedRequest {
  method: string;
  path: string;
  query: Map<string, string>;
  /** Raw query string including the `?`, or empty. */
  search: string;
  headers: IncomingMessage['headers'];
  /** Number of Authorization headers as sent (Node keeps only one of duplicates). */
  authorizationCount: number;
  /** Host or Origin sent more than once: rejected. */
  duplicateHostOrOrigin: boolean;
  body: Buffer;
}

/** `WorkerHTTPParser` size limits. `null` means the body is too large (413). */
function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const declared = Number(req.headers['content-length'] ?? 0);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    req.resume();
    return Promise.resolve(null);
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.resume();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseJSON(body: Buffer): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(body.toString('utf8')) as unknown };
  } catch {
    return { ok: false };
  }
}

/** Decodes an optional key: absent or null is `undefined`, a wrong type is `invalid`. */
function optionalString(obj: Record<string, unknown>, key: string): string | undefined | 'invalid' {
  const value = obj[key];
  if (value === undefined || value === null) return undefined;
  return typeof value === 'string' ? value : 'invalid';
}

function optionalStringArray(obj: Record<string, unknown>, key: string): string[] | undefined | 'invalid' {
  const value = obj[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) return 'invalid';
  return value as string[];
}

// MARK: - Session helpers

function epochSeconds(date: Date): number {
  return date.getTime() === DISTANT_PAST.getTime() ? 0 : date.getTime() / 1000;
}

/** `formatISO8601`: "" for the distant past. */
function modifiedIso(date: Date): string {
  return date.getTime() === DISTANT_PAST.getTime() ? '' : isoSeconds(date);
}

// File creation time never changes, so it is read once per path.
const birthCache = new Map<string, string>();
/** When a single-session file was created ("" when unknown); shared databases say nothing about one chat. */
function createdIso(session: Session): string {
  if (!canDelete(session)) return '';
  let iso = birthCache.get(session.path);
  if (iso === undefined) {
    try {
      const ms = statSync(session.path).birthtimeMs;
      iso = ms > 0 ? isoSeconds(new Date(ms)) : '';
    } catch {
      iso = '';
    }
    birthCache.set(session.path, iso);
  }
  return iso;
}

function isAITool(value: string): value is AITool {
  return (AI_TOOLS as readonly string[]).includes(value);
}

/** Drops sessions of disabled agents and, when the setting is on, OpenBot's duplicates. Applied to every list. */
function visibleSessions(sessions: Session[], prefs: Settings): Session[] {
  const off = new Set<string>(prefs.disabledTools);
  return sessions.filter((s) => !off.has(s.tool) && !(prefs.hideOpenBotDuplicates && s.isOpenBotManaged));
}

function toolName(tool: AITool): string {
  return AI_TOOL_INFO[tool].displayName;
}

/** `extractSnippet`: collapses whitespace, centres a ~190 character window on the first hit. */
function extractSnippet(text: string, terms: string[], maxLength: number): string {
  const collapsed = [...text.split(/\s+/).filter((part) => part !== '').join(' ')];
  if (collapsed.length <= maxLength) return collapsed.join('');
  const lower = collapsed.join('').toLowerCase();
  let firstHit: number | undefined;
  for (const term of terms) {
    const at = lower.indexOf(term);
    if (at < 0) continue;
    const codePointIndex = [...lower.slice(0, at)].length;
    firstHit = firstHit === undefined ? codePointIndex : Math.min(firstHit, codePointIndex);
  }
  if (firstHit === undefined) return `${collapsed.slice(0, maxLength).join('')}…`;
  const startOffset = Math.max(0, firstHit - 50);
  const endOffset = Math.min(collapsed.length, startOffset + maxLength);
  const prefix = startOffset > 0 ? '…' : '';
  const suffix = endOffset < collapsed.length ? '…' : '';
  return `${prefix}${collapsed.slice(startOffset, endOffset).join('')}${suffix}`;
}

function splitTerms(raw: string): string[] {
  return raw.split(/\s+/).map((term) => term.toLowerCase()).filter((term) => term !== '');
}

/** `sessionMatchesTerms`: every term must match title/folder/id or a visible message. */
function sessionMatchesTerms(session: Session, displayTitle: string, terms: string[]): boolean {
  const titleLower = displayTitle.toLowerCase();
  const cwdLower = session.cwd.toLowerCase();
  const idLower = session.sessionId.toLowerCase();
  const matched = new Set<string>();
  for (const term of terms) {
    if (titleLower.includes(term) || cwdLower.includes(term) || idLower.includes(term)) matched.add(term);
  }
  if (matched.size === terms.length) return true;
  for (const message of session.messages) {
    if (message.isInjected) continue;
    const lower = message.text.toLowerCase();
    for (const term of terms) {
      if (!matched.has(term) && lower.includes(term)) matched.add(term);
    }
    if (matched.size === terms.length) return true;
  }
  return false;
}

/** `firstColonPart`: `id.split(separator: ":", maxSplits: 1).first`, empty pieces omitted. */
function toolPrefix(id: string): string {
  const colon = id.indexOf(':');
  if (colon < 0) return id;
  if (colon > 0) return id.slice(0, colon);
  return id.slice(1);
}

/** Keeps the first session per composite ID (duplicate folders can repeat a session ID). */
function firstById(sessions: Session[]): Map<string, Session> {
  const byId = new Map<string, Session>();
  for (const session of sessions) {
    if (!byId.has(session.id)) byId.set(session.id, session);
  }
  return byId;
}

// MARK: - Server

interface SSEClient {
  res: ServerResponse;
}

export class WorkerServer {
  readonly token: string;
  private readonly config: WorkerConfig;
  private readonly deps: WorkerDeps;
  private readonly webDir: string;
  private updating = false;
  private readonly iconCache = new Map<string, Buffer | null>();
  private readonly webFileCache = new Map<string, Buffer | null>();

  private server: Server | undefined;
  private port = 0;
  private running = false;

  private readonly clients = new Map<number, SSEClient>();
  private nextClientId = 1;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private readonly watcher: SessionWatcher;

  private needsReload = false;
  private usageKey: string | undefined;
  private usageAt = 0;
  private usage: UsageAnalyticsSnapshot | undefined;

  constructor(config: WorkerConfig, deps: WorkerDeps) {
    this.config = config;
    this.deps = deps;
    this.token = config.token;
    this.webDir = config.webDir ?? fileURLToPath(new URL('../web/', import.meta.url));
    this.watcher = new SessionWatcher({
      roots: config.watch.roots,
      files: config.watch.files,
      debounceMs: config.watchDebounceMs,
      onChange: () => this.notifySessionsChanged(),
    });
  }

  /** Bound port (the requested one, or the ephemeral one when 0 was requested). */
  get boundPort(): number {
    return this.port;
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** True while at least one SSE client is connected. Nothing is watched or sent otherwise. */
  get hasClients(): boolean {
    return this.clients.size > 0;
  }

  get baseURL(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get authenticatedURL(): string {
    return `http://127.0.0.1:${this.port}/?token=${this.token}`;
  }

  /** Binds strictly to 127.0.0.1. Rejects if the port is taken. */
  start(): Promise<void> {
    if (this.running) return Promise.reject(new Error('WorkerServer is already running.'));
    const server = createServer({ maxHeaderSize: MAX_HEADER_BYTES, headersTimeout: 5_000, requestTimeout: 10_000 }, (req, res) => {
      void this.handleConnection(req, res);
    });
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host: '127.0.0.1', port: this.config.port, exclusive: true }, () => {
        server.off('error', reject);
        this.server = server;
        this.port = (server.address() as AddressInfo).port;
        this.running = true;
        this.needsReload = false;
        resolve();
      });
    });
  }

  /** Ends SSE streams, stops the watcher and the heartbeat, closes the search index and the listener. */
  stop(): Promise<void> {
    this.deps.search?.close?.();
    if (!this.running) return Promise.resolve();
    this.running = false;
    this.watcher.stop();
    this.stopHeartbeat();
    for (const client of this.clients.values()) client.res.end();
    this.clients.clear();
    const server = this.server;
    this.server = undefined;
    return new Promise((resolve) => {
      if (!server) return resolve();
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  /** Marks cached data stale and pushes `sessions_changed` to every SSE client. */
  notifySessionsChanged(): void {
    this.needsReload = true;
    this.usage = undefined;
    this.usageKey = undefined;
    const frame = `event: sessions_changed\ndata: {"timestamp":${Math.floor(Date.now() / 1000)}}\n\n`;
    this.broadcast(frame);
  }

  // MARK: Connection handling

  private async handleConnection(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawHeaders = req.rawHeaders;
    let hostCount = 0;
    let originCount = 0;
    let authorizationCount = 0;
    for (let i = 0; i < rawHeaders.length; i += 2) {
      const name = rawHeaders[i]!.toLowerCase();
      if (name === 'host') hostCount++;
      else if (name === 'origin') originCount++;
      else if (name === 'authorization') authorizationCount++;
    }

    const body = await readBody(req).catch(() => undefined);
    if (body === undefined) {
      res.destroy();
      return;
    }
    if (body === null) {
      return this.send(res, errorResponse(413, 'Payload Too Large', 'Request body exceeds 64 KB limit'));
    }

    const { path, query, search } = splitTarget(req.url ?? '/');
    const request: ParsedRequest = {
      method: (req.method ?? 'GET').toUpperCase(),
      path,
      query,
      search,
      headers: req.headers,
      authorizationCount,
      duplicateHostOrOrigin: hostCount > 1 || originCount > 1,
      body,
    };

    // 1. Host and Origin on every request, before anything else.
    if (request.duplicateHostOrOrigin || !isValidHost(req.headers.host, this.port)) {
      return this.send(res, errorResponse(403, 'Forbidden', 'Forbidden: invalid Host header'));
    }
    if (!isValidOrigin(req.headers.origin, this.port)) {
      return this.send(res, errorResponse(403, 'Forbidden', 'Forbidden: invalid Origin header'));
    }

    // 2. Live event stream: token via Bearer header or ?token=.
    if (request.path === '/api/events') {
      if (request.method !== 'GET') return this.send(res, METHOD_NOT_ALLOWED());
      if (!this.isAuthorized(request, true)) {
        return this.send(res, errorResponse(401, 'Unauthorized', 'Unauthorized', WWW_AUTHENTICATE));
      }
      return this.openSSE(res);
    }

    // 3. REST and static routes.
    const response = await this.route(request).catch(() => errorResponse(500, 'Internal Server Error', 'Internal error'));
    return this.send(res, response);
  }

  private send(res: ServerResponse, response: WorkerResponse): void {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(response.status, response.reason, {
      'Content-Type': response.contentType,
      'Content-Length': String(response.body.length),
      Connection: 'close',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': response.csp ?? API_CSP,
      ...response.headers,
    });
    res.end(response.body);
  }

  private openSSE(res: ServerResponse): void {
    res.writeHead(200, 'OK', {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': API_CSP,
    });
    res.write(': connected\n\n');

    const id = this.nextClientId++;
    this.clients.set(id, { res });
    res.on('close', () => this.removeClient(id));
    if (this.clients.size === 1) this.onFirstClient();
  }

  private removeClient(id: number): void {
    if (!this.clients.delete(id)) return;
    if (this.clients.size === 0) this.onLastClient();
  }

  /** Watching and keepalives run only while a browser is connected. */
  private onFirstClient(): void {
    // Changes made while nobody listened were not seen: force a reload on the next read.
    this.needsReload = true;
    this.watcher.start();
    this.heartbeat = setInterval(() => this.broadcast(': keepalive\n\n'), this.config.heartbeatMs ?? DEFAULT_HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  private onLastClient(): void {
    this.watcher.stop();
    this.stopHeartbeat();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
  }

  private broadcast(frame: string): void {
    for (const [id, client] of [...this.clients]) {
      if (client.res.destroyed || client.res.writableLength > MAX_SSE_BUFFER_BYTES) {
        client.res.destroy();
        this.removeClient(id);
        continue;
      }
      client.res.write(frame);
    }
  }

  private isAuthorized(request: ParsedRequest, allowQueryToken: boolean): boolean {
    if (request.authorizationCount <= 1) {
      const bearer = extractBearerToken(request.headers.authorization);
      if (bearer !== undefined && constantTimeEquals(bearer, this.token)) return true;
    }
    if (allowQueryToken) {
      const queryToken = request.query.get('token');
      if (queryToken !== undefined && constantTimeEquals(queryToken, this.token)) return true;
    }
    return false;
  }

  // MARK: Routing

  private async route(request: ParsedRequest): Promise<WorkerResponse> {
    const { method, path } = request;

    // The UI moved from /app to /. The query (?token=) survives; the hash never reaches the server.
    if (path === '/app' || path === '/app/') {
      if (method !== 'GET') return METHOD_NOT_ALLOWED();
      return { status: 301, reason: 'Moved Permanently', contentType: 'text/plain; charset=utf-8', headers: { Location: `/${request.search}` }, body: Buffer.alloc(0) };
    }

    if (path === '/') {
      if (method !== 'GET') return METHOD_NOT_ALLOWED();
      const html = this.webFile('app/index.html');
      if (!html) return errorResponse(503, 'Service Unavailable', 'UI not built: run npm run build');
      return {
        status: 200,
        reason: 'OK',
        contentType: 'text/html; charset=utf-8',
        headers: { 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' },
        csp: UI_CSP,
        body: html,
      };
    }

    if (path.startsWith('/assets/')) {
      if (method !== 'GET') return METHOD_NOT_ALLOWED();
      // Hashed names from Vite; no leading dot, so `..` and dotfiles never match.
      const name = path.slice('/assets/'.length);
      const type = ASSET_TYPES[name.slice(name.lastIndexOf('.'))];
      const body = /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && type
        ? this.webFile(`app/assets/${name}`)
        : undefined;
      if (!body) return errorResponse(404, 'Not Found', 'Asset not found');
      return {
        status: 200,
        reason: 'OK',
        contentType: type,
        headers: { 'Cache-Control': 'public, max-age=31536000, immutable' },
        body,
      };
    }

    if (path.startsWith('/icons/') && path.endsWith('.png')) {
      if (method !== 'GET') return METHOD_NOT_ALLOWED();
      const png = this.iconBytes(path.slice('/icons/'.length, path.length - '.png'.length));
      if (!png) return errorResponse(404, 'Not Found', 'Icon not found');
      return {
        status: 200,
        reason: 'OK',
        contentType: 'image/png',
        headers: { 'Cache-Control': 'public, max-age=86400' },
        body: png,
      };
    }

    if (path === '/api/health') {
      if (method !== 'GET') return METHOD_NOT_ALLOWED();
      return jsonResponse(200, 'OK', { ok: true, version: this.config.version, port: this.port });
    }

    if (path !== '/api' && !path.startsWith('/api/')) {
      return errorResponse(404, 'Not Found', 'Not found');
    }

    if (!this.isAuthorized(request, false)) {
      return errorResponse(401, 'Unauthorized', 'Unauthorized', WWW_AUTHENTICATE);
    }

    switch (path) {
      case '/api/sessions':
        return method === 'GET' ? this.handleListSessions(request) : METHOD_NOT_ALLOWED();
      case '/api/search':
        return method === 'GET' ? this.handleSearch(request) : METHOD_NOT_ALLOWED();
      case '/api/open':
        return method === 'POST' ? this.handleOpen(request) : METHOD_NOT_ALLOWED();
      case '/api/transfer':
        return method === 'POST' ? this.handleTransfer(request) : METHOD_NOT_ALLOWED();
      case '/api/delete':
        return method === 'POST' ? this.handleDelete(request) : METHOD_NOT_ALLOWED();
      case '/api/hide':
        return method === 'POST' ? this.handleHide(request) : METHOD_NOT_ALLOWED();
      case '/api/pin':
        return method === 'POST' ? this.handlePin(request) : METHOD_NOT_ALLOWED();
      case '/api/hidden':
        return method === 'GET' ? this.handleListHidden() : METHOD_NOT_ALLOWED();
      case '/api/unhide':
        return method === 'POST' ? this.handleUnhide(request) : METHOD_NOT_ALLOWED();
      case '/api/quotas':
        return method === 'GET' ? this.handleQuotas() : METHOD_NOT_ALLOWED();
      case '/api/usage':
        return method === 'GET' ? this.handleUsage(request) : METHOD_NOT_ALLOWED();
      case '/api/links':
        return method === 'GET' ? this.handleLinks() : METHOD_NOT_ALLOWED();
      case '/api/notes':
        if (method === 'GET') return jsonResponse(200, 'OK', { notes: this.deps.notes?.list() ?? [] });
        return method === 'POST' ? this.handleAddNote(request) : METHOD_NOT_ALLOWED();
      case '/api/mcp-stats':
        return method === 'GET' ? jsonResponse(200, 'OK', this.deps.mcpStats?.() ?? null) : METHOD_NOT_ALLOWED();
      case '/api/update':
        if (method === 'GET') return this.handleUpdateStatus();
        return method === 'POST' ? this.handleApplyUpdate() : METHOD_NOT_ALLOWED();
      case '/api/settings':
        if (method === 'GET') return this.handleGetSettings();
        return method === 'PUT' ? this.handlePutSettings(request) : METHOD_NOT_ALLOWED();
      default:
        break;
    }

    if (path.startsWith('/api/notes/')) {
      const id = safeDecode(path.slice('/api/notes/'.length));
      if (method === 'DELETE') return this.handleDeleteNote(id);
      return method === 'PUT' ? this.handleEditNote(request, id) : METHOD_NOT_ALLOWED();
    }

    if (path.startsWith('/api/sessions/')) {
      if (method !== 'GET') return METHOD_NOT_ALLOWED();
      return this.handleGetSession(safeDecode(path.slice('/api/sessions/'.length)));
    }

    return errorResponse(404, 'Not Found', 'API endpoint not found');
  }

  /** Reads a file under `web/` once. Callers pass only fixed or validated relative paths. */
  private webFile(relative: string): Buffer | undefined {
    if (!this.webFileCache.has(relative)) {
      try {
        this.webFileCache.set(relative, readFileSync(join(this.webDir, relative)));
      } catch {
        this.webFileCache.set(relative, null);
      }
    }
    return this.webFileCache.get(relative) ?? undefined;
  }

  /** Only `[A-Za-z0-9_-]` names are looked up, so a request cannot reach another file. */
  private iconBytes(requested: string): Buffer | undefined {
    if (!/^[A-Za-z0-9_-]+$/.test(requested)) return undefined;
    const name = requested;
    if (!this.iconCache.has(name)) {
      try {
        this.iconCache.set(name, readFileSync(join(this.webDir, 'icons', `${name}.png`)));
      } catch {
        this.iconCache.set(name, null);
      }
    }
    return this.iconCache.get(name) ?? undefined;
  }

  /** `loadSnapshot`: consumes the reload flag, so the flag applies to one read only. */
  private async loadSnapshot(): Promise<SessionSnapshot> {
    const force = this.consumeNeedsReload();
    const snapshot = await this.deps.cache.snapshot(force);
    return { ...snapshot, sessions: visibleSessions(snapshot.sessions, this.deps.settings.read()) };
  }

  /** Quotas of the enabled agents only (installed-tool detection knows about disabled ones too). */
  private loadQuotas(sessions: Session[]): ProviderQuota[] {
    const off = new Set<string>(this.deps.settings.read().disabledTools);
    return this.deps.quotas.loadAll(sessions).filter((q) => !off.has(q.tool));
  }

  private consumeNeedsReload(): boolean {
    const flag = this.needsReload;
    this.needsReload = false;
    return flag;
  }

  // MARK: Handlers

  private async handleListSessions(request: ParsedRequest): Promise<WorkerResponse> {
    const snapshot = await this.loadSnapshot();
    const titles = snapshot.titles;
    // Sessions with no visible messages stay readable by id (GET /api/sessions/{id}) but are not listed.
    const sessions = snapshot.sessions.filter((s) => s.visibleMessageCount > 0);
    const rawTool = (request.query.get('tool') ?? '').trim().toLowerCase();
    const query = (request.query.get('q') ?? '').trim();
    const limit = Math.min(Math.max(parseQueryInt(request.query.get('limit'), 100), 1), 500);
    const terms = splitTerms(query);

    // Tool counts reflect the query, before the tool chip filter.
    const queryFiltered = terms.length === 0
      ? sessions
      : sessions.filter((s) => sessionMatchesTerms(s, titles.displayTitle(s), terms));

    const counts = new Map<AITool, number>();
    for (const s of queryFiltered) counts.set(s.tool, (counts.get(s.tool) ?? 0) + 1);
    const tools = AI_TOOLS.filter((tool) => (counts.get(tool) ?? 0) > 0)
      .map((tool) => ({ id: tool, name: toolName(tool), count: counts.get(tool) ?? 0 }));

    let filtered: Session[];
    if (rawTool === '') filtered = queryFiltered;
    else if (isAITool(rawTool)) filtered = queryFiltered.filter((s) => s.tool === rawTool);
    else filtered = [];

    const sorted = [...filtered].sort((lhs, rhs) => {
      const lPin = titles.isPinned(lhs.id);
      const rPin = titles.isPinned(rhs.id);
      if (lPin !== rPin) return lPin ? -1 : 1;
      return rhs.modified.getTime() - lhs.modified.getTime();
    });

    const items = sorted.slice(0, limit).map((s) => ({
      id: s.id,
      sessionId: s.sessionId,
      tool: s.tool,
      toolName: toolName(s.tool),
      origin: s.origin,
      title: titles.displayTitle(s),
      cwd: s.cwd,
      cwdShort: shortPath(s.cwd, this.config.homeDir),
      modified: epochSeconds(s.modified),
      modifiedIso: modifiedIso(s.modified),
      createdIso: createdIso(s),
      messageCount: s.visibleMessageCount,
      canDelete: canDelete(s),
      isPinned: titles.isPinned(s.id),
      canResume: this.deps.resume.canResume(s),
      transferTargets: this.transferTargetDTOs(s),
    }));

    // Windows removes session files permanently (actions.ts trashOrRemoveSession); the UI words Delete to match.
    return jsonResponse(200, 'OK', {
      sessions: items,
      tools,
      hiddenCount: titles.hidden.size,
      deleteMovesToTrash: currentPlatform() !== 'windows',
    });
  }

  private async handleSearch(request: ParsedRequest): Promise<WorkerResponse> {
    const rawQuery = (request.query.get('q') ?? '').trim();
    const rawTool = (request.query.get('tool') ?? '').trim().toLowerCase();
    const limit = Math.min(Math.max(parseQueryInt(request.query.get('limit'), 25), 1), 100);
    const offset = Math.max(parseQueryInt(request.query.get('offset'), 0), 0);
    // Same words as sessions_search (stopwords, Turkish folding, suffix stems), so both surfaces agree.
    const terms = normalizeTerms(rawQuery);

    if (terms.length === 0) return jsonResponse(200, 'OK', { query: rawQuery, hits: [], total: 0 });

    let toolFilter: AITool | undefined;
    if (rawTool !== '') {
      if (!isAITool(rawTool)) return jsonResponse(200, 'OK', { query: rawQuery, hits: [], total: 0 });
      toolFilter = rawTool;
    }

    const snapshot = await this.loadSnapshot();
    const titles = snapshot.titles;
    const sessions = snapshot.sessions.filter((s) => s.visibleMessageCount > 0);
    // With the index, only its candidates are scanned in memory (snippets stay in-memory, so redaction applies).
    const ranks = indexRanks(this.deps.search, terms)?.ranks;
    const pool = ranks === undefined ? sessions : sessions.filter((s) => ranks.has(searchKey(s)));

    const scored: Array<{ score: number; modified: number; hit: Record<string, unknown> }> = [];
    for (const s of pool) {
      if (toolFilter !== undefined && s.tool !== toolFilter) continue;

      const displayTitle = titles.displayTitle(s);
      const visible = s.messages.filter((m) => !m.isInjected);
      const titleLower = fold(displayTitle);
      const cwdLower = fold(s.cwd);
      const idLower = fold(s.sessionId);

      // matchedTerms is a Set, but terms.length counts duplicates.
      const matchedTerms = new Set<string>();
      let score = 0;
      for (const term of terms) {
        if (containsTerm(titleLower, term)) {
          matchedTerms.add(term);
          score += 6;
        } else if (containsTerm(cwdLower, term) || containsTerm(idLower, term)) {
          matchedTerms.add(term);
          score += 3;
        }
      }

      let bestMsgIndex: number | undefined;
      let bestMsgScore = 0;
      let bestMsgText = '';
      visible.forEach((msg, idx) => {
        const lower = fold(msg.text);
        let msgHits = 0;
        for (const term of terms) {
          if (containsTerm(lower, term)) {
            matchedTerms.add(term);
            msgHits++;
          }
        }
        if (msgHits > bestMsgScore) {
          bestMsgScore = msgHits;
          bestMsgIndex = idx;
          bestMsgText = redact(msg.text);
        }
      });

      if (ranks !== undefined) {
        score = ranks.get(searchKey(s)) ?? 0;
      } else {
        if (matchedTerms.size !== terms.length) continue;
        score += bestMsgScore * 4;
      }

      const snippet = bestMsgIndex !== undefined
        ? extractSnippet(bestMsgText, terms, 190)
        : '(matched title/folder)';

      scored.push({
        score,
        modified: s.modified.getTime(),
        hit: {
          id: s.id,
          sessionId: s.sessionId,
          tool: s.tool,
          toolName: toolName(s.tool),
          title: displayTitle,
          cwdShort: shortPath(s.cwd, this.config.homeDir),
          modifiedIso: modifiedIso(s.modified),
          messageCount: s.visibleMessageCount,
          isPinned: titles.isPinned(s.id),
          matchedIndex: bestMsgIndex ?? null,
          snippet,
        },
      });
    }

    scored.sort((lhs, rhs) => (lhs.score !== rhs.score ? rhs.score - lhs.score : rhs.modified - lhs.modified));
    return jsonResponse(200, 'OK', {
      query: rawQuery,
      hits: scored.slice(offset, offset + limit).map((entry) => entry.hit),
      total: scored.length,
    });
  }

  private async handleGetSession(id: string): Promise<WorkerResponse> {
    const notFound = errorResponse(404, 'Not Found', 'Session not found');
    if (id === '') return notFound;
    const { sessions, titles } = await this.loadSnapshot();
    const session = sessions.find((s) => s.id === id);
    if (!session) return notFound;

    return jsonResponse(200, 'OK', {
      session: {
        id: session.id,
        sessionId: session.sessionId,
        tool: session.tool,
        toolName: toolName(session.tool),
        origin: session.origin,
        title: titles.displayTitle(session),
        cwd: session.cwd,
        cwdShort: shortPath(session.cwd, this.config.homeDir),
        modifiedIso: modifiedIso(session.modified),
        canDelete: canDelete(session),
        canResume: this.deps.resume.canResume(session),
        resumeLabel: this.deps.resume.label(session),
        ...this.terminalDTO(),
        transferTargets: this.transferTargetDTOs(session),
        messages: session.messages,
        telemetry: this.deps.telemetry(session),
      },
    });
  }

  /** The macOS terminals to offer (id and name), and the one a plain Resume uses (null when there are none). */
  private terminalDTO(): { terminals: TerminalOption[]; terminal: TerminalApp | null } {
    return {
      terminals: (this.deps.terminals?.installed() ?? []).map((id) => ({ id, name: TERMINAL_APP_DISPLAY_NAMES[id] })),
      terminal: this.deps.terminals?.current() ?? null,
    };
  }

  private async handleOpen(request: ParsedRequest): Promise<WorkerResponse> {
    // Strict: only `session` and `terminal` are read. Extra fields such as `command` are ignored.
    const parsed = parseJSON(request.body);
    const obj = parsed.ok && isObject(parsed.value) ? parsed.value : undefined;
    const session = obj ? optionalString(obj, 'session') : 'invalid';
    const terminal = obj ? optionalString(obj, 'terminal') : 'invalid';
    if (session === 'invalid' || terminal === 'invalid' || session === undefined) {
      return errorResponse(400, 'Bad Request', 'Invalid JSON body: expected {"session":"<id>","terminal"?:"<app>"}');
    }
    // A fixed enum, and only apps that are installed: the client never sends a path or a command.
    let chosen: TerminalApp | undefined;
    if (terminal !== undefined) {
      if (!isTerminalApp(terminal) || !(this.deps.terminals?.installed() ?? []).includes(terminal)) {
        return errorResponse(400, 'Bad Request', 'Terminal is not an installed terminal app');
      }
      chosen = terminal;
    }
    const sessionId = session.trim();
    if (sessionId === '') return errorResponse(400, 'Bad Request', 'Missing session id');

    const snapshot = await this.loadSnapshot();
    const match = snapshot.sessions.find((s) => s.id === sessionId);
    if (!match) return errorResponse(404, 'Not Found', 'Session not found');

    try {
      const result = await this.deps.actions.open(
        match, snapshot.titles.displayTitle(match), chosen ?? this.deps.terminals?.current(),
      );
      // The terminal the user picked becomes the default for the next Resume.
      if (chosen !== undefined) this.deps.settings.update({ terminal: chosen });
      return jsonResponse(200, 'OK', { ok: true, message: result.message });
    } catch (error) {
      return errorResponse(422, 'Unprocessable Entity', errorMessage(error));
    }
  }

  private async handleTransfer(request: ParsedRequest): Promise<WorkerResponse> {
    // Strict: only `session` and `target` are read.
    const parsed = parseJSON(request.body);
    const obj = parsed.ok && isObject(parsed.value) ? parsed.value : undefined;
    const session = obj ? optionalString(obj, 'session') : 'invalid';
    const target = obj ? optionalString(obj, 'target') : 'invalid';
    if (session === 'invalid' || target === 'invalid' || session === undefined || target === undefined) {
      return errorResponse(400, 'Bad Request', 'Invalid JSON body: expected {"session":"<id>","target":"<tool>"}');
    }
    // Fixed allowlist for the target agent.
    if (!isAITool(target)) return errorResponse(400, 'Bad Request', 'Invalid target agent');

    const sessionId = session.trim();
    if (sessionId === '') return errorResponse(400, 'Bad Request', 'Missing session id');

    const snapshot = await this.loadSnapshot();
    const match = snapshot.sessions.find((s) => s.id === sessionId);
    if (!match) return errorResponse(404, 'Not Found', 'Session not found');
    if (target === match.tool) {
      return errorResponse(400, 'Bad Request', 'Target agent must differ from source session agent');
    }

    try {
      const result = await this.deps.actions.transfer(match, target);
      return jsonResponse(200, 'OK', {
        ok: true,
        message: result.message,
        clipboardMarkdown: result.clipboardMarkdown ?? null,
      });
    } catch (error) {
      return errorResponse(422, 'Unprocessable Entity', errorMessage(error));
    }
  }

  private async handleDelete(request: ParsedRequest): Promise<WorkerResponse> {
    // Strict: only session IDs. Path and command fields are ignored.
    const requestedIds = parseIdPayload(request.body);
    if (requestedIds === 'invalid') {
      return errorResponse(400, 'Bad Request', 'Invalid JSON body: expected {"session":"<id>"} or {"sessions":["<id>"]}');
    }
    if (requestedIds.length === 0) return errorResponse(400, 'Bad Request', 'Missing session id(s)');
    if (requestedIds.length > 200) {
      return errorResponse(400, 'Bad Request', 'Too many sessions in one delete request (max 200)');
    }

    const { sessions } = await this.loadSnapshot();
    const byId = firstById(sessions);
    const matched = requestedIds.map((id) => byId.get(id)).filter((s): s is Session => s !== undefined);
    if (matched.length === 0) return errorResponse(404, 'Not Found', 'Session not found');

    const single = matched[0];
    if (requestedIds.length === 1 && single !== undefined && !canDelete(single)) {
      return errorResponse(
        409,
        'Conflict',
        `This ${toolName(single.tool)} session lives in a shared database and cannot be deleted. Hide it instead.`,
      );
    }

    const deletedIds: string[] = [];
    const skippedIds: string[] = [];
    let usedTrash = false;
    let lastError: string | undefined;
    for (const session of matched) {
      if (!canDelete(session)) {
        skippedIds.push(session.id);
        continue;
      }
      try {
        const result = await this.deps.actions.delete(session);
        deletedIds.push(session.id);
        if (result.trashed) usedTrash = true;
      } catch (error) {
        skippedIds.push(session.id);
        lastError = errorMessage(error);
      }
    }

    if (deletedIds.length === 0) {
      return errorResponse(422, 'Unprocessable Entity', lastError ?? 'None of the selected sessions can be deleted.');
    }

    this.deps.titles.removeSessionStates(deletedIds);
    this.notifySessionsChanged();

    const count = deletedIds.length;
    const verb = usedTrash ? 'Moved' : 'Deleted';
    const suffix = usedTrash ? ' to Trash' : '';
    const skippedNote = skippedIds.length === 0 ? '' : ` (${skippedIds.length} shared/locked skipped)`;
    return jsonResponse(200, 'OK', {
      ok: true,
      deleted: count,
      deletedIds,
      skippedIds,
      trashed: usedTrash,
      message: `${verb} ${count} session${count === 1 ? '' : 's'}${suffix}${skippedNote}`,
    });
  }

  private async handleHide(request: ParsedRequest): Promise<WorkerResponse> {
    const requestedIds = parseIdPayload(request.body);
    if (requestedIds === 'invalid') {
      return errorResponse(400, 'Bad Request', 'Invalid JSON body: expected {"session":"<id>"} or {"sessions":["<id>"]}');
    }
    if (requestedIds.length === 0) return errorResponse(400, 'Bad Request', 'Missing session id(s)');
    if (requestedIds.length > 500) {
      return errorResponse(400, 'Bad Request', 'Too many sessions in one hide request (max 500)');
    }

    const { sessions } = await this.loadSnapshot();
    const visibleIds = new Set(sessions.map((s) => s.id));
    const matchedIds = requestedIds.filter((id) => visibleIds.has(id));
    if (matchedIds.length === 0) return errorResponse(404, 'Not Found', 'Session not found');

    try {
      this.deps.titles.setHidden(true, matchedIds);
    } catch (error) {
      return errorResponse(500, 'Internal Server Error', `Failed to persist hidden sessions: ${errorMessage(error)}`);
    }

    this.notifySessionsChanged();
    const count = matchedIds.length;
    return jsonResponse(200, 'OK', {
      ok: true,
      hidden: count,
      hiddenIds: matchedIds,
      message: `Hidden ${count} session${count === 1 ? '' : 's'}`,
    });
  }

  /** Body: `{"sessions":["<id>"],"pinned":true|false}` (`session` also accepted). Visible sessions only. */
  private async handlePin(request: ParsedRequest): Promise<WorkerResponse> {
    const parsed = parseJSON(request.body);
    if (!parsed.ok || !isObject(parsed.value) || typeof parsed.value.pinned !== 'boolean') {
      return errorResponse(400, 'Bad Request', 'Invalid JSON body: expected {"sessions":["<id>"],"pinned":true|false}');
    }
    const pinned = parsed.value.pinned;
    const requestedIds = parseIdPayload(request.body);
    if (requestedIds === 'invalid') return errorResponse(400, 'Bad Request', 'Invalid session ids');
    if (requestedIds.length === 0) return errorResponse(400, 'Bad Request', 'Missing session id(s)');
    if (requestedIds.length > 500) {
      return errorResponse(400, 'Bad Request', 'Too many sessions in one pin request (max 500)');
    }

    const { sessions } = await this.loadSnapshot();
    const visibleIds = new Set(sessions.map((s) => s.id));
    const matchedIds = requestedIds.filter((id) => visibleIds.has(id));
    if (matchedIds.length === 0) return errorResponse(404, 'Not Found', 'Session not found');

    let changed: number;
    try {
      changed = this.deps.titles.setPinned(pinned, matchedIds);
    } catch (error) {
      return errorResponse(500, 'Internal Server Error', `Failed to persist pins: ${errorMessage(error)}`);
    }

    if (changed > 0) this.notifySessionsChanged();
    const message = `${pinned ? 'Pinned' : 'Unpinned'} ${changed} session${changed === 1 ? '' : 's'}`;
    return jsonResponse(200, 'OK', { ok: true, pinned, changed, pinnedIds: matchedIds, message });
  }

  private async handleListHidden(): Promise<WorkerResponse> {
    const force = this.consumeNeedsReload();
    const { sessions: allSessions, titles } = await this.deps.cache.allSessionsSnapshot(force);
    const byId = firstById(allSessions);
    const visibleIds = new Set(visibleSessions(allSessions, this.deps.settings.read()).map((s) => s.id));

    const items: Array<Record<string, unknown> & { tool: string; title: string; modifiedIso: string }> = [];
    const counts = new Map<AITool, number>();

    for (const id of [...titles.hidden].sort()) {
      const s = byId.get(id);
      if (s) {
        if (!visibleIds.has(s.id)) continue;
        counts.set(s.tool, (counts.get(s.tool) ?? 0) + 1);
        items.push({
          id: s.id,
          sessionId: s.sessionId,
          tool: s.tool,
          toolName: toolName(s.tool),
          title: titles.displayTitle(s),
          cwdShort: shortPath(s.cwd, this.config.homeDir),
          modifiedIso: modifiedIso(s.modified),
          messageCount: s.visibleMessageCount,
          canDelete: canDelete(s),
        });
        continue;
      }
      // Orphaned hidden ID: its session file is gone.
      const prefix = toolPrefix(id);
      const parsedTool = isAITool(prefix) ? prefix : undefined;
      if (parsedTool) counts.set(parsedTool, (counts.get(parsedTool) ?? 0) + 1);
      items.push({
        id,
        sessionId: id,
        tool: parsedTool ?? 'other',
        toolName: parsedTool ? toolName(parsedTool) : 'Other',
        title: titles.custom.get(id) ?? titles.generated.get(id) ?? id,
        cwdShort: '',
        modifiedIso: '',
        messageCount: 0,
        canDelete: false,
      });
    }

    items.sort((lhs, rhs) => {
      if (lhs.modifiedIso !== rhs.modifiedIso) return lhs.modifiedIso > rhs.modifiedIso ? -1 : 1;
      return lhs.title.toLowerCase().localeCompare(rhs.title.toLowerCase());
    });

    const tools = AI_TOOLS.filter((tool) => (counts.get(tool) ?? 0) > 0)
      .map((tool) => ({ id: tool, name: toolName(tool), count: counts.get(tool) ?? 0 }));
    return jsonResponse(200, 'OK', { sessions: items, tools, total: items.length });
  }

  private async handleUnhide(request: ParsedRequest): Promise<WorkerResponse> {
    const parsed = parseJSON(request.body);
    const obj = parsed.ok && isObject(parsed.value) ? parsed.value : undefined;
    if (!obj) return errorResponse(400, 'Bad Request', 'Invalid JSON body');
    const session = optionalString(obj, 'session');
    const sessions = optionalStringArray(obj, 'sessions');
    const tool = optionalString(obj, 'tool');
    const all = obj.all === undefined || obj.all === null ? undefined : typeof obj.all === 'boolean' ? obj.all : 'invalid';
    if (session === 'invalid' || sessions === 'invalid' || tool === 'invalid' || all === 'invalid') {
      return errorResponse(400, 'Bad Request', 'Invalid JSON body');
    }

    let restored: number;
    try {
      if (all === true) {
        restored = this.deps.titles.unhideAll();
      } else if (tool !== undefined && tool.trim() !== '') {
        const rawTool = tool.trim();
        if (!isAITool(rawTool)) return errorResponse(400, 'Bad Request', 'Invalid tool id');
        const { sessions: allSessions, titles } = await this.deps.cache.allSessionsSnapshot(false);
        const byId = firstById(allSessions);
        const matchingIds = [...titles.hidden].filter((id) => {
          const s = byId.get(id);
          if (s) return s.tool === rawTool;
          return id.startsWith(`${rawTool}:`);
        });
        restored = this.deps.titles.setHidden(false, matchingIds);
      } else {
        const ids: string[] = [];
        const single = session?.trim();
        if (single) ids.push(single);
        for (const raw of sessions ?? []) {
          const id = raw.trim();
          if (id !== '') ids.push(id);
        }
        if (ids.length === 0) {
          return errorResponse(400, 'Bad Request', 'Specify session, sessions, tool, or all:true');
        }
        restored = this.deps.titles.setHidden(false, ids);
      }
    } catch (error) {
      return errorResponse(500, 'Internal Server Error', `Failed to restore hidden sessions: ${errorMessage(error)}`);
    }

    if (restored > 0) this.notifySessionsChanged();
    const message = restored === 0
      ? 'No hidden sessions were restored'
      : `Restored ${restored} hidden session${restored === 1 ? '' : 's'}`;
    return jsonResponse(200, 'OK', { ok: true, restored, message });
  }

  /** Chats connected by a transfer or a SessionMem read. Built from the same visible list as /api/sessions. */
  private async handleLinks(): Promise<WorkerResponse> {
    const { sessions, titles } = await this.loadSnapshot();
    const links = sessionLinks(sessions);
    const byId = new Map(sessions.map((s) => [s.id, s] as const));
    const linked = new Set(links.flatMap((l) => [l.from, l.to]));
    const items = [...linked].flatMap((id) => {
      const s = byId.get(id);
      return s === undefined ? [] : [{
        id: s.id,
        title: titles.displayTitle(s),
        tool: s.tool,
        toolName: toolName(s.tool),
        updatedAt: epochSeconds(s.modified),
      }];
    });
    return jsonResponse(200, 'OK', { links, sessions: items });
  }

  /** Settings plus the agents to list: installed, has sessions, or already disabled (so it can be turned back on). */
  private handleAddNote(request: ParsedRequest): WorkerResponse {
    const notes = this.deps.notes;
    if (!notes) return errorResponse(404, 'Not Found', 'Notes are not available');
    const parsed = parseJSON(request.body);
    if (!parsed.ok) return errorResponse(400, 'Bad Request', 'Invalid JSON body');
    const checked = validateNoteInput(parsed.value);
    if (!checked.ok) return errorResponse(400, 'Bad Request', checked.error);
    const res = notes.add(checked.value);
    return res.ok ? jsonResponse(200, 'OK', { ok: true, note: res.note }) : errorResponse(400, 'Bad Request', res.error);
  }

  private handleEditNote(request: ParsedRequest, id: string): WorkerResponse {
    const notes = this.deps.notes;
    if (!notes) return errorResponse(404, 'Not Found', 'Notes are not available');
    const parsed = parseJSON(request.body);
    if (!parsed.ok || typeof parsed.value !== 'object' || parsed.value === null) return errorResponse(400, 'Bad Request', 'Invalid JSON body');
    const res = notes.edit(id, (parsed.value as { text?: unknown }).text);
    if (res.ok) return jsonResponse(200, 'OK', { ok: true, note: res.note });
    return res.error.startsWith('Note not found') ? errorResponse(404, 'Not Found', res.error) : errorResponse(400, 'Bad Request', res.error);
  }

  private handleDeleteNote(id: string): WorkerResponse {
    const notes = this.deps.notes;
    if (!notes) return errorResponse(404, 'Not Found', 'Notes are not available');
    return notes.remove(id) ? jsonResponse(200, 'OK', { ok: true }) : errorResponse(404, 'Not Found', 'Note not found');
  }

  private async handleUpdateStatus(): Promise<WorkerResponse> {
    const update = this.deps.update;
    if (!update) return jsonResponse(200, 'OK', { current: this.config.version, latest: null, available: false, canApply: false });
    return jsonResponse(200, 'OK', await update.status());
  }

  /** Takes no input: always the registry's latest release, verified against its checksum. */
  private async handleApplyUpdate(): Promise<WorkerResponse> {
    const update = this.deps.update;
    if (!update) return errorResponse(404, 'Not Found', 'Updates are not available');
    if (this.updating) return errorResponse(409, 'Conflict', 'An update is already running');
    this.updating = true;
    try {
      const version = await update.apply();
      setTimeout(() => update.restart(), 300);
      return jsonResponse(200, 'OK', { ok: true, version });
    } catch (error) {
      return errorResponse(500, 'Internal Server Error', error instanceof Error ? error.message : 'Update failed');
    } finally {
      this.updating = false;
    }
  }

  private async handleGetSettings(): Promise<WorkerResponse> {
    const prefs = this.deps.settings.read();
    const { sessions, titles } = await this.deps.cache.allSessionsSnapshot(this.consumeNeedsReload());
    const counts = new Map<AITool, number>();
    for (const s of visibleSessions(sessions, { ...prefs, disabledTools: [] })) {
      if (titles.hidden.has(s.id)) continue;
      counts.set(s.tool, (counts.get(s.tool) ?? 0) + 1);
    }
    const installed = new Set<AITool>(this.deps.installedTools?.() ?? []);
    const off = new Set<string>(prefs.disabledTools);
    const agents = AI_TOOLS.filter((tool) => installed.has(tool) || (counts.get(tool) ?? 0) > 0 || off.has(tool))
      .map((tool) => ({ id: tool, name: toolName(tool), count: counts.get(tool) ?? 0 }));
    return jsonResponse(200, 'OK', { settings: prefs, agents, ...this.terminalDTO() });
  }

  private async handlePutSettings(request: ParsedRequest): Promise<WorkerResponse> {
    const parsed = parseJSON(request.body);
    if (!parsed.ok) return errorResponse(400, 'Bad Request', 'Invalid JSON body');
    const checked = validateSettingsPatch(parsed.value);
    if (!checked.ok) return errorResponse(400, 'Bad Request', checked.error);

    let saved: Settings;
    try {
      saved = this.deps.settings.update(checked.patch);
    } catch (error) {
      return errorResponse(500, 'Internal Server Error', `Failed to save settings: ${errorMessage(error)}`);
    }
    // Session lists, quotas and usage depend on the agent and duplicate settings: reload and tell open browsers.
    this.notifySessionsChanged();
    return jsonResponse(200, 'OK', { ok: true, settings: saved });
  }

  private async handleQuotas(): Promise<WorkerResponse> {
    const { sessions } = await this.loadSnapshot();
    const quotas = this.loadQuotas(sessions);
    const usage = await this.cachedUsageSnapshot(30, '', undefined);
    return jsonResponse(200, 'OK', { quotas: this.deps.quotas.filterToTokenSpenders(quotas, usage.providers) });
  }

  private async handleUsage(request: ParsedRequest): Promise<WorkerResponse> {
    const days = Math.min(Math.max(parseQueryInt(request.query.get('days'), 30), 7), 90);
    const rawTool = (request.query.get('tool') ?? '').trim().toLowerCase();
    let toolFilter: AITool | undefined;
    if (rawTool !== '') {
      if (!isAITool(rawTool)) return errorResponse(400, 'Bad Request', 'Invalid tool filter');
      toolFilter = rawTool;
    }
    return jsonResponse(200, 'OK', await this.cachedUsageSnapshot(days, rawTool, toolFilter));
  }

  /** 30 s cache shared by /api/usage and the /api/quotas token-spender filter. */
  private async cachedUsageSnapshot(days: number, rawTool: string, toolFilter: AITool | undefined): Promise<UsageAnalyticsSnapshot> {
    const key = `${days}:${rawTool}`;
    const now = new Date();
    if (
      !this.needsReload
      && this.usage !== undefined
      && this.usageKey === key
      && now.getTime() - this.usageAt < USAGE_CACHE_MS
    ) {
      return this.usage;
    }

    const { sessions } = await this.loadSnapshot();
    const quotas = this.loadQuotas(sessions);
    const snapshot = this.deps.usage.build({ sessions, quotas, days, toolFilter, now });
    this.usageKey = key;
    this.usageAt = now.getTime();
    this.usage = snapshot;
    return snapshot;
  }

  private transferTargetDTOs(session: Session): Array<{ id: AITool; name: string }> {
    const off = new Set<string>(this.deps.settings.read().disabledTools);
    return this.deps.transferTargets(session.tool)
      .filter((tool) => !off.has(tool))
      .map((tool) => ({ id: tool, name: toolName(tool) }));
  }
}

/** `SessionsMutationRequestDTO.normalizedIds`: trimmed, non-empty, de-duplicated, order kept. */
function parseIdPayload(body: Buffer): string[] | 'invalid' {
  const parsed = parseJSON(body);
  if (!parsed.ok || !isObject(parsed.value)) return 'invalid';
  const session = optionalString(parsed.value, 'session');
  const sessions = optionalStringArray(parsed.value, 'sessions');
  if (session === 'invalid' || sessions === 'invalid') return 'invalid';

  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string): void => {
    const id = raw.trim();
    if (id !== '' && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  };
  if (session !== undefined) add(session);
  for (const raw of sessions ?? []) add(raw);
  return out;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
