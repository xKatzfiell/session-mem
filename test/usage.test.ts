import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AITool, Session } from '../src/models.ts';
import { DISTANT_PAST } from '../src/models.ts';
import { buildUsageAnalytics } from '../src/usage.ts';

function session(tool: AITool, sessionId: string, path: string, modified: Date): Session {
  return {
    id: `${tool}:standard:${sessionId}`,
    sessionId,
    tool,
    origin: 'standard',
    path,
    cwd: '/tmp',
    messages: [],
    modified,
    nativeTitle: null,
    title: sessionId,
    visibleMessageCount: 0,
    injectedMessageCount: 0,
    isOpenBotManaged: false,
  };
}

const NOW = new Date(2026, 11, 11, 12, 0, 0); // local noon, so every "today" offset is unambiguous

function fixtures(fn: (sessions: Session[], root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'usage-'));
  try {
    const claudePath = join(root, 'claude.jsonl');
    writeFileSync(claudePath, [
      '{"type":"assistant","message":{"id":"m1","model":"claude-opus-5-5","usage":{"input_tokens":1000,"output_tokens":500,"cache_read_input_tokens":3000}}}',
      '{"type":"cost-state","totalCostUSD":0.5,"totalDuration":60000}',
    ].join('\n'));
    const codexPath = join(root, 'codex.jsonl');
    writeFileSync(codexPath, '{"type":"turn_context","payload":{"model":"gpt-6"}}\n');
    const sessions = [
      session('claude', 'today', claudePath, NOW),
      session('claude', 'old', claudePath, new Date(NOW.getTime() - 40 * 86_400_000)),
      session('codex', 'empty', codexPath, NOW),
    ];
    fn(sessions, root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('clamps the window to 7...90 days and defaults to 30', () => {
  fixtures((sessions) => {
    assert.equal(buildUsageAnalytics(sessions, { now: NOW, days: 3 }).days, 7);
    assert.equal(buildUsageAnalytics(sessions, { now: NOW, days: 200 }).days, 90);
    const def = buildUsageAnalytics(sessions, { now: NOW });
    assert.equal(def.days, 30);
    assert.equal(def.daily.length, 30);
    assert.equal(buildUsageAnalytics(sessions, { now: NOW, days: 7 }).daily.length, 7);
  });
});

test('providers with no tokens and no cost are hidden, and their tool is reported as missing token data', () => {
  fixtures((sessions) => {
    const snap = buildUsageAnalytics(sessions, { now: NOW });
    assert.deepEqual(snap.providers.map((p) => p.tool), ['claude']);
    assert.deepEqual(snap.toolsMissingTokenData, ['Codex']);
    assert.equal(snap.totalSessions, 3);
    assert.equal(snap.sessionsWithData, 2);
    // Both Claude sessions read the same transcript, so each contributes its 0.5 USD.
    assert.equal(snap.totalCostUSD, 1);
    assert.equal(snap.providers[0].sessions, 2);
    assert.equal(snap.providers[0].sessionsWithData, 2);
    assert.equal(snap.providers[0].costSharePercent, 100);
  });
});

test('daily buckets only count sessions inside the window, while totals include every session', () => {
  fixtures((sessions) => {
    const snap = buildUsageAnalytics(sessions, { now: NOW, days: 30 });
    const today = snap.daily[snap.daily.length - 1];
    assert.equal(today.label, 'Dec 11');
    assert.equal(today.dateKey, '2026-12-11');
    assert.equal(today.sessions, 2);
    assert.equal(today.totalTokens, 4500);
    const total = snap.daily.reduce((sum, day) => sum + day.sessions, 0);
    assert.equal(total, 2, 'the 40-day-old session is outside the window');
    assert.equal(snap.totalSessions, 3);
  });
});

test('tool filter keeps only that agent and skips the disk-index prune', () => {
  fixtures((sessions) => {
    const snap = buildUsageAnalytics(sessions, { now: NOW, days: 7, toolFilter: 'claude' });
    assert.equal(snap.daily.length, 7);
    assert.equal(snap.totalSessions, 2);
    assert.ok(snap.providers.every((p) => p.tool === 'claude'));
  });
});

test('cache hit rate and processed totals are computed from the cache-aware counts', () => {
  fixtures((sessions) => {
    const snap = buildUsageAnalytics(sessions, { now: NOW });
    // Two Claude sessions, each input 1000, output 500, cache read 3000. Denominator is input + cacheRead + cacheWrite.
    assert.equal(snap.cacheReadTokens, 6000);
    assert.equal(snap.tokensWithoutCacheReads, 3000);
    assert.equal(snap.processedTokensWithCacheReads, 9000);
    assert.equal(snap.cacheHitRatePercent, 75);
    assert.equal(snap.totalDurationSeconds, 120);
  });
});

test('a session with an unknown mtime is counted in totals but in no day bucket', () => {
  fixtures((sessions) => {
    const unknown = { ...sessions[0], id: 'claude:standard:unknown', sessionId: 'unknown', modified: DISTANT_PAST };
    const snap = buildUsageAnalytics([unknown], { now: NOW });
    assert.equal(snap.totalSessions, 1);
    assert.equal(snap.daily.reduce((sum, day) => sum + day.sessions, 0), 0);
  });
});
