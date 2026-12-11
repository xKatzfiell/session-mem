// Quota readers (QuotaReader, ClaudeStatusLineInstaller) and the quota-hook / install-quota-hook
// commands.
// Local files only: no network, no credentials. Optional fields are OMITTED when unset, never null
// (synthesized Codable), so every builder runs its result through omitUndefined.

import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  AI_TOOLS, AI_TOOL_INFO, AITool, DISTANT_PAST,
  type ProviderQuota, type ProviderUsageRow, type QuotaWindow, type Session,
} from './models.ts';
import {
  agentStorageRoots, currentContext, paths, sessionLocations,
  type PlatformContext, type SessionLocations,
} from './platform.ts';
import { sq } from './launcher.ts';
import { asObject, parseISO8601Date, parseObject, stringifySorted } from './session-helpers.ts';

// MARK: - Claude statusLine cache file (claude-quota.json)

/** `ClaudeQuotaCacheFile`. Written by `quota-hook`, read by `readClaudeQuota`. */
export interface ClaudeQuotaCacheFile {
  fiveHour?: { usedPercentage: number; resetsAt?: number };
  sevenDay?: { usedPercentage: number; resetsAt?: number };
  planType?: string;
  updatedAt: number;
}

// MARK: - Window math

/** `QuotaWindow.make`: clamps, zeroes expired windows and builds the countdown text. */
export function makeQuotaWindow(input: {
  label: string;
  rawUsedPercent: number;
  windowMinutes?: number;
  resetsAt?: number;
}, now: Date = new Date()): QuotaWindow {
  const nowEpoch = now.getTime() / 1000;
  const expired = input.resetsAt !== undefined && input.resetsAt <= nowEpoch;
  const clampedUsed = expired ? 0 : clamp(input.rawUsedPercent, 0, 100);
  const remaining = clamp(100 - clampedUsed, 0, 100);
  let resetsInText: string | undefined;
  if (input.resetsAt !== undefined) {
    const delta = Math.round(input.resetsAt - nowEpoch);
    resetsInText = delta <= 0 ? 'Reset' : formatCountdown(delta);
  }
  return omitUndefined({
    label: input.label,
    usedPercent: round1(clampedUsed),
    remainingPercent: round1(remaining),
    windowMinutes: input.windowMinutes,
    resetsAt: input.resetsAt,
    resetsInText,
  });
}

/** `QuotaWindow.formatCountdown`: "6d 18h", "4h 58m", "12m", "Reset". */
export function formatCountdown(seconds: number): string {
  if (seconds <= 0) return 'Reset';
  const days = Math.trunc(seconds / 86_400);
  const hours = Math.trunc((seconds % 86_400) / 3_600);
  const mins = Math.trunc((seconds % 3_600) / 60);
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${Math.max(1, mins)}m`;
}

function windowLabel(minutes: number, fallback: string): string {
  if (minutes >= 10_000) return '7d';
  if (minutes >= 1_440) return `${Math.trunc(minutes / 1_440)}d`;
  if (minutes >= 60) return `${Math.trunc(minutes / 60)}h`;
  return fallback;
}

// MARK: - Codex (~/.codex/sessions/**/*.jsonl)

/** `QuotaReader.readCodexQuota`: newest 20 JSONL files by mtime, first one with rate_limits wins. */
export function readCodexQuota(locations: SessionLocations = sessionLocations(), now: Date = new Date()): ProviderQuota {
  const files = collectJsonl(locations.codexSessionsDir).sort((a, b) => b.mtime.getTime() - a.mtime.getTime());
  for (const entry of files.slice(0, 20)) {
    const found = parseCodexRateLimits(entry.path, entry.mtime, now);
    if (found) return found;
  }
  return quota({
    tool: AITool.codex,
    toolName: AI_TOOL_INFO.codex.displayName,
    available: false,
    source: 'awaiting',
    hint: 'No Codex rate-limit snapshot found in local sessions yet',
  });
}

/** Recursive, skips dot-files and dot-dirs (`.skipsHiddenFiles`). Missing root yields []. */
function collectJsonl(root: string): { path: string; mtime: Date }[] {
  const out: { path: string; mtime: Date }[] = [];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          out.push({ path: full, mtime: statSync(full).mtime });
        } catch {
          // unreadable entry: skip
        }
      }
    }
  };
  walk(root);
  return out;
}

/** `QuotaReader.parseCodexRateLimits`: last `rate_limits` object that has primary or secondary. */
export function parseCodexRateLimits(filePath: string, fallbackDate: Date = new Date(), now: Date = new Date()): ProviderQuota | undefined {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
  let latest: Record<string, unknown> | undefined;
  let latestTimestamp = fallbackDate;
  for (const line of raw.split('\n')) {
    if (line === '' || !line.includes('"rate_limits"')) continue;
    const obj = parseObject(line);
    const payload = asObject(obj?.payload);
    const rl = asObject(payload?.rate_limits);
    if (!obj || !rl) continue;
    // JSON null counts as present, so presence is checked with !== undefined.
    if (rl.primary !== undefined || rl.secondary !== undefined) {
      latest = rl;
      if (typeof obj.timestamp === 'string') {
        const parsed = parseISO8601Date(obj.timestamp);
        if (parsed) latestTimestamp = parsed;
      }
    }
  }
  if (!latest) return undefined;

  const primary = parseCodexWindow(latest.primary, '5h', 300, now);
  const secondary = parseCodexWindow(latest.secondary, '7d', 10_080, now);
  if (!primary && !secondary) return undefined;

  return quota({
    tool: AITool.codex,
    toolName: AI_TOOL_INFO.codex.displayName,
    available: true,
    planType: typeof latest.plan_type === 'string' ? latest.plan_type : undefined,
    dailyWindow: primary,
    weeklyWindow: secondary,
    updatedAt: latestTimestamp.getTime() / 1000,
    source: 'codex-session-log',
  });
}

function parseCodexWindow(value: unknown, defaultLabel: string, defaultMinutes: number, now: Date): QuotaWindow | undefined {
  const dict = asObject(value);
  if (!dict) return undefined;
  const used = numericDouble(dict.used_percent);
  if (used === undefined) return undefined;
  const minutes = numericInt(dict.window_minutes) ?? defaultMinutes;
  return makeQuotaWindow({
    label: windowLabel(minutes, defaultLabel),
    rawUsedPercent: used,
    windowMinutes: minutes,
    resetsAt: numericDouble(dict.resets_at),
  }, now);
}

// MARK: - Claude (claude-quota.json written by `sessionmem quota-hook`)

/** `QuotaReader.readClaudeQuota`. Any unreadable or undecodable file reads as "awaiting". */
export function readClaudeQuota(quotaFilePath: string = paths().claudeQuotaPath, now: Date = new Date()): ProviderQuota {
  const awaiting = (planType?: string, updatedAt?: number): ProviderQuota => quota({
    tool: AITool.claude,
    toolName: AI_TOOL_INFO.claude.displayName,
    available: false,
    planType,
    updatedAt,
    source: 'awaiting',
    hint: 'Updates live after your next Claude Code message',
  });

  let cached: ClaudeQuotaCacheFile | undefined;
  try {
    cached = decodeClaudeQuotaCache(readFileSync(quotaFilePath, 'utf8'));
  } catch {
    cached = undefined;
  }
  if (!cached) return awaiting();

  const daily = cached.fiveHour && makeQuotaWindow({
    label: '5h', rawUsedPercent: cached.fiveHour.usedPercentage, windowMinutes: 300, resetsAt: cached.fiveHour.resetsAt,
  }, now);
  const weekly = cached.sevenDay && makeQuotaWindow({
    label: '7d', rawUsedPercent: cached.sevenDay.usedPercentage, windowMinutes: 10_080, resetsAt: cached.sevenDay.resetsAt,
  }, now);
  if (!daily && !weekly) return awaiting(cached.planType, cached.updatedAt);

  return quota({
    tool: AITool.claude,
    toolName: AI_TOOL_INFO.claude.displayName,
    available: true,
    planType: cached.planType,
    dailyWindow: daily,
    weeklyWindow: weekly,
    updatedAt: cached.updatedAt,
    source: 'claude-statusline',
  });
}

/** Mirrors `JSONDecoder` on ClaudeQuotaCacheFile: updatedAt is required, the rest optional. */
function decodeClaudeQuotaCache(text: string): ClaudeQuotaCacheFile | undefined {
  const root = parseObject(text);
  if (!root || typeof root.updatedAt !== 'number') return undefined;
  try {
    return omitUndefined({
      fiveHour: decodeCacheWindow(root.fiveHour),
      sevenDay: decodeCacheWindow(root.sevenDay),
      planType: optionalString(root.planType),
      updatedAt: root.updatedAt,
    });
  } catch {
    return undefined;
  }
}

function decodeCacheWindow(value: unknown): ClaudeQuotaCacheFile['fiveHour'] {
  if (value === undefined || value === null) return undefined;
  const o = asObject(value);
  if (!o || typeof o.usedPercentage !== 'number') throw new TypeError('bad window');
  return omitUndefined({ usedPercentage: o.usedPercentage, resetsAt: optionalNumber(o.resetsAt) });
}

function optionalString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new TypeError('expected string');
  return value;
}

function optionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number') throw new TypeError('expected number');
  return value;
}

/**
 * `QuotaReader.recordFromClaudeStatusLine`: reads the statusLine JSON Claude Code sends on stdin
 * and atomically writes ONLY numeric percentages, reset times and plan type to `claude-quota.json` (mode 0600).
 */
export function recordFromClaudeStatusLine(
  input: string | Uint8Array,
  quotaFilePath: string = paths().claudeQuotaPath,
  now: Date = new Date(),
): boolean {
  const root = parseObject(typeof input === 'string' ? input : Buffer.from(input).toString('utf8'));
  const rl = asObject(root?.rate_limits);
  if (!root || !rl) return false;

  const extractWindow = (key: string): ClaudeQuotaCacheFile['fiveHour'] => {
    const w = asObject(rl[key]);
    if (!w) return undefined;
    // `??` only falls back on a missing key, not on JSON null.
    const rawPct = w.used_percentage !== undefined ? w.used_percentage : w.used_percent;
    const pct = numericDouble(rawPct);
    if (pct === undefined) return undefined;
    return omitUndefined({ usedPercentage: pct, resetsAt: numericDouble(w.resets_at) });
  };

  const fiveHour = extractWindow('five_hour');
  const sevenDay = extractWindow('seven_day');
  if (!fiveHour && !sevenDay) return false;

  const subscription = asObject(root.subscription);
  const planType = typeof root.plan_type === 'string'
    ? root.plan_type
    : (typeof subscription?.tier === 'string' ? subscription.tier : undefined);

  const cache: ClaudeQuotaCacheFile = omitUndefined({
    fiveHour,
    sevenDay,
    planType,
    updatedAt: now.getTime() / 1000,
  });

  try {
    mkdirSync(dirname(quotaFilePath), { recursive: true });
    writeFileAtomic(quotaFilePath, stringifySorted(cache, 2));
    if (process.platform !== 'win32') chmodSync(quotaFilePath, 0o600);
    return true;
  } catch {
    return false;
  }
}

// MARK: - Aggregation

export interface LoadQuotasOptions {
  ctx?: PlatformContext;
  locations?: SessionLocations;
  claudeQuotaPath?: string;
  /** Used only for the 24h / 7d session counts. */
  sessions?: readonly Session[];
  /**
   * Tools to show. Defaults to `AITool.detectedOnSystem()`, which also checks CLI binaries and
   * apps. This port only checks storage roots; the orchestrator should pass the CLI-aware list.
   */
  installedTools?: readonly AITool[];
  now?: Date;
}

/**
 * `QuotaReader.loadAll`: Claude and Codex real 5h/7d readings, Ollama's unlimited "local" ring,
 * and honest 24h/7d session activity for every other active agent (never fabricated percentages).
 */
export function loadAllQuotas(opts: LoadQuotasOptions = {}): ProviderQuota[] {
  const ctx = opts.ctx ?? currentContext();
  const now = opts.now ?? new Date();
  const nowEpoch = now.getTime() / 1000;
  const locations = opts.locations ?? sessionLocations(ctx);
  const claudeQuotaPath = opts.claudeQuotaPath ?? paths(ctx).claudeQuotaPath;
  const cutoff24h = nowEpoch - 86_400;
  const cutoff7d = nowEpoch - 7 * 86_400;

  const dailyCount = new Map<AITool, number>();
  const weeklyCount = new Map<AITool, number>();
  const toolsWithSessions = new Set<AITool>();
  for (const s of opts.sessions ?? []) {
    toolsWithSessions.add(s.tool);
    const ts = s.modified.getTime() === DISTANT_PAST.getTime() ? 0 : s.modified.getTime() / 1000;
    if (ts >= cutoff24h) dailyCount.set(s.tool, (dailyCount.get(s.tool) ?? 0) + 1);
    if (ts >= cutoff7d) weeklyCount.set(s.tool, (weeklyCount.get(s.tool) ?? 0) + 1);
  }

  const detected = new Set<AITool>(opts.installedTools ?? AI_TOOLS.filter((t) => hasStorage(t, ctx)));
  const active = new Set<AITool>([...detected, ...toolsWithSessions]);
  // Fallback: nothing detected and no sessions, so still show Claude and Codex.
  if (active.size === 0) {
    active.add(AITool.claude);
    active.add(AITool.codex);
  }

  const result: ProviderQuota[] = [];
  for (const tool of AI_TOOLS) {
    if (!active.has(tool)) continue;
    const dCount = dailyCount.get(tool) ?? 0;
    const wCount = weeklyCount.get(tool) ?? 0;
    if (tool === AITool.claude) {
      result.push({ ...readClaudeQuota(claudeQuotaPath, now), dailySessions: dCount, weeklySessions: wCount });
    } else if (tool === AITool.codex) {
      result.push({ ...readCodexQuota(locations, now), dailySessions: dCount, weeklySessions: wCount });
    } else if (tool === AITool.ollama) {
      result.push(quota({
        tool,
        toolName: AI_TOOL_INFO[tool].displayName,
        kind: 'local',
        available: true,
        planType: 'local',
        dailyWindow: { label: '24h', usedPercent: 0, remainingPercent: 100, windowMinutes: 1_440, resetsInText: 'Unlimited' },
        weeklyWindow: { label: '7d', usedPercent: 0, remainingPercent: 100, windowMinutes: 10_080, resetsInText: 'Unlimited' },
        dailySessions: dCount,
        weeklySessions: wCount,
        updatedAt: nowEpoch,
        source: 'local-runtime',
        hint: 'Local Ollama models have no cloud quota limit',
      }));
    } else {
      result.push(quota({
        tool,
        toolName: AI_TOOL_INFO[tool].displayName,
        kind: 'activity',
        available: false,
        dailySessions: dCount,
        weeklySessions: wCount,
        updatedAt: nowEpoch,
        source: 'local-activity',
        hint: `${AI_TOOL_INFO[tool].displayName} does not expose a local remaining-quota file; showing local 24h/7d session activity`,
      }));
    }
  }
  return result;
}

/** Icon-rail rule (`filterToTokenSpenders`): real quota readings, or any agent that spent tokens. */
export function filterToTokenSpenders(quotas: readonly ProviderQuota[], providers: readonly ProviderUsageRow[]): ProviderQuota[] {
  const spenders = new Set(providers.map((p) => p.tool));
  // Ollama's "local" ring has synthetic 100% windows, so only kind === "quota" counts as a real reading.
  return quotas.filter((q) =>
    (q.kind === 'quota' && (q.dailyWindow !== undefined || q.weeklyWindow !== undefined)) || spenders.has(q.tool));
}

function hasStorage(tool: AITool, ctx: PlatformContext): boolean {
  return agentStorageRoots(tool, ctx).some((p) => existsSync(p));
}

// MARK: - Claude Code statusLine installer (~/.claude/settings.json)

/** `ClaudeStatusLineInstaller.defaultSettingsURL`. */
export function defaultClaudeSettingsPath(ctx: PlatformContext = currentContext()): string {
  return join(ctx.homeDir, '.claude', 'settings.json');
}

/**
 * `ClaudeStatusLineInstaller.installIfSafe`: sets `statusLine` to `<binaryPath> quota-hook` while
 * keeping every other key. Never replaces a user's custom statusLine; returns false in that case.
 * Throws on unreadable or invalid JSON.
 */
export function installClaudeStatusLine(binaryPath: string, settingsPath: string = defaultClaudeSettingsPath()): boolean {
  let root: Record<string, unknown> = {};
  if (existsSync(settingsPath)) {
    const obj = asObject(JSON.parse(readFileSync(settingsPath, 'utf8')));
    if (!obj) return false;
    root = obj;
  }

  const existing = asObject(root.statusLine);
  if (existing && typeof existing.command === 'string' && existing.command !== '' && !existing.command.includes('quota-hook')) {
    return false;
  }

  root.statusLine = { type: 'command', command: `${sq(binaryPath)} quota-hook` };
  mkdirSync(dirname(settingsPath), { recursive: true });
  writeFileAtomic(settingsPath, stringifySorted(root, 2));
  return true;
}

// MARK: - CLI commands (sessionmem quota-hook / install-quota-hook)

/**
 * `sessionmem quota-hook`: reads the statusLine JSON from stdin and records it. It prints
 * nothing and always exits 0, even when the payload is ignored.
 */
export function runQuotaHook(stdin: string | Uint8Array, claudeQuotaPath: string = paths().claudeQuotaPath): void {
  recordFromClaudeStatusLine(stdin, claudeQuotaPath);
}

/**
 * `sessionmem install-quota-hook`. Returns the exit code (0 installed or skipped, 1 on error) and writes
 * the same messages as the CLI. `binaryPath` is the resolved sessionmem executable (the CLI passes it).
 */
export function runInstallQuotaHook(opts: {
  binaryPath: string;
  settingsPath?: string;
  out?: (text: string) => void;
  err?: (text: string) => void;
}): number {
  const out = opts.out ?? ((t: string) => process.stdout.write(t));
  const err = opts.err ?? ((t: string) => process.stderr.write(t));
  try {
    if (installClaudeStatusLine(opts.binaryPath, opts.settingsPath ?? defaultClaudeSettingsPath())) {
      out('Installed SessionMem Claude quota hook in ~/.claude/settings.json\n');
    } else {
      err('Skipped: ~/.claude/settings.json already has a custom statusLine.\n');
    }
    return 0;
  } catch (error) {
    err(`sessionmem install-quota-hook: ${(error as Error).message}\n`);
    return 1;
  }
}

// MARK: - Helpers

/** `numericDouble`: JSON numbers, and strings that `Double(String)` accepts. */
function numericDouble(value: unknown): number | undefined {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(value.trim())) return Number(value);
  return undefined;
}

/** `numericInt`: integral numbers are truncated, strings must be whole integers. */
function numericInt(value: unknown): number | undefined {
  if (typeof value === 'number') return Math.trunc(value);
  if (typeof value === 'string' && /^[+-]?\d+$/.test(value)) return Number(value);
  return undefined;
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value));
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function omitUndefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

/** Fills the ProviderQuota defaults (`kind = "quota"`, zero session counts) and drops unset fields. */
function quota(partial: Partial<ProviderQuota> & Pick<ProviderQuota, 'tool' | 'toolName' | 'available' | 'source'>): ProviderQuota {
  return omitUndefined({ kind: 'quota', dailySessions: 0, weeklySessions: 0, ...partial }) as ProviderQuota;
}

/** Write to a temp file in the same folder, then rename over the target (`.atomic`). */
function writeFileAtomic(target: string, data: string): void {
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, data, 'utf8');
  renameSync(tmp, target);
}
