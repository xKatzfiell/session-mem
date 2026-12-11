import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

// The selected session lives in the URL hash (#/sessions/<composite id>), so reload and back/forward keep it.
// Session IDs are composite (tool:origin:sessionId) and are URL-encoded in the hash.
const PREFIX = '#/sessions/';

interface Selection {
  selectedId: string | null;
  /** Selects a session (null clears it). `replace` skips the history entry, for automatic choices. */
  select: (id: string | null, options?: { replace?: boolean }) => void;
}

const SelectionContext = createContext<Selection | null>(null);

function idFromHash(hash: string): string | null {
  if (!hash.startsWith(PREFIX)) return null;
  const id = hash.slice(PREFIX.length);
  return id ? decodeURIComponent(id) : null;
}

function hashFor(id: string | null): string {
  return id ? `${PREFIX}${encodeURIComponent(id)}` : '#/sessions';
}

export function SelectionProvider({ children }: { children: ReactNode }) {
  const [selectedId, setSelectedId] = useState<string | null>(() => idFromHash(window.location.hash));

  useEffect(() => {
    const onHashChange = () => {
      const id = idFromHash(window.location.hash);
      if (id) {
        setSelectedId(id);
      } else if (window.location.hash === '#/sessions') {
        // The rail's Sessions button writes #/sessions and drops the id: keep the current selection in the URL.
        setSelectedId((current) => {
          if (current) window.history.replaceState(null, '', hashFor(current));
          return current;
        });
      }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const select = useCallback((id: string | null, options: { replace?: boolean } = {}) => {
    setSelectedId(id);
    const next = hashFor(id);
    if (window.location.hash === next) return;
    if (options.replace) window.history.replaceState(null, '', next);
    else window.location.hash = next.slice(1);
  }, []);

  const value = useMemo(() => ({ selectedId, select }), [selectedId, select]);
  return <SelectionContext.Provider value={value}>{children}</SelectionContext.Provider>;
}

/** The selected session's composite id (or null) and a setter. Must be used inside SelectionProvider. */
export function useSelection(): Selection {
  const value = useContext(SelectionContext);
  if (!value) throw new Error('useSelection must be used inside SelectionProvider');
  return value;
}
