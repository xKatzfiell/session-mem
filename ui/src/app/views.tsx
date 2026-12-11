// View registry. To add a view: (1) add its id to VIEW_IDS in useView.ts, (2) add an entry to VIEWS here
// with its rail icon, (3) replace the placeholder body in VIEW_BODY with the real component.
import type { ComponentType } from 'react';
import { EmptyState } from '../components/ui';
import { IconLinks, IconSessions, IconSettings, IconUsage } from '../components/icons';
import { SessionView } from '../session/SessionDetail';
import type { View } from './useView';

export const VIEWS: ReadonlyArray<{ id: View; label: string; Icon: ComponentType }> = [
  { id: 'sessions', label: 'Sessions', Icon: IconSessions },
  { id: 'usage', label: 'Usage', Icon: IconUsage },
  { id: 'links', label: 'Links', Icon: IconLinks },
  { id: 'settings', label: 'Settings', Icon: IconSettings },
];

function Placeholder({ title }: { title: string }) {
  return (
    <div className="flex flex-1 flex-col">
      <header className="flex h-12 items-center border-b border-hairline px-6">
        <h1 className="text-14 font-semibold">{title}</h1>
      </header>
      <EmptyState title="Coming in the next phase" description="Still served by the legacy UI at /." />
    </div>
  );
}

/** Body of each view, rendered in the main column. */
export const VIEW_BODY: Record<View, ComponentType> = {
  sessions: SessionView,
  usage: () => <Placeholder title="Usage" />,
  links: () => <Placeholder title="Links" />,
  settings: () => <Placeholder title="Settings" />,
};
