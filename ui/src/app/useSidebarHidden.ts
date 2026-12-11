import { useCallback, useEffect, useState } from 'react';
import { COMPACT_QUERY } from './sidebarContext';

// Same key as the legacy UI ('1' hidden, '0' shown), so the choice carries over.
const STORAGE_KEY = 'sessionmem_sidebar_hidden';

function readHidden(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

/** Sidebar visibility, saved in localStorage. Cmd+B (macOS) or Ctrl+B toggles it from anywhere. */
export function useSidebarHidden(): [boolean, () => void] {
  const [hidden, setHidden] = useState(readHidden);
  const toggle = useCallback(() => setHidden((value) => !value), []);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, hidden ? '1' : '0');
    } catch {
      // Storage can be blocked; the toggle still works for this page.
    }
  }, [hidden]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== 'b') return;
      // On phones the sidebar is a drawer, not a column: Cmd+B does nothing there (legacy parity).
      if (window.matchMedia(COMPACT_QUERY).matches) return;
      event.preventDefault();
      toggle();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [toggle]);

  return [hidden, toggle];
}
