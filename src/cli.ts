#!/usr/bin/env node
// CLI entry point: commands, usage text, options and exit codes.
//
// `defaultWiring` connects the worker, MCP, quota, install and action modules to the readers in src/sessions.ts.
// Tests inject their own CliWiring, so the live ~/.claude and similar folders are never read by them.

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { AI_TOOLS, AI_TOOL_INFO, AITool, type Session } from './models.ts';
import { currentContext, paths, sessionLocations, agentStorageRoots, type PlatformContext } from './platform.ts';
import { ensureRunningDetached, openBrowser, removeWorkerState, saveWorkerState, isoSeconds } from './bootstrap.ts';
import { defaultWorkerPort } from './platform.ts';
import { WorkerServer, persistentToken, type WorkerDeps, type WorkerTitles } from './worker.ts';
import { McpServer, runStdio, DEFAULT_MCP_MAX_CHARS, DEFAULT_MCP_PER_MESSAGE_MAX_CHARS, type McpDeps, type McpTitles } from './mcp.ts';
import { watchedRoots } from './watcher.ts';
import { loadAll } from './sessions.ts';
import { TitleStore, readTitleFile, setHidden as setHiddenFile, setPinned as setPinnedFile, unhideAll as unhideAllFile, removeSessionStates as removeSessionStatesFile } from './titles.ts';
import {
  appDisplayName, appPath, candidateAppPaths, handoffMarkdown, prefersClipboardDesktopTransfer,
  resumeCommand, resumeLabel, resumeSession, transferSession, trashOrRemoveSession, windowsResumeCommand,
} from './actions.ts';
import { currentTerminal, defaultActionEnv, installedTerminals, openDesktopApp, resolveCLI } from './launcher.ts';
import { installContextHook, runAgentSetup, uninstallContextHook } from './install.ts';
import { sessionStartContext } from './context.ts';
import { defaultClaudeSettingsPath, filterToTokenSpenders, installClaudeStatusLine, loadAllQuotas, runQuotaHook } from './quota.ts';
import { buildUsageAnalytics } from './usage.ts';
import { extractTelemetry, setTelemetryDiskIndex, telemetryDTO } from './telemetry.ts';
import { TelemetryIndex, telemetryIndexPath } from './telemetry-index.ts';
import { SearchIndex, searchIndexPath } from './search-index.ts';
import { extractToolActivity, formatToolActivityLine } from './activity.ts';
import { readSettings, updateSettings } from './settings.ts';
import { Updater } from './update.ts';
import { readMcpStats, recordMcpCall } from './mcp-stats.ts';
import { addNote, deleteNote, editNote, readNotes } from './notes.ts';
import { spawn } from 'node:child_process';

// MARK: - Wiring

export interface CliWiring {
  /** Real worker dependencies: sessions cache, titles, actions, quotas, usage, telemetry, resume helpers. */
  workerDeps(homeDir: string): WorkerDeps;
  /** Runs the MCP stdio server (src/mcp.ts). Also self-starts the worker unless SESSIONMEM_NO_AUTO_SERVE=1. */
  runMcp(): Promise<void>;
  /** Reads Claude Code statusLine JSON from stdin and caches rate limits (quota-hook). */
  recordQuotaFromStatusLine(input: string): void;
  /** Returns false when the user already has a custom statusLine. */
  installQuotaHook(binaryPath: string): boolean;
  /** Prints one line per agent and returns the process exit code (1 only when every attempted agent failed). */
  runAgentSetup(uninstall: boolean): number;
}

/** Worker sessions cache TTL (WorkerServer cacheTTL 30). */
const SESSION_CACHE_TTL_MS = 30_000;

/** `AITool.detectedOnSystem`: local storage, a CLI binary, or a desktop app (macOS bundles). */
function isInstalledTool(tool: AITool, ctx: PlatformContext): boolean {
  return agentStorageRoots(tool, ctx).some((p) => existsSync(p))
    || AI_TOOL_INFO[tool].cliBinaryNames.some((name) => resolveCLI(name, ctx) !== undefined)
    || candidateAppPaths(tool, defaultActionEnv(ctx)).some((p) => existsSync(p));
}

/** `AITool.isLaunchableTarget`: an executable CLI or desktop app (Ollama: app only). */
function isLaunchableTool(tool: AITool, ctx: PlatformContext): boolean {
  const appExists = candidateAppPaths(tool, defaultActionEnv(ctx)).some((p) => existsSync(p));
  if (tool === AITool.ollama) return appExists;
  return appExists || AI_TOOL_INFO[tool].cliBinaryNames.some((name) => resolveCLI(name, ctx) !== undefined);
}

/** titles.json as the worker sees it (custom/generated/hidden/pinned), plus TitleStore's display title. */
function workerTitles(titlesPath: string): WorkerTitles {
  const store = new TitleStore(titlesPath);
  const file = readTitleFile(titlesPath);
  return {
    displayTitle: (s) => store.displayTitle(s),
    isPinned: (id) => file.pinned.has(id),
    hidden: file.hidden,
    custom: file.custom,
    generated: new Map([...file.generated].map(([id, e]) => [id, e.title])),
  };
}

/** titles.json as the MCP server sees it. Read on every call. */
function mcpTitles(titlesPath: string): McpTitles {
  const file = readTitleFile(titlesPath);
  return {
    custom: file.custom,
    generated: new Map([...file.generated].map(([id, e]) => [id, { title: e.title }])),
    pinned: file.pinned,
    hidden: file.hidden,
  };
}

function useTelemetryIndex(ctx: PlatformContext): void {
  setTelemetryDiskIndex(new TelemetryIndex(telemetryIndexPath(ctx)));
}

/** Real worker dependencies for `ctx` (every path comes from ctx, so tests pass a temp home). */
export function workerDepsFor(ctx: PlatformContext): WorkerDeps {
  const p = paths(ctx);
  const locations = sessionLocations(ctx);
  const env = defaultActionEnv(ctx);
  const installedTools = (): AITool[] => AI_TOOLS.filter((t) => isInstalledTool(t, ctx));

  // Worker cache: all sessions (hidden included), reloaded after the TTL or when forced.
  const search = new SearchIndex(searchIndexPath(ctx));
  let cached: { sessions: Session[]; at: number } | undefined;
  const allSessions = (force: boolean): Session[] => {
    if (force || cached === undefined || Date.now() - cached.at >= SESSION_CACHE_TTL_MS) {
      const all = loadAll(locations);
      // The index takes the unfiltered list, the same rows the MCP process writes; it is synced only on reload.
      const titles = workerTitles(p.titlesPath);
      search.sync(all, (s) => titles.displayTitle(s));
      // Unfiltered: the worker and MCP apply the Settings (disabled agents, OpenBot duplicates) per read.
      cached = { sessions: all, at: Date.now() };
    }
    return cached.sessions;
  };

  let launchable: { tools: AITool[]; at: number } | undefined;
  const transferTargets = (source: AITool): AITool[] => {
    if (launchable === undefined || Date.now() - launchable.at >= SESSION_CACHE_TTL_MS) {
      launchable = { tools: AI_TOOLS.filter((t) => isLaunchableTool(t, ctx)), at: Date.now() };
    }
    const tools = launchable.tools.filter((t) => t !== source);
    return tools.length > 0 ? tools : (['claude', 'codex', 'gemini', 'openbot'] as const).filter((t) => t !== source);
  };

  return {
    cache: {
      async snapshot(force) {
        const titles = workerTitles(p.titlesPath);
        return { sessions: allSessions(force).filter((s) => !titles.hidden.has(s.id)), titles };
      },
      async allSessionsSnapshot(force) {
        return { sessions: allSessions(force), titles: workerTitles(p.titlesPath) };
      },
    },
    titles: {
      setHidden: (hidden, ids) => setHiddenFile(hidden, ids, p.titlesPath),
      setPinned: (pinned, ids) => setPinnedFile(pinned, ids, p.titlesPath),
      unhideAll: () => unhideAllFile(p.titlesPath),
      removeSessionStates: (ids) => removeSessionStatesFile(ids, p.titlesPath),
    },
    actions: {
      async open(session, displayTitle, terminal) {
        return { message: (await resumeSession(session, { displayTitle, env, preferredTerminal: terminal })).message };
      },
      async transfer(session, target) {
        if (prefersClipboardDesktopTransfer(target, env)) {
          // Clipboard targets get the Markdown; on macOS their desktop app is also opened (failures are ignored).
          const app = candidateAppPaths(target, env).find((path) => existsSync(path));
          if (app !== undefined) await openDesktopApp(app, env).catch(() => undefined);
          return {
            message: `Prepared handoff Markdown for ${AI_TOOL_INFO[target].displayName}`,
            clipboardMarkdown: handoffMarkdown(session, false),
          };
        }
        return { message: (await transferSession(session, target, { env })).message };
      },
      delete(session) {
        const outcome = trashOrRemoveSession(session, env);
        const n = outcome.paths.length;
        const files = `${n} file${n === 1 ? '' : 's'}`;
        return {
          message: outcome.trashed ? `Moved ${files} to Trash` : `Deleted ${files}`,
          trashed: outcome.trashed,
        };
      },
    },
    quotas: {
      loadAll: (sessions) => loadAllQuotas({ ctx, locations, claudeQuotaPath: p.claudeQuotaPath, sessions, installedTools: installedTools() }),
      filterToTokenSpenders,
    },
    usage: {
      build: ({ sessions, quotas, days, toolFilter, now }) =>
        buildUsageAnalytics(sessions, { quotas, days, toolFilter, now }),
    },
    telemetry: (session) => telemetryDTO(extractTelemetry(session)),
    resume: {
      canResume(session) {
        switch (ctx.platform) {
          case 'windows': return windowsResumeCommand(session) !== undefined;
          case 'macOS': return resumeCommand(session, env) !== undefined || appPath(session, env) !== '';
          default: return resumeCommand(session, env) !== undefined;
        }
      },
      label(session) {
        if (ctx.platform === 'windows') {
          return windowsResumeCommand(session) !== undefined ? 'Resume' : `Open in ${appDisplayName(session)}`;
        }
        return resumeLabel(session, currentTerminal(env, readSettings(p.settingsPath).terminal), env);
      },
    },
    transferTargets,
    search,
    settings: {
      read: () => readSettings(p.settingsPath),
      update: (patch) => updateSettings(p.settingsPath, patch),
    },
    installedTools,
    mcpStats: () => readMcpStats(join(p.supportDir, 'mcp-stats.json')),
    notes: {
      list: () => readNotes(join(p.supportDir, 'notes.json')),
      add: (input) => addNote(join(p.supportDir, 'notes.json'), input),
      edit: (id, text) => editNote(join(p.supportDir, 'notes.json'), id, text),
      remove: (id) => deleteNote(join(p.supportDir, 'notes.json'), id),
    },
    terminals: {
      installed: () => installedTerminals(env),
      current: () => currentTerminal(env, readSettings(p.settingsPath).terminal),
    },
  };
}

/** Real MCP dependencies for `ctx`. Preferences are read from settings.json on every call. */
export function mcpDepsFor(ctx: PlatformContext, options: { startWorker?: () => void } = {}): McpDeps {
  const p = paths(ctx);
  return {
    homeDir: ctx.homeDir,
    loadSessions: async () => loadAll(sessionLocations(ctx)),
    loadTitles: async () => mcpTitles(p.titlesPath),
    search: new SearchIndex(searchIndexPath(ctx)),
    preferences: async () => {
      const settings = readSettings(p.settingsPath);
      return {
        disabledTools: new Set(settings.disabledTools),
        hideOpenBotDuplicates: settings.hideOpenBotDuplicates,
        mcpPerMessageMaxChars: DEFAULT_MCP_PER_MESSAGE_MAX_CHARS,
        mcpMaxChars: DEFAULT_MCP_MAX_CHARS,
      };
    },
    toolActivity: (session) => extractToolActivity(session).map((ev) => ({
      anchorMessageIndex: ev.anchorMessageIndex,
      isError: ev.isError,
      formattedLine: formatToolActivityLine(ev),
    })),
    startWorker: options.startWorker,
    notesFile: join(p.supportDir, 'notes.json'),
    recordCall: (tool, sent, covered) => recordMcpCall(join(p.supportDir, 'mcp-stats.json'), tool, sent, covered),
  };
}

export const defaultWiring: CliWiring = {
  workerDeps(homeDir) {
    const ctx = { ...currentContext(), homeDir };
    useTelemetryIndex(ctx);
    return workerDepsFor(ctx);
  },

  async runMcp() {
    const ctx = currentContext();
    useTelemetryIndex(ctx);
    const p = paths(ctx);
    const port = defaultWorkerPort(ctx.platform, undefined, p.supportDir);
    // Non-blocking self-start of the worker; MCP keeps reading session files directly.
    const startWorker = (): void => {
      void ensureRunningDetached({ executablePath: selfPath(), port, stateFile: p.workerStatePath }).catch(() => false);
    };
    await runStdio(new McpServer(mcpDepsFor(ctx, { startWorker })));
  },

  recordQuotaFromStatusLine(input) {
    runQuotaHook(input);
  },

  installQuotaHook(binaryPath) {
    return installClaudeStatusLine(binaryPath);
  },

  runAgentSetup(uninstall) {
    const result = runAgentSetup({ uninstall });
    for (const line of result.lines) {
      if (line.includes(': error: ')) writeStderr(`${line}\n`);
      else process.stdout.write(`${line}\n`);
    }
    return result.exitCode;
  },
};

// MARK: - Version and usage

const packageJSON = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
export const SERVER_VERSION: string = packageJSON.version;

export function usageText(defaultPort: number): string {
  return `SessionMem CLI (${SERVER_VERSION})

Usage:
  sessionmem mcp                Run read-only MCP stdio server (alias: --mcp)
  sessionmem serve [options]    Start the local web UI worker (127.0.0.1:${defaultPort})
  sessionmem quota-hook         Read Claude Code statusLine JSON from stdin and cache rate limits
  sessionmem install-quota-hook Wire Claude Code statusLine to feed live 5h/7d quotas
  sessionmem install            Register the MCP server in every agent found here
  sessionmem install --context-hook   Opt-in: add the Claude Code SessionStart context hook
  sessionmem uninstall          Remove the MCP server, agent rules and context hook
  sessionmem context            SessionStart hook: print recent sessions for the hook's folder (stdin JSON)
  sessionmem version            Print version information
  sessionmem help               Show this help message

Serve Options:
  --port <N>                  Bind to 127.0.0.1:<N> (default: ${defaultPort}, 0 for ephemeral)
  --no-open                   Do not automatically open the browser
  --host-check                Enforce strict Host/Origin validation (always enabled)`;
}

// MARK: - Serve options

export interface ServeOptions {
  port: number;
  noOpen: boolean;
  hostCheck: boolean;
  showHelp: boolean;
}

/** `parseServeOptions`. Returns the options or an error message. */
export function parseServeOptions(args: readonly string[], defaultPort: number): ServeOptions | { error: string } {
  const options: ServeOptions = { port: defaultPort, noOpen: false, hostCheck: true, showHelp: false };
  const parsePort = (raw: string): number | undefined => {
    if (!/^\+?\d+$/.test(raw)) return undefined;
    const value = Number(raw);
    return value <= 65_535 ? value : undefined;
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--no-open') {
      options.noOpen = true;
    } else if (arg === '--host-check') {
      options.hostCheck = true;
    } else if (arg === '-h' || arg === '--help') {
      options.showHelp = true;
      return options;
    } else if (arg === '--port') {
      const next = args[i + 1];
      if (next === undefined) return { error: 'Missing value for --port' };
      const parsed = parsePort(next);
      if (parsed === undefined) return { error: `Invalid port '${next}' (expected 0-65535)` };
      options.port = parsed;
      i++;
    } else if (arg.startsWith('--port=')) {
      const raw = arg.slice('--port='.length);
      const parsed = parsePort(raw);
      if (parsed === undefined) return { error: `Invalid port '${raw}' (expected 0-65535)` };
      options.port = parsed;
    } else {
      return { error: `Unknown serve option '${arg}'` };
    }
  }
  return options;
}

// MARK: - Commands

function writeStderr(message: string): void {
  process.stderr.write(message);
}

async function serve(options: ServeOptions, wiring: CliWiring): Promise<number> {
  const ctx = currentContext();
  const p = paths(ctx);
  const loc = sessionLocations(ctx);
  const deps = wiring.workerDeps(ctx.homeDir);
  const token = persistentToken(join(p.supportDir, 'worker-token'));
  const appDir = join(p.supportDir, 'app');
  const updater = new Updater({
    current: SERVER_VERSION,
    appDir,
    cacheFile: join(p.supportDir, 'update-check.json'),
    enabled: () => readSettings(p.settingsPath).checkUpdates,
  });
  deps.update ??= {
    status: () => updater.status(),
    apply: () => updater.apply(),
    // The new copy takes over the same port and token; the open browser tab reconnects to it.
    restart: () => {
      void server.stop().finally(() => {
        removeWorkerState(p.workerStatePath, process.pid);
        const child = spawn(process.execPath, [join(appDir, 'dist', 'cli.js'), 'serve', '--port', String(server.boundPort), '--no-open'], { detached: true, stdio: 'ignore', windowsHide: true });
        child.unref();
        process.exit(0);
      });
    },
  };
  const server = new WorkerServer(
    {
      port: options.port,
      token,
      version: SERVER_VERSION,
      homeDir: ctx.homeDir,
      watch: { roots: watchedRoots(loc), files: [p.titlesPath, p.claudeQuotaPath, join(p.supportDir, 'notes.json')] },
    },
    deps,
  );

  try {
    await server.start();
  } catch (error) {
    // The MCP server starts the same worker in the background, so the port is often already ours: just hand out its link.
    const url = `http://127.0.0.1:${options.port}/?token=${token}`;
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE' && (await isOurWorker(options.port, token))) {
      writeStderr(`SessionMem is already running: ${url}\n`);
      if (!options.noOpen) await openBrowser(url);
      return 0;
    }
    writeStderr(`sessionmem serve: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }

  const pid = process.pid;
  try {
    saveWorkerState({ port: server.boundPort, pid, startedAt: isoSeconds(new Date()) }, p.workerStatePath);
  } catch (error) {
    writeStderr(`sessionmem serve: warning: failed to save state file: ${error instanceof Error ? error.message : String(error)}\n`);
  }

  writeStderr(`SessionMem local UI: ${server.authenticatedURL}\n`);
  if (!options.noOpen) await openBrowser(server.authenticatedURL);

  await new Promise<void>((resolve) => {
    const done = (): void => resolve();
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });

  await server.stop();
  removeWorkerState(p.workerStatePath, pid);
  return 0;
}

/** True when the SessionMem worker on this port accepts our token. */
async function isOurWorker(port: number, token: string): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function readStdinSafe(): Promise<string> {
  try {
    return await readStdin();
  } catch {
    return '';
  }
}

/** `install --context-hook` / `uninstall --context-hook`: only the SessionStart hook, never the MCP entries. */
function runContextHookSetup(uninstall: boolean): number {
  const settingsPath = defaultClaudeSettingsPath();
  if (uninstall) {
    process.stdout.write(uninstallContextHook(settingsPath)
      ? `Removed the SessionMem context hook from ${settingsPath}\n`
      : 'The SessionMem context hook is not installed.\n');
  } else {
    installContextHook(settingsPath);
    process.stdout.write(`Installed the SessionMem context hook in ${settingsPath}\n`);
  }
  return 0;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** Absolute path of this CLI entry, as it should be spawned by the worker bootstrap. */
function selfPath(): string {
  return fileURLToPath(import.meta.url);
}

export async function run(argv: readonly string[], wiring: CliWiring = defaultWiring): Promise<number> {
  const command = argv[0] ?? 'help';
  const defaultPort = defaultWorkerPort(currentContext().platform, undefined, paths().supportDir);

  try {
    switch (command) {
      case 'mcp':
      case '--mcp':
        await wiring.runMcp();
        return 0;

      case 'serve': {
        const parsed = parseServeOptions(argv.slice(1), defaultPort);
        if ('error' in parsed) {
          writeStderr(`sessionmem serve: ${parsed.error}\n`);
          return 1;
        }
        if (parsed.showHelp) {
          process.stdout.write(`${usageText(defaultPort)}\n`);
          return 0;
        }
        return await serve(parsed, wiring);
      }

      case 'quota-hook':
        wiring.recordQuotaFromStatusLine(await readStdin());
        return 0;

      case 'install-quota-hook': {
        const installed = wiring.installQuotaHook(selfPath());
        if (installed) {
          process.stdout.write('Installed SessionMem Claude quota hook in ~/.claude/settings.json\n');
        } else {
          writeStderr('Skipped: ~/.claude/settings.json already has a custom statusLine.\n');
        }
        return 0;
      }

      case 'install':
      case 'uninstall':
        if (argv.includes('--context-hook')) return runContextHookSetup(command === 'uninstall');
        return wiring.runAgentSetup(command === 'uninstall');

      case 'context':
        // Never fails the hook: every problem prints nothing and exits 0.
        process.stdout.write(sessionStartContext(await readStdinSafe()));
        return 0;

      case 'version':
      case '--version':
      case '-v':
        process.stdout.write(`sessionmem ${SERVER_VERSION}\n`);
        return 0;

      case 'help':
      case '--help':
      case '-h':
        process.stdout.write(`${usageText(defaultPort)}\n`);
        return 0;

      default:
        writeStderr(`sessionmem: unknown command '${command}'. Run 'sessionmem --help' for usage.\n`);
        return 1;
    }
  } catch (error) {
    writeStderr(`sessionmem ${command}: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

/** True when this module is the process entry, following the npm bin symlink. */
function isEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntry()) {
  run(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
