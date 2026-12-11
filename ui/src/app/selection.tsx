import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

// The selected session lives in the hash (#/sessions/<id>), so a reload or a shared link reopens it.
const PREFIX = '#/sessions/';

export interface Selection {
  selectedId: string | null;
  /** Opens a session (composite id). Pass null to clear. */
  select: (id: string | null) => void;
}

function idFromHash(): string | null {
  const hash = window.location.hash;
  if (!hash.startsWith(PREFIX)) return null;
  try {
    return decodeURIComponent(hash.slice(PREFIX.length)) || null;
  } catch {
    return null;
  }
}

const SelectionContext = createContext<Selection | null>(null);

export function SelectionProvider({ children }: { children: ReactNode }) {
  const [selectedId, setSelectedId] = useState<string | null>(idFromHash);

  useEffect(() => {
    const onHashChange = () => setSelectedId(idFromHash());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const select = useCallback((id: string | null) => {
    window.location.hash = id === null ? '#/sessions' : `${PREFIX}${encodeURIComponent(id)}`;
  }, []);

  const value = useMemo(() => ({ selectedId, select }), [selectedId, select]);
  return <SelectionContext.Provider value={value}>{children}</SelectionContext.Provider>;
}

export function useSelection(): Selection {
  const value = useContext(SelectionContext);
  if (!value) throw new Error('useSelection must be used inside SelectionProvider');
  return value;
}
