import { useEffect, type CSSProperties } from 'react';
import { SelectionProvider } from './app/selection';
import { SidebarProvider, useSidebar } from './app/sidebarContext';
import { useSidebarHidden } from './app/useSidebarHidden';
import { useSidebarWidth } from './app/sidebarWidth';
import { useView, type View } from './app/useView';
import { VIEW_BODY } from './app/views';
import { UpdateNotice } from './app/update';
import { IconRail } from './components/IconRail';
import { SessionSidebar } from './components/SessionSidebar';
import { SidebarResizer } from './components/SidebarResizer';
import { TokenDialog } from './components/TokenDialog';
import { ToastProvider } from './components/ui';
import { useThemeSync } from './theme';

/** rail | sidebar | main. The sidebar is optional (Cmd+B) and a drawer on phones; the view decides what main shows. */
export function App() {
  return (
    <ToastProvider>
      <SelectionProvider>
        <SidebarProvider>
          <Shell />
        </SidebarProvider>
      </SelectionProvider>
      <TokenDialog />
    </ToastProvider>
  );
}

function Shell() {
  const [view, setView] = useView();
  const [sidebarHidden, toggleSidebar] = useSidebarHidden();
  const [sidebarWidth, setSidebarWidth] = useSidebarWidth();
  const { compact, drawerOpen, openDrawer, closeDrawer } = useSidebar();
  useThemeSync();
  const Body = VIEW_BODY[view];

  // Rail and other navigation: Sessions opens the drawer on phones, any other view closes it (legacy parity).
  const go = (next: View) => {
    if (next === 'sessions' && compact) openDrawer();
    else closeDrawer();
    setView(next);
  };

  // Escape leaves Usage, Settings and Links for Sessions, as the legacy UI does. Dialogs handle their own Escape.
  useEffect(() => {
    if (view === 'sessions') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open]')) return;
      go('sessions');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  return (
    <div className="flex h-dvh overflow-hidden bg-frame" style={{ '--sidebar-w': `${sidebarWidth}px` } as CSSProperties}>
      <UpdateNotice />
      <IconRail view={view} onView={go} sidebarHidden={sidebarHidden} onToggleSidebar={toggleSidebar} />
      {/* On phones the sidebar stays mounted (search and scroll survive) and slides in as a drawer.
          On wider screens Settings brings its own section list in the sidebar's place. */}
      {(compact || view !== 'settings') && (
        // Stays mounted when hidden so it can slide out (and keep its search and scroll); the wrapper clips it. Phones use the drawer instead.
        <div inert={!compact && sidebarHidden ? true : undefined} className="flex shrink-0 overflow-hidden max-[860px]:contents">
          <div className={`flex transition-[margin-left] duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] ${!compact && sidebarHidden ? '-ml-(--sidebar-w)' : ''}`}>
            <SessionSidebar />
          </div>
        </div>
      )}
      {!compact && !sidebarHidden && view !== 'settings' && <SidebarResizer width={sidebarWidth} onWidth={setSidebarWidth} />}
      {compact && drawerOpen && <div aria-hidden="true" onClick={closeDrawer} className="fixed inset-0 z-[80] bg-black/50" />}
      <main className="flex min-w-0 flex-1 flex-col bg-canvas">
        {/* Only the content fades in; main keeps its background so the darker frame never shows through. */}
        <div key={view} className="flex min-h-0 flex-1 animate-enter flex-col">
          <Body />
        </div>
      </main>
    </div>
  );
}

