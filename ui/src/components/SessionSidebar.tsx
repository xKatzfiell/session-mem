import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { useSearch, useSessions, type AITool, type SearchHitDTO, type SessionsListDTO, type SessionSummaryDTO } from '../api';
import { useSelection } from '../app/selection';
import { groupSessions } from '../sessions/groupSessions';
import { IconButton } from './ui';
import { AgentChips } from '../sidebar/AgentChips';
import { BulkBar } from '../sidebar/BulkBar';
import { HiddenDialog } from '../sidebar/HiddenDialog';
import { SearchBox } from '../sidebar/SearchBox';
import { SessionList, type Section } from '../sidebar/SessionList';
import type { RowData } from '../sidebar/SessionRow';
import { HiddenGlyph, RefreshGlyph, SelectGlyph } from '../sidebar/icons';
import { useSidebarActions } from '../sidebar/useSidebarActions';
import { useCollapsedGroups, useDebounced, useDelayedFlag } from '../sidebar/useSidebarState';

const toRow = (s: SessionSummaryDTO): RowData => ({
  id: s.id,
  title: s.title,
  tool: s.tool,
  toolName: s.toolName,
  cwdShort: s.cwdShort,
  messageCount: s.messageCount,
  modifiedIso: s.modifiedIso,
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
    isPinned: s?.isPinned ?? false,
    canDelete: s?.canDelete ?? true,
    snippet: hit.snippet,
    query,
  };
}

// Auto-select on first load only where the legacy UI did: the sessions view with nothing selected, on a wide window.
const ON_SESSIONS_VIEW = /^(#\/?(sessions)?\/?)?$/;

/** Session list sidebar: search, agent filter, date groups, row actions, multi-select and hidden sessions. */
export function SessionSidebar() {
  const { selectedId, select } = useSelection();
  const [input, setInput] = useState('');
  const query = useDebounced(input.trim(), 180);
  const [tool, setTool] = useState<AITool | ''>('');
  const [collapsed, toggleGroup] = useCollapsedGroups();
  const [hiddenOpen, setHiddenOpen] = useState(false);
  const [bulk, setBulk] = useState(false);
  const [checked, setChecked] = useState<Set<string>>(() => new Set());
  const anchor = useRef<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const autoSelected = useRef(false);

  const list = useSessions({ tool });
  const search = useSearch({ q: query, tool, limit: 100 });
  const sessions = list.data?.sessions ?? null;
  const known = useMemo(() => new Map((sessions ?? []).map((s) => [s.id, s])), [sessions]);

  const sections: Section[] = useMemo(
    () => (sessions ? groupSessions(sessions).map(([name, items]) => ({ name, items: items.map(toRow) })) : []),
    [sessions],
  );
  const hits = query && search.data ? search.data.hits.map((hit) => hitRow(hit, known, query)) : null;
  const visibleIds = hits
    ? hits.map((row) => row.id)
    : sections.filter((s) => !collapsed.has(s.name)).flatMap((s) => s.items.map((row) => row.id));

  // Skeleton only after a slow first load; a fast load never shows one.
  const waiting = query ? !search.data && search.loading : !sessions && list.loading;
  const showSkeleton = useDelayedFlag(waiting, 250);
  const error = query ? (search.data ? null : search.error) : sessions ? null : list.error;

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

  const openRow = (id: string, event: MouseEvent) => {
    if (bulk) toggleRow(id, event.shiftKey);
    else select(id);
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
    select(id);
    document.querySelector<HTMLElement>(`[data-row-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' });
  };

  // Keyboard: / and Cmd/Ctrl+K focus search, arrows move through rows, Cmd+A selects all (legacy parity).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || document.querySelector('dialog[open]')) return;
      const target = event.target as HTMLElement | null;
      const inField = !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      const key = event.key.toLowerCase();
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && key === 'k') {
        event.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
        return;
      }
      if (inField) {
        if (event.key === 'Escape' && target === searchRef.current) {
          if (input) setInput('');
          else searchRef.current?.blur();
        }
        return;
      }
      if (event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        searchRef.current?.focus();
      } else if ((event.metaKey || event.ctrlKey) && key === 'a' && visibleIds.length > 0) {
        event.preventDefault();
        enterBulk(visibleIds);
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        moveSelection(event.key === 'ArrowDown' ? 1 : -1);
      } else if (event.key === 'Escape' && bulk) {
        exitBulk();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  const countLabel = hits
    ? `${hits.length} match${hits.length === 1 ? '' : 'es'}`
    : sessions
      ? `${sessions.length} session${sessions.length === 1 ? '' : 's'}`
      : '';
  const hiddenCount = list.data?.hiddenCount ?? 0;
  const deletable = [...checked].filter((id) => known.get(id)?.canDelete !== false).length;

  return (
    <aside id="session-sidebar" aria-label="Sessions" className="flex w-72 shrink-0 flex-col border-r border-hairline bg-surface">
      <header className="flex flex-col gap-3 px-3 pb-3 pt-3">
        <div className="flex items-center justify-between">
          <h2 className="text-14 font-semibold">Sessions</h2>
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

      <div className="flex-1 overflow-y-auto px-2 pb-3">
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
        />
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
            onClick={() => setHiddenOpen(true)}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-sm px-1.5 py-1 hover:bg-active hover:text-primary"
          >
            <HiddenGlyph />
            Hidden{hiddenCount > 0 ? ` (${hiddenCount})` : ''}
          </button>
        </footer>
      )}
      {actions.dialog}
      <HiddenDialog open={hiddenOpen} onClose={() => setHiddenOpen(false)} onChanged={() => list.reload()} />
    </aside>
  );
}
