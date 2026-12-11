// Test helpers for actions and launcher. Fake environments record launches instead of starting
// terminals, and every home directory is a fresh temp folder, never the live ~/.claude or ~/.Trash.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DISTANT_PAST, SessionOrigin, type AITool, type Message, type Session } from '../../src/models.ts';
import type { PlatformContext, SessionMemPlatform } from '../../src/platform.ts';
import type { ActionEnv } from '../../src/launcher.ts';

export function tempHome(prefix = 'sm-actions-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function ctxFor(
  platform: SessionMemPlatform,
  homeDir: string,
  env: Record<string, string | undefined> = {},
): PlatformContext {
  return { platform, homeDir, env };
}

export interface RecordedSpawn {
  executable: string;
  args: string[];
  cwd?: string;
}

export interface FakeActionEnv extends ActionEnv {
  spawned: RecordedSpawn[];
  runs: { executable: string; args: string[] }[];
}

export interface FakeEnvOptions {
  /** Paths that exist (for cwd checks and app bundles). */
  existing?: string[];
  /** Paths that are executable (for CLI and terminal lookups). */
  executables?: string[];
  /** Exit code returned by runToCompletion (cmux CLI). */
  runExitCode?: number;
}

/** An ActionEnv that never touches the real launcher: spawns are recorded, not executed. */
export function fakeEnv(ctx: PlatformContext, options: FakeEnvOptions = {}): FakeActionEnv {
  const existing = new Set(options.existing ?? []);
  const executables = new Set(options.executables ?? []);
  const spawned: RecordedSpawn[] = [];
  const runs: { executable: string; args: string[] }[] = [];
  return {
    ctx,
    launchDir: join(ctx.homeDir, 'launch'),
    exists: (path) => existing.has(path),
    isExecutable: (path) => executables.has(path),
    spawnDetached: async (executable, args, cwd) => {
      spawned.push({ executable, args: [...args], cwd });
    },
    runToCompletion: async (executable, args) => {
      runs.push({ executable, args: [...args] });
      return options.runExitCode ?? 0;
    },
    spawned,
    runs,
  };
}

export function makeSession(
  tool: AITool,
  sessionId: string,
  options: {
    origin?: SessionOrigin;
    path?: string;
    cwd?: string;
    messages?: Message[];
    title?: string;
  } = {},
): Session {
  const origin = options.origin ?? SessionOrigin.standard;
  return {
    id: `${tool}:${origin}:${sessionId}`,
    sessionId,
    tool,
    origin,
    path: options.path ?? '',
    cwd: options.cwd ?? '/tmp',
    messages: options.messages ?? [],
    modified: DISTANT_PAST,
    nativeTitle: null,
    title: options.title ?? 'Title',
    visibleMessageCount: options.messages?.filter((m) => !m.isInjected).length ?? 0,
    injectedMessageCount: options.messages?.filter((m) => m.isInjected).length ?? 0,
    isOpenBotManaged: false,
  };
}
