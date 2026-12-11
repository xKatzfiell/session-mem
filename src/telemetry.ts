// Per-session token, cost and duration
// extraction (read-only, on demand) plus the human formatting used by the web UI and MCP.
// Takes Session objects only: it never calls the readers.
//
// `SessionTelemetry` is a plain data interface in models.ts, so its computed properties
// (effectiveCostUSD, formattedCost, ...) are free functions here.

import { existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Session, SessionTelemetry, TelemetryDTO } from './models.ts';
import { AITool, SessionOrigin } from './models.ts';
import { FileMemoCache } from './memo-cache.ts';
import { openReadOnly } from './sqlite.ts';
import { asObject, asString, parseISO8601Date } from './session-helpers.ts';

/** Disk layer under the per-file memo (`TelemetryIndex`). Implemented by telemetry-index.ts. */
export interface TelemetryDiskIndex {
  get(path: string, mtimeMs: number, size: number): SessionTelemetry | undefined;
  put(path: string, mtimeMs: number, size: number, value: SessionTelemetry): void;
  prune(keeping: ReadonlySet<string>): void;
}

type Obj = Record<string, unknown>;

// MARK: - Model and effort

/** `splitModelAndEffort`: `claude-opus-5-5-high` -> (`claude-opus-5-5`, `high`). */
export function splitModelAndEffort(rawModel: string): { model: string; effort: string | undefined } {
  const trimmed = rawModel.trim();
  if (trimmed === '') return { model: '', effort: undefined };
  const knownSuffixes = ['-xhigh', '-high', '-medium', '-low', '-max', '-minimal'];
  const lower = trimmed.toLowerCase();
  for (const suffix of knownSuffixes) {
    if (!lower.endsWith(suffix)) continue;
    const base = trimmed.slice(0, trimmed.length - suffix.length);
    if (base !== '') return { model: base, effort: suffix.slice(1) };
  }
  return { model: trimmed, effort: undefined };
}

/** `estimateCostUSD`: list-price estimate per 1M tokens. Order of the checks matters. */
export function estimateCostUSD(
  model: string | undefined,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number,
): number | undefined {
  if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens <= 0) return undefined;
  const m = (model ?? '').toLowerCase();
  // [input, output, cacheRead, cacheWrite] in USD per 1M tokens
  let rates: [number, number, number, number];
  // Specific names must be checked before their prefixes (opus-5-5 before opus-5, sonnet-5-5 before sonnet-5).
  if (m.includes('fable-5-2') || m.includes('mythos-5-2')) {
    rates = [8.0, 40.0, 0.20, 10.0];
  } else if (m.includes('fable') || m.includes('mythos')) {
    rates = [10.0, 50.0, 1.00, 12.50];
  } else if (m.includes('opus-5-5')) {
    rates = [4.0, 20.0, 0.20, 5.0];
  } else if (m.includes('opus-5') || m.includes('opus-4-8') || m.includes('opus-4-7')
      || m.includes('opus-4-6') || m.includes('opus-4-5')) {
    rates = [5.0, 25.0, 0.50, 6.25];
  } else if (m.includes('opus')) {
    rates = [15.0, 75.0, 1.50, 18.75];
  } else if (m.includes('sonnet-5-5')) {
    rates = [2.0, 10.0, 0.10, 2.50];
  } else if (m.includes('sonnet-5')) {
    rates = [2.0, 10.0, 0.20, 2.50];
  } else if (m.includes('sonnet')) {
    rates = [3.0, 15.0, 0.30, 3.75];
  } else if (m.includes('haiku-5-5')) {
    rates = [0.10, 0.50, 0.01, 0.125];
  } else if (m.includes('haiku-4-5')) {
    rates = [1.0, 5.0, 0.10, 1.25];
  } else if (m.includes('haiku')) {
    rates = [0.80, 4.0, 0.08, 1.0];
  } else if (m.includes('gemini') && m.includes('flash')) {
    rates = [0.30, 2.50, 0.075, 0.30];
  } else if (m.includes('gemini')) {
    rates = [1.25, 10.0, 0.31, 1.25];
  } else if (m.includes('gpt') || m.includes('codex') || m.includes('o3') || m.includes('o4')) {
    rates = [2.50, 10.0, 0.625, 2.50];
  } else if (m.includes('qwen')) {
    rates = [0.50, 1.50, 0.125, 0.50];
  } else {
    rates = [2.0, 8.0, 0.25, 2.0];
  }

  const cost = (inputTokens * rates[0] + outputTokens * rates[1]
    + cacheReadTokens * rates[2] + cacheWriteTokens * rates[3]) / 1_000_000;
  return cost > 0 ? cost : undefined;
}

// MARK: - Computed properties (SessionTelemetry)

export function totalTokens(t: SessionTelemetry): number {
  return t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheWriteTokens;
}

export function effectiveCostUSD(t: SessionTelemetry): number | undefined {
  if (t.exactCostUSD !== undefined && t.exactCostUSD > 0) return t.exactCostUSD;
  if (t.estimatedCostUSD !== undefined && t.estimatedCostUSD > 0) return t.estimatedCostUSD;
  return undefined;
}

export function isCostEstimated(t: SessionTelemetry): boolean {
  return (t.exactCostUSD === undefined || t.exactCostUSD <= 0) && (t.estimatedCostUSD ?? 0) > 0;
}

export function hasAnyData(t: SessionTelemetry): boolean {
  return (t.model !== undefined && t.model !== '')
    || (t.effort !== undefined && t.effort !== '')
    || totalTokens(t) > 0
    || effectiveCostUSD(t) !== undefined
    || (t.durationSeconds ?? 0) > 0;
}

export function shortModelLabel(t: SessionTelemetry): string | undefined {
  const raw = t.model?.trim();
  return raw ? raw : undefined;
}

// MARK: - Compact human formatting

/** `compactCount`: 1234 -> "1.2K", 1000000 -> "1M". */
export function compactCount(value: number): string {
  if (value >= 1_000_000) return (value / 1_000_000).toFixed(1).concat('M').replace('.0M', 'M');
  if (value >= 1_000) return (value / 1_000).toFixed(1).concat('K').replace('.0K', 'K');
  return String(value);
}

export function formattedTokens(t: SessionTelemetry): string | undefined {
  const total = totalTokens(t);
  return total > 0 ? compactCount(total) : undefined;
}

export function tokenBreakdownTooltip(t: SessionTelemetry): string {
  const parts: string[] = [];
  if (t.inputTokens > 0) parts.push(`Input: ${compactCount(t.inputTokens)}`);
  if (t.outputTokens > 0) parts.push(`Output: ${compactCount(t.outputTokens)}`);
  if (t.cacheReadTokens > 0) parts.push(`Cache read: ${compactCount(t.cacheReadTokens)}`);
  if (t.cacheWriteTokens > 0) parts.push(`Cache write: ${compactCount(t.cacheWriteTokens)}`);
  if (t.reasoningTokens > 0) parts.push(`Reasoning: ${compactCount(t.reasoningTokens)}`);
  return parts.join(' · ');
}

export function formattedCost(t: SessionTelemetry): string | undefined {
  const usd = effectiveCostUSD(t);
  if (usd === undefined) return undefined;
  const prefix = isCostEstimated(t) ? '~$' : '$';
  if (usd < 0.01) return `${prefix}${usd.toFixed(4)}`;
  if (usd < 10) return `${prefix}${usd.toFixed(2)}`;
  return `${prefix}${usd.toFixed(1)}`;
}

export function formattedDuration(t: SessionTelemetry): string | undefined {
  const secs = t.durationSeconds;
  if (secs === undefined || secs < 0.5) return undefined;
  const totalSecs = Math.round(secs);
  if (totalSecs < 60) return `${totalSecs}s`;
  const mins = Math.floor(totalSecs / 60);
  const remSecs = totalSecs % 60;
  if (mins < 60) return remSecs > 0 ? `${mins}m ${remSecs}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

/** `TelemetryDTO` builder from WorkerServer (session detail). `null` when there is nothing to show. */
export function telemetryDTO(t: SessionTelemetry): TelemetryDTO | null {
  if (!hasAnyData(t)) return null;
  return {
    model: shortModelLabel(t) ?? null,
    effort: t.effort ?? null,
    totalTokens: totalTokens(t),
    formattedTokens: formattedTokens(t) ?? null,
    tokenBreakdown: tokenBreakdownTooltip(t),
    formattedCost: formattedCost(t) ?? null,
    isCostEstimated: isCostEstimated(t),
    formattedDuration: formattedDuration(t) ?? null,
  };
}

// MARK: - Extraction

/** `SessionTelemetryExtractor.diskIndex`: set once at startup; undefined means memory only. */
let diskIndex: TelemetryDiskIndex | undefined;

export function setTelemetryDiskIndex(index: TelemetryDiskIndex | undefined): void {
  diskIndex = index;
}

export function getTelemetryDiskIndex(): TelemetryDiskIndex | undefined {
  return diskIndex;
}

/**
 * Memoized per transcript file; only the JSONL-backed tools, since SQLite-backed sessions keep
 * recent writes in the -wal file and would not bump the database file's mtime.
 */
const telemetryCache = new FileMemoCache<SessionTelemetry>();

function cachedTelemetry(path: string, build: () => SessionTelemetry): SessionTelemetry {
  const index = diskIndex;
  return telemetryCache.value(path, build, index === undefined ? {} : {
    disk: {
      hit: (mtimeMs, size) => index.get(path, mtimeMs, size),
      store: (mtimeMs, size, value) => index.put(path, mtimeMs, size, value),
    },
  });
}

/** `SessionTelemetryExtractor.extract(for:)`. Never writes to any agent's data. */
export function extractTelemetry(session: Session): SessionTelemetry {
  switch (session.tool) {
    case AITool.claude:
      return cachedTelemetry(session.path, () => extractClaude(session.path));
    case AITool.codex:
      return cachedTelemetry(session.path, () => extractCodex(session.path));
    case AITool.gemini:
      return extractAntigravity(session);
    case AITool.openbot:
      return extractOpenBot(session.path, session.sessionId);
    case AITool.opencode:
      return extractOpenCode(session.path, session.sessionId);
    default:
      return emptyTelemetry();
  }
}

function emptyTelemetry(): SessionTelemetry {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
}

/** Drops undefined keys so the object matches the Codable output (nil optionals are omitted). */
function compact(t: SessionTelemetry): SessionTelemetry {
  for (const key of Object.keys(t) as (keyof SessionTelemetry)[]) {
    if (t[key] === undefined) delete t[key];
  }
  return t;
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

/** One JSON object per non-empty line; anything else is skipped. */
function* jsonObjectLines(text: string): Generator<Obj> {
  for (const line of text.split('\n')) {
    if (line === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const obj = asObject(parsed);
    if (obj !== undefined) yield obj;
  }
}

/** `parseIntValue`: numbers truncate, integer strings parse, anything else is 0. */
function parseIntValue(raw: unknown): number {
  if (typeof raw === 'number') return Number.isFinite(raw) ? Math.trunc(raw) : 0;
  if (typeof raw === 'string' && /^[+-]?\d+$/.test(raw)) return Number.parseInt(raw, 10);
  return 0;
}

/** `parseDouble`: numbers and numeric strings, otherwise undefined. */
function parseDouble(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw === 'string' && /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(raw)) return Number(raw);
  return undefined;
}

/** `mostFrequentKey`: highest count; on a tie the smaller key wins. */
function mostFrequentKey(counts: ReadonlyMap<string, number>): string | undefined {
  let best: string | undefined;
  let bestCount = 0;
  for (const [key, count] of counts) {
    if (best === undefined || count > bestCount || (count === bestCount && key < best)) {
      best = key;
      bestCount = count;
    }
  }
  return best;
}

function bump(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

/** `activeDuration`: sum of gaps up to 5 minutes, in seconds. Undefined below 1 second. */
function activeDuration(timestampsMs: readonly number[]): number | undefined {
  if (timestampsMs.length < 2) return undefined;
  const sorted = [...timestampsMs].sort((a, b) => a - b);
  let sum = 0;
  for (let i = 1; i < sorted.length; i += 1) {
    const delta = (sorted[i] - sorted[i - 1]) / 1000;
    // Cap individual gaps at 5 minutes so overnight pauses don't inflate active duration.
    if (delta > 0 && delta <= 300) sum += delta;
  }
  return sum >= 1 ? sum : undefined;
}

// MARK: - Claude Code

interface ClaudeUsage {
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

function extractClaude(path: string): SessionTelemetry {
  const text = readText(path);
  if (text === undefined) return emptyTelemetry();
  const telemetry = emptyTelemetry();
  const modelCounts = new Map<string, number>();
  let lastEffort: string | undefined;
  let turnDurationMs = 0;
  let costStateDurationMs: number | undefined;
  const timestamps: number[] = [];
  // Claude Code writes one jsonl line per content block of the same API response, all repeating
  // message.id and usage, so usage is keyed by message id (last one wins) and summed once below.
  const usageByMessage = new Map<string, ClaudeUsage>();
  let anonymousUsage = 0;

  for (const obj of jsonObjectLines(text)) {
    const type = asString(obj.type) ?? '';
    const ts = asString(obj.timestamp);
    if (ts !== undefined) {
      const ms = parseISO8601Date(ts)?.getTime();
      if (ms !== undefined) timestamps.push(ms);
    }

    const eff = asString(obj.effort)?.trim();
    if (eff !== undefined && eff !== '') lastEffort = eff;

    if (type === 'cost-state') {
      const usd = parseDouble(obj.totalCostUSD);
      if (usd !== undefined && usd > 0) telemetry.exactCostUSD = usd;
      const totalDur = parseDouble(obj.totalDuration);
      const apiDur = parseDouble(obj.totalAPIDuration);
      if (totalDur !== undefined && totalDur > 0) costStateDurationMs = totalDur;
      else if (apiDur !== undefined && apiDur > 0) costStateDurationMs = apiDur;
      continue;
    }

    if (type === 'system' && obj.subtype === 'turn_duration') {
      const ms = parseDouble(obj.durationMs);
      if (ms !== undefined && ms > 0) {
        turnDurationMs += ms;
        continue;
      }
    }

    const message = asObject(obj.message);
    if (type === 'assistant' && message !== undefined) {
      const rawModel = asString(message.model) ?? '';
      if (rawModel === '<synthetic>') continue;
      let cleanModel = '';
      if (rawModel !== '') {
        const parsed = splitModelAndEffort(rawModel);
        cleanModel = parsed.model;
        bump(modelCounts, cleanModel);
        if (lastEffort === undefined && parsed.effort !== undefined) lastEffort = parsed.effort;
      }
      const usage = asObject(message.usage);
      if (usage !== undefined) {
        const id = asString(message.id);
        const key = id ?? `\u0000anonymous-${anonymousUsage++}`;
        usageByMessage.set(key, {
          model: cleanModel,
          input: parseIntValue(usage.input_tokens),
          output: parseIntValue(usage.output_tokens),
          cacheRead: parseIntValue(usage.cache_read_input_tokens),
          cacheWrite: parseIntValue(usage.cache_creation_input_tokens),
        });
      }
    }
  }

  // Priced per message so mixed-model sessions use each message's own rates.
  let perMessageCost: number | undefined;
  for (const u of usageByMessage.values()) {
    telemetry.inputTokens += u.input;
    telemetry.outputTokens += u.output;
    telemetry.cacheReadTokens += u.cacheRead;
    telemetry.cacheWriteTokens += u.cacheWrite;
    const cost = estimateCostUSD(u.model, u.input, u.output, u.cacheRead, u.cacheWrite);
    if (cost !== undefined) perMessageCost = (perMessageCost ?? 0) + cost;
  }

  telemetry.model = mostFrequentKey(modelCounts);
  telemetry.effort = lastEffort;
  if (costStateDurationMs !== undefined && costStateDurationMs > 0) {
    telemetry.durationSeconds = costStateDurationMs / 1000;
  } else if (turnDurationMs > 0) {
    telemetry.durationSeconds = turnDurationMs / 1000;
  } else {
    telemetry.durationSeconds = activeDuration(timestamps);
  }
  if (telemetry.exactCostUSD === undefined) telemetry.estimatedCostUSD = perMessageCost;
  return compact(telemetry);
}

// MARK: - OpenAI Codex

function extractCodex(path: string): SessionTelemetry {
  const text = readText(path);
  if (text === undefined) return emptyTelemetry();
  const telemetry = emptyTelemetry();
  const modelCounts = new Map<string, number>();
  let lastEffort: string | undefined;
  const timestamps: number[] = [];
  let activeTurnStart: number | undefined;
  let accumulatedTurnSeconds = 0;

  for (const obj of jsonObjectLines(text)) {
    const type = asString(obj.type) ?? '';
    const ts = asString(obj.timestamp);
    const tsMs = ts === undefined ? undefined : parseISO8601Date(ts)?.getTime();
    if (tsMs !== undefined) timestamps.push(tsMs);

    const payload = asObject(obj.payload) ?? {};
    const plType = asString(payload.type) ?? '';

    if (type === 'turn_context') {
      const rawModel = asString(payload.model);
      if (rawModel !== undefined && rawModel !== '') {
        const parsed = splitModelAndEffort(rawModel);
        bump(modelCounts, parsed.model);
        if (parsed.effort !== undefined) lastEffort = parsed.effort;
      }
      // `payload["effort"] as? String ?? payload["reasoning_effort"] as? String`: first string wins.
      const eff = asString(payload.effort) ?? asString(payload.reasoning_effort);
      if (eff !== undefined && eff.trim() !== '') lastEffort = eff.trim();
    } else if (type === 'event_msg') {
      const totalUsage = asObject(asObject(payload.info)?.total_token_usage);
      if (plType === 'task_started' && tsMs !== undefined) {
        activeTurnStart = tsMs;
      } else if (plType === 'task_complete' && tsMs !== undefined && activeTurnStart !== undefined) {
        const delta = (tsMs - activeTurnStart) / 1000;
        if (delta > 0 && delta < 3600) accumulatedTurnSeconds += delta;
        activeTurnStart = undefined;
      } else if (plType === 'token_count' && totalUsage !== undefined) {
        const totalIn = parseIntValue(totalUsage.input_tokens);
        const cached = parseIntValue(totalUsage.cached_input_tokens);
        telemetry.inputTokens = Math.max(0, totalIn - cached);
        telemetry.cacheReadTokens = cached;
        telemetry.cacheWriteTokens = parseIntValue(totalUsage.cache_write_input_tokens);
        telemetry.outputTokens = parseIntValue(totalUsage.output_tokens);
        telemetry.reasoningTokens = parseIntValue(totalUsage.reasoning_output_tokens);
      }
    }
  }

  telemetry.model = mostFrequentKey(modelCounts);
  telemetry.effort = lastEffort;
  telemetry.durationSeconds = accumulatedTurnSeconds > 0
    ? accumulatedTurnSeconds
    : activeDuration(timestamps);
  telemetry.estimatedCostUSD = estimateCostUSD(
    telemetry.model,
    telemetry.inputTokens,
    telemetry.outputTokens,
    telemetry.cacheReadTokens,
    telemetry.cacheWriteTokens,
  );
  return compact(telemetry);
}

// MARK: - Antigravity

function extractAntigravity(session: Session): SessionTelemetry {
  if (session.origin !== SessionOrigin.antigravityApp && session.origin !== SessionOrigin.antigravityCLI) {
    return emptyTelemetry();
  }
  const convDir = dirname(session.path);
  const baseDir = dirname(convDir);
  const brainDir = `${baseDir}/brain/${session.sessionId}/.system_generated/logs`;
  const candidates = [`${brainDir}/transcript_full.jsonl`, `${brainDir}/transcript.jsonl`];
  const logPath = candidates.find((candidate) => existsSync(candidate));
  const text = logPath === undefined ? undefined : readText(logPath);
  if (text === undefined) return emptyTelemetry();

  const telemetry = emptyTelemetry();
  const modelCounts = new Map<string, number>();
  const effortCounts = new Map<string, number>();
  let lastEffort: string | undefined;
  let turnStart: number | undefined;
  let lastStepInTurn: number | undefined;
  let activeSeconds = 0;
  const timestamps: number[] = [];

  const flushTurn = (): void => {
    if (turnStart !== undefined && lastStepInTurn !== undefined) {
      const delta = (lastStepInTurn - turnStart) / 1000;
      if (delta > 0 && delta < 3600) activeSeconds += delta;
    }
    turnStart = undefined;
    lastStepInTurn = undefined;
  };

  for (const obj of jsonObjectLines(text)) {
    const type = asString(obj.type) ?? '';
    const createdAt = asString(obj.created_at);
    const ts = createdAt === undefined ? undefined : parseISO8601Date(createdAt)?.getTime();
    if (ts !== undefined) timestamps.push(ts);

    if (type === 'USER_INPUT') {
      flushTurn();
      turnStart = ts;
      lastStepInTurn = ts;
    } else if (ts !== undefined && turnStart !== undefined) {
      // Only extend active turn if step is within 5 minutes of previous step
      if (lastStepInTurn !== undefined && (ts - lastStepInTurn) / 1000 <= 300) lastStepInTurn = ts;
    }

    const rawModel = asString(obj.model) ?? '';
    if (rawModel !== '') {
      const parsed = splitModelAndEffort(rawModel);
      bump(modelCounts, parsed.model);
      if (parsed.effort !== undefined) {
        bump(effortCounts, parsed.effort);
        lastEffort = parsed.effort;
      }
    }

    const stepIn = parseIntValue(obj.input_tokens);
    const stepOut = parseIntValue(obj.output_tokens);
    const stepCache = parseIntValue(obj.cache_read_tokens);
    if (stepIn > 0 || stepOut > 0 || stepCache > 0) {
      telemetry.inputTokens += Math.max(0, stepIn - stepCache);
      telemetry.outputTokens += stepOut;
      telemetry.cacheReadTokens += stepCache;
    }
  }
  flushTurn();

  telemetry.model = mostFrequentKey(modelCounts);
  telemetry.effort = lastEffort ?? mostFrequentKey(effortCounts);
  telemetry.durationSeconds = activeSeconds > 0 ? activeSeconds : activeDuration(timestamps);
  telemetry.estimatedCostUSD = estimateCostUSD(
    telemetry.model,
    telemetry.inputTokens,
    telemetry.outputTokens,
    telemetry.cacheReadTokens,
    telemetry.cacheWriteTokens,
  );
  return compact(telemetry);
}

// MARK: - External SQLite (read-only)

/**
 * Runs a bound-parameter query on an external DB, opened read-only. Every failure yields no rows,
 * like `sqliteRows`. Columns come back as text, with NULL as "".
 */
function queryRows(dbPath: string, sql: string, params: readonly string[]): string[][] {
  let db;
  try {
    db = openReadOnly(dbPath);
  } catch {
    return [];
  }
  try {
    const rows = db.prepare(sql).all(...params) as Record<string, unknown>[];
    return rows.map((row) => Object.values(row).map((value) => (value === null || value === undefined ? '' : String(value))));
  } catch {
    return [];
  } finally {
    db.close();
  }
}

/** `obj[first] ?? obj[second]`: a present key wins even when its value is null. */
function firstPresent(obj: Obj, first: string, second: string): unknown {
  return first in obj ? obj[first] : obj[second];
}

// MARK: - OpenBot (openbot.db)

function extractOpenBot(dbPath: string, threadId: string): SessionTelemetry {
  if (!existsSync(dbPath) || threadId === '') return emptyTelemetry();
  const telemetry = emptyTelemetry();

  // 1. Agent's configured model & reasoningEffort
  const agentRows = queryRows(dbPath, `
    SELECT COALESCE(json_extract(a.agent_json, '$.model'), '') AS c0,
           COALESCE(json_extract(a.agent_json, '$.reasoningEffort'), '') AS c1
    FROM projection_threads t
    LEFT JOIN projection_agents a USING (agent_id)
    WHERE t.thread_id = ?
    LIMIT 1`, [threadId]);
  const agentRow = agentRows[0];
  if (agentRow !== undefined && agentRow.length >= 2) {
    if (agentRow[0] !== '') {
      const parsed = splitModelAndEffort(agentRow[0]);
      telemetry.model = parsed.model;
      if (parsed.effort !== undefined) telemetry.effort = parsed.effort;
    }
    if (agentRow[1] !== '') telemetry.effort = agentRow[1];
  }

  // 2. Exact usage records linked to this thread's turns
  const usageRows = queryRows(dbPath, `
    SELECT COALESCE(u.model, '') AS c0,
           COALESCE(u.tokens_json, '{}') AS c1,
           COALESCE(u.estimated_cost_usd, 0) AS c2
    FROM agent_usage_records u
    INNER JOIN projection_turns pt ON pt.turn_id = u.turn_id
    WHERE pt.thread_id = ?`, [threadId]);
  const modelCounts = new Map<string, number>();
  let totalUSD = 0;
  for (const row of usageRows) {
    if (row.length < 3) continue;
    if (row[0] !== '') bump(modelCounts, splitModelAndEffort(row[0]).model);
    const tokens = asObject(parseJSON(row[1]));
    if (tokens !== undefined) {
      telemetry.inputTokens += parseIntValue(firstPresent(tokens, 'uncachedInput', 'input'));
      telemetry.cacheReadTokens += parseIntValue(firstPresent(tokens, 'cachedInput', 'cacheRead'));
      telemetry.cacheWriteTokens += parseIntValue(firstPresent(tokens, 'cacheWrite', 'cacheCreation'));
      telemetry.outputTokens += parseIntValue(tokens.output);
      telemetry.reasoningTokens += parseIntValue(tokens.reasoning);
    }
    const usd = parseDouble(row[2]);
    if (usd !== undefined && usd > 0) totalUSD += usd;
  }
  const topModel = mostFrequentKey(modelCounts);
  if (topModel !== undefined) telemetry.model = topModel;
  if (totalUSD > 0) {
    telemetry.exactCostUSD = totalUSD;
  } else {
    telemetry.estimatedCostUSD = estimateCostUSD(
      telemetry.model,
      telemetry.inputTokens,
      telemetry.outputTokens,
      telemetry.cacheReadTokens,
      telemetry.cacheWriteTokens,
    );
  }

  // 3. Exact active turn duration from projection_turns
  const turnRows = queryRows(dbPath, `
    SELECT COALESCE(started_at, '') AS c0, COALESCE(completed_at, '') AS c1
    FROM projection_turns
    WHERE thread_id = ?`, [threadId]);
  let activeSecs = 0;
  for (const row of turnRows) {
    if (row.length < 2) continue;
    const start = parseISO8601Date(row[0])?.getTime();
    const end = parseISO8601Date(row[1])?.getTime();
    if (start === undefined || end === undefined) continue;
    const delta = (end - start) / 1000;
    if (delta > 0 && delta < 3600) activeSecs += delta;
  }
  if (activeSecs > 0) telemetry.durationSeconds = activeSecs;
  return compact(telemetry);
}

function parseJSON(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// MARK: - OpenCode (opencode.db)

function extractOpenCode(dbPath: string, sessionId: string): SessionTelemetry {
  if (!dbPath.endsWith('.db') || !existsSync(dbPath) || sessionId === '') return emptyTelemetry();
  const rows = queryRows(dbPath, `
    SELECT COALESCE(data, '') AS c0
    FROM message
    WHERE session_id = ? AND json_extract(data, '$.role') = 'assistant'`, [sessionId]);

  const telemetry = emptyTelemetry();
  const modelCounts = new Map<string, number>();
  let totalCost = 0;
  let activeSecs = 0;

  for (const row of rows) {
    const obj = asObject(parseJSON(row[0] ?? ''));
    if (obj === undefined) continue;
    const rawModel = asString(obj.modelID) ?? '';
    if (rawModel !== '') {
      const parsed = splitModelAndEffort(rawModel);
      bump(modelCounts, parsed.model);
      if (parsed.effort !== undefined) telemetry.effort = parsed.effort;
    }
    const cost = parseDouble(obj.cost);
    if (cost !== undefined && cost > 0) totalCost += cost;
    const tokens = asObject(obj.tokens);
    if (tokens !== undefined) {
      telemetry.inputTokens += parseIntValue(tokens.input);
      telemetry.outputTokens += parseIntValue(tokens.output);
      telemetry.reasoningTokens += parseIntValue(tokens.reasoning);
      const cache = asObject(tokens.cache);
      if (cache !== undefined) {
        telemetry.cacheReadTokens += parseIntValue(cache.read);
        telemetry.cacheWriteTokens += parseIntValue(cache.write);
      }
    }
    const time = asObject(obj.time);
    if (time !== undefined) {
      const created = parseDouble(time.created);
      const completed = parseDouble(time.completed);
      if (created !== undefined && completed !== undefined && completed > created) {
        const delta = (completed - created) / 1000;
        if (delta > 0 && delta < 3600) activeSecs += delta;
      }
    }
  }

  telemetry.model = mostFrequentKey(modelCounts);
  if (totalCost > 0) {
    telemetry.exactCostUSD = totalCost;
  } else {
    telemetry.estimatedCostUSD = estimateCostUSD(
      telemetry.model,
      telemetry.inputTokens,
      telemetry.outputTokens,
      telemetry.cacheReadTokens,
      telemetry.cacheWriteTokens,
    );
  }
  if (activeSecs > 0) telemetry.durationSeconds = activeSecs;
  return compact(telemetry);
}
