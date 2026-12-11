import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { qwenSessions } from '../src/readers/qwen.ts';

test('qwen: parses chats, maps model role, falls back to runtime.json work_dir', () => {
  const root = mkdtempSync(join(tmpdir(), 'qwen-'));
  try {
    const chats = join(root, 'proj', 'chats');
    mkdirSync(chats, { recursive: true });
    writeFileSync(join(chats, 'qw-1.jsonl'), [
      '{"type":"system","sessionId":"qw-1","timestamp":"2026-12-09T20:00:00Z"}',
      '{"type":"user","sessionId":"qw-1","timestamp":"2026-12-09T20:01:00Z","message":{"role":"user","parts":[{"text":"Optimize shader"}]}}',
      '{"type":"assistant","sessionId":"qw-1","timestamp":"2026-12-09T20:01:05Z","message":{"role":"model","parts":[{"text":"Reduced passes."}]}}',
    ].join('\n'));
    writeFileSync(join(chats, 'qw-1.runtime.json'), '{"work_dir":"/tmp/qwen-proj"}');

    const sessions = qwenSessions(root);
    assert.equal(sessions.length, 1);
    const [s] = sessions;
    assert.equal(s.cwd, '/tmp/qwen-proj');
    assert.deepEqual(s.messages.map((m) => m.text), ['Optimize shader', 'Reduced passes.']);
    assert.deepEqual(s.messages.map((m) => m.role), ['user', 'assistant']);
    assert.equal(s.id, 'qwen:qwenCLI:qw-1');
    assert.equal(s.modified.toISOString(), '2026-12-09T20:01:05.000Z');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('qwen: a missing projects dir yields no sessions', () => {
  assert.deepEqual(qwenSessions(join(tmpdir(), 'sessionmem-no-such-qwen-dir')), []);
});
