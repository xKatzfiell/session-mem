import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AITool, Session, SessionOrigin, SessionTelemetry } from '../src/models.ts';
import {
  compactCount,
  estimateCostUSD,
  extractTelemetry,
  formattedCost,
  formattedDuration,
  formattedTokens,
  hasAnyData,
  splitModelAndEffort,
  telemetryDTO,
} from '../src/telemetry.ts';

function session(tool: AITool, sessionId: string, path: string, origin: SessionOrigin = 'standard'): Session {
  return {
    id: `${tool}:${origin}:${sessionId}`,
    sessionId,
    tool,
    origin,
    path,
    cwd: '/tmp',
    messages: [],
    modified: new Date(),
    nativeTitle: null,
    title: sessionId,
    visibleMessageCount: 0,
    injectedMessageCount: 0,
    isOpenBotManaged: false,
  };
}

function withRoot(fn: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'telemetry-'));
  try {
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('splitModelAndEffort strips a known effort suffix only when a base remains', () => {
  assert.deepEqual(splitModelAndEffort('claude-opus-5-5-high'), { model: 'claude-opus-5-5', effort: 'high' });
  assert.deepEqual(splitModelAndEffort('gemini-4-neon-XHIGH'), { model: 'gemini-4-neon', effort: 'xhigh' });
  assert.deepEqual(splitModelAndEffort('x-minimal'), { model: 'x', effort: 'minimal' });
  assert.deepEqual(splitModelAndEffort('-high'), { model: '-high', effort: undefined });
  assert.deepEqual(splitModelAndEffort('  '), { model: '', effort: undefined });
});

test('estimateCostUSD: no tokens is no cost, and known families use their own rates', () => {
  assert.equal(estimateCostUSD('claude-opus-5-5', 0, 0, 0, 0), undefined);
  const opus = estimateCostUSD('claude-opus-5-5', 1_000_000, 1_000_000, 0, 0);
  assert.ok(opus !== undefined && Math.abs(opus - 24) < 1e-9);
  const unknown = estimateCostUSD('mystery-model', 1_000_000, 0, 0, 0);
  assert.ok(unknown !== undefined && Math.abs(unknown - 2) < 1e-9);
});

test('compact formatting thresholds', () => {
  assert.equal(compactCount(999), '999');
  assert.equal(compactCount(1000), '1K');
  assert.equal(compactCount(1500), '1.5K');
  assert.equal(compactCount(1_000_000), '1M');
  assert.equal(compactCount(2_500_000), '2.5M');
  assert.equal(formattedCost({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, estimatedCostUSD: 0.005 }), '~$0.0050');
  assert.equal(formattedCost({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, exactCostUSD: 3.456 }), '$3.46');
  assert.equal(formattedCost({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, exactCostUSD: 12.34 }), '$12.3');
  assert.equal(formattedDuration({ ...empty(), durationSeconds: 0.4 }), undefined);
  assert.equal(formattedDuration({ ...empty(), durationSeconds: 59.6 }), '1m');
  assert.equal(formattedDuration({ ...empty(), durationSeconds: 3725 }), '1h 2m');
  assert.equal(formattedTokens({ ...empty(), inputTokens: 1500 }), '1.5K');
});

test('telemetryDTO is null when nothing is known, and carries the formatted fields otherwise', () => {
  assert.equal(hasAnyData(empty()), false);
  assert.equal(telemetryDTO(empty()), null);
  const dto = telemetryDTO({ ...empty(), model: 'claude-x', inputTokens: 1000, durationSeconds: 42 });
  assert.ok(dto);
  assert.equal(dto.model, 'claude-x');
  assert.equal(dto.effort, null);
  assert.equal(dto.totalTokens, 1000);
  assert.equal(dto.formattedTokens, '1K');
  assert.equal(dto.tokenBreakdown, 'Input: 1K');
  assert.equal(dto.formattedCost, null);
  assert.equal(dto.formattedDuration, '42s');
});

test('extracts model, effort, tokens, cost and duration for Claude, Codex, Antigravity, OpenBot', () => {
  withRoot((root) => {
    // Claude Code: effort, usage, exact totalCostUSD and totalDuration
    const claudePath = join(root, 'claude-tel.jsonl');
    writeFileSync(claudePath, [
      '{"type":"assistant","effort":"high","message":{"model":"claude-opus-5-5","usage":{"input_tokens":1200,"output_tokens":400,"cache_read_input_tokens":5000,"cache_creation_input_tokens":300}}}',
      '{"type":"cost-state","totalCostUSD":0.626,"totalDuration":229000}',
    ].join('\n'));
    const claudeTel = extractTelemetry(session('claude', 'c1', claudePath));
    assert.equal(claudeTel.model, 'claude-opus-5-5');
    assert.equal(claudeTel.effort, 'high');
    assert.equal(claudeTel.inputTokens + claudeTel.outputTokens + claudeTel.cacheReadTokens + claudeTel.cacheWriteTokens, 6900);
    assert.equal(formattedCost(claudeTel), '$0.63');
    assert.equal(claudeTel.estimatedCostUSD, undefined);
    assert.equal(formattedDuration(claudeTel), '3m 49s');

    // Codex: turn_context model/effort, token_count, task_started/task_complete duration
    const codexPath = join(root, 'codex-tel.jsonl');
    writeFileSync(codexPath, [
      '{"type":"turn_context","timestamp":"2026-12-10T10:00:00Z","payload":{"model":"gpt-6.2-astra","effort":"xhigh"}}',
      '{"type":"event_msg","timestamp":"2026-12-10T10:00:01Z","payload":{"type":"task_started"}}',
      '{"type":"event_msg","timestamp":"2026-12-10T10:00:12Z","payload":{"type":"task_complete"}}',
      '{"type":"event_msg","timestamp":"2026-12-10T10:00:12Z","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":10000,"cached_input_tokens":6000,"output_tokens":1500,"reasoning_output_tokens":400}}}}',
    ].join('\n'));
    const codexTel = extractTelemetry(session('codex', 'x1', codexPath));
    assert.equal(codexTel.model, 'gpt-6.2-astra');
    assert.equal(codexTel.effort, 'xhigh');
    assert.equal(totalOf(codexTel), 11_500);
    assert.equal(formattedDuration(codexTel), '11s');
    assert.equal(codexTel.exactCostUSD, undefined);
    assert.ok(formattedCost(codexTel)?.startsWith('~$'));

    // Antigravity: suffixed model, tokens and active turn timestamps in the brain logs
    const agDB = join(root, 'antigravity', 'conversations', 'ag-tel.db');
    const agLogDir = join(root, 'antigravity', 'brain', 'ag-tel', '.system_generated', 'logs');
    mkdirSync(join(root, 'antigravity', 'conversations'), { recursive: true });
    mkdirSync(agLogDir, { recursive: true });
    writeFileSync(agDB, '');
    writeFileSync(join(agLogDir, 'transcript_full.jsonl'), [
      '{"type":"USER_INPUT","created_at":"2026-12-10T10:00:00Z","content":"<USER_REQUEST>Hi</USER_REQUEST>"}',
      '{"type":"PLANNER_RESPONSE","created_at":"2026-12-10T10:00:45Z","model":"gemini-4-neon-xhigh","input_tokens":20000,"output_tokens":2000,"cache_read_tokens":15000,"content":"Done"}',
    ].join('\n'));
    const agTel = extractTelemetry(session('gemini', 'ag-tel', agDB, 'antigravityApp'));
    assert.equal(agTel.model, 'gemini-4-neon');
    assert.equal(agTel.effort, 'xhigh');
    assert.equal(totalOf(agTel), 22_000);
    assert.equal(formattedDuration(agTel), '45s');

    // OpenBot: agent model/effort, agent_usage_records, projection_turns
    const obDB = join(root, 'openbot-tel.db');
    const db = new DatabaseSync(obDB);
    db.exec(`
      CREATE TABLE projection_agents (agent_id TEXT, agent_json TEXT);
      CREATE TABLE projection_threads (thread_id TEXT, agent_id TEXT);
      CREATE TABLE projection_turns (turn_id TEXT, thread_id TEXT, started_at TEXT, completed_at TEXT);
      CREATE TABLE agent_usage_records (turn_id TEXT, model TEXT, tokens_json TEXT, estimated_cost_usd REAL);
      INSERT INTO projection_agents VALUES ('a1', '{"model":"claude-opus-5-5","reasoningEffort":"medium"}');
      INSERT INTO projection_threads VALUES ('t-ob', 'a1');
      INSERT INTO projection_turns VALUES ('turn-1', 't-ob', '2026-12-10T10:00:00Z', '2026-12-10T10:00:25Z');
      INSERT INTO agent_usage_records VALUES ('turn-1', 'claude-opus-5-5', '{"uncachedInput":1000,"cachedInput":8000,"output":500}', 0.145);
    `);
    db.close();
    const obTel = extractTelemetry(session('openbot', 't-ob', obDB, 'openbotDB'));
    assert.equal(obTel.model, 'claude-opus-5-5');
    assert.equal(obTel.effort, 'medium');
    assert.equal(totalOf(obTel), 9_500);
    assert.ok(formattedCost(obTel) === '$0.14' || formattedCost(obTel) === '$0.15');
    assert.equal(formattedDuration(obTel), '25s');
  });
});

test('Claude usage is deduped by message id, priced per model, and synthetic lines are skipped', () => {
  withRoot((root) => {
    // Two lines share message id m1 (one API response split into content blocks) and count once.
    const path = join(root, 'claude-mixed.jsonl');
    writeFileSync(path, [
      '{"type":"assistant","message":{"id":"m1","model":"claude-opus-5-5","usage":{"input_tokens":1000,"output_tokens":500}}}',
      '{"type":"assistant","message":{"id":"m1","model":"claude-opus-5-5","usage":{"input_tokens":1000,"output_tokens":500}}}',
      '{"type":"assistant","message":{"id":"m2","model":"claude-sonnet-4-6","usage":{"input_tokens":1000,"output_tokens":1000}}}',
      '{"type":"assistant","message":{"id":"m3","model":"<synthetic>","usage":{"input_tokens":9999,"output_tokens":9999}}}',
    ].join('\n'));
    const tel = extractTelemetry(session('claude', 'c-mixed', path));
    assert.equal(tel.inputTokens, 2000);
    assert.equal(tel.outputTokens, 1500);
    const expected = (1000 * 4 + 500 * 20) / 1e6 + (1000 * 3 + 1000 * 15) / 1e6;
    assert.ok(Math.abs((tel.estimatedCostUSD ?? -1) - expected) < 1e-9);
  });
});

test('Claude lines without a message id are each counted once', () => {
  withRoot((root) => {
    const path = join(root, 'claude-noid.jsonl');
    writeFileSync(path, [
      '{"type":"assistant","message":{"model":"claude-haiku-4-5","usage":{"input_tokens":10,"output_tokens":5}}}',
      '{"type":"assistant","message":{"model":"claude-haiku-4-5","usage":{"input_tokens":10,"output_tokens":5}}}',
    ].join('\n'));
    const tel = extractTelemetry(session('claude', 'noid', path));
    assert.equal(tel.inputTokens, 20);
    assert.equal(tel.outputTokens, 10);
  });
});

test('a missing transcript yields empty telemetry and no throw', () => {
  withRoot((root) => {
    const tel = extractTelemetry(session('claude', 'gone', join(root, 'missing.jsonl')));
    assert.equal(hasAnyData(tel), false);
  });
});

function empty(): SessionTelemetry {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
}

function totalOf(t: SessionTelemetry): number {
  return t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheWriteTokens;
}
