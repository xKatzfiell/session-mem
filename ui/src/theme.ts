import { useEffect } from 'react';
import type { Theme } from '../../src/settings';
import { useSettings } from './api';

// Cached so the next visit paints in the right scheme before the settings request returns.
const CACHE_KEY = 'sessionmem_theme';
const dark = window.matchMedia('(prefers-color-scheme: dark)');
let current: Theme = 'system';

function isTheme(value: unknown): value is Theme {
  return value === 'system' || value === 'light' || value === 'dark';
}

/** Always writes a concrete light|dark to data-theme, so `dark:` and light-dark() agree with the OS for "system". */
function paint(): void {
  const resolved = current === 'system' ? (dark.matches ? 'dark' : 'light') : current;
  document.documentElement.dataset.theme = resolved;
}

export function applyTheme(theme: Theme): void {
  current = theme;
  paint();
  try {
    localStorage.setItem(CACHE_KEY, theme);
  } catch {
    // Storage can be blocked; the theme still applies for this page.
  }
}

/** Called from main.tsx before the first render. */
export function applyCachedTheme(): void {
  let cached: unknown;
  try {
    cached = localStorage.getItem(CACHE_KEY);
  } catch {
    cached = null;
  }
  current = isTheme(cached) ? cached : 'system';
  paint();
}

dark.addEventListener('change', () => {
  if (current === 'system') paint();
});

/** Applies the saved theme from GET /api/settings whenever it loads or changes. */
export function useThemeSync(): void {
  const { data } = useSettings();
  const theme = data?.settings.theme;
  useEffect(() => {
    if (theme) applyTheme(theme);
  }, [theme]);
}
