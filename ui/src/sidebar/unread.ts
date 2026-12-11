import { useSyncExternalStore } from 'react';

// When each chat was last seen (its modified time, ms), saved in this browser. `since` is the first visit:
// older activity never counts as new, so a fresh install does not light up every row.
const KEY = 'sessionmem.seen.v1';
const MAX_ENTRIES = 500;

interface Seen {
  since: number;
  at: Record<string, number>;
}

function load(): Seen {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (value && typeof value === 'object' && typeof (value as Seen).since === 'number' && typeof (value as Seen).at === 'object') {
      return value as Seen;
    }
  } catch {
    // Unreadable entry: start over below.
  }
  const fresh = { since: Date.now(), at: {} };
  save(fresh);
  return fresh;
}

function save(value: Seen): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(value));
  } catch {
    // Storage full or blocked: dots just reset next visit.
  }
}

let seen = load();
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

/** True when the chat changed after it was last opened here (or after the first visit). */
export function isUnread(state: Seen, id: string, modifiedIso: string): boolean {
  const modified = Date.parse(modifiedIso);
  return Number.isFinite(modified) && modified > (state.at[id] ?? state.since);
}

export function markSeen(id: string, modifiedIso: string): void {
  const modified = Date.parse(modifiedIso);
  if (!Number.isFinite(modified) || (seen.at[id] ?? 0) >= modified) return;
  const at = { ...seen.at, [id]: modified };
  const ids = Object.keys(at);
  // Keep the most recently seen entries so the saved map stays small.
  if (ids.length > MAX_ENTRIES) {
    for (const old of ids.sort((a, b) => at[a]! - at[b]!).slice(0, ids.length - MAX_ENTRIES)) delete at[old];
  }
  seen = { since: seen.since, at };
  save(seen);
  for (const fn of listeners) fn();
}

/** Re-renders when any chat is marked seen; pass the result to isUnread. */
export function useSeen(): Seen {
  return useSyncExternalStore(subscribe, () => seen);
}
