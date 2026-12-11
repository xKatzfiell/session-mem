import type { MouseEvent } from 'react';
import { Button, EmptyState, Skeleton } from '../components/ui';
import { ChevronGlyph, PinGlyph } from './icons';
import { SessionRow, type RowData } from './SessionRow';

export interface Section {
  name: string;
  items: RowData[];
}

interface SessionListProps {
  /** Shows the error text when nothing is loaded yet. */
  error: string | null;
  /** False until the first list response, so nothing like "0 sessions" flashes. */
  loaded: boolean;
  /** Skeleton only after a slow load (the parent decides). */
  showSkeleton: boolean;
  /** Set while a search is active. Null while its first response is pending. */
  query: string;
  hits: RowData[] | null;
  sections: Section[];
  /** Filter in effect (agent id) or ''. */
  tool: string;
  onClear: () => void;
  selectedId: string | null;
  bulk: boolean;
  bulkSelected: Set<string>;
  collapsed: Set<string>;
  onToggleGroup: (name: string) => void;
  onOpen: (id: string, event: MouseEvent) => void;
  onPin: (id: string, pinned: boolean) => void;
  onHide: (id: string) => void;
  onDelete: (id: string) => void;
  /** The row whose swipe actions are open, or null. */
  swipeId: string | null;
  /** Called with open=false to close the row (or with true to open it). */
  onSwipe: (id: string, open: boolean) => void;
}

function Skeletons() {
  return (
    <div aria-busy="true" className="flex flex-col gap-3 px-2 py-2">
      <Skeleton className="h-9 w-full" />
      <Skeleton className="h-9 w-full" />
      <Skeleton className="h-9 w-4/5" />
    </div>
  );
}

/** The sidebar body: search results when a query is active, otherwise date groups that collapse. */
export function SessionList(props: SessionListProps) {
  const { error, loaded, showSkeleton, query, hits, sections, tool, onClear, collapsed, onToggleGroup } = props;
  const rowProps = (item: RowData) => ({
    item,
    selected: !props.bulk && item.id === props.selectedId,
    bulk: props.bulk,
    checked: props.bulkSelected.has(item.id),
    swipeOpen: !props.bulk && props.swipeId === item.id,
    onSwipeChange: (open: boolean) => props.onSwipe(item.id, open),
    onOpen: (event: MouseEvent) => props.onOpen(item.id, event),
    onPin: () => props.onPin(item.id, !item.isPinned),
    onHide: () => props.onHide(item.id),
    onDelete: () => props.onDelete(item.id),
  });

  if (!loaded && !query) return showSkeleton ? <Skeletons /> : null;

  if (error && (query ? !hits : sections.length === 0)) {
    return (
      <p role="alert" className="px-2 py-4 text-13 text-danger">
        {error}
      </p>
    );
  }

  if (query) {
    if (!hits) return showSkeleton ? <Skeletons /> : null;
    if (hits.length === 0) {
      return (
        <EmptyState
          title={`No matches for “${query}”`}
          action={
            <Button size="sm" onClick={onClear}>
              Clear search
            </Button>
          }
        />
      );
    }
    return (
      <section aria-label="Search results" className="mb-3">
        <h3 className="flex items-baseline justify-between px-2 pb-1 pt-2 text-11 font-medium uppercase tracking-wide text-tertiary">
          <span>Search results</span>
          <span className="tabular-nums">{hits.length}</span>
        </h3>
        <ul>
          {hits.map((item) => (
            <SessionRow key={item.id} {...rowProps(item)} />
          ))}
        </ul>
      </section>
    );
  }

  if (sections.length === 0) {
    return tool ? (
      <EmptyState
        title="No sessions for this agent"
        action={
          <Button size="sm" onClick={onClear}>
            Show all agents
          </Button>
        }
      />
    ) : (
      <EmptyState title="No sessions yet" />
    );
  }

  return (
    <>
      {sections.map(({ name, items }) => {
        const open = !collapsed.has(name);
        const bodyId = `session-group-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
        return (
          <section key={name} className="mb-3">
            <button
              type="button"
              aria-expanded={open}
              aria-controls={bodyId}
              onClick={() => onToggleGroup(name)}
              className="flex w-full cursor-pointer items-center gap-1.5 rounded-sm px-2 pb-1 pt-2 text-11 font-medium uppercase tracking-wide text-tertiary hover:text-primary"
            >
              <ChevronGlyph open={open} />
              {name === 'Pinned' && <PinGlyph />}
              <span className="flex-1 text-left">{name}</span>
              <span className="tabular-nums">{items.length}</span>
            </button>
            <ul id={bodyId} hidden={!open}>
              {open && items.map((item) => <SessionRow key={item.id} {...rowProps(item)} />)}
            </ul>
          </section>
        );
      })}
    </>
  );
}
