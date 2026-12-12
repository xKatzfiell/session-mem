// Session detail: the main column when a session is selected. Header, actions, find, transcript.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { deleteSessions, openSession, transferSession, useMutation, useSession, type AITool, type SessionDetailDTO, type SessionsListDTO, type TerminalApp } from '../api';
import { AgentIcon } from '../components/AgentIcon';
import { Button, ConfirmDialog, EmptyState, IconButton, Menu, Skeleton, useToast } from '../components/ui';
import { useSelection } from '../app/selection';
import { hideWithUndo } from '../app/hide';
import { useCompact, useSidebar } from '../app/sidebarContext';
import { copyText } from './copy';
import { ResumeButton } from './ResumeButton';
import { MessageList, type ActiveMatch } from './MessageList';
import { escapeRegExp } from './markdown';

/** Rail-free main column. Nothing renders until the selection is known (it is read from the URL hash). */
export function SessionView() {
  const { selectedId } = useSelection();
  const { openDrawer } = useSidebar();
  const compact = useCompact();
  if (selectedId === null) {
    return (
      <div className="flex flex-1 flex-col">
        <EmptyState
          title="Select a session"
          description="Pick a session in the sidebar to read it here."
          action={compact ? <Button onClick={openDrawer}>Browse sessions</Button> : undefined}
        />
      </div>
    );
  }
  // Keyed by id: every session starts with fresh find, system-text and window state, and no stale data.
  return <SessionDetail key={selectedId} id={selectedId} onMenu={compact ? openDrawer : undefined} />;
}

function formatDate(iso: string): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

/** Matches in the visible messages only. System text is not searched. */
function findMatches(messages: SessionDetailDTO['messages'], query: string): ActiveMatch[] {
  const out: ActiveMatch[] = [];
  if (!query) return out;
  const re = new RegExp(escapeRegExp(query), 'gi');
  messages.forEach((m, at) => {
    if (m.isInjected) return;
    const count = m.text.match(re)?.length ?? 0;
    for (let occ = 0; occ < count; occ++) out.push({ at, occ });
  });
  return out;
}

/** Same layout as the legacy Copy MD output. */
function sessionMarkdown(s: SessionDetailDTO, showSystem: boolean): string {
  const lines = [`# ${s.title || 'Session'}`, '', `- **Tool:** ${s.toolName || s.tool}`];
  if (s.cwd) lines.push(`- **Folder:** \`${s.cwd}\``);
  if (s.sessionId) lines.push(`- **Session ID:** \`${s.sessionId}\``);
  if (s.modifiedIso) lines.push(`- **Updated:** ${s.modifiedIso}`);
  lines.push('', '---', '');
  for (const m of s.messages) {
    if (m.isInjected && !showSystem) continue;
    const heading = m.isInjected ? 'System' : m.role === 'user' ? 'User' : (s.toolName || s.tool);
    lines.push(`## ${heading}`, '', m.text, '');
  }
  return lines.join('\n').trim() + '\n';
}

function SessionDetail({ id, onMenu }: { id: string; onMenu?: () => void }) {
  const { select } = useSelection();
  const toast = useToast();
  const detail = useSession(id);
  // The sidebar's list (one request for both): its deleteMovesToTrash says whether delete goes to Trash.
  const { list } = useSidebar();
  const open = useMutation(openSession);
  const transfer = useMutation(transferSession);
  const remove = useMutation(deleteSessions);
  const [hiding, setHiding] = useState(false);
  const findRef = useRef<HTMLInputElement>(null);

  const [showSystem, setShowSystem] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const [confirming, setConfirming] = useState(false);

  // Cmd+F (Ctrl+F on Windows/Linux) searches this chat instead of the whole page, while a chat is open.
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey) return;
      if (event.key.toLowerCase() !== 'f' && event.code !== 'KeyF') return;
      event.preventDefault();
      setFindOpen(true);
      window.requestAnimationFrame(() => {
        findRef.current?.focus();
        findRef.current?.select();
      });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const s = detail.data;
  const messages = useMemo(() => s?.messages ?? [], [s]);
  const visible = useMemo(() => messages.filter((m) => showSystem || !m.isInjected), [messages, showSystem]);
  const q = findOpen ? query.trim() : '';
  const matches = useMemo(() => findMatches(visible, q), [visible, q]);
  const index = matches.length > 0 ? Math.min(cursor, matches.length - 1) : 0;
  const active = matches[index] ?? null;

  if (!s) {
    // A 404 means the session is gone (hidden elsewhere, moved to Trash, or removed from disk).
    if (detail.status === 404) {
      return (
        <section className="flex flex-1 flex-col">
          <EmptyState
            title="Session not found"
            description="It may have been hidden, moved to Trash, or removed from disk."
            action={<Button onClick={() => select(null)}>Back to sessions</Button>}
          />
        </section>
      );
    }
    if (detail.error && !detail.loading) {
      return (
        <section className="flex flex-1 flex-col">
          <EmptyState title="Couldn't load this session" description={detail.error} action={<Button onClick={detail.reload}>Try again</Button>} />
        </section>
      );
    }
    return (
      <section aria-busy="true" className="flex flex-1 flex-col gap-3 p-6">
        <Skeleton className="h-6 w-1/3" />
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-11/12" />
        <Skeleton className="h-4 w-4/5" />
      </section>
    );
  }

  // Until the list answers, assume Trash (macOS and Linux); Windows removes files for good.
  const trash = (list.data as (SessionsListDTO & { deleteMovesToTrash?: boolean }) | null)?.deleteMovesToTrash !== false;
  const systemCount = messages.length - messages.filter((m) => !m.isInjected).length;
  const visibleCount = messages.length - systemCount;
  const date = formatDate(s.modifiedIso);
  const meta: { text: string; title?: string }[] = [];
  const t = s.telemetry;
  if (t?.model) meta.push({ text: t.model });
  if (t?.effort) meta.push({ text: t.effort });
  if (t?.formattedTokens) meta.push({ text: `${t.formattedTokens} tokens`, title: t.tokenBreakdown });
  if (t?.formattedCost) meta.push({ text: t.formattedCost, title: t.isCostEstimated ? 'Estimated from token usage and list rates' : undefined });
  if (t?.formattedDuration) meta.push({ text: t.formattedDuration, title: 'Total active session duration' });

  const step = (delta: number) => {
    if (matches.length > 0) setCursor((index + delta + matches.length) % matches.length);
  };
  const closeFind = () => {
    setFindOpen(false);
    setQuery('');
    setCursor(0);
  };
  const onFindKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
    } else if (event.key === 'Escape') {
      closeFind();
    }
  };

  // A picked terminal is saved by the worker, so reload the detail for the new "Resume in ..." label.
  const resume = async (terminal?: TerminalApp) => {
    if (open.pending) return;
    const result = await open.run(id, terminal);
    if (result.ok) {
      toast(result.data.message || 'Opened session');
      if (terminal) detail.reload();
    } else {
      toast(result.message, 'error');
    }
  };

  const transferTo = async (target: string) => {
    const result = await transfer.run(id, target as AITool);
    if (!result.ok) return toast(result.message, 'error');
    let message = result.data.message || 'Transferred session';
    if (result.data.clipboardMarkdown && (await copyText(result.data.clipboardMarkdown))) {
      message += ' (handoff copied to clipboard)';
    }
    toast(message);
  };

  const confirmDelete = async () => {
    const result = await remove.run([id]);
    setConfirming(false);
    if (!result.ok) return toast(result.message, 'error');
    toast(result.data.message || 'Deleted session');
    if (result.data.deletedIds.includes(id)) select(null);
  };

  const hideSession = async () => {
    setHiding(true);
    const result = await hideWithUndo([id], toast, list.reload);
    setHiding(false);
    if (result.ok && result.data.hiddenIds.includes(id)) select(null);
  };

  const copyMarkdown = async () => {
    const ok = await copyText(sessionMarkdown(s, showSystem));
    toast(ok ? 'Copied session as Markdown' : 'Clipboard access failed', ok ? 'info' : 'error');
  };

  const deleteLabel = trash ? 'Move to Trash' : 'Delete permanently';

  return (
    <section aria-label="Session" className="flex min-h-0 flex-1 flex-col">
      <header className="border-b border-hairline px-6 pb-3 pt-4">
        {/* Wraps on phones: the info block and the action row each take their own line when they do not fit. */}
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
          <div className="flex min-w-0 flex-1 basis-[16rem] items-start gap-2">
            {onMenu && (
              <IconButton label="Open sessions" className="mt-0.5" onClick={onMenu}>
                <IconMenu />
              </IconButton>
            )}
            <div className="min-w-0">
            <h1 className="truncate text-16 font-semibold" title={s.title}>{s.title || 'Untitled session'}</h1>
            <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-12 text-secondary">
              <span className="inline-flex items-center gap-1.5">
                <AgentIcon tool={s.tool} size={14} />
                {s.toolName || s.tool}
              </span>
              {s.cwdShort && <span className="max-w-72 truncate font-mono text-11" title={s.cwd}>{s.cwdShort}</span>}
              {date && <span className="whitespace-nowrap tabular-nums">{date}</span>}
              <span className="whitespace-nowrap tabular-nums">{visibleCount} {visibleCount === 1 ? 'message' : 'messages'}</span>
              {systemCount > 0 && (
                <Button variant="ghost" size="sm" aria-pressed={showSystem} onClick={() => setShowSystem((v) => !v)}>
                  {showSystem ? 'Hide' : 'Show'} {systemCount} system
                </Button>
              )}
            </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <IconButton label="Find in transcript" aria-pressed={findOpen} className={findOpen ? 'bg-active text-primary' : ''} onClick={() => (findOpen ? closeFind() : setFindOpen(true))}>
              <IconFind />
            </IconButton>
            <IconButton label="Hide session" disabled={hiding} onClick={hideSession}>
              <IconHide />
            </IconButton>
            {s.canDelete && (
              <IconButton label={deleteLabel} onClick={() => setConfirming(true)}>
                <IconTrash />
              </IconButton>
            )}
            <Button variant="secondary" onClick={copyMarkdown}>Copy MD</Button>
            {s.transferTargets.length > 0 ? (
              <Menu
                label="Transfer session"
                variant="secondary"
                items={s.transferTargets.map((t) => ({ id: t.id, label: t.name || t.id, onSelect: () => void transferTo(t.id) }))}
              >
                Transfer
              </Menu>
            ) : (
              <Button variant="secondary" disabled>Transfer</Button>
            )}
            <ResumeButton
              canResume={s.canResume}
              label={s.resumeLabel}
              pending={open.pending}
              terminals={s.resumeLabel.startsWith('Open in') ? [] : s.terminals}
              current={s.terminal}
              onResume={resume}
            />
          </div>
        </div>
        {meta.length > 0 && (
          <div className="mt-1.5 flex flex-wrap gap-x-3 text-12 tabular-nums text-tertiary">
            {meta.map((item, i) => (
              <span key={i} title={item.title}>{item.text}</span>
            ))}
          </div>
        )}
      </header>

      {findOpen && (
        <div className="flex items-center gap-2 border-b border-hairline bg-surface px-6 py-2">
          <input
            ref={findRef}
            type="search"
            autoFocus
            value={query}
            placeholder="Find in this transcript"
            aria-label="Find in this transcript"
            onChange={(e) => {
              setQuery(e.target.value);
              setCursor(0);
            }}
            onKeyDown={onFindKey}
            className="h-7 min-w-0 flex-1 rounded-md border border-hairline bg-canvas px-2.5 text-13 text-primary placeholder:text-tertiary"
          />
          <span aria-live="polite" className="min-w-20 text-right text-12 tabular-nums text-tertiary">
            {q && (matches.length > 0 ? `${index + 1} of ${matches.length}` : 'No matches')}
          </span>
          <IconButton label="Previous match" disabled={matches.length === 0} onClick={() => step(-1)}>
            <IconUp />
          </IconButton>
          <IconButton label="Next match" disabled={matches.length === 0} onClick={() => step(1)}>
            <IconDown />
          </IconButton>
          <IconButton label="Close find" onClick={closeFind}>
            <IconClose />
          </IconButton>
        </div>
      )}

      <MessageList key={s.id} id={s.id} tool={s.tool} toolName={s.toolName || s.tool} messages={visible} query={q} active={active} />

      {confirming && (
        <ConfirmDialog
          open
          title={trash ? 'Move session to Trash?' : 'Delete session permanently?'}
          message={<>“{s.title || 'Untitled session'}”. {trash ? 'The local session file on disk will be moved to Trash.' : 'Permanently deletes the session file from this computer.'}</>}
          confirmLabel={trash ? 'Move to Trash' : 'Delete permanently'}
          danger
          busy={remove.pending}
          onConfirm={confirmDelete}
          onCancel={() => setConfirming(false)}
        />
      )}
    </section>
  );
}

// Icons: 16px strokes in the style of components/icons.tsx. Decorative, the IconButton label names them.
function Glyph({ children }: { children: ReactNode }) {
  return (
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      {children}
    </svg>
  );
}
const IconFind = () => <Glyph><circle cx="7" cy="7" r="4.8" /><path d="M10.7 10.7L14 14" /></Glyph>;
const IconHide = () => <Glyph><path d="M2 2l12 12" /><path d="M6.6 6.6A2 2 0 0 0 9.4 9.4" /><path d="M4.2 4.3C2.7 5.3 1.7 6.8 1.5 8c.9 2.7 3.5 4.5 6.5 4.5 1.1 0 2.1-.2 3-.7" /><path d="M7.1 3.6c.3-.1.6-.1.9-.1 3 0 5.6 1.8 6.5 4.5-.3.9-.8 1.7-1.5 2.4" /></Glyph>;
const IconTrash = () => <Glyph><path d="M2.5 4.2h11" /><path d="M6 4.2V2.8A.8.8 0 0 1 6.8 2h2.4a.8.8 0 0 1 .8.8v1.4" /><path d="M4.2 4.2l.7 8.7a1.2 1.2 0 0 0 1.2 1.1h3.8a1.2 1.2 0 0 0 1.2-1.1l.7-8.7" /></Glyph>;
const IconUp = () => <Glyph><path d="M4 9.5L8 5.5l4 4" /></Glyph>;
const IconDown = () => <Glyph><path d="M4 6.5L8 10.5l4-4" /></Glyph>;
const IconClose = () => <Glyph><path d="M4 4l8 8M12 4l-8 8" /></Glyph>;
const IconMenu = () => <Glyph><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" /></Glyph>;
