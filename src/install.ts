// MCP client and agent rule installers, AgentCLIResolver, and the `install`/`uninstall`
// command body (runAgentSetup).
//
// Every write touches only the `sessionmem` entry (or the marker-wrapped rule block). Other keys,
// servers and prose are preserved. Config paths are injectable so tests use temp files only.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AI_TOOL_INFO, type AITool } from './models.ts';
import { agentStorageRoots, currentContext, type PlatformContext } from './platform.ts';
import { resolveCLI, sq } from './launcher.ts';
import { defaultClaudeSettingsPath } from './quota.ts';

export const SERVER_KEY = 'sessionmem';

/** How a client starts the MCP server: `command` plus `args` (the server is started with `mcp`). */
export interface McpLaunch {
  command: string;
  args: string[];
}

export const MCP_CLIENTS = ['claudeCode', 'codex', 'antigravity', 'opencode', 'qwen', 'cursor'] as const;
export type MCPClientApp = (typeof MCP_CLIENTS)[number];

interface MCPClientInfo {
  displayName: string;
  tool: AITool;
}

export const MCP_CLIENT_INFO: Readonly<Record<MCPClientApp, MCPClientInfo>> = {
  claudeCode: { displayName: 'Claude Code', tool: 'claude' },
  codex: { displayName: 'OpenAI Codex', tool: 'codex' },
  antigravity: { displayName: 'Antigravity', tool: 'gemini' },
  opencode: { displayName: 'OpenCode', tool: 'opencode' },
  qwen: { displayName: 'Qwen Code', tool: 'qwen' },
  cursor: { displayName: 'Cursor', tool: 'cursor' },
};

/** `short(_:)`: replaces every occurrence of the home directory with `~`. */
export function shortHome(path: string, home: string): string {
  if (!path) return '';
  return home ? path.split(home).join('~') : path;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// MARK: - Paths

export function defaultConfigPath(client: MCPClientApp, ctx: PlatformContext = currentContext()): string {
  const h = ctx.homeDir;
  switch (client) {
    case 'claudeCode': return join(h, '.claude.json');
    case 'codex': return join(h, '.codex', 'config.toml');
    case 'antigravity': return join(h, '.gemini', 'antigravity', 'mcp_config.json');
    case 'opencode': return join(h, '.config', 'opencode', 'opencode.json');
    case 'qwen': return join(h, '.qwen', 'settings.json');
    case 'cursor': return join(h, '.cursor', 'mcp.json');
  }
}

export function defaultRulePath(client: MCPClientApp, ctx: PlatformContext = currentContext()): string {
  const h = ctx.homeDir;
  switch (client) {
    case 'claudeCode': return join(h, '.claude', 'CLAUDE.md');
    case 'codex': return join(h, '.codex', 'AGENTS.md');
    case 'antigravity': return join(h, '.gemini', 'GEMINI.md');
    case 'opencode': return join(h, '.config', 'opencode', 'AGENTS.md');
    case 'qwen': return join(h, '.qwen', 'QWEN.md');
    case 'cursor': return join(h, '.cursor', 'rules', 'sessionmem.mdc');
  }
}

/** Only Cursor keeps its rule in a dedicated file that SessionMem owns. */
export function usesDedicatedRuleFile(client: MCPClientApp): boolean {
  return client === 'cursor';
}

// MARK: - CLI resolution (AgentCLIResolver)

/**
 * How clients start the server: absolute node + absolute cli script. GUI-launched agents
 * (Antigravity, Cursor) get a minimal PATH without node, so `#!/usr/bin/env node` would fail there.
 * shortcut: a node upgrade (nvm) moves process.execPath; re-run `sessionmem install` after upgrading.
 */
export function resolveMcpLaunch(node: string = process.execPath, script: string = cliScriptPath()): McpLaunch {
  return { command: node, args: [script, 'mcp'] };
}

function cliScriptPath(): string {
  return fileURLToPath(import.meta.url).replace(/install\.(ts|js)$/, 'cli.$1');
}

/** MCPClientApp.isConfigOrAgentPresent: a config file exists, or the agent is installed. */
export function isConfigOrAgentPresent(client: MCPClientApp, ctx: PlatformContext = currentContext()): boolean {
  if (existsSync(defaultConfigPath(client, ctx))) return true;
  const tool = MCP_CLIENT_INFO[client].tool;
  if (AI_TOOL_INFO[tool].cliBinaryNames.some((name) => resolveCLI(name, ctx) !== undefined)) return true;
  return agentStorageRoots(tool, ctx).some((root) => existsSync(root));
}

// MARK: - File helpers

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

/** Atomic write: temp file in the same directory, then rename. */
function writeAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, path);
}

/** loadJSONObject: missing or empty file is {}, a non-object root is an error. */
function loadJSONObject(path: string): Record<string, unknown> {
  const text = readText(path);
  if (text === undefined || text === '') return {};
  const parsed: unknown = JSON.parse(text);
  if (!isPlainObject(parsed)) {
    throw new Error(`Existing config at ${path} is not a JSON object.`);
  }
  return parsed;
}

function writeJSONObject(path: string, obj: Record<string, unknown>): void {
  writeAtomic(path, `${JSON.stringify(obj, null, 2)}\n`);
}

/** TOML basic string. JSON string escapes are valid TOML basic-string escapes. */
function tomlString(s: string): string {
  return JSON.stringify(s);
}

/** removeTOMLSection: drops `[section]` and its `[section.*]` sub-tables. */
function removeTOMLSection(section: string, text: string): string {
  const exactHeader = `[${section}]`;
  const subHeaderPrefix = `[${section}.`;
  const kept: string[] = [];
  let skipping = false;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      if (trimmed === exactHeader || trimmed.startsWith(subHeaderPrefix)) {
        skipping = true;
        continue;
      }
      skipping = false;
    }
    if (!skipping) kept.push(line);
  }
  const joined = kept.join('\n').trim();
  return joined === '' ? '' : `${joined}\n`;
}

// MARK: - Client config installer (MCPClientInstaller)

export function isClientInstalled(client: MCPClientApp, configPath = defaultConfigPath(client)): boolean {
  if (!existsSync(configPath)) return false;
  if (client === 'codex') {
    return (readText(configPath) ?? '').includes(`[mcp_servers.${SERVER_KEY}]`);
  }
  let root: unknown;
  try {
    root = JSON.parse(readText(configPath) ?? '');
  } catch {
    return false;
  }
  if (!isPlainObject(root)) return false;
  const containerKey = client === 'opencode' ? 'mcp' : 'mcpServers';
  const container = root[containerKey];
  return isPlainObject(container) && container[SERVER_KEY] !== undefined;
}

/** Writes the `sessionmem` entry for `client`, keeping every other key and server. */
export function installClient(client: MCPClientApp, launch: McpLaunch, configPath = defaultConfigPath(client)): void {
  if (client === 'codex') {
    const text = removeTOMLSection(`mcp_servers.${SERVER_KEY}`, readText(configPath) ?? '');
    const block = [
      `[mcp_servers.${SERVER_KEY}]`,
      `command = ${tomlString(launch.command)}`,
      `args = [${launch.args.map(tomlString).join(', ')}]`,
    ].join('\n');
    const trimmed = text.trim();
    writeAtomic(configPath, trimmed === '' ? `${block}\n` : `${trimmed}\n\n${block}\n`);
    return;
  }

  const root = loadJSONObject(configPath);
  if (client === 'opencode') {
    const mcp = isPlainObject(root.mcp) ? root.mcp : {};
    mcp[SERVER_KEY] = { type: 'local', command: [launch.command, ...launch.args], enabled: true };
    root.mcp = mcp;
  } else {
    const servers = isPlainObject(root.mcpServers) ? root.mcpServers : {};
    servers[SERVER_KEY] = client === 'claudeCode'
      ? { type: 'stdio', command: launch.command, args: launch.args, env: {} }
      : { command: launch.command, args: launch.args };
    root.mcpServers = servers;
  }
  writeJSONObject(configPath, root);
}

/** Removes only the `sessionmem` entry. A missing file is a no-op. */
export function uninstallClient(client: MCPClientApp, configPath = defaultConfigPath(client)): void {
  if (!existsSync(configPath)) return;
  if (client === 'codex') {
    const text = readText(configPath) ?? '';
    writeAtomic(configPath, removeTOMLSection(`mcp_servers.${SERVER_KEY}`, text));
    return;
  }
  const containerKey = client === 'opencode' ? 'mcp' : 'mcpServers';
  const root = loadJSONObject(configPath);
  const container = root[containerKey];
  if (isPlainObject(container)) {
    delete container[SERVER_KEY];
    root[containerKey] = container;
    writeJSONObject(configPath, root);
  }
}

// MARK: - Agent rule installer (MCPAgentRuleInstaller)

export const RULE_START_MARKER = '<!-- sessionmem:start -->';
export const RULE_END_MARKER = '<!-- sessionmem:end -->';

export function ruleBlock(client: MCPClientApp): string {
  const body = [
    RULE_START_MARKER,
    '## SessionMem (Cross-Agent History)',
    '- Skip for simple standalone tasks. Use the `sessionmem` MCP when the user refers to past/other-agent work or prior project decisions are unclear from code. Aim for **1 MCP call**:',
    '- Recent chat: `sessions_list(tool="<agent>", limit=1, preview_messages=4)`. Topic lookup: `sessions_search(query="...", limit=3, context_messages=1)`. Only call `sessions_read` if truncated/insufficient (use `mode="outline"` only for long/unclear sessions).',
    RULE_END_MARKER,
  ].join('\n');
  if (client === 'cursor') {
    return [
      '---',
      'description: Use SessionMem MCP for cross-agent session recall',
      'alwaysApply: true',
      '---',
      '',
      body,
    ].join('\n');
  }
  return body;
}

/** Start and end offsets of the marker block (end offset is exclusive), or undefined. */
function markerRange(text: string): [number, number] | undefined {
  const start = text.indexOf(RULE_START_MARKER);
  if (start < 0) return undefined;
  const endAt = text.indexOf(RULE_END_MARKER, start + RULE_START_MARKER.length);
  if (endAt < 0) return undefined;
  return [start, endAt + RULE_END_MARKER.length];
}

export function isRuleInstalled(client: MCPClientApp, rulePath = defaultRulePath(client)): boolean {
  const text = readText(rulePath);
  if (text === undefined) return false;
  return text.includes(RULE_START_MARKER) && text.includes(RULE_END_MARKER);
}

/** Inserts or replaces the marker block. Prose outside the markers is kept. Idempotent. */
export function installRule(client: MCPClientApp, rulePath = defaultRulePath(client)): void {
  const block = ruleBlock(client);
  if (usesDedicatedRuleFile(client)) {
    writeAtomic(rulePath, `${block}\n`);
    return;
  }
  const existing = readText(rulePath) ?? '';
  let updated: string;
  const range = markerRange(existing);
  if (range) {
    const copy = existing.slice(0, range[0]) + block + existing.slice(range[1]);
    updated = copy.endsWith('\n') ? copy : `${copy}\n`;
  } else {
    const trimmed = existing.trim();
    updated = trimmed === '' ? `${block}\n` : `${trimmed}\n\n${block}\n`;
  }
  writeAtomic(rulePath, updated);
}

/** Removes the marker block. The dedicated Cursor rule file is deleted. */
export function uninstallRule(client: MCPClientApp, rulePath = defaultRulePath(client)): void {
  if (!existsSync(rulePath)) return;
  if (usesDedicatedRuleFile(client)) {
    rmSync(rulePath);
    return;
  }
  const existing = readText(rulePath) ?? '';
  const range = markerRange(existing);
  if (!range) return;
  let copy = existing.slice(0, range[0]) + existing.slice(range[1]);
  // Collapse blank lines left behind without disturbing user prose.
  while (copy.includes('\n\n\n')) copy = copy.split('\n\n\n').join('\n\n');
  const cleaned = copy.trim();
  writeAtomic(rulePath, cleaned === '' ? '' : `${cleaned}\n`);
}

// MARK: - Claude Code SessionStart context hook (opt-in: `install --context-hook`, never plain `install`)

export const CONTEXT_HOOK_MATCHER = 'startup|clear';
const CONTEXT_HOOK_COMMAND_RE = /cli\.(js|ts)'? context$/;

/** Hook command: absolute node and cli script, so it runs without node on PATH. */
export function contextHookCommand(node: string = process.execPath, script: string = cliScriptPath()): string {
  return `${sq(node)} ${sq(script)} context`;
}

/** Drops only our `context` command hooks. A group left empty is dropped; every other entry is kept as is. */
function withoutContextHook(groups: unknown[]): unknown[] {
  const kept: unknown[] = [];
  for (const group of groups) {
    if (!isPlainObject(group) || !Array.isArray(group.hooks)) {
      kept.push(group);
      continue;
    }
    const inner = group.hooks.filter((h) => !(isPlainObject(h) && typeof h.command === 'string' && CONTEXT_HOOK_COMMAND_RE.test(h.command)));
    if (inner.length === group.hooks.length) kept.push(group);
    else if (inner.length > 0) kept.push({ ...group, hooks: inner });
  }
  return kept;
}

/** Adds (or replaces) the SessionStart entry in settings.json. Idempotent; other keys and hooks stay. */
export function installContextHook(settingsPath: string, command: string = contextHookCommand()): void {
  const root = loadJSONObject(settingsPath);
  const hooks = isPlainObject(root.hooks) ? root.hooks : {};
  const groups = Array.isArray(hooks.SessionStart) ? hooks.SessionStart : [];
  hooks.SessionStart = [...withoutContextHook(groups), { matcher: CONTEXT_HOOK_MATCHER, hooks: [{ type: 'command', command }] }];
  root.hooks = hooks;
  writeJSONObject(settingsPath, root);
}

/** Removes only our entry. Returns false, and writes nothing, when it is not installed. */
export function uninstallContextHook(settingsPath: string): boolean {
  if (!existsSync(settingsPath)) return false;
  const root = loadJSONObject(settingsPath);
  const hooks = isPlainObject(root.hooks) ? root.hooks : undefined;
  if (!hooks || !Array.isArray(hooks.SessionStart)) return false;
  const kept = withoutContextHook(hooks.SessionStart);
  if (JSON.stringify(kept) === JSON.stringify(hooks.SessionStart)) return false;
  if (kept.length === 0) delete hooks.SessionStart;
  else hooks.SessionStart = kept;
  writeJSONObject(settingsPath, root);
  return true;
}

// MARK: - `install` / `uninstall` command body (runAgentSetup)

export interface AgentSetupResult {
  /** One line per agent, plus errors. The CLI prints these. */
  lines: string[];
  exitCode: number;
}

/**
 * Registers (or with `uninstall`, removes) the MCP server and rules for each agent found on this
 * machine. Exit code 1 only when every attempted agent failed.
 */
export function runAgentSetup(options: {
  uninstall: boolean;
  launch?: McpLaunch;
  ctx?: PlatformContext;
}): AgentSetupResult {
  const ctx = options.ctx ?? currentContext();
  const launch = options.launch ?? resolveMcpLaunch();
  const lines: string[] = [];
  let attempted = 0;
  let failed = 0;
  for (const client of MCP_CLIENTS) {
    const name = MCP_CLIENT_INFO[client].displayName;
    if (!isConfigOrAgentPresent(client, ctx)) {
      lines.push(`${name}: skipped (not found)`);
      continue;
    }
    attempted += 1;
    try {
      if (options.uninstall) {
        if (!isClientInstalled(client, defaultConfigPath(client, ctx)) && !isRuleInstalled(client, defaultRulePath(client, ctx))) {
          lines.push(`${name}: skipped (not installed)`);
          continue;
        }
        uninstallClient(client, defaultConfigPath(client, ctx));
        uninstallRule(client, defaultRulePath(client, ctx));
        lines.push(`${name}: removed`);
      } else {
        const existed = isClientInstalled(client, defaultConfigPath(client, ctx));
        installClient(client, launch, defaultConfigPath(client, ctx));
        installRule(client, defaultRulePath(client, ctx));
        lines.push(`${name}: ${existed ? 'updated' : 'installed'}`);
      }
    } catch (err) {
      failed += 1;
      lines.push(`${name}: error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (options.uninstall) {
    try {
      if (uninstallContextHook(defaultClaudeSettingsPath(ctx))) lines.push('Claude Code context hook: removed');
    } catch (err) {
      lines.push(`Claude Code context hook: error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (attempted === 0) lines.push('No supported agents found.');
  return { lines, exitCode: failed > 0 && failed === attempted ? 1 : 0 };
}
