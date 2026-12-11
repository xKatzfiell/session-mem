// FileMemoCache. A parsed value is reused while the file's mtime and size are unchanged.
// Node runs JS on one thread, so no lock is needed.

import { statSync } from 'node:fs';

/** Optional second layer (`diskHit` / `diskStore`), keyed by the same mtime and size. */
export interface MemoDiskLayer<V> {
  hit(mtimeMs: number, size: number): V | undefined;
  store(mtimeMs: number, size: number, value: V): void;
}

export interface MemoValueOptions<V> {
  isValid?: (value: V) => boolean;
  disk?: MemoDiskLayer<V>;
}

interface MemoEntry<V> {
  mtimeMs: number;
  size: number;
  value: V;
}

export class FileMemoCache<V> {
  private readonly entries = new Map<string, MemoEntry<V>>();

  /**
   * Returns the cached value for `path` when mtime and size still match, else calls `build`.
   * Non-regular or missing files are never cached: `build` runs every time.
   * The stat happens before `build`, so a file that changes mid-parse is re-parsed on the next call.
   */
  value(path: string, build: () => V, options: MemoValueOptions<V> = {}): V {
    const isValid = options.isValid ?? (() => true);
    let stat;
    try {
      stat = statSync(path);
    } catch {
      return build();
    }
    if (!stat.isFile()) return build();

    const { mtimeMs, size } = stat;
    const hit = this.entries.get(path);
    if (hit && hit.mtimeMs === mtimeMs && hit.size === size && isValid(hit.value)) {
      return hit.value;
    }

    const fromDisk = options.disk?.hit(mtimeMs, size);
    const diskValue = fromDisk !== undefined && isValid(fromDisk) ? fromDisk : undefined;
    const value = diskValue ?? build();
    if (diskValue === undefined) options.disk?.store(mtimeMs, size, value);

    this.entries.set(path, { mtimeMs, size, value });
    return value;
  }

  /** Drops entries for files that are no longer present in `paths`. */
  retain(paths: Iterable<string>): void {
    const keep = new Set(paths);
    for (const key of [...this.entries.keys()]) {
      if (!keep.has(key)) this.entries.delete(key);
    }
  }

  get size(): number {
    return this.entries.size;
  }
}
