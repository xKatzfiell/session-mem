// Delete (Trash), resume and transfer commands,
// handoff Markdown and files, and the resume/transfer orchestration. Launch helpers live in launcher.ts.
//
// Delete: macOS moves files to ~/.Trash. Linux moves them to the freedesktop Trash
// ($XDG_DATA_HOME/Trash). Windows removes them permanently.

import {
  lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, join, parse } from 'node:path';
import {
  AI_TOOL_INFO, AITool, canDelete, SessionOrigin, TERMINAL_APP_DISPLAY_NAMES,
  type Message, type Session, type TerminalApp,
} from './models.ts';
import { localDataRoot, paths, shortPath, type PlatformContext } from './platform.ts';
import { stripExt } from './session-helpers.ts';
import { redact } from './redact.ts';
import {
  ActionFailure, defaultActionEnv, invocation, launchTerminal, openDesktopApp, psQuote, resolveCLI,
  sq, type ActionEnv,
} from './launcher.ts';

export { ActionFailure } from './launcher.ts';

export interface LaunchResult {
  message: string;
  command?: string;
  workingDirectory?: string;
}

export interface DeleteOutcome {
  /** The files that were removed or moved to Trash. */
  paths: string[];
  /** True when the files went to Trash (macOS, Linux); false when removed permanently (Windows). */
  trashed: boolean;
}

// MARK: - Delete

function hasActiveCopilotLock(dir: string): boolean {
  try {
    return readdirSync(dir).some((name) => name.startsWith('inuse.') && name.endsWith('.lock'));
  } catch {
    return false;
  }
}

/**
 * `deletablePaths`: the existing files that belong to this session alone.
 * Undefined when the session is not deletable (shared DB, active lock, not a deletable origin).
 */
export function deletablePaths(s: Session, env: ActionEnv = defaultActionEnv()): string[] | undefined {
  if (!canDelete(s)) return undefined;
  let candidates: string[];
  switch (s.tool) {
    case AITool.claude:
      candidates = [s.path, stripExt(s.path)]; // sibling folder: subagents, tool results
      break;
    case AITool.codex:
    case AITool.pi:
      candidates = [s.path];
      break;
    case AITool.qwen:
      candidates = [s.path, `${stripExt(s.path)}.runtime.json`];
      break;
    case AITool.gemini:
      if (s.origin === SessionOrigin.geminiCLI) {
        candidates = [s.path];
      } else if (s.path.endsWith(`/${s.sessionId}.db`) || s.path.endsWith(`\\${s.sessionId}.db`)) {
        candidates = [s.path, `${s.path}-wal`, `${s.path}-shm`];
      } else {
        return undefined;
      }
      break;
    case AITool.copilot:
      // Never trash a Copilot workspace folder that currently has an in-use lock.
      if (s.origin === SessionOrigin.copilotCLI && hasActiveCopilotLock(s.path)) return undefined;
      candidates = [s.path];
      break;
    case AITool.opencode:
    case AITool.cursor:
    case AITool.hermes:
    case AITool.goose:
      candidates = [s.path];
      break;
    default:
      return undefined;
  }
  return candidates.filter((path) => env.exists(path));
}

function lexists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function renameIntoTrash(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EXDEV') {
      throw new ActionFailure(`Could not move ${from} to Trash because it is on another volume.`);
    }
    throw error;
  }
}

/** macOS: move into ~/.Trash, renaming on collision as Finder does ("name 2.ext"). */
function moveToMacTrash(path: string, homeDir: string): void {
  const trashDir = join(homeDir, '.Trash');
  mkdirSync(trashDir, { recursive: true });
  const { name, ext } = parse(basename(path));
  let target = join(trashDir, basename(path));
  for (let n = 2; lexists(target); n++) {
    target = join(trashDir, `${name} ${n}${ext}`);
  }
  renameIntoTrash(path, target);
}

function localIsoSeconds(date: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`
    + `T${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

/**
 * Linux: freedesktop.org Trash spec. The file goes to Trash/files and a Trash/info/<name>.trashinfo
 * records the original absolute path (percent-encoded, slashes kept) and the deletion date.
 */
function moveToFreedesktopTrash(path: string, ctx: PlatformContext): void {
  const root = join(localDataRoot(ctx), 'Trash');
  const filesDir = join(root, 'files');
  const infoDir = join(root, 'info');
  mkdirSync(filesDir, { recursive: true });
  mkdirSync(infoDir, { recursive: true });

  const encodedPath = path.split('/').map(encodeURIComponent).join('/');
  const info = `[Trash Info]\nPath=${encodedPath}\nDeletionDate=${localIsoSeconds(new Date())}\n`;
  const base = basename(path);
  // The exclusive create of the .trashinfo file reserves the name.
  let name = base;
  for (let n = 1; ; n++) {
    name = n === 1 ? base : `${base}.${n}`;
    if (lexists(join(filesDir, name))) continue;
    try {
      writeFileSync(join(infoDir, `${name}.trashinfo`), info, { flag: 'wx' });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  try {
    renameIntoTrash(path, join(filesDir, name));
  } catch (error) {
    unlinkSync(join(infoDir, `${name}.trashinfo`));
    throw error;
  }
}

function moveToTrash(path: string, ctx: PlatformContext): void {
  if (ctx.platform === 'macOS') {
    moveToMacTrash(path, ctx.homeDir);
  } else {
    moveToFreedesktopTrash(path, ctx);
  }
}

/**
 * `trashOrRemoveSession`. Moves the session's own files to Trash (macOS, Linux) or removes
 * them (Windows). Refuses shared databases and locked sessions.
 */
export function trashOrRemoveSession(s: Session, env: ActionEnv = defaultActionEnv()): DeleteOutcome {
  const found = deletablePaths(s, env);
  if (found === undefined || found.length === 0) {
    throw new ActionFailure(
      `This ${AI_TOOL_INFO[s.tool].displayName} session cannot be deleted because it lives in a shared database or is actively locked. Hide it instead.`,
    );
  }
  const removed: string[] = [];
  for (const path of found) {
    if (!env.exists(path)) continue;
    if (env.ctx.platform === 'windows') {
      rmSync(path, { recursive: true });
    } else {
      moveToTrash(path, env.ctx);
    }
    removed.push(path);
  }
  if (removed.length === 0) {
    throw new ActionFailure('Session files were already removed.');
  }
  return { paths: removed, trashed: env.ctx.platform !== 'windows' };
}

// MARK: - Desktop apps

/** `AITool.candidateAppPaths` (macOS bundles only). */
export function candidateAppPaths(tool: AITool, env: ActionEnv): string[] {
  if (env.ctx.platform !== 'macOS') return [];
  const userApps = `${env.ctx.homeDir}/Applications`;
  switch (tool) {
    case AITool.claude: return ['/Applications/Claude.app', `${userApps}/Claude.app`];
    case AITool.codex: return ['/Applications/ChatGPT.app', '/Applications/Codex.app', `${userApps}/ChatGPT.app`];
    case AITool.gemini: return ['/Applications/Antigravity.app', '/Applications/Gemini.app', `${userApps}/Antigravity.app`];
    case AITool.openbot: return ['/Applications/OpenBot.app', `${userApps}/OpenBot.app`];
    case AITool.copilot: return [
      '/Applications/GitHub Copilot.app',
      `${userApps}/GitHub Copilot.app`,
      '/Applications/Visual Studio Code.app',
    ];
    case AITool.opencode: return ['/Applications/OpenCode.app', `${userApps}/OpenCode.app`];
    case AITool.ollama: return ['/Applications/Ollama.app', `${userApps}/Ollama.app`];
    case AITool.cursor: return ['/Applications/Cursor.app', `${userApps}/Cursor.app`];
    case AITool.goose: return ['/Applications/Goose.app', `${userApps}/Goose.app`];
    default: return [];
  }
}

/** `appPath`: the app to open for a session with no CLI resume. */
export function appPath(s: Session, env: ActionEnv = defaultActionEnv()): string {
  const installed = (): string | undefined => candidateAppPaths(s.tool, env).find((path) => env.exists(path));
  switch (s.tool) {
    case AITool.openbot: return '/Applications/OpenBot.app';
    case AITool.gemini: return '/Applications/Antigravity.app';
    case AITool.claude: return '/Applications/Claude.app';
    case AITool.codex: return installed() ?? '/Applications/ChatGPT.app';
    case AITool.copilot:
      if (s.origin === SessionOrigin.copilotVSCode) return '/Applications/Visual Studio Code.app';
      return installed() ?? '/Applications/GitHub Copilot.app';
    case AITool.ollama: return '/Applications/Ollama.app';
    case AITool.cursor: return '/Applications/Cursor.app';
    case AITool.opencode: return installed() ?? '/Applications/OpenCode.app';
    case AITool.goose: return installed() ?? '/Applications/Goose.app';
    default: return '';
  }
}

/** `appDisplayName`. */
export function appDisplayName(s: Session): string {
  switch (s.tool) {
    case AITool.openbot: return 'OpenBot';
    case AITool.gemini: return 'Antigravity';
    case AITool.copilot: return s.origin === SessionOrigin.copilotVSCode ? 'VS Code' : 'GitHub Copilot';
    case AITool.ollama: return 'Ollama';
    case AITool.cursor: return 'Cursor';
    default: return AI_TOOL_INFO[s.tool].displayName;
  }
}

// MARK: - Resume commands

/** `resumeCommand`: POSIX shell command that reopens the session, or undefined for desktop-only. */
export function resumeCommand(s: Session, env: ActionEnv = defaultActionEnv()): string | undefined {
  const id = sq(s.sessionId);
  switch (s.tool) {
    case AITool.claude: return `claude --resume ${id}`;
    case AITool.codex: return `codex resume ${id}`;
    case AITool.gemini:
      if (s.origin === SessionOrigin.antigravityCLI) return `agy --conversation ${id}`;
      if (s.origin === SessionOrigin.geminiCLI) return `${invocation('gemini', env)} --resume ${id}`;
      return undefined;
    case AITool.opencode: return `${invocation('opencode', env)} -s ${id}`;
    case AITool.qwen: return `${invocation('qwen', env)} --resume ${id}`;
    case AITool.copilot:
      if (s.origin !== SessionOrigin.copilotCLI || resolveCLI('copilot', env.ctx, env.isExecutable) === undefined) return undefined;
      return `${invocation('copilot', env)} --resume=${id}`;
    case AITool.cursor:
      if (s.origin !== SessionOrigin.cursorTranscript || resolveCLI('cursor-agent', env.ctx, env.isExecutable) === undefined) return undefined;
      return `${invocation('cursor-agent', env)} --resume ${id}`;
    case AITool.pi: return `${invocation('pi', env)} --session ${sq(s.path)}`;
    case AITool.hermes: return `${invocation('hermes', env)} --resume ${id}`;
    case AITool.goose: return `${invocation('goose', env)} session -r -n ${id}`;
    default: return undefined;
  }
}

/** `windowsResumeCommand`: PowerShell form of the resume command. */
export function windowsResumeCommand(s: Session): string | undefined {
  const id = psQuote(s.sessionId);
  switch (s.tool) {
    case AITool.claude: return `claude --resume ${id}`;
    case AITool.codex: return `codex resume ${id}`;
    case AITool.gemini:
      if (s.origin === SessionOrigin.antigravityCLI) return `agy --conversation ${id}`;
      if (s.origin === SessionOrigin.geminiCLI) return `gemini --resume ${id}`;
      return undefined;
    case AITool.opencode: return `opencode -s ${id}`;
    case AITool.qwen: return `qwen --resume ${id}`;
    case AITool.copilot: return s.origin === SessionOrigin.copilotCLI ? `copilot --resume=${id}` : undefined;
    case AITool.cursor: return s.origin === SessionOrigin.cursorTranscript ? `cursor-agent --resume ${id}` : undefined;
    case AITool.pi: return `pi --session ${psQuote(s.path)}`;
    case AITool.hermes: return `hermes --resume ${id}`;
    case AITool.goose: return `goose session -r -n ${id}`;
    default: return undefined;
  }
}

/** `resumeLabel`. */
export function resumeLabel(s: Session, terminal?: TerminalApp, env?: ActionEnv): string {
  if (resumeCommand(s, env) !== undefined) {
    return terminal ? `Resume in ${TERMINAL_APP_DISPLAY_NAMES[terminal]}` : 'Resume';
  }
  return `Open in ${appDisplayName(s)}`;
}

/** `resolvedResumeDirectory`. */
export function resolvedResumeDirectory(s: Session, env: ActionEnv = defaultActionEnv()): string {
  if (s.cwd.length > 0 && env.exists(s.cwd)) return s.cwd;
  if (s.tool === AITool.claude) {
    if (s.cwd.length === 0) {
      throw new ActionFailure("This Claude session has no recorded folder, so Claude can't resume it.");
    }
    throw new ActionFailure(
      `The session's folder ${shortPath(s.cwd, env.ctx.homeDir)} no longer exists, so Claude can't resume it there.`,
    );
  }
  return env.ctx.homeDir;
}

// MARK: - Handoff Markdown and transfer commands

/** `handoffMarkdown`. */
export function handoffMarkdown(s: Session, includeInjected = false): string {
  let md = `# ${AI_TOOL_INFO[s.tool].displayName} session ${s.sessionId}\n\n`;
  md += `Folder: ${s.cwd.length === 0 ? 'unknown' : s.cwd}\n`;
  const filtered = includeInjected ? s.messages : s.messages.filter((m: Message) => !m.isInjected);
  for (const m of filtered) {
    md += `\n## ${m.role}\n\n${m.text}\n`;
  }
  // Shared by the clipboard transfer and the handoff file: secrets never leave the source transcript.
  return redact(md);
}

/** `combinedHandoffMarkdown`. */
export function combinedHandoffMarkdown(sessions: readonly Session[], includeInjected = false): string {
  return sessions.map((s) => handoffMarkdown(s, includeInjected)).join('\n---\n\n');
}

/** Opening of the handoff prompt; links.ts matches it to find transfers. */
export const HANDOFF_PROMPT_START = 'This continues a conversation I had in ';
/** Line carrying the source's composite session id in the handoff prompt (links.ts). */
export const HANDOFF_SOURCE_PREFIX = 'SessionMem source: ';

/** `handoffPrompt`. */
export function handoffPrompt(s: Session, file: string): string {
  return `${HANDOFF_PROMPT_START}${AI_TOOL_INFO[s.tool].displayName}. Read the transcript at \`${file}\`, `
    + 'then summarize where we left off in two lines and wait for my next message.'
    + `\n${HANDOFF_SOURCE_PREFIX}${s.id}`;
}

/** `prefersClipboardDesktopTransfer`: targets that receive the Markdown by clipboard instead. */
export function prefersClipboardDesktopTransfer(target: AITool, env: ActionEnv = defaultActionEnv()): boolean {
  switch (target) {
    case AITool.openbot:
    case AITool.ollama:
      return true;
    case AITool.copilot:
      return resolveCLI('copilot', env.ctx, env.isExecutable) === undefined;
    case AITool.cursor:
      return resolveCLI('cursor-agent', env.ctx, env.isExecutable) === undefined;
    default:
      return false;
  }
}

/** `transferCommand`: POSIX command that starts `target` with `prompt`. */
export function transferCommand(target: AITool, prompt: string, env: ActionEnv = defaultActionEnv()): string {
  const quoted = sq(prompt);
  switch (target) {
    case AITool.claude: return `claude ${quoted}`;
    case AITool.codex: return `codex ${quoted}`;
    case AITool.gemini:
      if (resolveCLI('agy', env.ctx, env.isExecutable) === undefined && resolveCLI('gemini', env.ctx, env.isExecutable) !== undefined) {
        return `${invocation('gemini', env)} -i ${quoted}`;
      }
      return `agy -i ${quoted}`;
    case AITool.opencode: return `${invocation('opencode', env)} --prompt ${quoted}`;
    case AITool.qwen: return `${invocation('qwen', env)} -i ${quoted}`;
    case AITool.copilot:
      if (resolveCLI('copilot', env.ctx, env.isExecutable) === undefined) {
        throw new ActionFailure('GitHub Copilot CLI isn\'t installed; use clipboard transfer instead.');
      }
      return `${invocation('copilot', env)} -i ${quoted}`;
    case AITool.cursor:
      if (resolveCLI('cursor-agent', env.ctx, env.isExecutable) === undefined) {
        throw new ActionFailure('Cursor CLI isn\'t installed; use clipboard transfer instead.');
      }
      return `${invocation('cursor-agent', env)} ${quoted}`;
    case AITool.pi: return `${invocation('pi', env)} ${quoted}`;
    case AITool.hermes: return `${invocation('hermes', env)} ${quoted}`;
    case AITool.goose: return `${invocation('goose', env)} run -t ${quoted}`;
    case AITool.openbot:
    case AITool.ollama:
      throw new ActionFailure(`${AI_TOOL_INFO[target].displayName} doesn't accept CLI launch commands.`);
  }
}

/** Which agent CLIs are present. Undefined fields are detected on the machine. */
export interface WindowsCLIPresence {
  agy?: boolean;
  gemini?: boolean;
  copilot?: boolean;
  cursorAgent?: boolean;
}

/** `windowsTransferCommand`: PowerShell command that starts `target` with `prompt`. */
export function windowsTransferCommand(
  target: AITool,
  prompt: string,
  presence: WindowsCLIPresence = {},
  env: ActionEnv = defaultActionEnv(),
): string {
  const quoted = psQuote(prompt);
  switch (target) {
    case AITool.claude: return `claude ${quoted}`;
    case AITool.codex: return `codex ${quoted}`;
    case AITool.gemini: {
      const agyPresent = presence.agy ?? resolveCLI('agy', env.ctx, env.isExecutable) !== undefined;
      const geminiPresent = presence.gemini ?? resolveCLI('gemini', env.ctx, env.isExecutable) !== undefined;
      return !agyPresent && geminiPresent ? `gemini -i ${quoted}` : `agy -i ${quoted}`;
    }
    case AITool.opencode: return `opencode --prompt ${quoted}`;
    case AITool.qwen: return `qwen -i ${quoted}`;
    case AITool.copilot: {
      const present = presence.copilot ?? resolveCLI('copilot', env.ctx, env.isExecutable) !== undefined;
      if (!present) throw new ActionFailure('GitHub Copilot CLI isn\'t installed; use clipboard transfer instead.');
      return `copilot -i ${quoted}`;
    }
    case AITool.cursor: {
      const present = presence.cursorAgent ?? resolveCLI('cursor-agent', env.ctx, env.isExecutable) !== undefined;
      if (!present) throw new ActionFailure('Cursor CLI isn\'t installed; use clipboard transfer instead.');
      return `cursor-agent ${quoted}`;
    }
    case AITool.pi: return `pi ${quoted}`;
    case AITool.hermes: return `hermes ${quoted}`;
    case AITool.goose: return `goose run -t ${quoted}`;
    case AITool.openbot:
    case AITool.ollama:
      throw new ActionFailure(`${AI_TOOL_INFO[target].displayName} doesn't accept CLI launch commands.`);
  }
}

// MARK: - Handoff files

/** First 8 id characters, unsafe ones replaced by `_`: the id part of a handoff file name. */
export function handoffIdPrefix(sessionId: string): string {
  return Array.from(sessionId)
    .slice(0, 8)
    .map((c) => (/[\p{L}\p{N}_-]/u.test(c) ? c : '_'))
    .join('');
}

/**
 * `writeHandoffFile`: writes `<tool>-<first 8 id chars>-<unix seconds>.md` into `directory`
 * and returns its path.
 */
export function writeHandoffFile(s: Session, directory: string, includeInjected = false): string {
  const exportable = includeInjected ? s.messages : s.messages.filter((m) => !m.isInjected);
  if (exportable.length === 0) {
    throw new ActionFailure('This session has no readable messages to transfer.');
  }
  mkdirSync(directory, { recursive: true });
  const stamp = Math.floor(Date.now() / 1000);
  const file = join(directory, `${s.tool}-${handoffIdPrefix(s.sessionId)}-${stamp}.md`);
  writeFileSync(file, handoffMarkdown(s, includeInjected));
  return file;
}

export interface HandoffStorageStats {
  fileCount: number;
  totalBytes: number;
}

/** `handoffStorageStats`: counts `.md` entries and their bytes. A missing folder counts as empty. */
export function handoffStorageStats(directory: string): HandoffStorageStats {
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return { fileCount: 0, totalBytes: 0 };
  }
  let fileCount = 0;
  let totalBytes = 0;
  for (const name of names.filter((n) => n.endsWith('.md'))) {
    fileCount += 1;
    try {
      const stats = statSync(join(directory, name));
      if (stats.isFile()) totalBytes += stats.size;
    } catch {
      // Vanished between listing and stat.
    }
  }
  return { fileCount, totalBytes };
}

/** `clearHandoffFiles`: removes the `.md` entries and returns how many. */
export function clearHandoffFiles(directory: string): number {
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names.filter((n) => n.endsWith('.md'))) {
    rmSync(join(directory, name), { recursive: true });
    removed += 1;
  }
  return removed;
}

// MARK: - Orchestration

export interface ResumeOptions {
  displayTitle?: string;
  preferredTerminal?: TerminalApp;
  env?: ActionEnv;
}

/** `CrossPlatformLauncher.resume`: reopens a session in a terminal, or its desktop app on macOS. */
export async function resumeSession(s: Session, options: ResumeOptions = {}): Promise<LaunchResult> {
  const env = options.env ?? defaultActionEnv();
  if (env.ctx.platform === 'windows') {
    const cmd = windowsResumeCommand(s);
    if (cmd === undefined) {
      throw new ActionFailure(`${AI_TOOL_INFO[s.tool].displayName} sessions are reopened in the desktop app, not via CLI.`);
    }
    const dir = resolvedResumeDirectory(s, env);
    const message = await launchTerminal({
      command: cmd, workingDirectory: dir, title: options.displayTitle ?? s.title,
    }, env);
    return { message, command: cmd, workingDirectory: dir };
  }

  const cmd = resumeCommand(s, env);
  if (cmd === undefined) {
    if (env.ctx.platform === 'macOS') {
      const path = appPath(s, env);
      await openDesktopApp(path, env);
      return { message: `Opened ${appDisplayName(s)}` };
    }
    throw new ActionFailure(`${AI_TOOL_INFO[s.tool].displayName} sessions cannot be resumed via CLI on this platform.`);
  }
  const dir = resolvedResumeDirectory(s, env);
  const effectiveTitle = options.displayTitle && options.displayTitle.length > 0 ? options.displayTitle : s.title;
  const message = await launchTerminal({
    command: cmd,
    workingDirectory: dir,
    title: `${AI_TOOL_INFO[s.tool].displayName} · ${effectiveTitle}`,
    preferredTerminal: options.preferredTerminal,
  }, env);
  return { message, command: cmd, workingDirectory: dir };
}

export interface TransferOptions {
  includeInjected?: boolean;
  preferredTerminal?: TerminalApp;
  env?: ActionEnv;
}

/** `CrossPlatformLauncher.transfer`: writes a handoff file and starts `target` on it. */
export async function transferSession(s: Session, target: AITool, options: TransferOptions = {}): Promise<LaunchResult> {
  const env = options.env ?? defaultActionEnv();
  const handoffFile = writeHandoffFile(s, paths(env.ctx).handoffsDir, options.includeInjected ?? false);
  const prompt = handoffPrompt(s, handoffFile);
  const dir = s.cwd.length > 0 && env.exists(s.cwd) ? s.cwd : env.ctx.homeDir;
  const title = `${AI_TOOL_INFO[target].displayName} ← ${AI_TOOL_INFO[s.tool].displayName}`;

  if (env.ctx.platform === 'windows') {
    const cmd = windowsTransferCommand(target, prompt, {}, env);
    const message = await launchTerminal({ command: cmd, workingDirectory: dir, title }, env);
    return { message, command: cmd, workingDirectory: dir };
  }
  const cmd = transferCommand(target, prompt, env);
  const message = await launchTerminal({
    command: cmd, workingDirectory: dir, title, preferredTerminal: options.preferredTerminal,
  }, env);
  return { message, command: cmd, workingDirectory: dir };
}
