// Watcher: fires only while started, debounces, and stops cleanly (no work while no SSE client).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionWatcher, watchedRoots } from '../src/watcher.ts';
import { sessionLocations } from '../src/platform.ts';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test('watcher is silent until started, fires after a change, and is silent after stop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionmem-watch-'));
  mkdirSync(join(dir, 'project'));
  let calls = 0;
  const watcher = new SessionWatcher({ roots: [dir], debounceMs: 30, onChange: () => calls++ });
  try {
    writeFileSync(join(dir, 'project', 'before-start.jsonl'), '{}');
    await sleep(150);
    assert.equal(calls, 0, 'nothing is watched before start()');

    watcher.start();
    assert.equal(watcher.isRunning, true);
    writeFileSync(join(dir, 'project', 'a.jsonl'), '{}');
    writeFileSync(join(dir, 'project', 'b.jsonl'), '{}');
    // macOS FSEvents can drop events written right after the stream starts (seen on busy CI runners), so touch again.
    const deadline = Date.now() + 10_000;
    for (let i = 1; calls === 0 && Date.now() < deadline; i++) {
      await sleep(20);
      if (i % 25 === 0) writeFileSync(join(dir, 'project', 'a.jsonl'), `{"n":${i}}`);
    }
    assert.ok(calls >= 1, 'a change fires onChange');
    await sleep(100);
    const afterBurst = calls;
    assert.ok(afterBurst <= 2, `debounced burst, got ${afterBurst}`);

    watcher.stop();
    assert.equal(watcher.isRunning, false);
    writeFileSync(join(dir, 'project', 'c.jsonl'), '{}');
    await sleep(150);
    assert.equal(calls, afterBurst, 'nothing fires after stop()');
  } finally {
    watcher.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('missing roots are skipped without throwing', () => {
  const watcher = new SessionWatcher({ roots: ['/definitely/missing/sessionmem-root'], onChange: () => {} });
  watcher.start();
  assert.equal(watcher.isRunning, true);
  watcher.stop();
});

test('watchedRoots lists scoped agent folders from the locations', () => {
  const loc = sessionLocations({ platform: 'linux', homeDir: '/home/u', env: {} });
  const roots = watchedRoots(loc);
  assert.ok(roots.includes(loc.claudeProjectsDir));
  assert.ok(roots.includes(loc.codexIndexPath));
  assert.ok(roots.includes(`${loc.geminiDir}/tmp`));
  assert.equal(roots.length, 16);
});
