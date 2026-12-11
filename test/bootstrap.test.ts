// Port of workerBootstrapCheckHealthAndStateFileRoundTrip and the WorkerBootstrap/PlatformPaths helpers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkHealth,
  ensureRunningDetached,
  isoSeconds,
  loadWorkerState,
  removeWorkerState,
  saveWorkerState,
} from '../src/bootstrap.ts';
import { defaultWorkerPort, fnv1a64 } from '../src/platform.ts';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'sessionmem-bootstrap-'));
}

test('worker.json round-trips, is owner-only, and removal respects the PID', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'nested', 'worker.json');
    saveWorkerState({ port: 38701, pid: 4242, startedAt: '2026-12-11T01:07:00Z' }, file);
    assert.deepEqual(loadWorkerState(file), { port: 38701, pid: 4242, startedAt: '2026-12-11T01:07:00Z' });
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);

    removeWorkerState(file, 9999);
    assert.equal(existsSync(file), true);
    removeWorkerState(file, 4242);
    assert.equal(existsSync(file), false);
    assert.equal(loadWorkerState(file), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a corrupt worker.json loads as undefined', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'worker.json');
    saveWorkerState({ port: 1, pid: 1, startedAt: 'x' }, file);
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{"port":"x"}');
    assert.equal(loadWorkerState(bad), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkHealth is true only for a 200 with ok:true on this port', async () => {
  const healthy = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, port: 0, version: 'x' }));
  });
  await new Promise<void>((resolve) => healthy.listen({ host: '127.0.0.1', port: 0 }, () => resolve()));
  const port = (healthy.address() as { port: number }).port;
  try {
    assert.equal(await checkHealth(port, 1_000), true);
  } finally {
    await new Promise<void>((resolve) => healthy.close(() => resolve()));
  }

  const sick = createServer((req, res) => {
    res.writeHead(500);
    res.end('{"ok":true}');
  });
  await new Promise<void>((resolve) => sick.listen({ host: '127.0.0.1', port: 0 }, () => resolve()));
  const sickPort = (sick.address() as { port: number }).port;
  try {
    assert.equal(await checkHealth(sickPort, 1_000), false);
  } finally {
    await new Promise<void>((resolve) => sick.close(() => resolve()));
  }

  assert.equal(await checkHealth(port, 300), false, 'closed port');
  assert.equal(await checkHealth(0), false);
});

test('ensureRunningDetached does nothing when SESSIONMEM_NO_AUTO_SERVE=1', async () => {
  const dir = tempDir();
  try {
    const started = await ensureRunningDetached({
      executablePath: '/nonexistent/sessionmem',
      port: 1,
      stateFile: join(dir, 'worker.json'),
      env: { SESSIONMEM_NO_AUTO_SERVE: '1' },
    });
    assert.equal(started, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ensureRunningDetached reports false when there is no executable to start', async () => {
  const dir = tempDir();
  try {
    const started = await ensureRunningDetached({ executablePath: '', port: 1, stateFile: join(dir, 'worker.json'), env: {} });
    assert.equal(started, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('default port is 38700 + uid % 100 on macOS and Linux, and stays in range on Windows', () => {
  assert.equal(defaultWorkerPort('macOS', 501, '/x'), 38701);
  assert.equal(defaultWorkerPort('linux', 1000, '/x'), 38700);
  const win = defaultWorkerPort('windows', undefined, 'C:\\Users\\me\\AppData\\Roaming\\SessionMem');
  assert.ok(win >= 38700 && win < 38800);
});

test('FNV-1a 64 matches the known offset basis for the empty string', () => {
  assert.equal(fnv1a64(''), 14_695_981_039_346_656_037n);
  assert.equal(fnv1a64('a'), 0xaf63dc4c8601ec8cn);
});

test('isoSeconds drops the fraction and keeps the Z', () => {
  assert.equal(isoSeconds(new Date('2026-12-11T01:07:00.123Z')), '2026-12-11T01:07:00Z');
});
