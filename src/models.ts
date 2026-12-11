// Core data model and the JSON DTOs of the worker.
// Erasable TS only (no enum/namespace/parameter properties): node runs this file directly.
//
// JSON encoding rules (must match byte-for-byte in field names and shapes):
// - Worker responses use `encodeJSONResponse`: JSONEncoder with sortedKeys + withoutEscapingSlashes.
//   No dateEncodingStrategy is set there, so every Date sent over HTTP is pre-formatted by hand:
//     * `modifiedIso`: ISO8601DateFormatter with .withInternetDateTime, i.e. UTC, whole seconds,
//       no fractional part, e.g. "2026-12-11T01:07:00Z". Distant past (unknown) becomes "".
//     * `modified` (sessions list only): Unix epoch seconds as a number. Distant past becomes 0.
//     * ProviderQuota.updatedAt / QuotaWindow.resetsAt: Unix epoch seconds (Double), nullable.
// - Synthesized Codable (encodeIfPresent) OMITS keys whose optional value is nil. Hand-written
//   encode(to:) with encodeNil emits `null`. The type comments say which one applies.
// - WorkerStateFile (worker.json) uses dateEncodingStrategy = .iso8601 and prettyPrinted+sortedKeys.
// - MCP responses are JSON-RPC built with JSONSerialization (no Codable structs); see src/mcp.ts.

// MARK: - AITool

/** Raw values of `AITool`, in `CaseIterable` declaration order. */
export const AITool = {
  claude: 'claude',
  codex: 'codex',
  gemini: 'gemini', // displayed as "Antigravity": covers Antigravity app/CLI and Gemini CLI
  openbot: 'openbot',
  copilot: 'copilot',
  opencode: 'opencode',
  qwen: 'qwen',
  ollama: 'ollama',
  cursor: 'cursor',
  pi: 'pi',
  hermes: 'hermes',
  goose: 'goose',
} as const;

export type AITool = (typeof AITool)[keyof typeof AITool];

export const AI_TOOLS: readonly AITool[] = [
  'claude', 'codex', 'gemini', 'openbot', 'copilot', 'opencode',
  'qwen', 'ollama', 'cursor', 'pi', 'hermes', 'goose',
];

export interface AIToolInfo {
  readonly displayName: string;
  readonly subtitle: string;
  readonly cliBinaryNames: readonly string[];
}

export const AI_TOOL_INFO: Readonly<Record<AITool, AIToolInfo>> = {
  claude: { displayName: 'Claude', subtitle: 'Claude Code CLI & Desktop', cliBinaryNames: ['claude'] },
  codex: { displayName: 'Codex', subtitle: 'OpenAI Codex CLI & ChatGPT Desktop', cliBinaryNames: ['codex'] },
  gemini: { displayName: 'Antigravity', subtitle: 'Antigravity & Gemini CLI', cliBinaryNames: ['agy', 'gemini'] },
  openbot: { displayName: 'OpenBot', subtitle: 'OpenBot Desktop Agent', cliBinaryNames: [] },
  copilot: { displayName: 'Copilot', subtitle: 'GitHub Copilot & VS Code Chat', cliBinaryNames: ['copilot'] },
  opencode: { displayName: 'OpenCode', subtitle: 'OpenCode Terminal Agent', cliBinaryNames: ['opencode'] },
  qwen: { displayName: 'Qwen', subtitle: 'Qwen Code CLI', cliBinaryNames: ['qwen'] },
  ollama: { displayName: 'Ollama', subtitle: 'Ollama Desktop Chat', cliBinaryNames: ['ollama'] },
  cursor: { displayName: 'Cursor', subtitle: 'Cursor IDE & Agent', cliBinaryNames: ['cursor-agent', 'cursor'] },
  pi: { displayName: 'Pi', subtitle: 'Pi Coding Agent', cliBinaryNames: ['pi'] },
  hermes: { displayName: 'Hermes', subtitle: 'Hermes Agent', cliBinaryNames: ['hermes'] },
  goose: { displayName: 'Goose', subtitle: 'Goose Developer Agent', cliBinaryNames: ['goose'] },
};

export const SessionOrigin = {
  standard: 'standard',
  antigravityApp: 'antigravityApp',
  antigravityCLI: 'antigravityCLI',
  antigravityHistory: 'antigravityHistory',
  geminiCLI: 'geminiCLI',
  openbotDB: 'openbotDB',
  opencodeDB: 'opencodeDB',
  opencodeJSON: 'opencodeJSON',
  copilotCLI: 'copilotCLI',
  copilotVSCode: 'copilotVSCode',
  qwenCLI: 'qwenCLI',
  ollamaDB: 'ollamaDB',
  cursorTranscript: 'cursorTranscript',
  cursorDB: 'cursorDB',
  piCLI: 'piCLI',
  hermesDB: 'hermesDB',
  hermesFile: 'hermesFile',
  gooseDB: 'gooseDB',
  gooseFile: 'gooseFile',
} as const;

export type SessionOrigin = (typeof SessionOrigin)[keyof typeof SessionOrigin];

export const TitleSource = {
  custom: 'custom',
  ai: 'ai',
  native: 'native',
  heuristic: 'heuristic',
  empty: 'empty',
} as const;

export type TitleSource = (typeof TitleSource)[keyof typeof TitleSource];

/** `TerminalApp` raw values, in `CaseIterable` order. */
export const TerminalApp = {
  terminal: 'terminal',
  ghostty: 'ghostty',
  cmux: 'cmux',
  iterm2: 'iterm2',
  warp: 'warp',
  kitty: 'kitty',
  wezterm: 'wezterm',
  alacritty: 'alacritty',
} as const;

export type TerminalApp = (typeof TerminalApp)[keyof typeof TerminalApp];

export const TERMINAL_APP_DISPLAY_NAMES: Readonly<Record<TerminalApp, string>> = {
  terminal: 'Terminal',
  ghostty: 'Ghostty',
  cmux: 'cmux',
  iterm2: 'iTerm2',
  warp: 'Warp',
  kitty: 'Kitty',
  wezterm: 'WezTerm',
  alacritty: 'Alacritty',
};

export function isTerminalApp(value: unknown): value is TerminalApp {
  return typeof value === 'string' && Object.hasOwn(TERMINAL_APP_DISPLAY_NAMES, value);
}

/** An installed terminal app offered for Resume (macOS). */
export interface TerminalOption {
  id: TerminalApp;
  name: string;
}

// MARK: - Session model

/** `distantPast`: the mtime of a session whose time is unknown. */
export const DISTANT_PAST: Date = new Date(-8_640_000_000_000_000);

/** `Message` (Codable, synthesized: all four keys are always present). */
export interface Message {
  id: number;
  role: string;
  text: string;
  isInjected: boolean;
}

/**
 * `Session` (not Codable; never sent as-is). `id` is `tool:origin:sessionId`, unique even when
 * session IDs repeat across folders. Never key a Map by `sessionId` alone.
 */
export interface Session {
  id: string;
  sessionId: string;
  tool: AITool;
  origin: SessionOrigin;
  path: string;
  cwd: string;
  messages: Message[];
  /** `distantPast` (unknown mtime) is `DISTANT_PAST`, never `null`. */
  modified: Date;
  nativeTitle: string | null;
  title: string;
  visibleMessageCount: number;
  injectedMessageCount: number;
  isOpenBotManaged: boolean;
  /** `session_id` arguments of SessionMem `sessions_read` calls made inside this session (links view). */
  readRefs?: string[];
}

/** `Session.canDelete`: only files that belong to one session; shared DBs are hide-only. */
export function canDelete(session: Session): boolean {
  switch (session.tool) {
    case 'claude': case 'codex': case 'qwen': case 'pi': return true;
    case 'gemini': return session.origin === 'antigravityApp' || session.origin === 'antigravityCLI' || session.origin === 'geminiCLI';
    case 'copilot': return session.origin === 'copilotCLI' || session.origin === 'copilotVSCode';
    case 'opencode': return session.origin === 'opencodeJSON';
    case 'cursor': return session.origin === 'cursorTranscript';
    case 'hermes': return session.origin === 'hermesFile';
    case 'goose': return session.origin === 'gooseFile';
    case 'openbot': case 'ollama': return false;
  }
}

/** `SessionTelemetry` (Codable, synthesized: nil optionals are OMITTED, not null). */
export interface SessionTelemetry {
  model?: string;
  effort?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  exactCostUSD?: number;
  estimatedCostUSD?: number;
  durationSeconds?: number;
}

/** `WorkerStateFile` (worker.json). `startedAt` is ISO8601 (see header). */
export interface WorkerStateFile {
  port: number;
  pid: number;
  startedAt: string;
}

// MARK: - Quota and usage (Codable, synthesized: nil optionals OMITTED)

export interface QuotaWindow {
  /** e.g. "5h" or "7d". */
  label: string;
  usedPercent: number;
  remainingPercent: number;
  windowMinutes?: number;
  /** Unix epoch seconds. */
  resetsAt?: number;
  /** e.g. "4h 58m", "6d 18h", "Reset". */
  resetsInText?: string;
}

export interface ProviderQuota {
  tool: string;
  toolName: string;
  /** "quota" | "local" | "activity". */
  kind: string;
  available: boolean;
  planType?: string;
  dailyWindow?: QuotaWindow;
  weeklyWindow?: QuotaWindow;
  dailySessions: number;
  weeklySessions: number;
  /** Unix epoch seconds. */
  updatedAt?: number;
  source: string;
  hint?: string;
}

export interface ProviderUsageRow {
  tool: string;
  toolName: string;
  costUSD: number;
  costSharePercent: number;
  tokensWithoutCache: number;
  totalTokens: number;
  cacheReadTokens: number;
  sessions: number;
  sessionsWithData: number;
}

export interface DailyToolSlice {
  tool: string;
  toolName: string;
  costUSD: number;
  tokensWithoutCache: number;
  totalTokens: number;
  sessions: number;
}

export interface DailyUsagePoint {
  /** `YYYY-MM-DD` in local time (also the `id`, which is not encoded). */
  dateKey: string;
  /** Axis label, e.g. "Dec 10". */
  label: string;
  totalCostUSD: number;
  totalTokens: number;
  tokensWithoutCache: number;
  sessions: number;
  byTool: DailyToolSlice[];
}

export interface UsageAnalyticsSnapshot {
  days: number;
  totalCostUSD: number;
  totalSessions: number;
  sessionsWithData: number;
  toolsMissingTokenData: string[];
  tokensWithoutCacheReads: number;
  cacheReadTokens: number;
  processedTokensWithCacheReads: number;
  cacheHitRatePercent: number;
  totalDurationSeconds: number;
  providers: ProviderUsageRow[];
  daily: DailyUsagePoint[];
  quotas: ProviderQuota[];
}

// MARK: - Worker HTTP API (hand-encoded DTOs: every key present, nil => null)

export interface HealthDTO {
  ok: boolean;
  version: string;
  port: number;
}

export interface ToolCountDTO {
  id: string;
  name: string;
  count: number;
}

export interface TransferTargetDTO {
  id: string;
  name: string;
}

/** GET /api/sessions items. */
export interface SessionSummaryDTO {
  id: string;
  sessionId: string;
  tool: string;
  toolName: string;
  origin: string;
  title: string;
  cwd: string;
  cwdShort: string;
  /** Unix epoch seconds; 0 when unknown. */
  modified: number;
  /** ISO8601 UTC whole seconds; "" when unknown. */
  modifiedIso: string;
  /** When the session's own file was created (ISO8601); "" for shared databases or when unknown. */
  createdIso: string;
  messageCount: number;
  canDelete: boolean;
  isPinned: boolean;
  canResume: boolean;
  transferTargets: TransferTargetDTO[];
}

export interface SessionsListDTO {
  sessions: SessionSummaryDTO[];
  tools: ToolCountDTO[];
  hiddenCount: number;
}

export interface SearchHitDTO {
  id: string;
  sessionId: string;
  tool: string;
  toolName: string;
  title: string;
  cwdShort: string;
  modifiedIso: string;
  messageCount: number;
  /** null when the match was only in title/folder. */
  matchedIndex: number | null;
  snippet: string;
}

export interface SearchResponseDTO {
  query: string;
  hits: SearchHitDTO[];
}

/** Nullable fields are emitted as `null` (hand-written encode(to:)). */
export interface TelemetryDTO {
  model: string | null;
  effort: string | null;
  totalTokens: number;
  formattedTokens: string | null;
  tokenBreakdown: string;
  formattedCost: string | null;
  isCostEstimated: boolean;
  formattedDuration: string | null;
}

export interface SessionDetailDTO {
  id: string;
  sessionId: string;
  tool: string;
  toolName: string;
  origin: string;
  title: string;
  cwd: string;
  cwdShort: string;
  modifiedIso: string;
  canDelete: boolean;
  canResume: boolean;
  resumeLabel: string;
  /** Installed terminal apps to resume in (empty off macOS), and the one a plain Resume uses. */
  terminals: TerminalOption[];
  terminal: TerminalApp | null;
  transferTargets: TransferTargetDTO[];
  messages: Message[];
  telemetry: TelemetryDTO | null;
}

/** GET /api/sessions/{id} body. */
export interface SessionDetailEnvelopeDTO {
  session: SessionDetailDTO;
}

export interface OpenResponseDTO {
  ok: boolean;
  message: string;
}

export interface TransferResponseDTO {
  ok: boolean;
  message: string;
  clipboardMarkdown: string | null;
}

export interface DeleteResponseDTO {
  ok: boolean;
  deleted: number;
  deletedIds: string[];
  skippedIds: string[];
  trashed: boolean;
  message: string;
}

export interface HideResponseDTO {
  ok: boolean;
  hidden: number;
  hiddenIds: string[];
  message: string;
}

export interface HiddenSessionItemDTO {
  id: string;
  sessionId: string;
  tool: string;
  toolName: string;
  title: string;
  cwdShort: string;
  /** "" for orphaned hidden IDs whose session file is gone. */
  modifiedIso: string;
  messageCount: number;
  canDelete: boolean;
}

export interface HiddenSessionsResponseDTO {
  sessions: HiddenSessionItemDTO[];
  tools: ToolCountDTO[];
  total: number;
}

export interface UnhideResponseDTO {
  ok: boolean;
  restored: number;
  message: string;
}

export interface QuotasResponseDTO {
  quotas: ProviderQuota[];
}

// Request bodies. Decoding is strict: only the listed keys are read, everything else is ignored.

export interface OpenRequestDTO {
  session: string;
}

export interface TransferRequestDTO {
  session: string;
  target: string;
}

/** Used by /api/delete and /api/hide. */
export interface SessionsMutationRequestDTO {
  session?: string;
  sessions?: string[];
}

export interface UnhideRequestDTO {
  session?: string;
  sessions?: string[];
  tool?: string;
  all?: boolean;
}

// MARK: - Session helpers

