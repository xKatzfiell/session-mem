import { useCallback, useEffect, useState } from 'react';

// Hash routing (#/usage): no router library, survives reload, and works with the worker's static serving.
export const VIEW_IDS = ['sessions', 'usage', 'settings', 'links'] as const;
export type View = (typeof VIEW_IDS)[number];

export function parseView(hash: string): View {
  const id = hash.replace(/^#\/?/, '');
  return (VIEW_IDS as readonly string[]).includes(id) ? (id as View) : 'sessions';
}

/** Current view and a setter. Unknown or empty hashes fall back to sessions. */
export function useView(): [View, (view: View) => void] {
  const [view, setView] = useState<View>(() => parseView(window.location.hash));

  useEffect(() => {
    const onHashChange = () => setView(parseView(window.location.hash));
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const go = useCallback((next: View) => {
    setView(next);
    if (window.location.hash !== `#/${next}`) window.location.hash = `/${next}`;
  }, []);

  return [view, go];
}
