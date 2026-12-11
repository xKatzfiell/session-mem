import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { piSessions } from '../src/readers/pi.ts';

test('pi: session header sets id and cwd, session_info sets the native title', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-'));
  try {
    const dir = join(root, 'proj');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 's1.jsonl'), [
      '{"type":"session","id":"pi-1","cwd":"/tmp/pi"}',
      '{"type":"session_info","name":"Pi Test Session"}',
      '{"type":"message","message":{"role":"user","content":"Hello Pi"}}',
    ].join('\n'));

    const sessions = piSessions(root);
    assert.equal(sessions.length, 1);
    const [s] = sessions;
    assert.equal(s.sessionId, 'pi-1');
    assert.equal(s.cwd, '/tmp/pi');
    assert.equal(s.title, 'Pi Test Session');
    assert.equal(s.nativeTitle, 'Pi Test Session');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('pi: files without messages are skipped', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-'));
  try {
    writeFileSync(join(root, 'empty.jsonl'), '{"type":"session","id":"x"}');
    assert.deepEqual(piSessions(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
