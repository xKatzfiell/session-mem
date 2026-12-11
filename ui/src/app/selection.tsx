// Selected session, kept in the URL hash (#/sessions/<id>) so reload and back/forward work.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

export interface Selection {
  selectedId: string | null;
  select: (id: string | null) => void;
}

const SelectionContext = createContext<Selection | null>(null);

function readHash(): string | null {
  const match = window.location.hash.match(/^#\/sessions\/(.+)$/);
  return match ? decodeURIComponent(match[1]) : null;
}

export function SelectionProvider({ children }: { children: ReactNode }) {
  // Read synchronously from the hash, so the first render already knows the selection (no flash).
  const [selectedId, setSelectedId] = useState<string | null>(readHash);

  useEffect(() => {
    const onHashChange = () => setSelectedId(readHash());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const select = useCallback((id: string | null) => {
    window.location.hash = id === null ? '/sessions' : `/sessions/${encodeURIComponent(id)}`;
    setSelectedId(id);
  }, []);

  const value = useMemo(() => ({ selectedId, select }), [selectedId, select]);
  return <SelectionContext.Provider value={value}>{children}</SelectionContext.Provider>;
}

export function useSelection(): Selection {
  const value = useContext(SelectionContext);
  if (!value) throw new Error('useSelection must be used inside SelectionProvider');
  return value;
}
