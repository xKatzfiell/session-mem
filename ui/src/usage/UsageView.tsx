import { useState } from 'react';
import { useMcpStats, useUsage, type ProviderQuota, type UsageAnalyticsSnapshot } from '../api';
import { AgentIcon } from '../components/AgentIcon';
import { Button, EmptyState, Segmented, Skeleton } from '../components/ui';
import { useDelayedFlag } from '../app/useDelayedFlag';
import { ViewFrame } from '../app/ViewFrame';
import { formatDuration, formatTokens, formatUSD } from './format';
import { UsageChart, type ChartSeries } from './UsageChart';

type Range = '7' | '30' | '90';
const RANGES: ReadonlyArray<{ value: Range; label: string }> = [
  { value: '7', label: '7d' },
  { value: '30', label: '30d' },
  { value: '90', label: '90d' },
];

// Stack order for known agents. Fixed, so an agent keeps its slot; unknown agents follow in first-seen order.
const TOOL_ORDER = ['copilot', 'opencode', 'qwen', 'codex', 'gemini', 'hermes', 'cursor', 'claude', 'ollama', 'pi', 'openbot'];

function chartSeries(usage: UsageAnalyticsSnapshot): ChartSeries[] {
  const names = new Map<string, string>();
  for (const day of usage.daily) {
    for (const slice of day.byTool) {
      if (slice.costUSD > 0 && !names.has(slice.tool)) names.set(slice.tool, slice.toolName);
    }
  }
  const known = TOOL_ORDER.filter((tool) => names.has(tool));
  const unknown = [...names.keys()].filter((tool) => !TOOL_ORDER.includes(tool));
  return [...known, ...unknown].map((tool) => ({ tool, toolName: names.get(tool) ?? tool }));
}

/** "Claude 80% · Weekly 60% left" for quota agents, "Local" for local runtimes, nothing otherwise. */
function quotaTag(quota: ProviderQuota | undefined): string | null {
  if (!quota) return null;
  if (quota.kind === 'local') return 'Local';
  if (quota.kind !== 'quota' || !quota.available) return null;
  const parts = [quota.dailyWindow, quota.weeklyWindow]
    .filter((w) => w !== undefined)
    .map((w) => `${w.label} ${Math.round(w.remainingPercent)}%`);
  return parts.length > 0 ? `${parts.join(' · ')} left` : null;
}

export function UsageView() {
  const [range, setRange] = useState<Range>('30');
  const [showTable, setShowTable] = useState(false);
  const usage = useUsage({ days: Number(range) });
  const data = usage.data;
  // No skeleton for fast loads; a refetch keeps the last data on screen.
  const showSkeleton = useDelayedFlag(usage.loading && data === null);

  const actions = (
    <Segmented label="Time window" value={range} options={RANGES} onChange={setRange} />
  );

  if (!data) {
    return (
      <ViewFrame title="Usage" actions={actions}>
        {usage.error ? (
          <div role="alert">
            <EmptyState
              title="Couldn't load usage"
              description={usage.error}
              action={<Button onClick={usage.reload}>Try again</Button>}
            />
          </div>
        ) : showSkeleton ? (
          <div aria-busy="true" className="flex flex-col gap-4">
            <Skeleton className="h-5 w-64" />
            <Skeleton className="h-40 w-full" />
          </div>
        ) : null}
      </ViewFrame>
    );
  }

  const quotas = new Map(data.quotas.map((q) => [q.tool, q]));
  const series = chartSeries(data);
  const missing = data.toolsMissingTokenData;
  const missingText =
    missing.length === 0
      ? ''
      : `Some sessions with ${missing.length <= 3 ? missing.join(', ') : `${missing.slice(0, 3).join(', ')} and others`} have no token data. These totals do not include them.`;
  const days = data.daily.filter((d) => d.totalCostUSD > 0 || d.sessions > 0).slice().reverse();

  return (
    <ViewFrame title="Usage" actions={actions}>
      <p className="text-12 text-secondary">
        {data.totalSessions} sessions · API estimate · USD
        {data.totalDurationSeconds > 0 && ` · ${formatDuration(data.totalDurationSeconds)} active`}
        {missingText && <span className="block text-tertiary">{missingText}</span>}
      </p>

      <section aria-labelledby="usage-agents" className="flex flex-col gap-3">
        <h2 id="usage-agents" className="text-14 font-semibold">Agents</h2>
        {data.providers.length === 0 ? (
          <EmptyState title="No usage data yet" description="Session telemetry will appear here once local agent logs are detected." />
        ) : (
          <ul className="flex flex-col divide-y divide-hairline">
            {data.providers.map((p) => {
              const tag = quotaTag(quotas.get(p.tool));
              const tokens = p.tokensWithoutCache > 0
                ? `${formatTokens(p.tokensWithoutCache)} tokens`
                : `${p.sessions} session${p.sessions === 1 ? '' : 's'}`;
              return (
                <li key={p.tool} className="flex flex-col gap-1 py-3">
                  <div className="flex items-center justify-between gap-3">
                    <span className="flex min-w-0 items-center gap-2 text-13 font-medium">
                      <AgentIcon tool={p.tool} size={18} />
                      <span className="truncate">{p.toolName}</span>
                      {tag && <span className="rounded-pill bg-active px-2 text-11 font-normal text-secondary">{tag}</span>}
                    </span>
                    <span className="shrink-0 text-13 font-semibold tabular-nums">{formatUSD(p.costUSD)}</span>
                  </div>
                  <span className="pl-7 text-12 text-secondary">
                    {`${p.costSharePercent.toFixed(1)}% of known cost · ${tokens}`}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section aria-labelledby="usage-daily" className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <h2 id="usage-daily" className="text-14 font-semibold">Daily cost</h2>
          <Button variant="ghost" size="sm" aria-expanded={showTable} aria-controls="usage-daily-table" onClick={() => setShowTable((v) => !v)}>
            {showTable ? 'Hide daily data' : 'View daily data'}
          </Button>
        </div>
        {data.daily.length === 0 ? (
          <p className="text-13 text-secondary">No daily activity recorded in this window.</p>
        ) : (
          <UsageChart daily={data.daily} series={series} />
        )}
        {showTable && (
          <div id="usage-daily-table" className="overflow-x-auto">
            {days.length === 0 ? (
              <p className="text-13 text-secondary">No daily activity recorded in this window.</p>
            ) : (
              <table className="w-full border-collapse text-13">
                <caption className="sr-only">Daily cost, newest first</caption>
                <thead>
                  <tr className="border-b border-hairline text-left text-12 text-tertiary">
                    <th scope="col" className="py-2 pr-3 font-medium">Date</th>
                    <th scope="col" className="py-2 pr-3 font-medium">Breakdown</th>
                    <th scope="col" className="py-2 pr-3 text-right font-medium">Sessions</th>
                    <th scope="col" className="py-2 pr-3 text-right font-medium">Tokens</th>
                    <th scope="col" className="py-2 text-right font-medium">Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {days.map((d) => (
                    <tr key={d.dateKey} className="border-b border-hairline last:border-0">
                      <th scope="row" className="py-2 pr-3 text-left font-normal">
                        {d.label} <span className="text-tertiary">({d.dateKey})</span>
                      </th>
                      <td className="py-2 pr-3 text-secondary">
                        {d.byTool.map((s) => `${s.toolName} ${formatUSD(s.costUSD)}`).join(' · ') || '—'}
                      </td>
                      <td className="py-2 pr-3 text-right tabular-nums">{d.sessions}</td>
                      <td className="py-2 pr-3 text-right tabular-nums">{formatTokens(d.tokensWithoutCache)}</td>
                      <td className="py-2 text-right font-semibold tabular-nums">{formatUSD(d.totalCostUSD)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </section>

      <section aria-labelledby="usage-totals" className="flex flex-col gap-3">
        <h2 id="usage-totals" className="text-14 font-semibold">Totals</h2>
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Tile label="Cost, API estimate" value={formatUSD(data.totalCostUSD)} />
          <Tile label="Sessions" value={data.totalSessions.toLocaleString()} />
          <Tile label="Tokens without cache reads" value={formatTokens(data.tokensWithoutCacheReads)} />
          <Tile label="Cache hit rate" value={`${data.cacheHitRatePercent.toFixed(1)}%`} />
        </dl>
      </section>

      <McpSavings />
    </ViewFrame>
  );
}

function Tile({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-1 rounded-md border border-hairline bg-surface p-4">
      <dt className="text-12 text-secondary">{label}</dt>
      <dd className="m-0 text-20 font-semibold">{value}</dd>
    </div>
  );
}

/** Estimated tokens (chars / 4) the MCP tools sent to agents, against the transcript text those answers covered. */
function McpSavings() {
  const stats = useMcpStats().data;
  if (!stats) return null;
  const tokens = (chars: number) => formatTokens(Math.round(chars / 4));
  const saved = stats.coveredChars > 0 ? Math.max(0, 1 - stats.sentChars / stats.coveredChars) * 100 : 0;
  return (
    <section aria-labelledby="usage-mcp" className="flex flex-col gap-3">
      <h2 id="usage-mcp" className="text-14 font-semibold">MCP token savings</h2>
      <p className="m-0 text-13 text-secondary">
        What agents received from SessionMem, compared with reading the full transcripts of the same sessions. Tokens are estimated as characters ÷ 4
        {stats.since ? `, since ${new Date(stats.since).toLocaleDateString()}` : ''}.
      </p>
      {stats.calls === 0 ? (
        <p className="m-0 rounded-md border border-hairline bg-surface p-4 text-13 text-secondary">
          No MCP calls recorded yet. Restart your agents so they load this version, then ask one about a past session.
        </p>
      ) : (
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Tile label="MCP calls" value={stats.calls.toLocaleString()} />
        <Tile label="Sent to agents" value={`≈${tokens(stats.sentChars)}`} />
        <Tile label="Transcripts covered" value={`≈${tokens(stats.coveredChars)}`} />
        <Tile label="Saved" value={`${saved.toFixed(1)}%`} />
      </dl>
      )}
    </section>
  );
}
