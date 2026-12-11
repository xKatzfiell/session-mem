import { useCallback, useEffect, useState } from 'react';

// Same key and shape as the legacy UI (a JSON array of group names), so collapsed groups carry over.
const COLLAPSED_KEY = 'sessionmem_collapsed_groups';

function readCollapsed(): Set<string> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]');
    return new Set(Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

/** Collapsed date groups, saved in localStorage. */
export function useCollapsedGroups(): [Set<string>, (name: string) => void] {
  const [collapsed, setCollapsed] = useState(readCollapsed);

  useEffect(() => {
    try {
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]));
    } catch {
      // Storage can be blocked; the toggle still works for this page.
    }
  }, [collapsed]);

  const toggle = useCallback((name: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }, []);

  return [collapsed, toggle];
}

/** True only when `active` has stayed true for `ms`: a fast load never shows a skeleton. */
export function useDelayedFlag(active: boolean, ms: number): boolean {
  const [delayed, setDelayed] = useState(false);

  useEffect(() => {
    if (!active) {
      setDelayed(false);
      return;
    }
    const timer = window.setTimeout(() => setDelayed(true), ms);
    return () => window.clearTimeout(timer);
  }, [active, ms]);

  return delayed;
}

/** Value that follows `value` after `ms` of quiet. */
export function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), ms);
    return () => window.clearTimeout(timer);
  }, [value, ms]);

  return debounced;
}
