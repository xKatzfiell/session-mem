// View bodies. To add a view: (1) add its id to VIEW_IDS in useView.ts, (2) give it a rail button in components/IconRail.tsx,
// (3) replace the placeholder in VIEW_BODY with the real component (large views go in src/<name>/).
import type { ComponentType } from 'react';
import { EmptyState } from '../components/ui';
import { LinksView } from '../links/LinksView';
import { SettingsView } from '../settings/SettingsView';
import { UsageView } from '../usage/UsageView';
import type { View } from './useView';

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
  sessions: () => <Placeholder title="Sessions" />,
  usage: UsageView,
  links: LinksView,
  settings: SettingsView,
};
