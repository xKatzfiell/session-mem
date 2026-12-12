// mcp-stats.json: running totals of what the MCP tools sent to agents versus the transcript text they covered.
// "Covered" = the full visible text of every session the answer listed or read, i.e. what an agent would have
// had to read to learn the same thing from the files. Tokens are estimated in the UI as chars / 4.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface ToolTotals {
  calls: number;
  /** Characters of tool output sent to the agent. */
  sentChars: number;
  /** Characters of transcript text the output covered. */
  coveredChars: number;
}

export interface McpStats extends ToolTotals {
  /** ISO time of the first recorded call. */
  since: string | null;
  byTool: Record<string, ToolTotals>;
}

const EMPTY: McpStats = { since: null, calls: 0, sentChars: 0, coveredChars: 0, byTool: {} };

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}

function totals(v: unknown): ToolTotals {
  const o = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>;
  return { calls: num(o.calls), sentChars: num(o.sentChars), coveredChars: num(o.coveredChars) };
}

export function readMcpStats(file: string): McpStats {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const byTool: Record<string, ToolTotals> = {};
    if (typeof raw.byTool === 'object' && raw.byTool !== null) {
      for (const [name, value] of Object.entries(raw.byTool)) byTool[name] = totals(value);
    }
    return { ...totals(raw), since: typeof raw.since === 'string' ? raw.since : null, byTool };
  } catch {
    return { ...EMPTY, byTool: {} };
  }
}

/** Adds one call. Never throws: stats must not break a tool call. */
export function recordMcpCall(file: string, tool: string, sentChars: number, coveredChars: number, now = new Date()): void {
  try {
    // shortcut: read-modify-write without a lock; two agents calling at the same instant can lose one call. Upgrade with an append-only log if exact counts matter.
    const stats = readMcpStats(file);
    const add = (t: ToolTotals) => ({ calls: t.calls + 1, sentChars: t.sentChars + sentChars, coveredChars: t.coveredChars + coveredChars });
    const next: McpStats = {
      ...add(stats),
      since: stats.since ?? now.toISOString(),
      byTool: { ...stats.byTool, [tool]: add(stats.byTool[tool] ?? { calls: 0, sentChars: 0, coveredChars: 0 }) },
    };
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(next));
    renameSync(tmp, file);
  } catch {
    // Ignored.
  }
}
