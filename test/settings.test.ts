// settings.json: defaults, tolerant reads, strict PUT validation, atomic owner-only writes, and the
// MCP preference reader. Every file lives in a temp home (never the real support dir).

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mcpDepsFor } from '../src/cli.ts';
import { paths, type PlatformContext } from '../src/platform.ts';
import { DEFAULT_SETTINGS, readSettings, updateSettings, validateSettingsPatch } from '../src/settings.ts';

const tmpRoots: string[] = [];
after(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
});

function tmpFile(name = 'settings.json'): string {
  const dir = mkdtempSync(join(tmpdir(), 'sessionmem-settings-'));
  tmpRoots.push(dir);
  return join(dir, 'nested', name);
}

test('a missing settings file reads as the defaults', () => {
  assert.deepEqual(readSettings(tmpFile()), { disabledTools: [], hideOpenBotDuplicates: true, theme: 'system', terminal: null, checkUpdates: true });
  assert.deepEqual(DEFAULT_SETTINGS, { disabledTools: [], hideOpenBotDuplicates: true, theme: 'system', terminal: null, checkUpdates: true });
});

test('a corrupt or non-object file reads as the defaults', () => {
  const file = tmpFile();
  mkdirSync(join(file, '..'), { recursive: true });
  for (const content of ['{not json', '[]', '"text"', 'null', '']) {
    writeFileSync(file, content);
    assert.deepEqual(readSettings(file), DEFAULT_SETTINGS, content);
  }
});

test('a partly valid file keeps every valid field and defaults only the bad ones', () => {
  const file = tmpFile();
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, JSON.stringify({
    disabledTools: ['goose', 'nope', 'claude', 'goose', 7],
    hideOpenBotDuplicates: 'yes',
    theme: 'purple',
  }));
  // Unknown and duplicate ids are dropped; the rest comes back in the canonical agent order.
  assert.deepEqual(readSettings(file), { disabledTools: ['claude', 'goose'], hideOpenBotDuplicates: true, theme: 'system', terminal: null, checkUpdates: true });
});

test('updateSettings merges the patch, creates the folder and writes JSON that reads back', () => {
  const file = tmpFile();
  assert.deepEqual(updateSettings(file, { theme: 'dark' }), { ...DEFAULT_SETTINGS, theme: 'dark' });
  assert.deepEqual(updateSettings(file, { disabledTools: ['codex'] }), { disabledTools: ['codex'], hideOpenBotDuplicates: true, theme: 'dark', terminal: null, checkUpdates: true });
  assert.deepEqual(readSettings(file), { disabledTools: ['codex'], hideOpenBotDuplicates: true, theme: 'dark', terminal: null, checkUpdates: true });
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).theme, 'dark');
  // The atomic write leaves no temp file behind.
  assert.deepEqual(readdirSync(join(file, '..')), ['settings.json']);
});

test('updateSettings replaces a corrupt file with valid settings', () => {
  const file = tmpFile();
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, '{broken');
  updateSettings(file, { hideOpenBotDuplicates: false });
  assert.deepEqual(readSettings(file), { disabledTools: [], hideOpenBotDuplicates: false, theme: 'system', terminal: null, checkUpdates: true });
});

test('settings.json is written owner-only (0600)', { skip: process.platform === 'win32' }, () => {
  const file = tmpFile();
  updateSettings(file, { theme: 'light' });
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('a saved terminal must be a known app or null; an unknown saved value reads as automatic', () => {
  assert.deepEqual(validateSettingsPatch({ terminal: 'ghostty' }), { ok: true, patch: { terminal: 'ghostty' } });
  assert.deepEqual(validateSettingsPatch({ terminal: null }), { ok: true, patch: { terminal: null } });
  for (const bad of ['Ghostty', '/Applications/Ghostty.app', 'osascript', '', 7]) {
    assert.equal(validateSettingsPatch({ terminal: bad }).ok, false, String(bad));
  }

  const file = tmpFile();
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, JSON.stringify({ terminal: 'kitty' }));
  assert.equal(readSettings(file).terminal, 'kitty');
  writeFileSync(file, JSON.stringify({ terminal: 'rm -rf' }));
  assert.equal(readSettings(file).terminal, null);
});

test('validateSettingsPatch accepts the three keys and normalises the agent list', () => {
  assert.deepEqual(validateSettingsPatch({}), { ok: true, patch: {} });
  assert.deepEqual(
    validateSettingsPatch({ disabledTools: ['goose', 'claude', 'claude'], hideOpenBotDuplicates: false, theme: 'light' }),
    { ok: true, patch: { disabledTools: ['claude', 'goose'], hideOpenBotDuplicates: false, theme: 'light' } },
  );
});

test('validateSettingsPatch rejects unknown keys, unknown agents, wrong types and themes', () => {
  const bad: unknown[] = [
    null, [], 'x', 1,
    { theme: 'blue' }, { theme: 'System' }, { theme: null },
    { hideOpenBotDuplicates: 'true' }, { hideOpenBotDuplicates: 1 },
    { disabledTools: 'claude' }, { disabledTools: ['gpt'] }, { disabledTools: [1] }, { disabledTools: null },
    { path: '/etc/passwd' }, { command: 'rm' },
  ];
  for (const input of bad) {
    assert.equal(validateSettingsPatch(input).ok, false, JSON.stringify(input));
  }
});

test('the MCP preference reader uses the settings file in the support dir, or the defaults when absent', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sessionmem-settings-mcp-'));
  tmpRoots.push(home);
  const ctx: PlatformContext = { platform: 'linux', homeDir: home, env: { XDG_CONFIG_HOME: join(home, 'cfg') } };
  const deps = mcpDepsFor(ctx);
  try {
    const prefs = deps.preferences;
    assert.deepEqual(await prefs(), {
      disabledTools: new Set(), hideOpenBotDuplicates: true, mcpPerMessageMaxChars: 6_000, mcpMaxChars: 12_000,
    });
    updateSettings(paths(ctx).settingsPath, { disabledTools: ['qwen'], hideOpenBotDuplicates: false });
    const saved = await prefs();
    assert.deepEqual([...saved.disabledTools], ['qwen']);
    assert.equal(saved.hideOpenBotDuplicates, false);
  } finally {
    // mcpDepsFor opens the search index; Windows cannot delete the temp home while it is open.
    deps.search?.close?.();
  }
});
