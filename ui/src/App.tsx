import { SelectionProvider } from './app/selection';
import { useSidebarHidden } from './app/useSidebarHidden';
import { useView } from './app/useView';
import { VIEW_BODY } from './app/views';
import { IconRail } from './components/IconRail';
import { SessionSidebar } from './components/SessionSidebar';
import { ToastProvider } from './components/ui';
import { useThemeSync } from './theme';

/** rail | sidebar | main. The sidebar is optional (Cmd+B); the view decides what main shows. */
export function App() {
  const [view, setView] = useView();
  const [sidebarHidden, toggleSidebar] = useSidebarHidden();
  useThemeSync();
  const Body = VIEW_BODY[view];

  return (
    <ToastProvider>
      <SelectionProvider>
        <div className="flex h-dvh overflow-hidden bg-frame">
          <IconRail view={view} onView={setView} sidebarHidden={sidebarHidden} onToggleSidebar={toggleSidebar} />
          {!sidebarHidden && <SessionSidebar />}
          <main className="flex min-w-0 flex-1 flex-col bg-canvas">
            <Body />
          </main>
        </div>
      </SelectionProvider>
    </ToastProvider>
  );
}
