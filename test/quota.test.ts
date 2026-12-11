import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  filterToTokenSpenders, formatCountdown, installClaudeStatusLine, loadAllQuotas, makeQuotaWindow,
  parseCodexRateLimits, readClaudeQuota, readCodexQuota, recordFromClaudeStatusLine, runInstallQuotaHook,
  runQuotaHook,
} from '../src/quota.ts';
import { AITool, DISTANT_PAST, type ProviderUsageRow, type Session } from '../src/models.ts';
import { sessionLocations, type PlatformContext } from '../src/platform.ts';

// Fixed clock so countdown text is deterministic.
const now = new Date('2026-12-11T02:00:00Z');
const nowEpoch = now.getTime() / 1000;
const resets5h = Math.trunc(nowEpoch + 7_200);
const resets7d = Math.trunc(nowEpoch + 400_000);

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'sessionmem-quota-'));
}

/** Context whose homeDir is a temp dir, so nothing touches the live ~/.codex or ~/.claude. */
function tempContext(root: string): PlatformContext {
  return { platform: 'linux', homeDir: root, env: {} };
}

test('formatCountdown units and the Reset sentinel', () => {
  assert.equal(formatCountdown(4 * 3600 + 58 * 60), '4h 58m');
  assert.equal(formatCountdown(6 * 86_400 + 18 * 3600), '6d 18h');
  assert.equal(formatCountdown(3 * 86_400), '3d');
  assert.equal(formatCountdown(2 * 3600), '2h');
  assert.equal(formatCountdown(30), '1m');
  assert.equal(formatCountdown(0), 'Reset');
});

test('expired windows reset to 100% remaining with a Reset countdown', () => {
  const expired = makeQuotaWindow({
    label: '5h', rawUsedPercent: 75, windowMinutes: 300, resetsAt: nowEpoch - 60,
  }, now);
  assert.equal(expired.remainingPercent, 100);
  assert.equal(expired.usedPercent, 0);
  assert.equal(expired.resetsInText, 'Reset');
});

test('windows clamp used percent to 0..100 and round to one decimal', () => {
  const over = makeQuotaWindow({ label: '5h', rawUsedPercent: 140, windowMinutes: 300 }, now);
  assert.equal(over.usedPercent, 100);
  assert.equal(over.remainingPercent, 0);
  // No reset time, so the countdown and resetsAt keys are omitted, not null.
  assert.deepEqual(Object.keys(over).sort(), ['label', 'remainingPercent', 'usedPercent', 'windowMinutes']);
  const rounded = makeQuotaWindow({ label: '7d', rawUsedPercent: 33.36, windowMinutes: 10_080 }, now);
  assert.equal(rounded.usedPercent, 33.4);
  assert.equal(rounded.remainingPercent, 66.6);
});

test('parseCodexRateLimits reads primary and secondary windows from a session log', () => {
  const root = tempRoot();
  try {
    const file = join(root, 'codex-quota.jsonl');
    writeFileSync(file, `{"timestamp":"2026-12-11T05:59:41.755Z","type":"event_msg","payload":{"type":"token_count","rate_limits":{"limit_id":"codex","primary":{"used_percent":12.0,"window_minutes":300,"resets_at":${resets5h}},"secondary":{"used_percent":4.0,"window_minutes":10080,"resets_at":${resets7d}},"plan_type":"plus"}}}\n`);
    const quota = parseCodexRateLimits(file, new Date(0), now);
    assert.ok(quota);
    assert.equal(quota.tool, 'codex');
    assert.equal(quota.toolName, 'Codex');
    assert.equal(quota.available, true);
    assert.equal(quota.planType, 'plus');
    assert.equal(quota.dailyWindow?.label, '5h');
    assert.equal(quota.dailyWindow?.remainingPercent, 88);
    assert.equal(quota.weeklyWindow?.label, '7d');
    assert.equal(quota.weeklyWindow?.remainingPercent, 96);
    assert.equal(quota.source, 'codex-session-log');
    // The timestamp in the line wins over the file mtime fallback.
    assert.equal(quota.updatedAt, Date.parse('2026-12-11T05:59:41.755Z') / 1000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('parseCodexRateLimits ignores lines without primary or secondary windows', () => {
  const root = tempRoot();
  try {
    const file = join(root, 'empty.jsonl');
    writeFileSync(file, '{"payload":{"rate_limits":{"plan_type":"plus"}}}\nnot json "rate_limits"\n');
    assert.equal(parseCodexRateLimits(file, new Date(0), now), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('readCodexQuota finds the newest snapshot, or reports awaiting when none exists', () => {
  const root = tempRoot();
  try {
    const ctx = tempContext(root);
    const locations = sessionLocations(ctx);
    const awaiting = readCodexQuota(locations, now);
    assert.equal(awaiting.available, false);
    assert.equal(awaiting.source, 'awaiting');
    assert.equal(awaiting.hint, 'No Codex rate-limit snapshot found in local sessions yet');
    assert.equal('updatedAt' in awaiting, false);

    const dir = join(locations.codexSessionsDir, '2026', '12', '11');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'rollout.jsonl'), `{"timestamp":"2026-12-11T05:59:41.755Z","payload":{"rate_limits":{"primary":{"used_percent":12.0,"window_minutes":300,"resets_at":${resets5h}}}}}\n`);
    const found = readCodexQuota(locations, now);
    assert.equal(found.available, true);
    assert.equal(found.dailyWindow?.remainingPercent, 88);
    assert.equal(found.weeklyWindow, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('quota-hook records only numeric statusLine fields, then readClaudeQuota reads them back', () => {
  const root = tempRoot();
  try {
    const file = join(root, 'data', 'claude-quota.json');
    const payload = `{"rate_limits":{"five_hour":{"used_percentage":15.0,"resets_at":${resets5h}},"seven_day":{"used_percentage":38.0,"resets_at":${resets7d}}},"plan_type":"max","transcript":"secret text"}`;
    assert.equal(recordFromClaudeStatusLine(Buffer.from(payload), file, now), true);

    const saved = readFileSync(file, 'utf8');
    assert.equal(saved.includes('secret'), false, 'transcript-like fields must not be stored');
    assert.equal(saved.includes('null'), false, 'nil optionals are omitted, never null');
    if (process.platform !== 'win32') {
      assert.equal(statSync(file).mode & 0o777, 0o600);
    }

    const quota = readClaudeQuota(file, now);
    assert.equal(quota.available, true);
    assert.equal(quota.kind, 'quota');
    assert.equal(quota.source, 'claude-statusline');
    assert.equal(quota.planType, 'max');
    assert.equal(quota.dailyWindow?.remainingPercent, 85);
    assert.equal(quota.weeklyWindow?.remainingPercent, 62);
    assert.equal(quota.updatedAt, nowEpoch);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('recordFromClaudeStatusLine rejects payloads without rate limits and missing files read as awaiting', () => {
  const root = tempRoot();
  try {
    const file = join(root, 'claude-quota.json');
    assert.equal(recordFromClaudeStatusLine('{"model":"x"}', file, now), false);
    assert.equal(recordFromClaudeStatusLine('not json', file, now), false);
    const awaiting = readClaudeQuota(file, now);
    assert.equal(awaiting.available, false);
    assert.equal(awaiting.hint, 'Updates live after your next Claude Code message');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('recordFromClaudeStatusLine accepts the legacy used_percent key', () => {
  const root = tempRoot();
  try {
    const file = join(root, 'claude-quota.json');
    assert.equal(recordFromClaudeStatusLine(`{"rate_limits":{"five_hour":{"used_percent":"20"}}}`, file, now), true);
    assert.equal(readClaudeQuota(file, now).dailyWindow?.remainingPercent, 80);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('loadAllQuotas covers every installed agent: quota, local ring and activity', () => {
  const root = tempRoot();
  try {
    const ctx = tempContext(root);
    const claudeFile = join(root, 'claude-quota.json');
    recordFromClaudeStatusLine(`{"rate_limits":{"five_hour":{"used_percentage":15.0,"resets_at":${resets5h}},"seven_day":{"used_percentage":38.0,"resets_at":${resets7d}}}}`, claudeFile, now);

    const quotas = loadAllQuotas({
      ctx,
      claudeQuotaPath: claudeFile,
      installedTools: [AITool.claude, AITool.codex, AITool.gemini, AITool.openbot, AITool.ollama],
      now,
    });
    assert.equal(quotas.length, 5);
    const byTool = new Map(quotas.map((q) => [q.tool, q]));

    const claude = byTool.get('claude');
    assert.ok(claude);
    assert.equal(claude.available, true);
    assert.equal(claude.kind, 'quota');
    assert.equal(claude.dailyWindow?.remainingPercent, 85);
    assert.equal(claude.weeklyWindow?.remainingPercent, 62);

    const ollama = byTool.get('ollama');
    assert.equal(ollama?.kind, 'local');
    assert.equal(ollama?.dailyWindow?.remainingPercent, 100);
    assert.equal(ollama?.dailyWindow?.resetsInText, 'Unlimited');

    const gemini = byTool.get('gemini');
    assert.equal(gemini?.kind, 'activity');
    assert.equal(gemini?.available, false);
    assert.equal(gemini?.toolName, 'Antigravity');
    assert.equal(gemini?.hint, 'Antigravity does not expose a local remaining-quota file; showing local 24h/7d session activity');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('loadAllQuotas counts 24h and 7d sessions per agent and falls back to Claude and Codex', () => {
  const root = tempRoot();
  try {
    const ctx = tempContext(root);
    const session = (tool: AITool, modified: Date): Session => ({
      id: `${tool}:x:${modified.getTime()}`, sessionId: 's', tool, origin: 'standard', path: '/x', cwd: '',
      messages: [], modified, nativeTitle: null, title: '', visibleMessageCount: 0, injectedMessageCount: 0, isOpenBotManaged: false,
    } as Session);
    const sessions = [
      session(AITool.copilot, new Date(now.getTime() - 3_600_000)),
      session(AITool.copilot, new Date(now.getTime() - 3 * 86_400_000)),
      session(AITool.copilot, DISTANT_PAST),
    ];
    const quotas = loadAllQuotas({ ctx, claudeQuotaPath: join(root, 'none.json'), sessions, installedTools: [], now });
    const copilot = quotas.find((q) => q.tool === 'copilot');
    assert.equal(copilot?.dailySessions, 1);
    assert.equal(copilot?.weeklySessions, 2);

    const fallback = loadAllQuotas({ ctx, claudeQuotaPath: join(root, 'none.json'), installedTools: [], now });
    assert.deepEqual(fallback.map((q) => q.tool), ['claude', 'codex']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('filterToTokenSpenders keeps real quota readings and agents with tokens, drops the rest', () => {
  const window = makeQuotaWindow({ label: '5h', rawUsedPercent: 10, windowMinutes: 300 }, now);
  const quotas = [
    { tool: 'claude', toolName: 'Claude', kind: 'quota', available: true, dailyWindow: window, dailySessions: 0, weeklySessions: 0, source: 'test' },
    { tool: 'opencode', toolName: 'OpenCode', kind: 'activity', available: true, dailySessions: 0, weeklySessions: 0, source: 'test' },
    { tool: 'copilot', toolName: 'Copilot', kind: 'activity', available: true, dailySessions: 0, weeklySessions: 0, source: 'test' },
    { tool: 'ollama', toolName: 'Ollama', kind: 'local', available: true, dailyWindow: window, dailySessions: 0, weeklySessions: 0, source: 'test' },
  ] as const;
  const providers: ProviderUsageRow[] = [{
    tool: 'opencode', toolName: 'OpenCode', costUSD: 0, costSharePercent: 0,
    tokensWithoutCache: 1_000, totalTokens: 1_000, cacheReadTokens: 0, sessions: 1, sessionsWithData: 1,
  }];
  const kept = filterToTokenSpenders(quotas, providers).map((q) => q.tool);
  assert.deepEqual(kept, ['claude', 'opencode']);
});

test('installClaudeStatusLine keeps other keys and never clobbers a custom statusLine', () => {
  const root = tempRoot();
  try {
    const settings = join(root, 'settings.json');
    writeFileSync(settings, '{"permissions":{"defaultMode":"auto"}}');
    assert.equal(installClaudeStatusLine('/usr/local/bin/sessionmem', settings), true);
    const saved = JSON.parse(readFileSync(settings, 'utf8'));
    assert.equal(saved.permissions.defaultMode, 'auto');
    assert.equal(saved.statusLine.type, 'command');
    assert.match(saved.statusLine.command, /quota-hook$/);
    assert.equal(saved.statusLine.command, "'/usr/local/bin/sessionmem' quota-hook");

    // Re-running over our own hook is fine.
    assert.equal(installClaudeStatusLine('/opt/sessionmem', settings), true);

    writeFileSync(settings, '{"statusLine":{"type":"command","command":"my-custom-statusline"}}');
    assert.equal(installClaudeStatusLine('/usr/local/bin/sessionmem', settings), false);
    assert.equal(JSON.parse(readFileSync(settings, 'utf8')).statusLine.command, 'my-custom-statusline');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('installClaudeStatusLine quotes binary paths containing single quotes', () => {
  const root = tempRoot();
  try {
    const settings = join(root, 'settings.json');
    installClaudeStatusLine("/Users/o'neil/bin/sessionmem", settings);
    assert.equal(JSON.parse(readFileSync(settings, 'utf8')).statusLine.command, "'/Users/o'\\''neil/bin/sessionmem' quota-hook");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('installClaudeStatusLine throws on invalid JSON, returns false for a non-object root', () => {
  const root = tempRoot();
  try {
    const settings = join(root, 'settings.json');
    writeFileSync(settings, '[1,2]');
    assert.equal(installClaudeStatusLine('/bin/sessionmem', settings), false);
    writeFileSync(settings, '{broken');
    assert.throws(() => installClaudeStatusLine('/bin/sessionmem', settings));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runInstallQuotaHook prints the CLI messages and returns 1 on error', () => {
  const root = tempRoot();
  try {
    const settings = join(root, 'settings.json');
    const out: string[] = [];
    const err: string[] = [];
    const sink = { out: (t: string) => { out.push(t); }, err: (t: string) => { err.push(t); } };
    assert.equal(runInstallQuotaHook({ binaryPath: '/bin/sessionmem', settingsPath: settings, ...sink }), 0);
    assert.deepEqual(out, ['Installed SessionMem Claude quota hook in ~/.claude/settings.json\n']);

    writeFileSync(settings, '{"statusLine":{"command":"custom"}}');
    assert.equal(runInstallQuotaHook({ binaryPath: '/bin/sessionmem', settingsPath: settings, ...sink }), 0);
    assert.equal(err.at(-1), 'Skipped: ~/.claude/settings.json already has a custom statusLine.\n');

    writeFileSync(settings, '{broken');
    assert.equal(runInstallQuotaHook({ binaryPath: '/bin/sessionmem', settingsPath: settings, ...sink }), 1);
    assert.match(err.at(-1) ?? '', /^sessionmem install-quota-hook: /);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runQuotaHook writes the snapshot and stays silent on bad input', () => {
  const root = tempRoot();
  try {
    const file = join(root, 'claude-quota.json');
    runQuotaHook('garbage', file);
    assert.throws(() => readFileSync(file));
    runQuotaHook(`{"rate_limits":{"seven_day":{"used_percentage":50}}}`, file);
    assert.equal(readClaudeQuota(file, now).weeklyWindow?.remainingPercent, 50);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
