// Settings sections, the row model that search filters, and the `#/settings/<section>` route.
import type { ReactNode } from 'react';
import { useSyncExternalStore } from 'react';

export const SECTION_IDS = ['general', 'agents', 'privacy', 'mcp', 'about'] as const;
export type SectionId = (typeof SECTION_IDS)[number];

/** Nav layout: `group` is the small heading above a block of items (none for the first and the last). */
export const SECTIONS: ReadonlyArray<{ id: SectionId; label: string; group?: string }> = [
  { id: 'general', label: 'General' },
  { id: 'agents', label: 'Agents', group: 'Agents' },
  { id: 'privacy', label: 'Privacy', group: 'Data' },
  { id: 'mcp', label: 'MCP & hooks', group: 'Data' },
  { id: 'about', label: 'About' },
];

export function sectionLabel(id: SectionId): string {
  return SECTIONS.find((s) => s.id === id)?.label ?? id;
}

/** One settings row. `control` gets the id of the row title, so a switch is labelled by it. */
export interface SettingItem {
  id: string;
  title: string;
  description?: string;
  icon?: ReactNode;
  control?: (labelledBy: string) => ReactNode;
  /** Full-width content under the description (a command with a copy button). */
  body?: ReactNode;
}

/** A grouped card. `title` is the sub-heading above it; `help` is a paragraph shown above the card (not while searching). */
export interface SettingCard {
  id: string;
  title?: string;
  help?: string;
  items: SettingItem[];
}

/** Case-insensitive substring match on the row title and description. */
export function matchesQuery(item: SettingItem, query: string): boolean {
  if (!query) return true;
  return `${item.title} ${item.description ?? ''}`.toLowerCase().includes(query);
}

export function parseSection(hash: string): SectionId {
  const part = hash.replace(/^#\/?/, '').split('/')[1] ?? '';
  return (SECTION_IDS as readonly string[]).includes(part) ? (part as SectionId) : 'general';
}

/** Current section from the hash. Unknown or missing sections fall back to General. */
export function useSettingsSection(): SectionId {
  const hash = useSyncExternalStore(
    (notify) => {
      window.addEventListener('hashchange', notify);
      return () => window.removeEventListener('hashchange', notify);
    },
    () => window.location.hash,
  );
  return parseSection(hash);
}
