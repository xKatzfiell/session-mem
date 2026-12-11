// Opt-in SessionStart hook in ~/.claude/settings.json: install, idempotence, uninstall, and that plain
// install never adds it. Temp files only, never the live ~/.claude.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONTEXT_HOOK_MATCHER, contextHookCommand, installContextHook, runAgentSetup, uninstallContextHook } from '../src/install.ts';
import { ctxFor } from './helpers/action-env.ts';

function tempSettings(initial?: unknown): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'sm-context-hook-'));
  const path = join(dir, 'settings.json');
  if (initial !== undefined) writeFileSync(path, JSON.stringify(initial, null, 2));
  return { dir, path };
}

function readJSON(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, 'utf8'));
}

const CMD = "'/opt/node' '/pkg/dist/cli.js' context";
const userGroup = { matcher: 'resume', hooks: [{ type: 'command', command: 'echo resumed' }] };
const preTool = { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'guard.sh' }] }] };

test('install adds one SessionStart entry and keeps every other key and hook', () => {
  const original = { model: 'opus', statusLine: { type: 'command', command: '/x quota-hook' }, hooks: { ...preTool, SessionStart: [userGroup] } };
  const { dir, path } = tempSettings(original);
  try {
    installContextHook(path, CMD);
    const after = readJSON(path);
    assert.equal(after.model, 'opus');
    assert.deepEqual(after.statusLine, original.statusLine);
    assert.deepEqual(after.hooks.PreToolUse, preTool.PreToolUse);
    assert.deepEqual(after.hooks.SessionStart, [userGroup, { matcher: CONTEXT_HOOK_MATCHER, hooks: [{ type: 'command', command: CMD }] }]);
    assert.equal(CONTEXT_HOOK_MATCHER, 'startup|clear');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('install is idempotent and replaces a stale entry (for example after a node upgrade)', () => {
  const { dir, path } = tempSettings({ hooks: { SessionStart: [userGroup] } });
  try {
    installContextHook(path, "'/old/node' '/pkg/dist/cli.js' context");
    installContextHook(path, CMD);
    const once = readFileSync(path, 'utf8');
    installContextHook(path, CMD);
    assert.equal(readFileSync(path, 'utf8'), once);
    const contextEntries = readJSON(path).hooks.SessionStart.filter((g: any) => JSON.stringify(g).includes('context'));
    assert.equal(contextEntries.length, 1);
    assert.ok(JSON.stringify(contextEntries[0]).includes(CMD));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('uninstall removes only our entry and restores the original settings exactly', () => {
  const original = { theme: 'dark', hooks: { ...preTool, SessionStart: [userGroup] } };
  const { dir, path } = tempSettings(original);
  try {
    installContextHook(path, CMD);
    assert.equal(uninstallContextHook(path), true);
    assert.deepEqual(readJSON(path), original);
    assert.equal(uninstallContextHook(path), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('uninstall keeps a user hook that shares our matcher group', () => {
  const shared = { matcher: CONTEXT_HOOK_MATCHER, hooks: [{ type: 'command', command: 'mine.sh' }] };
  const { dir, path } = tempSettings({ hooks: { SessionStart: [shared] } });
  try {
    installContextHook(path, CMD);
    assert.equal(uninstallContextHook(path), true);
    assert.deepEqual(readJSON(path).hooks.SessionStart, [shared]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('uninstall is a no-op when nothing is installed, and never creates the file', () => {
  const { dir, path } = tempSettings();
  try {
    assert.equal(uninstallContextHook(path), false);
    assert.equal(existsSync(path), false);
    const present = tempSettings({ hooks: { PreToolUse: preTool.PreToolUse } });
    const before = readFileSync(present.path, 'utf8');
    assert.equal(uninstallContextHook(present.path), false);
    assert.equal(readFileSync(present.path, 'utf8'), before);
    rmSync(present.dir, { recursive: true, force: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the hook command quotes node and script paths for the shell', () => {
  assert.equal(contextHookCommand('/opt/My Node/node', "/x/it's/cli.js"), "'/opt/My Node/node' '/x/it'\\''s/cli.js' context");
});

test('plain install never adds the hook; uninstall removes it and reports it', () => {
  const home = mkdtempSync(join(tmpdir(), 'sm-context-home-'));
  try {
    const ctx = ctxFor('macOS', home);
    runAgentSetup({ uninstall: false, ctx });
    assert.equal(existsSync(join(home, '.claude', 'settings.json')), false);

    const path = join(home, '.claude', 'settings.json');
    installContextHook(path, CMD);
    const result = runAgentSetup({ uninstall: true, ctx });
    assert.ok(result.lines.includes('Claude Code context hook: removed'));
    assert.deepEqual(readJSON(path).hooks, {});
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
