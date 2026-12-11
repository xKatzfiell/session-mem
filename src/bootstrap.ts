// Worker bootstrap and WorkerStateFile (worker.json). The deterministic default port
// lives in platform.ts (defaultWorkerPort / fnv1a64).

import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { dirname } from 'node:path';

// MARK: - Worker state file (worker.json)

/** `WorkerStateFile`. `startedAt` is ISO8601 UTC with whole seconds (JSONEncoder .iso8601). */
export interface WorkerStateFile {
  port: number;
  pid: number;
  startedAt: string;
}

/** ISO8601 UTC whole seconds, e.g. "2026-12-11T01:07:00Z". */
export function isoSeconds(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function saveWorkerState(state: WorkerStateFile, file: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/** Returns undefined when the file is missing or does not decode. */
export function loadWorkerState(file: string): WorkerStateFile | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof raw !== 'object' || raw === null) return undefined;
    const { port, pid, startedAt } = raw as Record<string, unknown>;
    if (typeof port !== 'number' || typeof pid !== 'number' || typeof startedAt !== 'string') return undefined;
    return { port, pid, startedAt };
  } catch {
    return undefined;
  }
}

/** Removes the state file; with `matchingPid`, only when the stored PID is that one. */
export function removeWorkerState(file: string, matchingPid?: number): void {
  if (matchingPid !== undefined) {
    const existing = loadWorkerState(file);
    if (!existing || existing.pid !== matchingPid) return;
  }
  rmSync(file, { force: true });
}

// MARK: - Health probe

/**
 * Resolves true only when a SessionMem worker answers `GET /api/health` on 127.0.0.1 with 200 and `"ok":true`.
 * Port of WorkerBootstrap.checkHealth (which used a raw socket; node:http gives the same result).
 */
export function checkHealth(port: number, timeoutMs = 250): Promise<boolean> {
  if (!Number.isInteger(port) || port <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: boolean): void => {
      if (!settled) resolve(value);
      settled = true;
    };
    const req = request(
      { host: '127.0.0.1', port, path: '/api/health', method: 'GET', headers: { Host: `127.0.0.1:${port}` }, timeout: timeoutMs },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
          if (body.length > 4_096) req.destroy();
        });
        res.on('end', () => finish(res.statusCode === 200 && /"ok"\s*:\s*true/.test(body)));
        res.on('error', () => finish(false));
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => finish(false));
    req.on('close', () => finish(false));
    req.end();
  });
}

// MARK: - Spawning and browser

export interface EnsureRunningOptions {
  /** Path to the CLI entry (dist/cli.js). `.js`/`.ts`/`.mjs` run through node, anything else is executed directly. */
  executablePath: string;
  port: number;
  stateFile: string;
  env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Ensures a worker is reachable on 127.0.0.1. If not (and SESSIONMEM_NO_AUTO_SERVE is not "1"), spawns
 * `<exe> serve --port <port> --no-open` detached with null stdio. Resolves true when a worker is or was started.
 */
export async function ensureRunningDetached(options: EnsureRunningOptions): Promise<boolean> {
  const env = options.env ?? process.env;
  if (env.SESSIONMEM_NO_AUTO_SERVE === '1') return false;

  const saved = loadWorkerState(options.stateFile);
  if (saved && saved.port > 0 && (await checkHealth(saved.port))) return true;
  if (await checkHealth(options.port)) return true;
  if (!options.executablePath) return false;

  const args = ['serve', '--port', String(options.port), '--no-open'];
  const runsThroughNode = /\.(c|m)?(js|ts)$/.test(options.executablePath);
  const command = runsThroughNode ? process.execPath : options.executablePath;
  const argv = runsThroughNode ? [options.executablePath, ...args] : args;

  return new Promise((resolve) => {
    const child = spawn(command, argv, { detached: true, stdio: 'ignore', windowsHide: true });
    child.once('spawn', () => {
      child.unref();
      resolve(true);
    });
    child.once('error', () => resolve(false));
  });
}

/** Opens the URL in the default browser. Resolves false when no opener could be started. */
export function openBrowser(url: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  let command: string;
  let args: string[];
  switch (platform) {
    case 'darwin':
      command = '/usr/bin/open';
      args = [url];
      break;
    case 'win32':
      command = 'cmd';
      args = ['/c', 'start', '', url];
      break;
    default:
      command = 'xdg-open';
      args = [url];
  }
  return new Promise((resolve) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.once('spawn', () => {
      child.unref();
      resolve(true);
    });
    child.once('error', () => resolve(false));
  });
}

