// Launch half of the action layer: CrossPlatformLauncher, the launch-script and argument builders,
// shell quoting, and AgentCLIResolver.
// Process spawning goes through ActionEnv so tests can record launches instead of starting terminals.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  accessSync, chmodSync, constants, existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { TERMINAL_APP_DISPLAY_NAMES, TerminalApp } from './models.ts';
import { currentContext, type PlatformContext } from './platform.ts';

/** `ActionFailure`: a user-facing error message. */
export class ActionFailure extends Error {}

/** `sq`: single-quotes a value for POSIX shells. */
export function sq(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`;
}

/** `psQuote`: single-quotes a value for Windows PowerShell (`'` doubled). */
export function psQuote(s: string): string {
  return `'${s.replaceAll("'", "''")}'`;
}

/** Filesystem and process access for everything that launches or inspects files. Tests inject fakes. */
export interface ActionEnv {
  ctx: PlatformContext;
  /** `CrossPlatformLauncher.launchDir`: self-deleting launch scripts go here. */
  launchDir: string;
  exists(path: string): boolean;
  isExecutable(path: string): boolean;
  /** Starts a detached process. Resolves once it has spawned; rejects with ActionFailure otherwise. */
  spawnDetached(executable: string, args: readonly string[], cwd?: string): Promise<void>;
  /** Runs a process to completion and resolves with its exit code. */
  runToCompletion(executable: string, args: readonly string[]): Promise<number>;
}

/** Executable regular file check (the default `IsExecutable`). */
export type IsExecutable = (path: string) => boolean;

export function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function spawnDetachedProcess(executable: string, args: readonly string[], cwd?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...args], {
      cwd: cwd || undefined,
      detached: true,
      stdio: 'ignore',
    });
    child.once('error', (error) => reject(new ActionFailure(`Failed to launch process: ${error.message}`)));
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

function runProcess(executable: string, args: readonly string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...args], { stdio: 'ignore' });
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? 1));
  });
}

export function defaultActionEnv(ctx: PlatformContext = currentContext()): ActionEnv {
  return {
    ctx,
    launchDir: join(tmpdir(), 'sessionmem-launch'),
    exists: (path) => existsSync(path),
    isExecutable: isExecutableFile,
    spawnDetached: spawnDetachedProcess,
    runToCompletion: runProcess,
  };
}

// MARK: - AgentCLIResolver

function standardLoginDirs(homeDir: string): string[] {
  return [
    `${homeDir}/.local/bin`,
    '/opt/homebrew/bin',
    '/usr/local/bin',
    `${homeDir}/.bun/bin`,
    `${homeDir}/.opencode/bin`,
    `${homeDir}/.cargo/bin`,
    '/usr/bin',
  ];
}

/**
 * `AgentCLIResolver.resolve`: finds an executable in the standard login dirs, PATH and the
 * newest NVM Node install (Windows: PATH only, with .exe/.cmd/.bat names).
 */
export function resolveCLI(
  binary: string,
  ctx: PlatformContext,
  isExecutable: IsExecutable = isExecutableFile,
): string | undefined {
  const isWindows = ctx.platform === 'windows';
  const names = !isWindows
    ? [binary]
    : binary.includes('.') ? [binary] : [`${binary}.exe`, `${binary}.cmd`, `${binary}.bat`, binary];
  const pathDirs = (ctx.env.PATH ?? ctx.env.Path ?? '')
    .split(isWindows ? ';' : ':')
    .filter((dir) => dir.length > 0);
  const searchDirs = isWindows
    ? pathDirs
    : [...new Set([...standardLoginDirs(ctx.homeDir), ...pathDirs])];

  for (const dir of searchDirs) {
    for (const name of names) {
      const candidate = `${dir}/${name}`;
      if (isExecutable(candidate)) return candidate;
    }
  }
  if (!isWindows) {
    const nvmRoot = `${ctx.homeDir}/.nvm/versions/node`;
    let versions: string[] = [];
    try {
      versions = readdirSync(nvmRoot);
    } catch {
      // No NVM install.
    }
    for (const version of versions.sort().reverse()) {
      const candidate = `${nvmRoot}/${version}/bin/${binary}`;
      if (isExecutable(candidate)) return candidate;
    }
  }
  return undefined;
}

/** `AgentCLIResolver.invocation`: bare name on the default login PATH, else a quoted full path. */
export function invocation(binary: string, env: ActionEnv): string {
  for (const dir of standardLoginDirs(env.ctx.homeDir)) {
    if (env.isExecutable(`${dir}/${binary}`)) return binary;
  }
  const resolved = resolveCLI(binary, env.ctx, env.isExecutable);
  return resolved !== undefined ? sq(resolved) : binary;
}

// MARK: - Launch scripts and argument builders (pure)

/** `makeLaunchScriptContent`. The script deletes itself when it starts. */
export function makeLaunchScriptContent(options: {
  scriptPath: string;
  command: string;
  workingDirectory: string;
  shell?: string;
}): string {
  const { scriptPath, command, workingDirectory, shell = '/bin/zsh -li' } = options;
  const dir = sq(workingDirectory);
  return [
    `#!${shell}`,
    `rm -f ${sq(scriptPath)}`,
    `cd ${dir} || {`,
    `  printf '\\n[SessionMem] Could not open directory: %s\\nPress Return to close...\\n' ${dir}`,
    '  read -r _',
    '  exit 1',
    '}',
    command,
    '__sm_status=$?',
    'if [ $__sm_status -ne 0 ]; then',
    "  printf '\\n[SessionMem] Command exited with status %d. Press Return to close...\\n' $__sm_status",
    '  read -r _',
    'fi',
  ].join('\n');
}

/** `cmuxWorkspaceArguments`: title is one line, at most 40 characters. */
export function cmuxWorkspaceArguments(options: {
  title?: string;
  workingDirectory: string;
  scriptPath: string;
}): string[] {
  const args = ['new-workspace'];
  const rawTitle = options.title?.trim() ?? '';
  if (rawTitle.length > 0) {
    const singleLine = rawTitle.split(/\s+/).join(' ');
    args.push('--name', Array.from(singleLine).slice(0, 40).join(''));
  }
  const commandArg = /\s/.test(options.scriptPath) ? sq(options.scriptPath) : options.scriptPath;
  args.push('--cwd', options.workingDirectory, '--command', commandArg, '--focus', 'true');
  return args;
}

/** `linuxTerminalArguments`. Matches on the emulator's file name. */
export function linuxTerminalArguments(options: {
  emulator: string;
  workingDirectory: string;
  scriptPath: string;
}): string[] {
  const { workingDirectory: wd, scriptPath } = options;
  switch (basename(options.emulator)) {
    case 'gnome-terminal': return [`--working-directory=${wd}`, '--', '/bin/sh', scriptPath];
    case 'konsole': return ['--workdir', wd, '-e', '/bin/sh', scriptPath];
    case 'xfce4-terminal': return [`--working-directory=${wd}`, '-x', '/bin/sh', scriptPath];
    case 'kitty': return ['--directory', wd, '/bin/sh', scriptPath];
    case 'wezterm': return ['start', '--cwd', wd, '--', '/bin/sh', scriptPath];
    case 'alacritty': return ['--working-directory', wd, '-e', '/bin/sh', scriptPath];
    default: return ['-e', '/bin/sh', scriptPath]; // x-terminal-emulator, xterm
  }
}

/** `windowsTerminalArguments`: Windows Terminal when available, else PowerShell. */
export function windowsTerminalArguments(options: {
  useWindowsTerminal: boolean;
  workingDirectory: string;
  command: string;
}): { executable: string; arguments: string[] } {
  if (options.useWindowsTerminal) {
    return {
      executable: 'wt.exe',
      arguments: ['-d', options.workingDirectory, 'powershell.exe', '-NoExit', '-Command', options.command],
    };
  }
  return { executable: 'powershell.exe', arguments: ['-NoExit', '-Command', options.command] };
}

// MARK: - Terminal apps (macOS bundles)

export function terminalCandidateAppPaths(terminal: TerminalApp, homeDir: string): string[] {
  const userApps = `${homeDir}/Applications`;
  switch (terminal) {
    case 'terminal': return ['/System/Applications/Utilities/Terminal.app'];
    case 'ghostty': return ['/Applications/Ghostty.app', `${userApps}/Ghostty.app`];
    case 'cmux': return ['/Applications/cmux.app', `${userApps}/cmux.app`];
    case 'iterm2': return ['/Applications/iTerm.app', `${userApps}/iTerm.app`];
    case 'warp': return ['/Applications/Warp.app', `${userApps}/Warp.app`];
    case 'kitty': return ['/Applications/kitty.app', `${userApps}/kitty.app`];
    case 'wezterm': return ['/Applications/WezTerm.app', `${userApps}/WezTerm.app`];
    case 'alacritty': return ['/Applications/Alacritty.app', `${userApps}/Alacritty.app`];
  }
}

export function terminalResolvedAppPath(terminal: TerminalApp, env: ActionEnv): string | undefined {
  return terminalCandidateAppPaths(terminal, env.ctx.homeDir).find((path) => env.exists(path));
}

/** `TerminalApp.defaultChoice`: cmux, then Ghostty, then the built-in Terminal. */
export function defaultTerminal(env: ActionEnv): TerminalApp {
  if (terminalResolvedAppPath(TerminalApp.cmux, env)) return TerminalApp.cmux;
  if (terminalResolvedAppPath(TerminalApp.ghostty, env)) return TerminalApp.ghostty;
  return TerminalApp.terminal;
}

/** Terminal apps that are installed. macOS only: elsewhere the launcher picks its own emulator, so the list is empty. */
export function installedTerminals(env: ActionEnv): TerminalApp[] {
  if (env.ctx.platform !== 'macOS') return [];
  return (Object.keys(TERMINAL_APP_DISPLAY_NAMES) as TerminalApp[]).filter((t) => terminalResolvedAppPath(t, env) !== undefined);
}

/** The terminal a plain Resume uses: the saved choice while it is installed, else `defaultTerminal`. Undefined off macOS. */
export function currentTerminal(env: ActionEnv, saved: TerminalApp | null): TerminalApp | undefined {
  if (env.ctx.platform !== 'macOS') return undefined;
  return saved !== null && installedTerminals(env).includes(saved) ? saved : defaultTerminal(env);
}

// MARK: - Launching

const LINUX_TERMINALS = [
  'x-terminal-emulator', 'gnome-terminal', 'konsole', 'xfce4-terminal',
  'kitty', 'wezterm', 'alacritty', 'xterm',
] as const;

/** Writes a launch script into `env.launchDir` and returns its path. Stale scripts (>1 h) are removed. */
function writePosixLaunchScript(env: ActionEnv, options: {
  command: string;
  workingDirectory: string;
  shell: string;
  extension: string;
}): string {
  mkdirSync(env.launchDir, { recursive: true });
  cleanupStaleScripts(env, options.extension);
  const scriptPath = join(env.launchDir, `${randomUUID()}.${options.extension}`);
  writeFileSync(scriptPath, makeLaunchScriptContent({
    scriptPath,
    command: options.command,
    workingDirectory: options.workingDirectory,
    shell: options.shell,
  }));
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function cleanupStaleScripts(env: ActionEnv, extension: string): void {
  const cutoff = Date.now() - 3600 * 1000;
  let items: string[] = [];
  try {
    items = readdirSync(env.launchDir);
  } catch {
    return;
  }
  for (const item of items) {
    if (!item.endsWith(`.${extension}`)) continue;
    const path = join(env.launchDir, item);
    try {
      if (statSync(path).mtimeMs < cutoff) unlinkSync(path);
    } catch {
      // Already gone or not removable: leave it.
    }
  }
}

export interface TerminalLaunchRequest {
  command: string;
  workingDirectory: string;
  title?: string;
  preferredTerminal?: TerminalApp;
}

/**
 * `CrossPlatformLauncher.launchTerminal`. macOS: a self-deleting .command file opened with the
 * chosen terminal (cmux CLI first). Linux: the first installed emulator, given a self-deleting .sh.
 * Windows: Windows Terminal, else PowerShell. Never uses AppleScript or osascript.
 */
export async function launchTerminal(request: TerminalLaunchRequest, env: ActionEnv): Promise<string> {
  const { command, workingDirectory: wd, title } = request;
  switch (env.ctx.platform) {
    case 'macOS': {
      const terminal = request.preferredTerminal ?? defaultTerminal(env);
      const appPath = terminalResolvedAppPath(terminal, env) ?? terminalResolvedAppPath(TerminalApp.terminal, env);
      if (appPath === undefined) throw new ActionFailure('No supported terminal app found on this Mac.');
      const scriptPath = writePosixLaunchScript(env, {
        command, workingDirectory: wd, shell: '/bin/zsh -li', extension: 'command',
      });
      if (terminal === TerminalApp.cmux) {
        const cli = `${appPath}/Contents/Resources/bin/cmux`;
        if (env.isExecutable(cli)) {
          const code = await env.runToCompletion(cli, cmuxWorkspaceArguments({
            title, workingDirectory: wd, scriptPath,
          })).catch(() => undefined);
          if (code === 0) return `Launched in ${TERMINAL_APP_DISPLAY_NAMES[terminal]}`;
        }
      }
      await env.spawnDetached('/usr/bin/open', ['-a', appPath, scriptPath]);
      return `Launched in ${TERMINAL_APP_DISPLAY_NAMES[terminal]}`;
    }
    case 'linux': {
      const scriptPath = writePosixLaunchScript(env, {
        command, workingDirectory: wd, shell: '/bin/sh', extension: 'sh',
      });
      for (const candidate of LINUX_TERMINALS) {
        const executable = resolveCLI(candidate, env.ctx, env.isExecutable);
        if (executable === undefined) continue;
        await env.spawnDetached(executable, linuxTerminalArguments({
          emulator: executable, workingDirectory: wd, scriptPath,
        }));
        return `Launched in ${candidate}`;
      }
      throw new ActionFailure(
        `No supported Linux terminal emulator found (tried ${LINUX_TERMINALS.join(', ')}).`,
      );
    }
    case 'windows': {
      const wt = resolveCLI('wt', env.ctx, env.isExecutable);
      const spec = windowsTerminalArguments({
        useWindowsTerminal: wt !== undefined, workingDirectory: wd, command,
      });
      const executable = wt ?? resolveCLI('powershell', env.ctx, env.isExecutable) ?? 'powershell.exe';
      await env.spawnDetached(executable, spec.arguments, wd);
      return wt !== undefined ? 'Launched in Windows Terminal' : 'Launched in PowerShell';
    }
  }
}

/** `CrossPlatformLauncher.openDesktopApp`: opens an app bundle or file with the OS opener. */
export async function openDesktopApp(path: string, env: ActionEnv): Promise<void> {
  switch (env.ctx.platform) {
    case 'macOS': {
      if (path.length === 0 || !env.exists(path)) {
        const name = path.length === 0 ? 'The target app' : basename(path);
        throw new ActionFailure(`${name} isn't installed in /Applications.`);
      }
      await env.spawnDetached('/usr/bin/open', [path]);
      return;
    }
    case 'linux': {
      const opener = resolveCLI('xdg-open', env.ctx, env.isExecutable);
      if (opener === undefined) throw new ActionFailure('xdg-open is not available on this system.');
      await env.spawnDetached(opener, [path]);
      return;
    }
    case 'windows': {
      const cmd = resolveCLI('cmd', env.ctx, env.isExecutable) ?? 'C:\\Windows\\System32\\cmd.exe';
      await env.spawnDetached(cmd, ['/c', 'start', '', path]);
      return;
    }
  }
}
