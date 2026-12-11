// Platform paths (SessionMemPaths, SessionLocations) and the per-tool storageRoots. Every function takes a PlatformContext so tests can point
// everything at a temp dir: `paths({ platform: 'linux', homeDir: tmp, env: {} })`.
// Production callers use `currentContext()` (real OS, real home, process.env).

import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import type { AITool } from './models.ts';

export type SessionMemPlatform = 'macOS' | 'linux' | 'windows';

export interface PlatformContext {
  platform: SessionMemPlatform;
  homeDir: string;
  env: Readonly<Record<string, string | undefined>>;
}

export function currentPlatform(): SessionMemPlatform {
  switch (process.platform) {
    case 'darwin': return 'macOS';
    case 'win32': return 'windows';
    default: return 'linux';
  }
}

export function currentContext(): PlatformContext {
  return { platform: currentPlatform(), homeDir: homedir(), env: process.env };
}

/** Joins with the separator of the simulated platform (win32 for windows), so tests are OS-independent. */
function pjoin(ctx: PlatformContext, ...parts: string[]): string {
  return (ctx.platform === 'windows' ? win32 : posix).join(...parts);
}

/** `nonEmptyEnv`: trimmed value, or undefined when missing or blank. */
function nonEmptyEnv(key: string, env: PlatformContext['env']): string | undefined {
  const raw = env[key]?.trim();
  return raw ? raw : undefined;
}

/** `SessionMemPaths.appSupportRoot` (mac: ~/Library/Application Support, linux: XDG config, windows: APPDATA). */
export function appSupportRoot(ctx: PlatformContext): string {
  const { platform, homeDir, env } = ctx;
  switch (platform) {
    case 'macOS': return pjoin(ctx, homeDir, 'Library', 'Application Support');
    case 'linux': return nonEmptyEnv('XDG_CONFIG_HOME', env) ?? pjoin(ctx, homeDir, '.config');
    case 'windows': return nonEmptyEnv('APPDATA', env) ?? pjoin(ctx, homeDir, 'AppData', 'Roaming');
  }
}

/** `SessionMemPaths.localDataRoot`. */
export function localDataRoot(ctx: PlatformContext): string {
  const { platform, homeDir, env } = ctx;
  switch (platform) {
    case 'macOS': return pjoin(ctx, homeDir, '.local', 'share');
    case 'linux': return nonEmptyEnv('XDG_DATA_HOME', env) ?? pjoin(ctx, homeDir, '.local', 'share');
    case 'windows': return nonEmptyEnv('LOCALAPPDATA', env) ?? pjoin(ctx, homeDir, 'AppData', 'Local');
  }
}

/** `SessionMemPaths.supportDir`: titles.json, settings.json, worker.json, handoffs/ live here. */
export function supportDir(ctx: PlatformContext): string {
  const { platform, homeDir, env } = ctx;
  switch (platform) {
    case 'macOS': return pjoin(ctx, homeDir, 'Library', 'Application Support', 'SessionMem');
    case 'linux': return pjoin(ctx, nonEmptyEnv('XDG_CONFIG_HOME', env) ?? pjoin(ctx, homeDir, '.config'), 'sessionmem');
    case 'windows': return pjoin(ctx, nonEmptyEnv('APPDATA', env) ?? pjoin(ctx, homeDir, 'AppData', 'Roaming'), 'SessionMem');
  }
}

/** `SessionMemPaths.dataDir`: claude-quota.json lives here. */
export function dataDir(ctx: PlatformContext): string {
  const { platform, homeDir, env } = ctx;
  switch (platform) {
    case 'macOS': return supportDir(ctx);
    case 'linux': return pjoin(ctx, nonEmptyEnv('XDG_DATA_HOME', env) ?? pjoin(ctx, homeDir, '.local', 'share'), 'sessionmem');
    case 'windows': return pjoin(ctx, nonEmptyEnv('LOCALAPPDATA', env) ?? pjoin(ctx, homeDir, 'AppData', 'Local'), 'SessionMem');
  }
}

export interface SessionMemPaths {
  supportDir: string;
  dataDir: string;
  handoffsDir: string;
  titlesPath: string;
  settingsPath: string;
  workerStatePath: string;
  claudeQuotaPath: string;
}

export function paths(ctx: PlatformContext = currentContext()): SessionMemPaths {
  const support = supportDir(ctx);
  return {
    supportDir: support,
    dataDir: dataDir(ctx),
    handoffsDir: pjoin(ctx, support, 'handoffs'),
    titlesPath: pjoin(ctx, support, 'titles.json'),
    settingsPath: pjoin(ctx, support, 'settings.json'),
    workerStatePath: pjoin(ctx, support, 'worker.json'),
    claudeQuotaPath: pjoin(ctx, dataDir(ctx), 'claude-quota.json'),
  };
}

/** `SessionLocations` (all agent data roots). Field names are kept stable. */
export interface SessionLocations {
  claudeProjectsDir: string;
  codexSessionsDir: string;
  codexIndexPath: string;
  geminiDir: string;
  openbotDBPath: string;
  opencodeDBPath: string;
  opencodeStorageDir: string;
  copilotSessionStateDir: string;
  vscodeUserDir: string;
  qwenProjectsDir: string;
  ollamaDBPath: string;
  cursorProjectsDir: string;
  piSessionsDir: string;
  hermesDir: string;
  gooseSessionsDir: string;
}

/** `SessionLocations.forPlatform`. */
export function sessionLocations(ctx: PlatformContext = currentContext()): SessionLocations {
  const { platform, homeDir } = ctx;
  const appSupport = appSupportRoot(ctx);
  const localData = localDataRoot(ctx);

  let ollamaDBPath: string;
  let gooseSessionsDir: string;
  switch (platform) {
    case 'macOS':
      ollamaDBPath = pjoin(ctx, appSupport, 'Ollama', 'db.sqlite');
      gooseSessionsDir = pjoin(ctx, localData, 'goose', 'sessions');
      break;
    case 'linux':
      ollamaDBPath = pjoin(ctx, localData, 'ollama', 'db.sqlite');
      gooseSessionsDir = pjoin(ctx, localData, 'goose', 'sessions');
      break;
    case 'windows':
      ollamaDBPath = pjoin(ctx, localData, 'Ollama', 'db.sqlite');
      gooseSessionsDir = pjoin(ctx, appSupport, 'Block', 'goose', 'data', 'sessions');
      break;
  }

  return {
    claudeProjectsDir: pjoin(ctx, homeDir, '.claude', 'projects'),
    codexSessionsDir: pjoin(ctx, homeDir, '.codex', 'sessions'),
    codexIndexPath: pjoin(ctx, homeDir, '.codex', 'session_index.jsonl'),
    geminiDir: pjoin(ctx, homeDir, '.gemini'),
    openbotDBPath: pjoin(ctx, appSupport, 'OpenBot', 'openbot.db'),
    opencodeDBPath: pjoin(ctx, localData, 'opencode', 'opencode.db'),
    opencodeStorageDir: pjoin(ctx, localData, 'opencode', 'storage'),
    copilotSessionStateDir: pjoin(ctx, homeDir, '.copilot', 'session-state'),
    vscodeUserDir: pjoin(ctx, appSupport, 'Code', 'User'),
    qwenProjectsDir: pjoin(ctx, homeDir, '.qwen', 'projects'),
    ollamaDBPath,
    cursorProjectsDir: pjoin(ctx, homeDir, '.cursor', 'projects'),
    piSessionsDir: pjoin(ctx, homeDir, '.pi', 'agent', 'sessions'),
    hermesDir: pjoin(ctx, homeDir, '.hermes'),
    gooseSessionsDir,
  };
}

/**
 * `AITool.storageRoots`: the paths whose existence marks a tool as installed/has local data.
 */
export function agentStorageRoots(tool: AITool, ctx: PlatformContext = currentContext()): string[] {
  const loc = sessionLocations(ctx);
  const { homeDir } = ctx;
  const appSupport = appSupportRoot(ctx);
  const configRoot = ctx.platform === 'linux' ? appSupport : pjoin(ctx, homeDir, '.config');
  switch (tool) {
    case 'claude': return [loc.claudeProjectsDir];
    case 'codex': return [loc.codexSessionsDir];
    case 'gemini': return [pjoin(ctx, loc.geminiDir, 'antigravity'), pjoin(ctx, loc.geminiDir, 'antigravity-cli'), pjoin(ctx, loc.geminiDir, 'tmp')];
    case 'openbot': return [loc.openbotDBPath];
    case 'copilot': return [
      loc.copilotSessionStateDir,
      pjoin(ctx, loc.vscodeUserDir, 'globalStorage', 'emptyWindowChatSessions'),
      pjoin(ctx, loc.vscodeUserDir, 'globalStorage', 'github.copilot-chat'),
    ];
    case 'opencode': return [loc.opencodeDBPath, loc.opencodeStorageDir, pjoin(ctx, configRoot, 'opencode')];
    case 'qwen': return [loc.qwenProjectsDir, pjoin(ctx, homeDir, '.qwen')];
    case 'ollama': return [loc.ollamaDBPath, pjoin(ctx, homeDir, '.ollama')];
    case 'cursor': return [pjoin(ctx, homeDir, '.cursor'), pjoin(ctx, appSupport, 'Cursor')];
    case 'pi': return [pjoin(ctx, homeDir, '.pi', 'agent'), pjoin(ctx, homeDir, '.pi')];
    case 'hermes': return [loc.hermesDir];
    case 'goose': return [loc.gooseSessionsDir, pjoin(ctx, configRoot, 'goose')];
  }
}

// MARK: - Default port

const WORKER_PORT_BASE = 38700;
const WORKER_PORT_SPAN = 100n;

/** `SessionMemPaths.fnv1a64` (64-bit FNV-1a over UTF-8). */
export function fnv1a64(text: string): bigint {
  const mask = (1n << 64n) - 1n;
  let hash = 14_695_981_039_346_656_037n;
  for (const byte of Buffer.from(text, 'utf8')) {
    hash ^= BigInt(byte);
    hash = (hash * 1_099_511_628_211n) & mask;
  }
  return hash;
}

/**
 * Deterministic user-scoped port in 38700..38799. macOS/Linux: 38700 + uid % 100 (so uid 501 gives 38701).
 * Windows (no uid): derived from the support dir path.
 */
export function defaultWorkerPort(platform: SessionMemPlatform, uid: number | undefined, supportDirPath: string): number {
  if (platform !== 'windows') {
    const id = uid ?? process.getuid?.() ?? 0;
    return WORKER_PORT_BASE + (id % 100);
  }
  return WORKER_PORT_BASE + Number(fnv1a64(supportDirPath) % WORKER_PORT_SPAN);
}

/**
 * `short(_:)`: replaces the home folder with `~`. An empty home folder changes nothing
 * (splitting on "" would put a `~` between every character).
 */
export function shortPath(path: string, homeDir: string): string {
  if (path === '') return '';
  return homeDir === '' ? path : path.split(homeDir).join('~');
}
