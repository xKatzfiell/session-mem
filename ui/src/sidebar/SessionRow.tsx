import type { MouseEvent, ReactNode } from 'react';
import { AgentIcon } from '../components/AgentIcon';
import { IconButton, Menu } from '../components/ui';
import { CheckGlyph, MoreGlyph, PinGlyph } from './icons';
import { ageLabel, folderLabel } from './format';

/** What a row shows. Built from a session summary, or from a search hit merged with its summary. */
export interface RowData {
  id: string;
  title: string;
  tool: string;
  toolName: string;
  cwdShort: string;
  messageCount: number;
  modifiedIso: string;
  isPinned: boolean;
  canDelete: boolean;
  /** Search results only. */
  snippet?: string;
  query?: string;
}

interface SessionRowProps {
  item: RowData;
  selected: boolean;
  bulk: boolean;
  checked: boolean;
  onOpen: (event: MouseEvent) => void;
  onPin: () => void;
  onHide: () => void;
  onDelete: () => void;
}

/** Splits text on the query and wraps the matches in <mark>. Plain React nodes, so no HTML is injected. */
function highlight(text: string, query: string | undefined): ReactNode {
  if (!query) return text;
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.split(new RegExp(`(${escaped})`, 'gi')).map((part, i) =>
    i % 2 === 1 ? (
      <mark key={i} className="rounded-xs bg-accent/20 text-primary">
        {part}
      </mark>
    ) : (
      part
    ),
  );
}

/** One session in the sidebar. Click selects it (or toggles it in bulk mode). Pin and More appear on hover or focus. */
export function SessionRow({ item, selected, bulk, checked, onOpen, onPin, onHide, onDelete }: SessionRowProps) {
  const folder = item.cwdShort ? folderLabel(item.cwdShort) : '';
  const age = ageLabel(item.modifiedIso);
  const rowClass = selected || checked ? 'bg-active' : 'hover:bg-subtle';

  return (
    <li className={`group relative flex min-w-0 items-center rounded-md ${rowClass}`}>
      <button
        type="button"
        data-row-id={item.id}
        onClick={onOpen}
        aria-pressed={bulk ? checked : undefined}
        aria-current={!bulk && selected ? 'true' : undefined}
        className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 rounded-md px-2 py-2 text-left"
      >
        <span className="mt-0.5 flex shrink-0 items-center">
          {bulk ? (
            <span
              className={`flex size-4 items-center justify-center rounded-xs border ${checked ? 'border-accent bg-accent text-canvas' : 'border-strong'}`}
            >
              {checked && <CheckGlyph />}
            </span>
          ) : (
            <AgentIcon tool={item.tool} size={14} />
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span className="block min-w-0 flex-1 truncate text-13 text-primary">{item.title || 'Untitled session'}</span>
            {age && <span className="shrink-0 text-11 tabular-nums text-tertiary">{age}</span>}
          </span>
          <span className="flex min-w-0 items-center gap-1.5 text-12 text-tertiary">
            <span className="shrink-0">{item.toolName || item.tool}</span>
            {folder && (
              <>
                <span aria-hidden="true">·</span>
                <span className="min-w-0 truncate" title={item.cwdShort}>
                  {folder}
                </span>
              </>
            )}
            {item.messageCount > 0 && <span className="ml-auto shrink-0 tabular-nums">{item.messageCount}</span>}
          </span>
          {item.snippet && <span className="mt-1 line-clamp-2 text-12 text-secondary">{highlight(item.snippet, item.query)}</span>}
        </span>
      </button>
      {!bulk && (
        <div
          // Overlaid on the row's right edge, so hidden actions take no width from the title and meta (the Pinned group already shows pinning).
          className={`pointer-events-none absolute top-1 right-1 flex items-center gap-0.5 rounded-md opacity-0 transition-opacity duration-fast group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 has-[[aria-expanded=true]]:pointer-events-auto has-[[aria-expanded=true]]:opacity-100 ${selected || checked ? 'bg-active' : 'bg-subtle'}`}
        >
          <IconButton
            size="sm"
            label={item.isPinned ? 'Unpin' : 'Pin'}
            aria-pressed={item.isPinned}
            onClick={onPin}
            className={item.isPinned ? 'text-accent' : undefined}
          >
            <PinGlyph />
          </IconButton>
          <Menu
            label={`More actions for ${item.title || 'session'}`}
            items={[
              { id: 'hide', label: 'Hide', onSelect: onHide },
              ...(item.canDelete
                ? [
                    {
                      id: 'delete',
                      label: 'Move to Trash',
                      onSelect: onDelete,
                      danger: true,
                    },
                  ]
                : []),
            ]}
          >
            <MoreGlyph />
          </Menu>
        </div>
      )}
    </li>
  );
}
