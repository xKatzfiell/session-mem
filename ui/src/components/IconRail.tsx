import { VIEWS } from '../app/views';
import type { View } from '../app/useView';
import { IconButton } from './ui';
import { IconSidebar } from './icons';

interface IconRailProps {
  view: View;
  onView: (view: View) => void;
  sidebarHidden: boolean;
  onToggleSidebar: () => void;
}

/** Leftmost column: app mark, view switcher, and the sidebar toggle (always visible, so a hidden sidebar can come back). */
export function IconRail({ view, onView, sidebarHidden, onToggleSidebar }: IconRailProps) {
  const toggleLabel = sidebarHidden ? 'Show sessions (Cmd+B)' : 'Hide sessions (Cmd+B)';
  return (
    <nav aria-label="Main" className="flex w-14 shrink-0 flex-col items-center gap-2 border-r border-hairline bg-frame py-3">
      <div aria-hidden="true" className="mb-2 flex size-8 items-center justify-center rounded-md bg-canvas text-11 font-bold text-accent">
        SM
      </div>
      <IconButton
        label={toggleLabel}
        aria-expanded={!sidebarHidden}
        aria-controls="session-sidebar"
        onClick={onToggleSidebar}
      >
        <IconSidebar />
      </IconButton>
      <div className="mt-2 flex flex-col items-center gap-2">
        {VIEWS.map(({ id, label, Icon }) => {
          const current = id === view;
          return (
            <IconButton
              key={id}
              label={label}
              aria-current={current ? 'page' : undefined}
              onClick={() => onView(id)}
              className={current ? 'bg-active text-primary' : undefined}
            >
              <Icon />
            </IconButton>
          );
        })}
      </div>
    </nav>
  );
}
