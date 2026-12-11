// On-demand cost and token aggregation over
// Session objects for a trailing day window. No network, no readers: callers pass sessions in.

import type {
  AITool,
  DailyToolSlice,
  DailyUsagePoint,
  ProviderQuota,
  ProviderUsageRow,
  Session,
  UsageAnalyticsSnapshot,
} from './models.ts';
import { AI_TOOLS, AI_TOOL_INFO, DISTANT_PAST } from './models.ts';
import { effectiveCostUSD, extractTelemetry, getTelemetryDiskIndex, totalTokens } from './telemetry.ts';

export interface UsageBuildOptions {
  quotas?: ProviderQuota[];
  /** Trailing window in days, clamped to 7...90. Default 30. */
  days?: number;
  toolFilter?: AITool;
  /** Defaults to the current time. */
  now?: Date;
}

interface ProviderAcc {
  costUSD: number;
  tokensWithoutCache: number;
  totalTokens: number;
  cacheReadTokens: number;
  sessions: number;
  sessionsWithData: number;
}

interface DayToolAcc {
  costUSD: number;
  tokensWithoutCache: number;
  totalTokens: number;
  sessions: number;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `keyFormatter` (`yyyy-MM-dd`, local time). */
function dayKey(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** `labelFormatter` (`MMM d`, e.g. "Dec 10", "Dec 1"). */
function dayLabel(date: Date): string {
  return `${MONTHS[date.getMonth()]} ${date.getDate()}`;
}

/** Two-decimal money, rounded like `(x * 100).rounded() / 100`. */
function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** One-decimal percent, rounded like `((x) * 1000).rounded() / 10`. */
function round1(value: number): number {
  return Math.round(value * 1000) / 10;
}

function zeroProviderAcc(): ProviderAcc {
  return { costUSD: 0, tokensWithoutCache: 0, totalTokens: 0, cacheReadTokens: 0, sessions: 0, sessionsWithData: 0 };
}

/**
 * `UsageAnalyticsBuilder.build`. Totals and per-provider rows come from every session in the
 * window. Providers with no tokens and no cost are hidden. Only an unfiltered call prunes the
 * telemetry disk index, because a filtered call does not see every session.
 */
export function buildUsageAnalytics(
  sessions: readonly Session[],
  options: UsageBuildOptions = {},
): UsageAnalyticsSnapshot {
  const clampedDays = Math.max(7, Math.min(options.days ?? 30, 90));
  const toolFilter = options.toolFilter;
  const now = options.now ?? new Date();

  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const windowStart = new Date(startOfToday);
  windowStart.setDate(startOfToday.getDate() - (clampedDays - 1));

  // Ordered calendar day buckets, oldest first.
  const orderedDays: { key: string; label: string }[] = [];
  for (let offset = 0; offset < clampedDays; offset += 1) {
    const day = new Date(windowStart);
    day.setDate(windowStart.getDate() + offset);
    orderedDays.push({ key: dayKey(day), label: dayLabel(day) });
  }
  const validDayKeys = new Set(orderedDays.map((entry) => entry.key));

  const targetSessions = toolFilter === undefined ? sessions : sessions.filter((s) => s.tool === toolFilter);
  if (toolFilter === undefined) {
    getTelemetryDiskIndex()?.prune(new Set(sessions.map((s) => s.path)));
  }

  const providerAccs = new Map<AITool, ProviderAcc>();
  const dailyToolAccs = new Map<string, Map<AITool, DayToolAcc>>();
  const missingTools = new Set<AITool>();

  let totalCostUSD = 0;
  let totalSessionsWithData = 0;
  let totalTokensWithoutCache = 0;
  let totalCacheRead = 0;
  let totalProcessedTokens = 0;
  let totalInputDenominator = 0;
  let totalDuration = 0;

  for (const session of targetSessions) {
    const t = extractTelemetry(session);
    const cost = effectiveCostUSD(t) ?? 0;
    const withoutCache = t.inputTokens + t.outputTokens + t.cacheWriteTokens;
    const processed = totalTokens(t);
    const hasTokenData = processed > 0 || cost > 0;

    const pAcc = providerAccs.get(session.tool) ?? zeroProviderAcc();
    pAcc.sessions += 1;
    if (hasTokenData) {
      pAcc.sessionsWithData += 1;
      pAcc.costUSD += cost;
      pAcc.tokensWithoutCache += withoutCache;
      pAcc.totalTokens += processed;
      pAcc.cacheReadTokens += t.cacheReadTokens;

      totalSessionsWithData += 1;
      totalCostUSD += cost;
      totalTokensWithoutCache += withoutCache;
      totalCacheRead += t.cacheReadTokens;
      totalProcessedTokens += processed;
      totalInputDenominator += t.inputTokens + t.cacheReadTokens + t.cacheWriteTokens;
    } else {
      missingTools.add(session.tool);
    }
    if (t.durationSeconds !== undefined && t.durationSeconds > 0) totalDuration += t.durationSeconds;
    providerAccs.set(session.tool, pAcc);

    if (session.modified.getTime() !== DISTANT_PAST.getTime()) {
      const key = dayKey(session.modified);
      if (validDayKeys.has(key)) {
        const dayMap = dailyToolAccs.get(key) ?? new Map<AITool, DayToolAcc>();
        const slice = dayMap.get(session.tool) ?? { costUSD: 0, tokensWithoutCache: 0, totalTokens: 0, sessions: 0 };
        slice.sessions += 1;
        if (hasTokenData) {
          slice.costUSD += cost;
          slice.tokensWithoutCache += withoutCache;
          slice.totalTokens += processed;
        }
        dayMap.set(session.tool, slice);
        dailyToolAccs.set(key, dayMap);
      }
    }
  }

  const cacheHitRatePercent = totalInputDenominator > 0
    ? round1(totalCacheRead / totalInputDenominator)
    : 0;

  // Provider rows: hide agents with no tokens and no cost, then sort by cost, tokens, sessions, name.
  const providerRows: ProviderUsageRow[] = [];
  for (const [tool, acc] of providerAccs) {
    if (!(acc.totalTokens > 0 || acc.costUSD > 0)) continue;
    providerRows.push({
      tool,
      toolName: AI_TOOL_INFO[tool].displayName,
      costUSD: round2(acc.costUSD),
      costSharePercent: totalCostUSD > 0 ? round1(acc.costUSD / totalCostUSD) : 0,
      tokensWithoutCache: acc.tokensWithoutCache,
      totalTokens: acc.totalTokens,
      cacheReadTokens: acc.cacheReadTokens,
      sessions: acc.sessions,
      sessionsWithData: acc.sessionsWithData,
    });
  }
  providerRows.sort((a, b) => {
    if (Math.abs(a.costUSD - b.costUSD) > 0.0001) return b.costUSD - a.costUSD;
    if (a.totalTokens !== b.totalTokens) return b.totalTokens - a.totalTokens;
    if (a.sessions !== b.sessions) return b.sessions - a.sessions;
    if (a.toolName === b.toolName) return 0;
    return a.toolName < b.toolName ? -1 : 1;
  });

  const providerRank = new Map(providerRows.map((row, index) => [row.tool, index]));
  const rankOf = (tool: string): number => providerRank.get(tool as AITool) ?? 999;

  const daily: DailyUsagePoint[] = orderedDays.map((entry) => {
    const dayMap = dailyToolAccs.get(entry.key) ?? new Map<AITool, DayToolAcc>();
    // Stack consistently in provider order (highest overall spend at the bottom of the bar).
    const byTool: DailyToolSlice[] = [...dayMap]
      .map(([tool, acc]) => ({
        tool,
        toolName: AI_TOOL_INFO[tool].displayName,
        costUSD: round2(acc.costUSD),
        tokensWithoutCache: acc.tokensWithoutCache,
        totalTokens: acc.totalTokens,
        sessions: acc.sessions,
      }))
      .sort((a, b) => rankOf(a.tool) - rankOf(b.tool));
    const dayCost = byTool.reduce((sum, slice) => sum + slice.costUSD, 0);
    return {
      dateKey: entry.key,
      label: entry.label,
      totalCostUSD: round2(dayCost),
      totalTokens: byTool.reduce((sum, slice) => sum + slice.totalTokens, 0),
      tokensWithoutCache: byTool.reduce((sum, slice) => sum + slice.tokensWithoutCache, 0),
      sessions: byTool.reduce((sum, slice) => sum + slice.sessions, 0),
      byTool,
    };
  });

  return {
    days: clampedDays,
    totalCostUSD: round2(totalCostUSD),
    totalSessions: targetSessions.length,
    sessionsWithData: totalSessionsWithData,
    toolsMissingTokenData: AI_TOOLS.filter((tool) => missingTools.has(tool)).map((tool) => AI_TOOL_INFO[tool].displayName),
    tokensWithoutCacheReads: totalTokensWithoutCache,
    cacheReadTokens: totalCacheRead,
    processedTokensWithCacheReads: totalProcessedTokens,
    cacheHitRatePercent,
    totalDurationSeconds: Math.round(totalDuration),
    providers: providerRows,
    daily,
    quotas: options.quotas ?? [],
  };
}
