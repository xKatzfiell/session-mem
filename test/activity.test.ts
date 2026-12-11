import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractToolActivity, formatToolActivityLine, looksLikeErrorOutput, parseToolIncludeMode,
} from '../src/activity.ts';
import { AITool, SessionOrigin, type Session } from '../src/models.ts';

function session(overrides: Partial<Session>): Session {
  return {
    id: 't:o:s', sessionId: 's1', tool: AITool.claude, origin: SessionOrigin.standard, path: '/nonexistent',
    cwd: '', messages: [], modified: new Date(0), nativeTitle: null, title: '', visibleMessageCount: 0,
    injectedMessageCount: 0, isOpenBotManaged: false, ...overrides,
  };
}

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'sessionmem-activity-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('parseToolIncludeMode accepts the three modes and booleans, anything else is none', () => {
  assert.equal(parseToolIncludeMode(' Errors '), 'errors');
  assert.equal(parseToolIncludeMode('SUMMARY'), 'summary');
  assert.equal(parseToolIncludeMode('bogus'), 'none');
  assert.equal(parseToolIncludeMode(true), 'summary');
  assert.equal(parseToolIncludeMode(false), 'none');
  assert.equal(parseToolIncludeMode(undefined), 'none');
});

test('Claude transcript: tool_use is paired with its tool_result and anchored to the visible message', () => {
  withTempDir((dir) => {
    const file = join(dir, 's.jsonl');
    writeFileSync(file, [
      '{"type":"user","message":{"content":"Fix the build"}}',
      '{"type":"assistant","message":{"content":[{"type":"text","text":"Running tests"},{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"npm test"}}]}}',
      '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","is_error":true,"content":"Command exited with code 1\\nboom"}]}}',
      '{"type":"user","isMeta":true,"message":{"content":"ignored meta"}}',
    ].join('\n'));
    const events = extractToolActivity(session({ tool: AITool.claude, path: file }));
    assert.deepEqual(events, [{
      anchorMessageIndex: 0,
      toolName: 'Bash',
      target: 'npm test',
      isError: true,
      outputSnippet: 'Command exited with code 1 boom',
    }]);
    assert.equal(formatToolActivityLine(events[0]), '[tool ERROR] Bash: npm test -> Command exited with code 1 boom');
  });
});

test('Codex rollout: string arguments are parsed, output snippets are capped at 220 characters', () => {
  withTempDir((dir) => {
    const file = join(dir, 'rollout.jsonl');
    const longOutput = 'a'.repeat(300);
    writeFileSync(file, [
      '{"payload":{"type":"message","role":"user","content":"list files"}}',
      `{"payload":{"type":"function_call","name":"shell","call_id":"c1","arguments":"{\\"cmd\\":\\"ls -la\\"}"}}`,
      `{"payload":{"type":"function_call_output","call_id":"c1","output":"${longOutput}"}}`,
    ].join('\n'));
    const [ev] = extractToolActivity(session({ tool: AITool.codex, path: file }));
    assert.equal(ev.toolName, 'shell');
    assert.equal(ev.target, 'ls -la');
    assert.equal(ev.isError, false);
    assert.equal(ev.outputSnippet, `${'a'.repeat(220)}…`);
    assert.equal(ev.anchorMessageIndex, 0);
  });
});

test('OpenBot: commentary and no-answer notices are kept, injected-only user turns are not counted', () => {
  withTempDir((dir) => {
    const db = join(dir, 'openbot.db');
    const conn = new DatabaseSync(db);
    conn.exec(`
      CREATE TABLE projection_thread_messages (
        thread_id TEXT, author TEXT, item_type TEXT, message_json TEXT, created_at TEXT, ordinal INTEGER
      );
      INSERT INTO projection_thread_messages VALUES
        ('th1', 'user', NULL, '{"text":"hello"}', '2026-01-01T00:00:00Z', 1),
        ('th1', 'user', NULL, '{"text":"<system-reminder>only context</system-reminder>"}', '2026-01-01T00:00:01Z', 2),
        ('th1', 'assistant', 'agentMessage', '{"text":"hi"}', '2026-01-01T00:00:02Z', 3),
        ('th1', 'assistant', 'commentary', '{"text":"thinking"}', '2026-01-01T00:00:03Z', 4),
        ('th1', 'assistant', 'no-answer-notice', '{"text":""}', '2026-01-01T00:00:04Z', 5),
        ('th2', 'assistant', 'commentary', '{"text":"other thread"}', '2026-01-01T00:00:05Z', 6);
    `);
    conn.close();

    const events = extractToolActivity(session({ tool: AITool.openbot, path: db, sessionId: 'th1' }));
    assert.deepEqual(events, [
      { anchorMessageIndex: 1, toolName: 'commentary', target: '', isError: false, outputSnippet: 'thinking' },
      { anchorMessageIndex: 1, toolName: 'no-answer-notice', target: '', isError: true, outputSnippet: 'no-answer-notice' },
    ]);
  });
});

test('Antigravity: only the app and CLI origins are read, status calls are skipped', () => {
  withTempDir((dir) => {
    const convDir = join(dir, 'conversations');
    mkdirSync(convDir, { recursive: true });
    const logs = join(dir, 'brain', 'c1', '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, 'transcript_full.jsonl'), [
      '{"type":"USER_INPUT","content":"<USER_REQUEST>build it</USER_REQUEST>"}',
      '{"type":"PLANNER_RESPONSE","content":"ok","tool_calls":[{"name":"update_focus","args":{}},{"name":"run_command","args":{"CommandLine":"make"}}]}',
      '{"type":"GENERIC","content":"Command exited with code 2","status":"done"}',
    ].join('\n'));
    const path = join(convDir, 'c1.pb');

    const app = extractToolActivity(session({ tool: AITool.gemini, origin: SessionOrigin.antigravityApp, path, sessionId: 'c1' }));
    assert.deepEqual(app, [{
      anchorMessageIndex: 1, toolName: 'run_command', target: 'make', isError: true, outputSnippet: 'Command exited with code 2',
    }]);

    assert.deepEqual(extractToolActivity(session({ tool: AITool.gemini, origin: SessionOrigin.geminiCLI, path, sessionId: 'c1' })), []);
  });
});

test('unsupported agents and missing files yield no events', () => {
  assert.deepEqual(extractToolActivity(session({ tool: AITool.cursor, path: '/nope' })), []);
  assert.deepEqual(extractToolActivity(session({ tool: AITool.claude, path: '/definitely/missing.jsonl' })), []);
});

test('looksLikeErrorOutput: error markers count, success phrases win', () => {
  assert.equal(looksLikeErrorOutput('Traceback (most recent call last):'), true);
  assert.equal(looksLikeErrorOutput('Command exited with code 2'), true);
  assert.equal(looksLikeErrorOutput('Command exited with code 0 and Traceback (most recent call last)'), false);
  assert.equal(looksLikeErrorOutput('all good'), false);
  assert.equal(looksLikeErrorOutput(''), false);
});
