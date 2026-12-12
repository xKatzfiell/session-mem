// Update check and one-click update from the npm registry.
// Check: at most once a day, only when the UI asks (no polling), only when settings.checkUpdates is on.
// Update: download the registry tarball, verify the registry's sha512 integrity, unpack package.json, dist/
// and web/ into `<support>/app.next`, then swap it in for `<support>/app` (the copy the MCP entries run).

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';

export const PACKAGE_NAME = '@katzfiell/session-mem';
const REGISTRY_LATEST = 'https://registry.npmjs.org/@katzfiell%2Fsession-mem/latest';
const TARBALL_PREFIX = 'https://registry.npmjs.org/@katzfiell/session-mem/-/';
const DAY_MS = 24 * 60 * 60 * 1000;

export interface LatestRelease {
  version: string;
  tarball: string;
  integrity: string;
}

export interface UpdateStatus {
  current: string;
  latest: string | null;
  available: boolean;
  /** False when SessionMem is not installed (no `<support>/app`), so only the command can update it. */
  canApply: boolean;
}

type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; arrayBuffer(): Promise<ArrayBuffer> }>;

/** Semver order with prereleases (`2.0.0-alpha.10` > `2.0.0-alpha.9`, `2.0.0` > `2.0.0-alpha.9`). */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const [core = '', pre] = v.split('+')[0]!.split(/-(.*)/s);
    return { core: core.split('.').map(Number), pre: pre === undefined ? [] : pre.split('.') };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < 3; i++) {
    const d = (x.core[i] ?? 0) - (y.core[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  if (x.pre.length === 0 || y.pre.length === 0) return Math.sign(y.pre.length - x.pre.length);
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn && Number(p) !== Number(q)) return Math.sign(Number(p) - Number(q));
    if (pn !== qn) return pn ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

function asLatest(value: unknown): LatestRelease | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const v = value as { version?: unknown; dist?: { tarball?: unknown; integrity?: unknown } };
  const version = v.version;
  const tarball = v.dist?.tarball;
  const integrity = v.dist?.integrity;
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) return undefined;
  if (typeof tarball !== 'string' || !tarball.startsWith(TARBALL_PREFIX)) return undefined;
  if (typeof integrity !== 'string' || !integrity.startsWith('sha512-')) return undefined;
  return { version, tarball, integrity };
}

export interface UpdaterOptions {
  current: string;
  /** `<support>/app`: the installed copy the agents run. */
  appDir: string;
  /** Small JSON cache of the last check, so restarts don't re-ask the registry. */
  cacheFile: string;
  enabled: () => boolean;
  fetch?: FetchLike;
  now?: () => number;
}

export class Updater {
  private readonly fetch: FetchLike;
  private readonly now: () => number;
  private inFlight: Promise<LatestRelease | undefined> | undefined;
  private readonly opts: UpdaterOptions;

  constructor(opts: UpdaterOptions) {
    this.opts = opts;
    this.fetch = opts.fetch ?? (fetch as unknown as FetchLike);
    this.now = opts.now ?? Date.now;
  }

  async status(): Promise<UpdateStatus> {
    const latest = this.opts.enabled() ? await this.latest() : undefined;
    return {
      current: this.opts.current,
      latest: latest?.version ?? null,
      available: latest !== undefined && compareVersions(latest.version, this.opts.current) > 0,
      canApply: existsSync(join(this.opts.appDir, 'dist', 'cli.js')),
    };
  }

  /** Cached for a day; a failed request is cached too, so an offline machine asks once a day. */
  private latest(): Promise<LatestRelease | undefined> {
    const cached = this.readCache();
    if (cached && this.now() - cached.checkedAt < DAY_MS) return Promise.resolve(cached.latest);
    this.inFlight ??= this.fetchLatest()
      .then((latest) => {
        this.writeCache({ checkedAt: this.now(), latest });
        return latest;
      })
      .finally(() => (this.inFlight = undefined));
    return this.inFlight;
  }

  private async fetchLatest(): Promise<LatestRelease | undefined> {
    try {
      const res = await this.fetch(REGISTRY_LATEST, { signal: AbortSignal.timeout(5000) });
      return res.ok ? asLatest(await res.json()) : undefined;
    } catch {
      return undefined;
    }
  }

  private readCache(): { checkedAt: number; latest: LatestRelease | undefined } | undefined {
    try {
      const raw = JSON.parse(readFileSync(this.opts.cacheFile, 'utf8')) as { checkedAt?: unknown; latest?: unknown };
      return typeof raw.checkedAt === 'number' ? { checkedAt: raw.checkedAt, latest: asLatest(raw.latest) } : undefined;
    } catch {
      return undefined;
    }
  }

  private writeCache(value: { checkedAt: number; latest: LatestRelease | undefined }): void {
    try {
      mkdirSync(dirname(this.opts.cacheFile), { recursive: true });
      // Same shape as the registry answer, so one validator reads both.
      const latest = value.latest && { version: value.latest.version, dist: { tarball: value.latest.tarball, integrity: value.latest.integrity } };
      writeFileSync(this.opts.cacheFile, JSON.stringify({ checkedAt: value.checkedAt, latest }));
    } catch {
      // A cache write failure only means the next start asks again.
    }
  }

  /** Downloads, verifies and installs the latest release into appDir. Resolves to the installed version. */
  async apply(): Promise<string> {
    const status = await this.status();
    if (!status.canApply) throw new Error('SessionMem is not installed; run npx @katzfiell/session-mem@latest install');
    const latest = this.readCache()?.latest;
    if (!status.available || !latest) throw new Error('No update available');

    const res = await this.fetch(latest.tarball, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`Download failed (HTTP ${res.status})`);
    const tgz = Buffer.from(await res.arrayBuffer());
    const digest = `sha512-${createHash('sha512').update(tgz).digest('base64')}`;
    if (digest !== latest.integrity) throw new Error('Downloaded package does not match the registry checksum');

    const files = untar(gunzipSync(tgz));
    const pkg = files.get('package.json');
    const meta = pkg ? (JSON.parse(pkg.toString('utf8')) as { name?: unknown; version?: unknown }) : {};
    if (meta.name !== PACKAGE_NAME || meta.version !== latest.version || !files.has('dist/cli.js')) {
      throw new Error('Downloaded package is not the expected SessionMem release');
    }
    installFiles(files, this.opts.appDir);
    return latest.version;
  }
}

/** Writes package.json, dist/ and web/ into `<appDir>.next`, then swaps directories. The old copy is removed. */
export function installFiles(files: Map<string, Buffer>, appDir: string): void {
  const next = `${appDir}.next`;
  const old = `${appDir}.old`;
  rmSync(next, { recursive: true, force: true });
  rmSync(old, { recursive: true, force: true });
  for (const [path, data] of files) {
    if (path !== 'package.json' && !path.startsWith('dist/') && !path.startsWith('web/')) continue;
    const target = join(next, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
  }
  if (existsSync(appDir)) renameSync(appDir, old);
  try {
    renameSync(next, appDir);
  } catch (error) {
    if (existsSync(old)) renameSync(old, appDir);
    throw error;
  }
  rmSync(old, { recursive: true, force: true });
}

/**
 * Regular files of an npm tarball, keyed by path without the leading `package/`.
 * Handles ustar names with prefix, pax (`x`) and GNU long names (`L`). Rejects absolute and `..` paths.
 */
export function untar(tar: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  let offset = 0;
  let longName: string | undefined;
  const str = (start: number, len: number) => tar.toString('utf8', start, start + len).replace(/\0.*$/s, '');
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const size = parseInt(str(offset + 124, 12).trim() || '0', 8);
    const type = String.fromCharCode(header[156] ?? 0);
    const prefix = str(offset + 345, 155);
    const name = longName ?? (prefix ? `${prefix}/${str(offset, 100)}` : str(offset, 100));
    const body = tar.subarray(offset + 512, offset + 512 + size);
    longName = undefined;
    if (type === 'x') {
      const match = /\d+ path=([^\n]*)\n/.exec(body.toString('utf8'));
      longName = match?.[1];
    } else if (type === 'L') {
      longName = body.toString('utf8').replace(/\0.*$/s, '');
    } else if (type === '0' || type === '\0') {
      const rel = name.replace(/^package\//, '');
      const clean = normalize(rel).split(sep).join('/');
      if (!name.startsWith('package/') || clean.startsWith('../') || clean === '..' || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) {
        throw new Error(`Unexpected path in package: ${name}`);
      }
      files.set(clean, Buffer.from(body));
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}
