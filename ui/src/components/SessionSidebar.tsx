import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { readPaths, useSearch, type AITool, type SearchHitDTO, type SearchResponseDTO, type SessionSummaryDTO, type SessionsListDTO } from '../api';
import { request } from '../api/client';
import { useSelection } from '../app/selection';
import { useSidebar } from '../app/sidebarContext';
import { groupSessions } from '../sessions/groupSessions';
import { Button, IconButton, useToast } from './ui';
import { LiveIndicator } from './LiveIndicator';
import { AgentChips } from '../sidebar/AgentChips';
import { BulkBar } from '../sidebar/BulkBar';
import { SearchBox } from '../sidebar/SearchBox';
import { SessionList, type Section } from '../sidebar/SessionList';
import type { RowData } from '../sidebar/SessionRow';
import { HiddenGlyph, RefreshGlyph, SelectGlyph } from '../sidebar/icons';
import { useSidebarActions } from '../sidebar/useSidebarActions';
import { useCollapsedGroups, useDebounced, useDelayedFlag } from '../sidebar/useSidebarState';

const PAGE = 100;
const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

const toRow = (s: SessionSummaryDTO): RowData => ({
  id: s.id,
  title: s.title,
  tool: s.tool,
  toolName: s.toolName,
  cwdShort: s.cwdShort,
  messageCount: s.messageCount,
  modifiedIso: s.modifiedIso,
  createdIso: s.createdIso,
  isPinned: s.isPinned,
  canDelete: s.canDelete,
});

/** A search hit, with pin and delete state taken from the session list (hits do not carry them). */
function hitRow(hit: SearchHitDTO, known: Map<string, SessionSummaryDTO>, query: string): RowData {
  const s = known.get(hit.id);
  return {
    id: hit.id,
    title: hit.title,
    tool: hit.tool,
    toolName: hit.toolName,
    cwdShort: hit.cwdShort,
    messageCount: hit.messageCount,
    modifiedIso: hit.modifiedIso,
    createdIso: s?.createdIso,
    isPinned: s?.isPinned ?? false,
    canDelete: s?.canDelete ?? true,
    snippet: hit.snippet,
    query,
  };
}

// Auto-select on first load only where the legacy UI did: the sessions view with nothing selected, on a wide window.
const ON_SESSIONS_VIEW = /^(#\/?(sessions)?\/?)?$/;

/**
 * Session list sidebar: search, agent filter, date groups, row actions, multi-select and hidden sessions.
 * On phones (<=860px) it is a drawer: closed by default, opened from the header or the rail.
 */
export function SessionSidebar() {
  const { selectedId, select } = useSelection();
  const { list, tool, setTool, compact, drawerOpen, openDrawer, closeDrawer, openHidden } = useSidebar();
  const toast = useToast();
  const [input, setInput] = useState('');
  const query = useDebounced(input.trim(), 180);
  const [collapsed, toggleGroup] = useCollapsedGroups();
  const [bulk, setBulk] = useState(false);
  // One row at a time can show its swipe actions. Cleared by outside taps, scrolling, Escape, and picking a row.
  const [swipeId, setSwipeId] = useState<string | null>(null);
  const [checked, setChecked] = useState<Set<string>>(() => new Set());
  const anchor = useRef<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const asideRef = useRef<HTMLElement>(null);
  const autoSelected = useRef(false);

  const sessions = list.data?.sessions ?? null;
  const known = useMemo(() => new Map((sessions ?? []).map((s) => [s.id, s])), [sessions]);

  // Search pages: the first page comes from useSearch, Load more appends pages for the same query and agent.
  const search = useSearch({ q: query, tool, limit: PAGE });
  const searchKey = `${query}\u0000${tool}`;
  const [paged, setPaged] = useState<{ key: string; hits: SearchHitDTO[] } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const allHits = [...(search.data?.hits ?? []), ...(paged?.key === searchKey ? paged.hits : [])];
  const matchTotal = Math.max(search.data?.total ?? 0, allHits.length);

  const sections: Section[] = useMemo(
    () => (sessions ? groupSessions(sessions).map(([name, items]) => ({ name, items: items.map(toRow) })) : []),
    [sessions],
  );
  const hits = query && search.data ? allHits.map((hit) => hitRow(hit, known, query)) : null;
  const visibleIds = hits
    ? hits.map((row) => row.id)
    : sections.filter((s) => !collapsed.has(s.name)).flatMap((s) => s.items.map((row) => row.id));

  // Skeleton only after a slow first load; a fast load never shows one.
  const waiting = query ? !search.data && search.loading : !sessions && list.loading;
  const showSkeleton = useDelayedFlag(waiting, 250);
  const error = query ? (search.data ? null : search.error) : sessions ? null : list.error;

  const loadMore = async () => {
    if (!query || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await request<SearchResponseDTO>(readPaths.search({ q: query, tool, limit: PAGE, offset: allHits.length }));
      // A stale response carries the old key, so it never shows up for a newer query.
      setPaged((prev) => ({ key: searchKey, hits: [...(prev?.key === searchKey ? prev.hits : []), ...res.hits] }));
    } catch {
      toast('Could not load more results', 'error');
    } finally {
      setLoadingMore(false);
    }
  };

  // Hidden or deleted sessions leave the selection; an emptied multi-select closes.
  const removed = (ids: string[]) => {
    if (selectedId && ids.includes(selectedId)) select(null);
    const rest = [...checked].filter((id) => !ids.includes(id));
    if (rest.length === 0 && bulk) exitBulk();
    else setChecked(new Set(rest));
  };
  // deleteMovesToTrash is sent by the worker with the list (false on Windows, where delete is permanent).
  const trash = (list.data as (SessionsListDTO & { deleteMovesToTrash?: boolean }) | null)?.deleteMovesToTrash ?? true;
  const actions = useSidebarActions(known, removed, trash);

  // First load: select the first session, as the legacy UI does, unless the URL already picked one.
  useEffect(() => {
    if (autoSelected.current || !sessions) return;
    autoSelected.current = true;
    const first = sessions[0];
    if (selectedId || !first || window.innerWidth <= 860 || !ON_SESSIONS_VIEW.test(window.location.hash)) return;
    select(first.id, { replace: true });
  }, [sessions, selectedId, select]);

  useEffect(() => {
    if (!swipeId) return;
    const onDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest(`[data-swipe-row="${CSS.escape(swipeId)}"]`)) return;
      setSwipeId(null);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [swipeId]);

  // The drawer moves focus to search when it opens (legacy parity).
  useEffect(() => {
    if (compact && drawerOpen) searchRef.current?.focus();
  }, [compact, drawerOpen]);

  const toggleRow = (id: string, shift: boolean) => {
    setChecked((prev) => {
      const next = new Set(prev);
      const from = anchor.current ? visibleIds.indexOf(anchor.current) : -1;
      const to = visibleIds.indexOf(id);
      if (shift && from !== -1 && to !== -1) {
        for (const rowId of visibleIds.slice(Math.min(from, to), Math.max(from, to) + 1)) next.add(rowId);
      } else if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
    anchor.current = id;
  };

  const enterBulk = (ids: string[]) => {
    setBulk(true);
    setChecked(new Set(ids));
    anchor.current = null;
  };
  const exitBulk = () => {
    setBulk(false);
    setChecked(new Set());
    anchor.current = null;
  };
  const allVisibleChecked = visibleIds.length > 0 && visibleIds.every((id) => checked.has(id));

  // Picking a session on a phone closes the drawer, as in the legacy UI.
  const pick = (id: string) => {
    setSwipeId(null);
    select(id);
    if (compact) closeDrawer();
  };

  const openRow = (id: string, event: MouseEvent) => {
    if (bulk) toggleRow(id, event.shiftKey);
    else pick(id);
  };

  const clearSearch = () => {
    setInput('');
    searchRef.current?.focus();
  };

  const moveSelection = (step: 1 | -1) => {
    if (visibleIds.length === 0) return;
    const index = selectedId ? visibleIds.indexOf(selectedId) : -1;
    const next = index === -1 ? (step === 1 ? 0 : visibleIds.length - 1) : (index + step + visibleIds.length) % visibleIds.length;
    const id = visibleIds[next];
    if (!id) return;
    pick(id);
    document.querySelector<HTMLElement>(`[data-row-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' });
  };

  // Tab stays inside the open drawer (legacy parity: focus wraps from last to first and back).
  const trapTab = (event: KeyboardEvent) => {
    const aside = asideRef.current;
    if (!aside) return;
    const items = Array.from(aside.querySelectorAll<HTMLElement>(FOCUSABLE));
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    const outside = !aside.contains(active);
    if (event.shiftKey ? active === first || outside : active === last || outside) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  };

  // Keyboard: / and Cmd/Ctrl+K focus search (opening the drawer first on phones), arrows move through rows,
  // Cmd+A selects all (legacy parity). Escape closes the drawer when there is nothing else for it to do.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || document.querySelector('dialog[open]')) return;
      if (event.key === 'Tab' && compact && drawerOpen) {
        trapTab(event);
        return;
      }
      const target = event.target as HTMLElement | null;
      const inField = !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      const key = event.key.toLowerCase();
      const focusSearch = (selectText: boolean) => {
        event.preventDefault();
        if (compact && !drawerOpen) {
          openDrawer();
          return;
        }
        searchRef.current?.focus();
        if (selectText) searchRef.current?.select();
      };
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && key === 'k') {
        focusSearch(true);
        return;
      }
      if (inField) {
        if (event.key === 'Escape' && target === searchRef.current) {
          if (input) setInput('');
          else if (compact && drawerOpen) closeDrawer();
          else searchRef.current?.blur();
        }
        return;
      }
      if (event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey) {
        focusSearch(false);
      } else if ((event.metaKey || event.ctrlKey) && key === 'a' && visibleIds.length > 0) {
        event.preventDefault();
        enterBulk(visibleIds);
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        moveSelection(event.key === 'ArrowDown' ? 1 : -1);
      } else if (event.key === 'Escape') {
        if (swipeId) setSwipeId(null);
        else if (compact && drawerOpen) closeDrawer();
        else if (bulk) exitBulk();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  const hitCount = hits?.length ?? 0;
  const countLabel = hits
    ? hitCount < matchTotal
      ? `Showing ${hitCount} of ${matchTotal}`
      : `${hitCount} search match${hitCount === 1 ? '' : 'es'}`
    : sessions
      ? `${sessions.length} session${sessions.length === 1 ? '' : 's'}`
      : '';
  const hiddenCount = list.data?.hiddenCount ?? 0;
  const deletable = [...checked].filter((id) => known.get(id)?.canDelete !== false).length;

  return (
    <aside
      ref={asideRef}
      id="session-sidebar"
      aria-label="Sessions"
      inert={compact && !drawerOpen ? true : undefined}
      className={`flex w-(--sidebar-w) shrink-0 flex-col border-r border-hairline bg-surface max-[860px]:fixed max-[860px]:inset-y-0 max-[860px]:left-0 max-[860px]:z-[90] max-[860px]:w-[min(320px,86vw)] max-[860px]:shadow-popover max-[860px]:transition-transform max-[860px]:duration-base max-[860px]:ease-openbot ${drawerOpen ? 'max-[860px]:translate-x-0' : 'max-[860px]:-translate-x-full'}`}
    >
      <header className="flex flex-col gap-3 px-3 pb-3 pt-3">
        <div className="flex items-center justify-between">
          <div className="flex min-w-0 items-baseline gap-2">
            <h2 className="text-14 font-semibold">Sessions</h2>
            <LiveIndicator />
          </div>
          <div className="flex items-center gap-1">
            <IconButton
              size="sm"
              label={bulk ? 'Stop selecting' : 'Select multiple sessions'}
              aria-pressed={bulk}
              onClick={() => (bulk ? exitBulk() : enterBulk([]))}
            >
              <SelectGlyph />
            </IconButton>
            <IconButton size="sm" label="Refresh sessions" onClick={() => list.reload()}>
              <RefreshGlyph />
            </IconButton>
          </div>
        </div>
        <SearchBox value={input} onChange={setInput} onClear={clearSearch} inputRef={searchRef} />
        {sessions && <AgentChips tools={list.data?.tools ?? []} value={tool} onChange={(next) => setTool(next as AITool | '')} />}
      </header>

      <div className="flex-1 overflow-y-auto px-2 pb-3" onScroll={() => setSwipeId(null)}>
        <SessionList
          error={error}
          loaded={sessions !== null}
          showSkeleton={showSkeleton}
          query={query}
          hits={hits}
          sections={sections}
          tool={tool}
          onClear={() => {
            setInput('');
            if (!query) setTool('');
          }}
          selectedId={selectedId}
          bulk={bulk}
          bulkSelected={checked}
          collapsed={collapsed}
          onToggleGroup={toggleGroup}
          onOpen={openRow}
          onPin={(id, pinned) => void actions.pin([id], pinned)}
          onHide={(id) => void actions.hide([id])}
          onDelete={(id) => actions.askDelete([id])}
          swipeId={swipeId}
          onSwipe={(id, open) => setSwipeId((cur) => (open ? id : cur === id ? null : cur))}
        />
        {hits && hitCount < matchTotal && (
          <div className="flex justify-center pt-2">
            <Button size="sm" onClick={() => void loadMore()} disabled={loadingMore}>
              {loadingMore ? 'Loading…' : 'Load more'}
            </Button>
          </div>
        )}
      </div>

      {bulk ? (
        <BulkBar
          count={checked.size}
          allSelected={allVisibleChecked}
          deletable={deletable}
          trash={trash}
          onToggleAll={() => setChecked(allVisibleChecked ? new Set() : new Set(visibleIds))}
          onDone={exitBulk}
          onHide={() => void actions.hide([...checked])}
          onDelete={() => actions.askDelete([...checked])}
        />
      ) : (
        <footer className="flex items-center justify-between border-t border-hairline px-3 py-2 text-12 text-tertiary">
          <span className="tabular-nums">{countLabel}</span>
          <button
            type="button"
            onClick={openHidden}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-sm px-1.5 py-1 hover:bg-active hover:text-primary"
          >
            <HiddenGlyph />
            Hidden{hiddenCount > 0 ? ` (${hiddenCount})` : ''}
          </button>
        </footer>
      )}
      {actions.dialog}
    </aside>
  );
}
