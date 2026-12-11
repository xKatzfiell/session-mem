import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionTelemetry } from '../src/models.ts';
import { TelemetryIndex, telemetryIndexPath } from '../src/telemetry-index.ts';

const sample: SessionTelemetry = {
  model: 'claude-sonnet-4',
  effort: 'high',
  inputTokens: 1_200,
  outputTokens: 340,
  cacheReadTokens: 9_000,
  cacheWriteTokens: 50,
  reasoningTokens: 0,
  exactCostUSD: 0.042,
  durationSeconds: 12.5,
};

function withIndex(fn: (index: TelemetryIndex, path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'telemetry-index-'));
  const path = join(dir, 'index.sqlite');
  const index = new TelemetryIndex(path);
  try {
    fn(index, path);
  } finally {
    index.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const MTIME = 1_700_000_000_123;

test('round-trips a value and misses on another path', () => {
  withIndex((index) => {
    index.put('/a/session.jsonl', MTIME, 4_096, sample);
    assert.deepEqual(index.get('/a/session.jsonl', MTIME, 4_096), sample);
    assert.equal(index.get('/a/other.jsonl', MTIME, 4_096), undefined);
  });
});

test('misses when mtime or size differs', () => {
  withIndex((index) => {
    index.put('/a/session.jsonl', MTIME, 100, sample);
    assert.equal(index.get('/a/session.jsonl', MTIME + 1000, 100), undefined);
    assert.equal(index.get('/a/session.jsonl', MTIME, 101), undefined);
  });
});

test('put replaces the existing row', () => {
  withIndex((index) => {
    const updated = { ...sample, outputTokens: 999 };
    index.put('/a/session.jsonl', MTIME, 100, sample);
    index.put('/a/session.jsonl', MTIME + 5000, 200, updated);
    assert.equal(index.get('/a/session.jsonl', MTIME, 100), undefined);
    assert.deepEqual(index.get('/a/session.jsonl', MTIME + 5000, 200), updated);
  });
});

test('prune removes rows whose path is no longer kept', () => {
  withIndex((index) => {
    index.put('/a.jsonl', MTIME, 1, sample);
    index.put('/b.jsonl', MTIME, 1, sample);
    index.prune(new Set(['/a.jsonl']));
    assert.deepEqual(index.get('/a.jsonl', MTIME, 1), sample);
    assert.equal(index.get('/b.jsonl', MTIME, 1), undefined);
  });
});

test('index file and its WAL/SHM sidecars are owner-only', { skip: process.platform === 'win32' }, () => {
  withIndex((index, path) => {
    index.put('/a.jsonl', MTIME, 1, sample);
    for (const file of [path, `${path}-wal`, `${path}-shm`]) {
      assert.equal(statSync(file).mode & 0o777, 0o600, file);
    }
  });
});

test('recovers from a garbage file at the path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'telemetry-index-'));
  const path = join(dir, 'index.sqlite');
  try {
    writeFileSync(path, 'this is not a sqlite database, just garbage bytes');
    const index = new TelemetryIndex(path);
    try {
      index.put('/a.jsonl', MTIME, 1, sample);
      assert.deepEqual(index.get('/a.jsonl', MTIME, 1), sample);
    } finally {
      index.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('uses the new v2 filename in the support directory', () => {
  const path = telemetryIndexPath({ platform: 'linux', homeDir: '/home/u', env: { XDG_CONFIG_HOME: '/cfg' } });
  assert.equal(path, join('/cfg', 'sessionmem', 'telemetry-v2.sqlite'));
});
