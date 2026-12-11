import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileMemoCache } from '../src/memo-cache.ts';

test('reuses a value until mtime or size changes, and retain() drops missing files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'memo-'));
  try {
    const file = join(dir, 'a.jsonl');
    writeFileSync(file, 'one');
    const cache = new FileMemoCache<string>();
    let builds = 0;
    const build = () => { builds += 1; return `v${builds}`; };

    assert.equal(cache.value(file, build), 'v1');
    assert.equal(cache.value(file, build), 'v1');
    assert.equal(builds, 1);

    writeFileSync(file, 'longer content');
    assert.equal(cache.value(file, build), 'v2');

    assert.equal(cache.value(join(dir, 'missing'), build), 'v3');
    assert.equal(cache.value(join(dir, 'missing'), build), 'v4', 'missing files are never cached');

    cache.retain([]);
    assert.equal(cache.size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
