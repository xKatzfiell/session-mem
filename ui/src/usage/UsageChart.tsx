import { useState } from 'react';
import type { DailyUsagePoint } from '../api';
import { AgentIcon } from '../components/AgentIcon';
import { formatAxisUSD, formatUSD, niceStep } from './format';

export interface ChartSeries {
  tool: string;
  toolName: string;
}

const W = 760;
const H = 240;
const PAD_L = 56;
const PAD_R = 8;
const PAD_T = 12;
const PAD_B = 28;
const PLOT_W = W - PAD_L - PAD_R;
const PLOT_H = H - PAD_T - PAD_B;
const BAR_MAX = 24; // Mark spec: bars at most 24px thick.
const BAR_MIN = 4;
const RADIUS = 4; // Data end is rounded; the baseline end stays square.

const fillOf = (tool: string) => `var(--color-tool-${tool}, var(--color-accent))`;

/**
 * Stacked daily cost, one bar per day, segments in `series` order (fixed, so an agent keeps its slot).
 * Hovering a day highlights its column and shows a card with each agent's cost and the total; the table toggle in
 * UsageView is the accessible alternative.
 */
export function UsageChart({ daily, series }: { daily: DailyUsagePoint[]; series: ChartSeries[] }) {
  const total = daily.reduce((sum, d) => sum + d.totalCostUSD, 0);
  const step = niceStep(Math.max(0, ...daily.map((d) => d.totalCostUSD)));
  const yMax = Math.max(step * 4, 0.04);
  const y = (value: number) => PAD_T + PLOT_H - (value / yMax) * PLOT_H;
  const n = Math.max(1, daily.length);
  const slot = PLOT_W / n;
  const barW = Math.min(BAR_MAX, Math.max(BAR_MIN, slot * 0.6));
  const labelEvery = n <= 10 ? 1 : n <= 35 ? 4 : 10;
  const [hover, setHover] = useState<number | null>(null);
  const [pointer, setPointer] = useState<Pointer | null>(null);
  const hovered = hover === null ? undefined : daily[hover];

  return (
    <div className="relative">
      <svg
        onPointerMove={(event) => {
          const box = event.currentTarget.getBoundingClientRect();
          setPointer({ x: event.clientX - box.left, y: event.clientY - box.top, w: box.width, h: box.height });
        }}
        onPointerLeave={() => setHover(null)}
        role="img"
        aria-label={`Daily cost for ${daily.length} days, ${formatUSD(total)} in total. Use View daily data for exact values.`}
        viewBox={`0 0 ${W} ${H}`}
        className="block h-auto w-full"
      >
        {[0, 1, 2, 3, 4].map((i) => (
          <g key={i}>
            <line x1={PAD_L} x2={W - PAD_R} y1={y(step * i)} y2={y(step * i)} strokeWidth={1} className="stroke-hairline" />
            <text x={PAD_L - 8} y={y(step * i) + 4} textAnchor="end" className="fill-tertiary text-11 tabular-nums">
              {formatAxisUSD(step * i)}
            </text>
          </g>
        ))}
        {daily.map((d, idx) => {
          const cx = PAD_L + idx * slot + slot / 2;
          const x = cx - barW / 2;
          const slices = series
            .map((s) => d.byTool.find((t) => t.tool === s.tool))
            .filter((t): t is NonNullable<typeof t> => t !== undefined && t.costUSD > 0);
          const breakdown = slices.map((s) => `${s.toolName} ${formatUSD(s.costUSD)}`).join(', ');
          let acc = 0;
          const segments = slices.map((slice, si) => {
            const bottom = y(acc);
            acc += slice.costUSD;
            const top = y(acc);
            const h = Math.max(2, bottom - top);
            const style = { fill: fillOf(slice.tool) };
            // Surface-coloured stroke makes the 2px gap between stacked segments.
            const common = { style, strokeWidth: 2, className: 'stroke-canvas' };
            if (si !== slices.length - 1) {
              return <rect key={slice.tool} x={x} y={top} width={barW} height={h} {...common} />;
            }
            const r = Math.min(RADIUS, barW / 2, h / 2);
            const path =
              `M${x},${bottom} V${top + r} Q${x},${top} ${x + r},${top} H${x + barW - r} ` +
              `Q${x + barW},${top} ${x + barW},${top + r} V${bottom} Z`;
            return <path key={slice.tool} d={path} {...common} />;
          });
          return (
            <g key={d.dateKey}>
              {hover === idx && <rect x={PAD_L + idx * slot} y={PAD_T} width={slot} height={PLOT_H} className="fill-surface" />}
              {segments}
              <rect
                x={PAD_L + idx * slot}
                y={PAD_T}
                width={slot}
                height={PLOT_H}
                fill="transparent"
                aria-label={`${d.label}: ${formatUSD(d.totalCostUSD)}${breakdown ? `. ${breakdown}` : ''}`}
                onPointerEnter={() => setHover(idx)}
              />
              {(idx === n - 1 || (idx % labelEvery === 0 && n - 1 - idx >= Math.ceil(labelEvery / 2))) && (
                <text x={cx} y={H - 8} textAnchor="middle" className="fill-tertiary text-11">
                  {d.label}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      {hovered && pointer && <DayCard day={hovered} series={series} pointer={pointer} />}
      {series.length >= 2 && (
        <ul aria-label="Agents in chart" className="mt-3 flex flex-wrap gap-x-4 gap-y-1.5 text-12 text-secondary">
          {series.map((s) => (
            <li key={s.tool} className="flex items-center gap-1.5">
              <span aria-hidden="true" className="size-2.5 rounded-xs" style={{ background: fillOf(s.tool) }} />
              {s.toolName}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

interface Pointer {
  x: number;
  y: number;
  w: number;
  h: number;
}

const GAP = 14;

/** Follows the pointer below-right of it, flipping left or up in the far half so it stays inside the chart. */
function DayCard({ day, series, pointer: p }: { day: DailyUsagePoint; series: ChartSeries[]; pointer: Pointer }) {
  const [year, month, date] = day.dateKey.split('-').map(Number);
  const title = new Date(year!, month! - 1, date!).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute top-0 left-0 z-10 min-w-44 rounded-lg border border-hairline bg-canvas/75 p-3 text-12 shadow-lg backdrop-blur-md"
      style={{
        transform:
          `translate(${p.x > p.w / 2 ? `calc(${p.x - GAP}px - 100%)` : `${p.x + GAP}px`}, ` +
          `${p.y > p.h / 2 ? `calc(${p.y - GAP}px - 100%)` : `${p.y + GAP}px`})`,
      }}
    >
      <p className="mb-2 font-semibold text-primary">{title}</p>
      <ul className="flex flex-col gap-1.5">
        {series.map((s) => (
          <li key={s.tool} className="flex items-center gap-2">
            <AgentIcon tool={s.tool} size={14} />
            <span className="flex-1 text-secondary">{s.toolName}</span>
            <span className="tabular-nums text-primary">{formatUSD(day.byTool.find((t) => t.tool === s.tool)?.costUSD ?? 0)}</span>
          </li>
        ))}
      </ul>
      <div className="mt-2 flex items-center gap-2 border-t border-hairline pt-2">
        <span className="flex-1 pl-[22px] text-secondary">Total</span>
        <span className="tabular-nums font-semibold text-primary">{formatUSD(day.totalCostUSD)}</span>
      </div>
    </div>
  );
}
