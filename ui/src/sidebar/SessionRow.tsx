import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import { AgentIcon } from '../components/AgentIcon';
import { CheckGlyph, HiddenGlyph, PinGlyph, TrashGlyph } from './icons';
import { ageLabel, anniversaryYears, folderLabel } from './format';
import { isUnread, markSeen, useSeen } from './unread';
import { rubber } from './swipe';
import { RowMenu } from './RowMenu';

/** What a row shows. Built from a session summary, or from a search hit merged with its summary. */
export interface RowData {
  id: string;
  title: string;
  tool: string;
  toolName: string;
  cwdShort: string;
  messageCount: number;
  modifiedIso: string;
  /** When the chat began (its own file's creation time); "" or absent when unknown. */
  createdIso?: string;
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
  /** The swipe actions are open on this row. The list keeps at most one row open. */
  swipeOpen: boolean;
  onSwipeChange: (open: boolean) => void;
  onOpen: (event: MouseEvent) => void;
  onPin: () => void;
  onHide: () => void;
  onDelete: () => void;
}

const LABEL_MIN = 44; // px a button needs to show its word under the icon
const SNAP = 0.4; // fraction of the actions' width a release must pass to open
const FLICK = 0.5; // px per ms
const SLOP = 6; // px a pointer must move before it claims a horizontal or vertical gesture
const WHEEL_IDLE = 150; // ms without trackpad wheel input before a sideways swipe settles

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


/** The row's current offset (shrunk by its right margin, or nudged right by a transform), so a new gesture starts mid-animation. */
function readX(el: HTMLElement | null): number {
  if (!el) return 0;
  const style = getComputedStyle(el);
  const nudge = style.transform && style.transform !== 'none' ? new DOMMatrix(style.transform).m41 : 0;
  return nudge - (parseFloat(style.marginRight) || 0);
}

interface Drag {
  id: number;
  x0: number;
  y0: number;
  base: number;
  raw: number;
  lastX: number;
  lastT: number;
  velocity: number;
  horizontal: boolean;
}

/**
 * One session in the sidebar. Click selects it (or toggles it in bulk mode).
 * Swipe left (touch, pen or trackpad) reveals Pin, Hide and Move to Trash. Right-click, Shift+F10 or the ContextMenu key opens the same actions as a menu.
 */
export function SessionRow({ item, selected, bulk, checked, swipeOpen, onSwipeChange, onOpen, onPin, onHide, onDelete }: SessionRowProps) {
  const [row, setRow] = useState<HTMLLIElement | null>(null);
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  const [dragX, setDragX] = useState<number | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const drag = useRef<Drag | null>(null);
  const wheel = useRef<{ raw: number; timer: number } | null>(null);
  // Set when a swipe ends, so the click that follows it does not also open or close the row.
  const swiped = useRef(false);

  const unread = isUnread(useSeen(), item.id, item.modifiedIso) && !selected;
  // An open chat counts as read, including updates that arrive while it is open.
  useEffect(() => {
    if (selected) markSeen(item.id, item.modifiedIso);
  }, [selected, item.id, item.modifiedIso]);

  const folder = item.cwdShort ? folderLabel(item.cwdShort) : '';
  const age = ageLabel(item.modifiedIso);
  const years = anniversaryYears(item.createdIso);
  const rowClass = selected || checked ? 'bg-active' : 'group-hover:bg-subtle';
  const title = item.title || 'Untitled session';

  const actions = [
    { id: 'pin', label: item.isPinned ? 'Unpin' : 'Pin', short: item.isPinned ? 'Unpin' : 'Pin', tone: 'bg-accent text-canvas', icon: <PinGlyph />, run: onPin },
    { id: 'hide', label: 'Hide', short: 'Hide', tone: 'bg-active text-primary', icon: <HiddenGlyph />, run: onHide },
    ...(item.canDelete
      ? [{ id: 'delete', label: 'Move to Trash', short: 'Trash', tone: 'bg-danger text-canvas', icon: <TrashGlyph />, run: onDelete }]
      : []),
  ];
  // The buttons take half the row whatever the sidebar's width, so the title stays readable while they are open.
  const [rowWidth, setRowWidth] = useState(0);
  useEffect(() => {
    if (!row) return;
    const observer = new ResizeObserver(([entry]) => setRowWidth(entry!.contentRect.width));
    observer.observe(row);
    return () => observer.disconnect();
  }, [row]);
  const width = Math.round((rowWidth || 288) / 2);
  const showLabels = width / actions.length >= LABEL_MIN;
  const x = dragX ?? (swipeOpen ? -width : 0);

  // Ends a gesture: it opens on a fast flick left, closes on a flick right, otherwise by how far it got.
  const settle = (raw: number, velocity: number) => {
    const open = velocity < -FLICK ? true : velocity > FLICK ? false : -raw >= width * SNAP;
    setDragX(null);
    onSwipeChange(open);
    swiped.current = true;
    window.setTimeout(() => (swiped.current = false), 300);
  };

  const onPointerDown = (event: PointerEvent<HTMLLIElement>) => {
    if (bulk || event.pointerType === 'mouse' || !event.isPrimary) return;
    const base = readX(content);
    drag.current = { id: event.pointerId, x0: event.clientX, y0: event.clientY, base, raw: base, lastX: event.clientX, lastT: event.timeStamp, velocity: 0, horizontal: false };
  };

  const onPointerMove = (event: PointerEvent<HTMLLIElement>) => {
    const d = drag.current;
    if (!d || event.pointerId !== d.id) return;
    const dx = event.clientX - d.x0;
    const dy = event.clientY - d.y0;
    if (!d.horizontal) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < SLOP) return;
      // Vertical wins: leave the gesture to the list's scroll.
      if (Math.abs(dy) >= Math.abs(dx)) {
        drag.current = null;
        return;
      }
      d.horizontal = true;
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    if (event.timeStamp > d.lastT) {
      d.velocity = (event.clientX - d.lastX) / (event.timeStamp - d.lastT);
      d.lastX = event.clientX;
      d.lastT = event.timeStamp;
    }
    d.raw = Math.min(40, Math.max(-width - 80, d.base + dx));
    setDragX(rubber(d.raw, width));
  };

  const onPointerEnd = (event: PointerEvent<HTMLLIElement>) => {
    const d = drag.current;
    if (!d || event.pointerId !== d.id) return;
    drag.current = null;
    if (d.horizontal) settle(d.raw, d.velocity);
  };

  // Trackpad: a sideways two-finger swipe moves the row. Native listener, so the event can be cancelled
  // (React's wheel listener is passive, and the browser would otherwise navigate back or forward).
  useEffect(() => {
    if (!row || bulk) return;
    const onWheel = (event: WheelEvent) => {
      if (!content || Math.abs(event.deltaX) <= Math.abs(event.deltaY) || drag.current) return;
      event.preventDefault();
      const w = wheel.current ?? { raw: readX(content), timer: 0 };
      // Bounded, so trackpad momentum cannot pile up and a swipe back responds at once.
      w.raw = Math.min(40, Math.max(-width - 80, w.raw - event.deltaX));
      wheel.current = w;
      setDragX(rubber(w.raw, width));
      window.clearTimeout(w.timer);
      w.timer = window.setTimeout(() => {
        wheel.current = null;
        settle(w.raw, 0);
      }, WHEEL_IDLE);
    };
    row.addEventListener('wheel', onWheel, { passive: false });
    return () => row.removeEventListener('wheel', onWheel);
  });

  const openMenu = () => {
    onSwipeChange(false);
    setMenuOpen(true);
  };
  const closeMenu = (restoreFocus: boolean) => {
    setMenuOpen(false);
    if (restoreFocus) content?.querySelector<HTMLElement>('[data-row-id]')?.focus();
  };

  const onClick = (event: MouseEvent) => {
    if (swiped.current) return;
    // A tap on an open row closes it instead of opening the session.
    if (swipeOpen) {
      onSwipeChange(false);
      return;
    }
    onOpen(event);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (bulk) return;
    if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
      event.preventDefault();
      openMenu();
    }
  };

  return (
    <>
      <li
        ref={setRow}
        data-swipe-row={item.id}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        onContextMenu={(event) => {
          if (bulk) return;
          event.preventDefault();
          openMenu();
        }}
        className={`relative flex min-w-0 overflow-hidden rounded-md ${bulk ? '' : 'touch-pan-y'}`}
      >
        {!bulk && (
          // Hidden while the row is closed: on a narrow sidebar the buttons are wider than the row and would peek out.
          <div inert={!swipeOpen} style={{ width }} className={`absolute inset-y-0 right-0 flex overflow-hidden rounded-md ${x === 0 ? 'invisible' : ''}`}>
            {actions.map((action) => (
              <button
                key={action.id}
                type="button"
                aria-label={`${action.label}: ${title}`}
                onClick={() => {
                  onSwipeChange(false);
                  action.run();
                }}
                className={`flex min-w-0 flex-1 cursor-pointer flex-col items-center justify-center gap-1 text-11 font-medium ${action.tone}`}
              >
                {action.icon}
                {showLabels && <span className="max-w-full truncate px-0.5">{action.short}</span>}
              </button>
            ))}
          </div>
        )}
        <div
          ref={setContent}
          // Opening narrows the row instead of sliding it, so the title keeps its start and only its end is truncated.
          style={{ marginRight: Math.max(0, -x), transform: x > 0 ? `translate3d(${x}px, 0, 0)` : undefined }}
          className={`group relative flex min-w-0 flex-1 bg-surface ${dragX === null ? 'transition-[margin,transform] duration-base ease-openbot motion-reduce:transition-none' : ''}`}
        >
          <span aria-hidden="true" className={`pointer-events-none absolute inset-0 rounded-md ${rowClass}`} />
          <button
            type="button"
            data-row-id={item.id}
            onClick={onClick}
            onKeyDown={onKeyDown}
            aria-haspopup={bulk ? undefined : 'menu'}
            aria-pressed={bulk ? checked : undefined}
            aria-current={!bulk && selected ? 'true' : undefined}
            className="relative flex min-w-0 flex-1 cursor-pointer items-start gap-2 rounded-md px-2 py-2 text-left"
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
                <span className="block min-w-0 flex-1 truncate text-13 text-primary">{title}</span>
                {years > 0 && (
                  <span role="img" aria-label={`Started ${years} year${years === 1 ? '' : 's'} ago today`} title={`Started ${years} year${years === 1 ? '' : 's'} ago today`} className="shrink-0 text-12">
                    🎂
                  </span>
                )}
                {unread && (
                  <span className="size-2 shrink-0 self-center rounded-full bg-unread">
                    <span className="sr-only">Updated</span>
                  </span>
                )}
                {age && <span className={`shrink-0 text-11 tabular-nums ${unread ? 'text-unread' : 'text-tertiary'}`}>{age}</span>}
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
        </div>
      </li>
      {!bulk && (
        <RowMenu
          open={menuOpen}
          anchor={menuOpen ? content : null}
          label={`Actions for ${title}`}
          onClose={closeMenu}
          items={actions.map((a) => ({ id: a.id, label: a.label, onSelect: a.run, danger: a.id === 'delete' }))}
        />
      )}
    </>
  );
}
