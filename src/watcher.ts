// Session watcher on fs.watch instead of
// fingerprint polling. The worker starts it only while an SSE client is connected and stops it when the
// last one leaves, so an idle worker does no filesystem work at all (CLAUDE.md power rule).

import { existsSync, statSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname } from 'node:path';
import type { SessionLocations } from './platform.ts';

/** `SessionLocations.watchedRoots`: scoped agent folders and files, never whole parent folders. */
export function watchedRoots(loc: SessionLocations): string[] {
  return [
    loc.claudeProjectsDir,
    loc.codexSessionsDir,
    loc.codexIndexPath,
    `${loc.geminiDir}/antigravity/conversations`,
    `${loc.geminiDir}/tmp`,
    loc.openbotDBPath,
    loc.opencodeDBPath,
    loc.opencodeStorageDir,
    loc.copilotSessionStateDir,
    `${loc.vscodeUserDir}/workspaceStorage`,
    loc.qwenProjectsDir,
    loc.ollamaDBPath,
    loc.cursorProjectsDir,
    loc.piSessionsDir,
    loc.hermesDir,
    loc.gooseSessionsDir,
  ];
}

export interface SessionWatcherOptions {
  /** Directories (watched recursively) or files (watched via their parent folder). Missing paths are skipped. */
  roots: readonly string[];
  /** Single files whose changes count, e.g. titles.json or claude-quota.json. Watched via their parent folder. */
  files?: readonly string[];
  /** Quiet period after the last event before `onChange` fires. */
  debounceMs?: number;
  onChange: () => void;
}

export class SessionWatcher {
  private readonly options: SessionWatcherOptions;
  private readonly debounceMs: number;
  private watchers: FSWatcher[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;

  constructor(options: SessionWatcherOptions) {
    this.options = options;
    this.debounceMs = Math.max(0, options.debounceMs ?? 500);
  }

  get isRunning(): boolean {
    return this.running;
  }

  /**
   * Starts watching. Idempotent. Paths that do not exist yet are not watched until the next start():
   * shortcut: missing agent folders are only picked up on the next SSE connect, upgrade: watch nearest existing ancestor.
   */
  start(): void {
    if (this.running) return;
    this.running = true;

    for (const root of this.options.roots) {
      if (!existsSync(root)) continue;
      const isDir = statSync(root).isDirectory();
      this.add(isDir ? root : dirname(root), isDir ? { recursive: true } : {}, isDir ? undefined : basename(root));
    }
    for (const file of this.options.files ?? []) {
      const dir = dirname(file);
      if (!existsSync(dir)) continue;
      this.add(dir, {}, basename(file));
    }
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const watcher of this.watchers) watcher.close();
    this.watchers = [];
  }

  private add(path: string, options: { recursive?: boolean }, onlyName?: string): void {
    try {
      const watcher = watch(path, { persistent: false, ...options }, (_event, filename) => {
        if (onlyName !== undefined && filename !== null && String(filename) !== onlyName) return;
        this.schedule();
      });
      // A vanished folder or fd exhaustion must not crash the worker; the watch is simply lost.
      watcher.on('error', () => {});
      this.watchers.push(watcher);
    } catch {
      // Path vanished between existsSync and watch, or recursive watch is unsupported here.
    }
  }

  private schedule(): void {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.running) this.options.onChange();
    }, this.debounceMs);
  }
}
