// MCP client and agent rule installer checks. Temp files only, never the live ~/.claude or similar.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  installClient,
  isClientInstalled,
  isRuleInstalled,
  resolveMcpLaunch,
  runAgentSetup,
  uninstallClient,
  uninstallRule,
  type McpLaunch,
} from '../src/install.ts';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'sm-install-'));
}

const launch: McpLaunch = { command: '/opt/homebrew/bin/sessionmem', args: ['mcp'] };
const fakeLaunch: McpLaunch = { command: '/Applications/SessionMem/bin/sessionmem', args: ['mcp'] };

function readJSON(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, 'utf8'));
}

test('install replaces an old entry and keeps other servers and keys (Claude Code)', () => {
  const dir = tempDir();
  try {
    const cfg = join(dir, 'claude.json');
    writeFileSync(cfg, JSON.stringify({
      mcpServers: {
        sessionmem: { type: 'stdio', command: '/usr/local/bin/sessionmem', args: ['--mcp'] },
        other: { type: 'stdio', command: '/usr/bin/other', args: ['--serve'] },
      },
      numStartups: 7,
    }));

    installClient('claudeCode', launch, cfg);

    const written = readJSON(cfg);
    assert.equal(written.mcpServers.sessionmem.command, '/opt/homebrew/bin/sessionmem');
    assert.deepEqual(written.mcpServers.sessionmem.args, ['mcp']);
    assert.equal(written.mcpServers.other.command, '/usr/bin/other');
    assert.deepEqual(written.mcpServers.other.args, ['--serve']);
    assert.equal(written.numStartups, 7);
    assert.equal(isClientInstalled('claudeCode', cfg), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Claude Code, OpenCode and Codex configs keep unrelated content on install and uninstall', () => {
  const dir = tempDir();
  try {
    // 1. Claude Code JSON
    const claudeCfg = join(dir, 'claude.json');
    writeFileSync(claudeCfg, '{"theme":"dark","mcpServers":{"existing":{"command":"foo","args":[]}}}');
    assert.equal(isClientInstalled('claudeCode', claudeCfg), false);
    installClient('claudeCode', fakeLaunch, claudeCfg);
    assert.equal(isClientInstalled('claudeCode', claudeCfg), true);
    const claudeAfter = readFileSync(claudeCfg, 'utf8');
    assert.ok(claudeAfter.includes('"existing"'));
    assert.ok(claudeAfter.includes('"theme"'));
    assert.ok(claudeAfter.includes(fakeLaunch.command));
    uninstallClient('claudeCode', claudeCfg);
    assert.equal(isClientInstalled('claudeCode', claudeCfg), false);
    assert.ok(readFileSync(claudeCfg, 'utf8').includes('"existing"'));

    // 2. OpenCode JSON (`mcp` object, command as an array, type local)
    const ocCfg = join(dir, 'opencode.json');
    writeFileSync(ocCfg, '{"mcp":{"caveman":{"type":"local","command":["/bin/caveman"]}}}');
    installClient('opencode', fakeLaunch, ocCfg);
    assert.equal(isClientInstalled('opencode', ocCfg), true);
    const ocObj = readJSON(ocCfg);
    assert.ok(ocObj.mcp.caveman);
    assert.equal(ocObj.mcp.sessionmem.type, 'local');
    assert.deepEqual(ocObj.mcp.sessionmem.command, [fakeLaunch.command, 'mcp']);
    uninstallClient('opencode', ocCfg);
    assert.equal(isClientInstalled('opencode', ocCfg), false);
    assert.ok(readJSON(ocCfg).mcp.caveman);

    // 3. Codex TOML, other sections preserved
    const codexCfg = join(dir, 'config.toml');
    writeFileSync(codexCfg, 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "other-mcp"\nargs = []\n');
    installClient('codex', fakeLaunch, codexCfg);
    assert.equal(isClientInstalled('codex', codexCfg), true);
    const codexAfter = readFileSync(codexCfg, 'utf8');
    assert.ok(codexAfter.includes('[mcp_servers.other]'));
    assert.ok(codexAfter.includes('[mcp_servers.sessionmem]'));
    assert.ok(codexAfter.includes('args = ["mcp"]'));
    uninstallClient('codex', codexCfg);
    assert.equal(isClientInstalled('codex', codexCfg), false);
    const codexRemoved = readFileSync(codexCfg, 'utf8');
    assert.ok(codexRemoved.includes('[mcp_servers.other]'));
    assert.ok(!codexRemoved.includes('[mcp_servers.sessionmem]'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Antigravity, Qwen and Cursor use the mcpServers shape with command and args only', () => {
  const dir = tempDir();
  try {
    for (const client of ['antigravity', 'qwen', 'cursor'] as const) {
      const cfg = join(dir, `${client}.json`);
      installClient(client, fakeLaunch, cfg);
      const entry = readJSON(cfg).mcpServers.sessionmem;
      assert.deepEqual(entry, { command: fakeLaunch.command, args: ['mcp'] });
      assert.equal(isClientInstalled(client, cfg), true);
      installClient(client, launch, cfg);
      assert.equal(readJSON(cfg).mcpServers.sessionmem.command, launch.command);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex install is idempotent and uninstall of a missing file is a no-op', () => {
  const dir = tempDir();
  try {
    const cfg = join(dir, 'config.toml');
    installClient('codex', fakeLaunch, cfg);
    installClient('codex', fakeLaunch, cfg);
    const text = readFileSync(cfg, 'utf8');
    assert.equal(text.split('[mcp_servers.sessionmem]').length, 2);

    const missing = join(dir, 'nope.json');
    uninstallClient('claudeCode', missing);
    assert.equal(existsSync(missing), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const OLD_BLOCK = [
  '<!-- sessionmem:start -->',
  '## SessionMem (Cross-Agent History)',
  '- Skip for simple standalone tasks.',
  '<!-- sessionmem:end -->',
].join('\n');

/** Runs `install` against a temp home only (no PATH, so only the Claude Code config is found). */
function installInTempHome(home: string) {
  const ctx = { platform: 'macOS' as const, homeDir: home, env: {} };
  return runAgentSetup({ uninstall: false, launch, ctx });
}

test('install strips an old rule block and keeps user prose byte-identical', () => {
  const home = tempDir();
  try {
    writeFileSync(join(home, '.claude.json'), '{"numStartups":1}');
    const rule = join(home, '.claude', 'CLAUDE.md');
    mkdirSync(dirname(rule), { recursive: true });
    const prose = '# My Custom Rules\n- Always write concise commits.\n';
    writeFileSync(rule, `${prose}\n${OLD_BLOCK}\n`);

    installInTempHome(home);
    assert.equal(readFileSync(rule, 'utf8'), prose);
    assert.equal(isClientInstalled('claudeCode', join(home, '.claude.json')), true);

    // Second run: nothing left to strip, file unchanged.
    installInTempHome(home);
    assert.equal(readFileSync(rule, 'utf8'), prose);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('install does not write a rule into a file without a block, and does not create one', () => {
  const home = tempDir();
  try {
    writeFileSync(join(home, '.claude.json'), '{}');
    const rule = join(home, '.claude', 'CLAUDE.md');
    mkdirSync(dirname(rule), { recursive: true });
    const prose = '# Notes\nNo sessionmem here.\n';
    writeFileSync(rule, prose);

    installInTempHome(home);
    assert.equal(readFileSync(rule, 'utf8'), prose);
    assert.equal(isRuleInstalled('claudeCode', rule), false);
    assert.equal(existsSync(join(home, '.codex', 'AGENTS.md')), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('install leaves a block-only rule file empty instead of deleting it', () => {
  const home = tempDir();
  try {
    writeFileSync(join(home, '.claude.json'), '{}');
    const rule = join(home, '.claude', 'CLAUDE.md');
    mkdirSync(dirname(rule), { recursive: true });
    writeFileSync(rule, `${OLD_BLOCK}\n`);

    installInTempHome(home);
    assert.equal(existsSync(rule), true);
    assert.equal(readFileSync(rule, 'utf8'), '');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('install removes the old Cursor rule file, as uninstall does', () => {
  const home = tempDir();
  try {
    const rule = join(home, '.cursor', 'rules', 'sessionmem.mdc');
    mkdirSync(dirname(rule), { recursive: true });
    writeFileSync(rule, `---\nalwaysApply: true\n---\n\n${OLD_BLOCK}\n`);
    writeFileSync(join(home, '.cursor', 'mcp.json'), '{}');

    installInTempHome(home);
    assert.equal(existsSync(rule), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('uninstall still removes the rule block and keeps user prose', () => {
  const dir = tempDir();
  try {
    const rule = join(dir, 'CLAUDE.md');
    const prose = '# My Custom Rules\n- Always write concise commits.\n';
    writeFileSync(rule, `${prose}\n${OLD_BLOCK}\n`);
    uninstallRule('claudeCode', rule);
    assert.equal(isRuleInstalled('claudeCode', rule), false);
    assert.equal(readFileSync(rule, 'utf8'), prose);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveMcpLaunch registers absolute node + cli script (works without node on PATH)', () => {
  const launch = resolveMcpLaunch();
  assert.equal(launch.command, process.execPath);
  assert.match(launch.args[0]!, /[\\/]cli\.(ts|js)$/);
  assert.ok(existsSync(launch.args[0]!));
  assert.equal(launch.args[1], 'mcp');
});

test('stableScript copies a package run from the npx cache to a stable folder', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { stableScript } = await import('../src/install.ts');
  const base = mkdtempSync(join(tmpdir(), 'sm-npx-'));
  const pkg = join(base, '_npx', 'abc123', 'node_modules', 'session-mem');
  mkdirSync(join(pkg, 'dist'), { recursive: true });
  mkdirSync(join(pkg, 'web'), { recursive: true });
  writeFileSync(join(pkg, 'package.json'), '{"name":"session-mem"}');
  writeFileSync(join(pkg, 'dist', 'cli.js'), '// cli');
  writeFileSync(join(pkg, 'web', 'index.html'), 'ui');
  const app = join(base, 'support', 'app');
  const script = stableScript(join(pkg, 'dist', 'cli.js'), app);
  assert.equal(script, join(app, 'dist', 'cli.js'));
  assert.equal(readFileSync(script, 'utf8'), '// cli');
  assert.ok(existsSync(join(app, 'web', 'index.html')) && existsSync(join(app, 'package.json')));
  const global = join(base, 'lib', 'node_modules', 'session-mem', 'dist', 'cli.js');
  assert.equal(stableScript(global, app), global);
});
