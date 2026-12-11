// Sidebar state that more than one view needs: the session list (one request, shared by the sidebar and the
// detail), the agent filter, the mobile drawer, and the hidden-sessions dialog (opened from the sidebar or the rail).
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useSessions, type AITool, type Resource, type SessionsListDTO } from '../api';
import { HiddenDialog } from '../sidebar/HiddenDialog';

export const COMPACT_QUERY = '(max-width: 860px)';

/** True at the mobile breakpoint, where the sidebar is a drawer. */
export function useCompact(): boolean {
  return useSyncExternalStore(
    (notify) => {
      const media = window.matchMedia(COMPACT_QUERY);
      media.addEventListener('change', notify);
      return () => media.removeEventListener('change', notify);
    },
    () => window.matchMedia(COMPACT_QUERY).matches,
  );
}

interface SidebarState {
  list: Resource<SessionsListDTO>;
  tool: AITool | '';
  setTool: (tool: AITool | '') => void;
  compact: boolean;
  drawerOpen: boolean;
  /** Opens the mobile drawer and remembers what had focus, so closing returns focus there. */
  openDrawer: () => void;
  closeDrawer: () => void;
  openHidden: () => void;
}

const SidebarContext = createContext<SidebarState | null>(null);

export function SidebarProvider({ children }: { children: ReactNode }) {
  const [tool, setTool] = useState<AITool | ''>('');
  const list = useSessions({ tool });
  const compact = useCompact();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [hiddenOpen, setHiddenOpen] = useState(false);
  // A ref mirrors the state so the callbacks below can read it without being re-created.
  const drawerRef = useRef(false);
  const opener = useRef<HTMLElement | null>(null);

  const setDrawer = useCallback((open: boolean) => {
    drawerRef.current = open;
    setDrawerOpen(open);
  }, []);

  const openDrawer = useCallback(() => {
    if (drawerRef.current) return;
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setDrawer(true);
  }, [setDrawer]);

  const closeDrawer = useCallback(() => {
    if (!drawerRef.current) return;
    setDrawer(false);
    const el = opener.current;
    opener.current = null;
    if (el?.isConnected) el.focus();
  }, [setDrawer]);

  // Back on a wide window the drawer is not shown, so it must not stay "open" in state.
  useEffect(() => {
    if (!compact) setDrawer(false);
  }, [compact, setDrawer]);

  const openHidden = useCallback(() => setHiddenOpen(true), []);
  const reload = list.reload;

  const value = useMemo<SidebarState>(
    () => ({ list, tool, setTool, compact, drawerOpen, openDrawer, closeDrawer, openHidden }),
    [list, tool, compact, drawerOpen, openDrawer, closeDrawer, openHidden],
  );

  return (
    <SidebarContext.Provider value={value}>
      {children}
      {/* Rendered here, not in the sidebar, so it opens even when the sidebar is hidden. */}
      <HiddenDialog open={hiddenOpen} onClose={() => setHiddenOpen(false)} onChanged={reload} />
    </SidebarContext.Provider>
  );
}

export function useSidebar(): SidebarState {
  const value = useContext(SidebarContext);
  if (!value) throw new Error('useSidebar must be used inside SidebarProvider');
  return value;
}
