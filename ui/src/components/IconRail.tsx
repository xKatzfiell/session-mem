import { useEffect, useRef, useState } from 'react';
import { useHiddenSessions } from '../api';
import { useSidebar } from '../app/sidebarContext';
import type { View } from '../app/useView';
import { QuotaRings } from '../rail/QuotaRings';
import { IconButton, useToast } from './ui';
import { IconLinks, IconNotes, IconSettings, IconSidebar } from './icons';

interface IconRailProps {
  view: View;
  onView: (view: View) => void;
  sidebarHidden: boolean;
  onToggleSidebar: () => void;
}

const current = (active: boolean) => (active ? 'bg-active text-primary' : undefined);

/**
 * Leftmost column. Top: sidebar toggle (always visible, so a hidden sidebar can come back), Sessions, Links.
 * Bottom: agent quota rings (hover or focus opens the usage card; click opens Usage), hidden sessions, settings.
 */
export function IconRail({ view, onView, sidebarHidden, onToggleSidebar }: IconRailProps) {
  const hiddenCount = useHiddenSessions().data?.total ?? 0;
  const { compact, openHidden } = useSidebar();
  const toggleLabel = sidebarHidden ? 'Show sessions (Cmd+B)' : 'Hide sessions (Cmd+B)';
  const hiddenLabel = hiddenCount > 0 ? `Hidden sessions (${hiddenCount})` : 'Hidden sessions';
  const toast = useToast();
  // Easter egg: seven clicks within three seconds spin the logo.
  const clicks = useRef<number[]>([]);
  const [spin, setSpin] = useState(false);
  const onLogo = () => {
    onView('sessions');
    const now = Date.now();
    clicks.current = [...clicks.current.filter((t) => now - t < 3000), now];
    if (clicks.current.length < 7) return;
    clicks.current = [];
    setSpin(true);
    toast('Every chat continues somewhere.');
  };

  // The logo turns towards the pointer like a face following it. Written straight to the element (no re-render per move).
  const face = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = face.current;
    if (!el || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let frame = 0;
    const onMove = (event: PointerEvent) => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const box = el.getBoundingClientRect();
        const dx = event.clientX - (box.left + box.width / 2);
        const dy = event.clientY - (box.top + box.height / 2);
        // Saturates within ~300px, so it looks at the pointer without swinging wildly across the page.
        const turn = (d: number) => Math.max(-1, Math.min(1, d / 300));
        el.style.transform = `perspective(200px) rotateY(${turn(dx) * 28}deg) rotateX(${-turn(dy) * 28}deg) translate(${turn(dx) * 2}px, ${turn(dy) * 2}px)`;
      });
    };
    const onLeave = () => (el.style.transform = '');
    window.addEventListener('pointermove', onMove);
    document.documentElement.addEventListener('pointerleave', onLeave);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('pointermove', onMove);
      document.documentElement.removeEventListener('pointerleave', onLeave);
    };
  }, []);

  return (
    <nav aria-label="Main" className="flex w-14 shrink-0 flex-col items-center gap-2 border-r border-hairline bg-frame py-3">
      {/* The logo is the way back to the chats. The app icon is drawn as is (square, own padding), never cropped or stretched;
          a hairline and a soft accent glow follow its rounded shape so it stands out on the dark rail. */}
      <button
        type="button"
        aria-label="Sessions"
        title="Sessions"
        aria-current={view === 'sessions' ? 'page' : undefined}
        onClick={onLogo}
        className="group mb-2 cursor-pointer rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      >
        <span ref={face} className="block transition-transform duration-fast ease-out">
          <img
            src="/icons/sessionmem.png"
            alt=""
            width={32}
            height={32}
            className={`block size-8 object-contain [filter:drop-shadow(0_0_0.5px_rgb(255_255_255/0.55))_drop-shadow(0_1px_3px_color-mix(in_oklab,var(--color-accent)_30%,transparent))] transition-transform duration-base ease-openbot group-hover:scale-110 group-active:scale-95 motion-reduce:transition-none ${spin ? 'motion-safe:animate-logo-spin' : 'motion-safe:animate-logo-nudge'}`}
            onAnimationEnd={(event) => {
              if (event.animationName === 'logo-spin') setSpin(false);
            }}
          />
        </span>
      </button>
      {/* On phones the sidebar is a drawer; the logo above opens it. */}
      {!compact && (
        <IconButton label={toggleLabel} aria-expanded={!sidebarHidden} aria-controls="session-sidebar" onClick={onToggleSidebar}>
          <IconSidebar />
        </IconButton>
      )}
      <div className="mt-2 flex flex-col items-center gap-2">
        <IconButton label="Threads" aria-current={view === 'links' ? 'page' : undefined} className={current(view === 'links')} onClick={() => onView('links')}>
          <IconLinks />
        </IconButton>
        <IconButton label="Notes" aria-current={view === 'notes' ? 'page' : undefined} className={current(view === 'notes')} onClick={() => onView('notes')}>
          <IconNotes />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1" aria-hidden="true" />
      <QuotaRings onOpenUsage={() => onView('usage')} />
      <span className="relative inline-flex">
        <IconButton label={hiddenLabel} onClick={openHidden}>
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M2 2l12 12" />
            <path d="M6.6 6.6A2 2 0 0 0 9.4 9.4" />
            <path d="M4.2 4.3C2.7 5.3 1.7 6.8 1.5 8c.9 2.7 3.5 4.5 6.5 4.5 1.1 0 2.1-.2 3-.7" />
            <path d="M7.1 3.6c.3-.1.6-.1.9-.1 3 0 5.6 1.8 6.5 4.5-.3.9-.8 1.7-1.5 2.4" />
          </svg>
        </IconButton>
        {hiddenCount > 0 && (
          <span aria-hidden="true" className="pointer-events-none absolute -right-1 -top-1 min-w-4 rounded-pill bg-solid px-1 text-center text-11 leading-4 font-medium text-on-solid tabular-nums">
            {hiddenCount > 99 ? '99+' : hiddenCount}
          </span>
        )}
      </span>
      <IconButton label="Settings" aria-current={view === 'settings' ? 'page' : undefined} className={current(view === 'settings')} onClick={() => onView('settings')}>
        <IconSettings />
      </IconButton>
    </nav>
  );
}
