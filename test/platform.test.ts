import { test } from 'node:test';
import assert from 'node:assert/strict';
import { paths, agentStorageRoots, sessionLocations } from '../src/platform.ts';

const linux = { platform: 'linux' as const, homeDir: '/home/u', env: {} };
const mac = { platform: 'macOS' as const, homeDir: '/Users/u', env: {} };
const win = { platform: 'windows' as const, homeDir: 'C:/Users/u', env: {} };

test('support dir per platform', () => {
  assert.equal(paths(mac).supportDir, '/Users/u/Library/Application Support/SessionMem');
  assert.equal(paths(linux).supportDir, '/home/u/.config/sessionmem');
  assert.equal(paths(linux).titlesPath, '/home/u/.config/sessionmem/titles.json');
  assert.equal(paths(linux).workerStatePath, '/home/u/.config/sessionmem/worker.json');
  assert.equal(paths(linux).claudeQuotaPath, '/home/u/.local/share/sessionmem/claude-quota.json');
  assert.equal(paths(win).supportDir, 'C:/Users/u/AppData/Roaming/SessionMem'.replaceAll('/', '\\'));
});

test('XDG and APPDATA overrides are honoured, blank values are ignored', () => {
  const ctx = { ...linux, env: { XDG_CONFIG_HOME: '/cfg', XDG_DATA_HOME: '  ' } };
  assert.equal(paths(ctx).supportDir, '/cfg/sessionmem');
  assert.equal(paths(ctx).dataDir, '/home/u/.local/share/sessionmem');
});

test('agent roots resolve under the injected home, never the live one', () => {
  const loc = sessionLocations(linux);
  assert.equal(loc.claudeProjectsDir, '/home/u/.claude/projects');
  assert.deepEqual(agentStorageRoots('goose', linux), [
    '/home/u/.local/share/goose/sessions',
    '/home/u/.config/goose',
  ]);
  assert.equal(agentStorageRoots('cursor', mac)[1], '/Users/u/Library/Application Support/Cursor');
});
