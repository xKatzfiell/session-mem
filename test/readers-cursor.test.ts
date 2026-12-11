import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cursorSessions } from '../src/readers/cursor.ts';

test('cursor: reads agent transcripts, role from the top-level role or type', () => {
  const root = mkdtempSync(join(tmpdir(), 'cursor-'));
  try {
    const dir = join(root, 'proj', 'agent-transcripts');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'c1.jsonl'), [
      '{"role":"user","content":"Add unit test"}',
      '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Done."}]}}',
      '{"type":"tool_use","content":"ignored"}',
    ].join('\n'));

    const sessions = cursorSessions(root);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].id, 'cursor:cursorTranscript:c1');
    assert.deepEqual(sessions[0].messages.map((m) => [m.role, m.text]), [['user', 'Add unit test'], ['assistant', 'Done.']]);
    assert.equal(sessions[0].title, 'Add unit test');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
