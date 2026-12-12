// View bodies. To add a view: (1) add its id to VIEW_IDS in useView.ts, (2) give it a rail button in components/IconRail.tsx,
// (3) add its component to VIEW_BODY (large views go in src/<name>/).
import type { ComponentType } from 'react';
import { LinksView } from '../links/LinksView';
import { NotesView } from '../notes/NotesView';
import { SessionView } from '../session/SessionDetail';
import { SettingsView } from '../settings/SettingsView';
import { UsageView } from '../usage/UsageView';
import type { View } from './useView';

/** Body of each view, rendered in the main column. */
export const VIEW_BODY: Record<View, ComponentType> = {
  sessions: SessionView,
  usage: UsageView,
  links: LinksView,
  settings: SettingsView,
  notes: NotesView,
};
