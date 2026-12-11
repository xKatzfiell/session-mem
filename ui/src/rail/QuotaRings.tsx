import { useState, type ReactNode } from 'react';
import { useQuotas, type ProviderQuota, type QuotaWindow } from '../api';
import { AgentIcon } from '../components/AgentIcon';
import { IconGauge } from '../components/icons';
import { Popover } from '../components/ui';

// Ring geometry (42px box): outer = weekly, inner = daily. Same radii and stroke as the legacy rail.
const R_OUTER = 18;
const R_INNER = 13;
const STROKE = 3.2;
const C_OUTER = 2 * Math.PI * R_OUTER;
const C_INNER = 2 * Math.PI * R_INNER;

const clamp = (v: number) => Math.max(0, Math.min(100, v));

const toolColor = (tool: string) => `var(--color-tool-${tool}, var(--color-accent))`;

/** Below this much quota left the ring turns neon red, so the one running out stands out from the rest. */
const LOW_PCT = 15;
const quotaColor = (pct: number, tool: string) => (pct < LOW_PCT ? 'var(--color-danger)' : toolColor(tool));
const lowGlow = (pct: number | null) => (pct !== null && pct < LOW_PCT ? 'drop-shadow(0 0 2.5px var(--color-danger))' : undefined);

/** Activity arc length for agents without a quota: scales with sessions, with a visible minimum. */
const activityPct = (sessions: number, perSession: number) => Math.min(100, Math.max(12, sessions * perSession));

function windowName(w: QuotaWindow, fallback: string): string {
  const names: Record<string, string> = { '5h': '5-hour', '7d': 'Weekly' };
  return names[w.label] ?? fallback;
}

const plural = (n: number) => `${n} session${n === 1 ? '' : 's'}`;

/** Stack of rings, one per agent with quota or activity. Hidden when there is nothing to show. */
export function QuotaRings({ onOpenUsage }: { onOpenUsage: () => void }) {
  const { data } = useQuotas();
  const list = data?.quotas ?? [];
  if (list.length === 0) return null;
  return (
    <div role="group" aria-label="Remaining AI quotas" className="flex min-h-0 flex-col items-center gap-1.5 overflow-y-auto py-0.5 [scrollbar-width:none]">
      {list.map((q) => (
        <QuotaRing key={q.tool} quota={q} onOpenUsage={onOpenUsage} />
      ))}
    </div>
  );
}

function QuotaRing({ quota: q, onOpenUsage }: { quota: ProviderQuota; onOpenUsage: () => void }) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const id = `quota-pop-${q.tool}`;

  const isQuota = q.kind === 'quota' || q.kind === 'local';
  const dRem = isQuota && q.dailyWindow ? clamp(q.dailyWindow.remainingPercent) : null;
  const wRem = isQuota && q.weeklyWindow ? clamp(q.weeklyWindow.remainingPercent) : null;
  const dSess = q.dailySessions ?? 0;
  const wSess = q.weeklySessions ?? 0;

  // Quota agents show remaining %; activity-only agents show sessions (outer = week, inner = day).
  const outerPct = isQuota ? wRem : wSess > 0 ? activityPct(wSess, 10) : null;
  const innerPct = isQuota ? dRem : dSess > 0 ? activityPct(dSess, 20) : null;
  const outerStroke = isQuota && wRem !== null ? quotaColor(wRem, q.tool) : toolColor(q.tool);
  const innerStroke = isQuota && dRem !== null ? quotaColor(dRem, q.tool) : toolColor(q.tool);

  let summary: string;
  if (q.kind === 'local') summary = 'local runtime';
  else if (isQuota) {
    const left = [dRem, wRem].filter((v): v is number => v !== null);
    summary = left.length > 0 ? `${Math.round(Math.min(...left))}% left` : 'no quota data';
  } else summary = `${plural(dSess)} today`;
  const label = `${q.toolName}${q.planType ? ` (${q.planType})` : ''}: ${summary}`;

  const show = () => setOpen(true);
  const hide = () => setOpen(false);

  return (
    <>
      <button
        ref={setAnchor}
        type="button"
        aria-label={label}
        aria-describedby={open ? id : undefined}
        onClick={() => {
          hide();
          onOpenUsage();
        }}
        onPointerEnter={show}
        onPointerLeave={hide}
        onFocus={(event) => {
          if (event.target.matches(':focus-visible')) show();
        }}
        onBlur={hide}
        className="relative flex size-[42px] shrink-0 cursor-pointer items-center justify-center rounded-lg"
      >
        <svg viewBox="0 0 42 42" aria-hidden="true" className="absolute inset-0 size-full -rotate-90">
          <circle cx="21" cy="21" r={R_OUTER} fill="none" strokeWidth={STROKE} className="stroke-strong" />
          {outerPct !== null && (
            <circle
              cx="21"
              cy="21"
              r={R_OUTER}
              fill="none"
              strokeWidth={STROKE}
              strokeLinecap="round"
              strokeDasharray={C_OUTER}
              strokeDashoffset={C_OUTER * (1 - outerPct / 100)}
              style={{ stroke: outerStroke, opacity: isQuota ? 1 : 0.55, filter: isQuota ? lowGlow(wRem) : undefined }}
            />
          )}
          <circle cx="21" cy="21" r={R_INNER} fill="none" strokeWidth={STROKE} className="stroke-strong" />
          {innerPct !== null && (
            <circle
              cx="21"
              cy="21"
              r={R_INNER}
              fill="none"
              strokeWidth={STROKE}
              strokeLinecap="round"
              strokeDasharray={C_INNER}
              strokeDashoffset={C_INNER * (1 - innerPct / 100)}
              style={{ stroke: innerStroke, opacity: isQuota ? 1 : 0.85, filter: isQuota ? lowGlow(dRem) : undefined }}
            />
          )}
        </svg>
        <span className="pointer-events-none relative flex">
          <AgentIcon tool={q.tool} size={15} />
        </span>
      </button>
      <Popover
        open={open}
        anchor={anchor}
        onDismiss={hide}
        placement="right"
        role="tooltip"
        id={id}
        dismissOnOutside={false}
        className="w-72 p-0!"
      >
        <QuotaCard quota={q} />
      </Popover>
    </>
  );
}

/** Hover or focus card: header, agent row, then bars (quota) or activity rows, then a freshness footer. */
function QuotaCard({ quota: q }: { quota: ProviderQuota }) {
  const windows = [
    [q.dailyWindow, '5-hour'],
    [q.weeklyWindow, 'Weekly'],
  ] as const;
  const notes: string[] = [];
  if (q.kind === 'quota') {
    if (q.dailySessions > 0 || q.weeklySessions > 0) {
      notes.push(`Sessions: ${q.dailySessions} today · ${q.weeklySessions} this week`);
    }
    if (!q.available && q.hint) notes.push(q.hint);
  } else if (q.kind === 'local') {
    notes.push('Local · no quota');
  }
  const age = q.updatedAt ? Math.floor((Date.now() / 1000 - q.updatedAt) / 60) : null;

  return (
    <div className="p-3 text-13 leading-snug text-primary">
      <div className="mb-2.5 flex items-center gap-1.5 text-secondary">
        <IconGauge />
        <span className="font-semibold text-primary">Usage</span>
      </div>
      <div className="mb-2.5 flex items-center gap-2 border-b border-hairline pb-2.5">
        <AgentIcon tool={q.tool} size={16} />
        <span className="font-semibold">{q.toolName}</span>
        {q.planType && <span className="text-secondary">({q.planType})</span>}
      </div>
      {q.kind === 'quota' ? (
        <div className="grid grid-cols-[52px_minmax(56px,1fr)_max-content_max-content] items-center gap-x-2.5 gap-y-2">
          {windows.map(([w, fallback]) => {
            if (!w || typeof w.remainingPercent !== 'number') return null;
            const rem = clamp(w.remainingPercent);
            return (
              <Row key={fallback} label={windowName(w, fallback)}>
                <span className="relative block h-1.5 overflow-hidden rounded-pill bg-active">
                  <span className="absolute inset-y-0 left-0 rounded-pill" style={{ width: `${rem}%`, background: quotaColor(rem, q.tool) }} />
                </span>
                <span className="whitespace-nowrap text-right font-semibold tabular-nums">{Math.round(rem)}% left</span>
                <span className="whitespace-nowrap text-right text-secondary">{w.resetsInText ?? ''}</span>
              </Row>
            );
          })}
        </div>
      ) : (
        <div className="grid grid-cols-[52px_minmax(56px,1fr)_max-content_max-content] items-center gap-x-2.5 gap-y-2">
          <Row label="Today">
            <span />
            <span />
            <span className="whitespace-nowrap text-right font-semibold tabular-nums">{plural(q.dailySessions ?? 0)}</span>
          </Row>
          <Row label="This week">
            <span />
            <span />
            <span className="whitespace-nowrap text-right font-semibold tabular-nums">{plural(q.weeklySessions ?? 0)}</span>
          </Row>
        </div>
      )}
      {notes.length > 0 && (
        <div className="mt-2.5 grid gap-1 text-secondary">
          {notes.map((note) => (
            <span key={note}>{note}</span>
          ))}
        </div>
      )}
      <div className="mt-2.5 border-t border-hairline pt-2 text-12 text-secondary">
        {age === null ? '' : age < 1 ? 'updated just now' : `updated ${age} min ago`}
      </div>
    </div>
  );
}

/** One grid row: label, then the cells passed as children (bar, value, reset). */
function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <span className="text-secondary">{label}</span>
      {children}
    </>
  );
}
