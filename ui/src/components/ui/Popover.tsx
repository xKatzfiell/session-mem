import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEventHandler, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { placeFloating, type Placement } from './floating';

export interface PopoverProps {
  open: boolean;
  /** Element the panel is positioned against. Null renders nothing. */
  anchor: HTMLElement | null;
  /** Escape, or a pointer down outside (when dismissOnOutside). The caller closes it. */
  onDismiss: () => void;
  placement?: Placement;
  role?: 'dialog' | 'menu' | 'tooltip' | 'listbox';
  label?: string;
  id?: string;
  dismissOnOutside?: boolean;
  /** Pass a ref to read the panel (e.g. to move focus into it). */
  panelRef?: RefObject<HTMLDivElement | null>;
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  className?: string;
  children: ReactNode;
}

/** Portal panel positioned next to its anchor. Escape closes it, and so does a click outside. */
export function Popover({
  open,
  anchor,
  onDismiss,
  placement = 'bottom-start',
  role = 'dialog',
  label,
  id,
  dismissOnOutside = true,
  panelRef,
  onKeyDown,
  className = '',
  children,
}: PopoverProps) {
  const localRef = useRef<HTMLDivElement>(null);
  const ref = panelRef ?? localRef;
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  useLayoutEffect(() => {
    if (!open || !anchor) return;
    const update = () => {
      const panel = ref.current;
      if (!panel) return;
      setPos(placeFloating(anchor.getBoundingClientRect(), { width: panel.offsetWidth, height: panel.offsetHeight }, placement));
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [open, anchor, placement, ref]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      onDismiss();
    };
    const onDown = (event: PointerEvent) => {
      if (!dismissOnOutside) return;
      const target = event.target as Node;
      if (ref.current?.contains(target) || anchor?.contains(target)) return;
      onDismiss();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDown);
    };
  }, [open, anchor, onDismiss, dismissOnOutside, ref]);

  if (!open || !anchor) return null;
  return createPortal(
    <div
      ref={ref}
      role={role}
      id={id}
      aria-label={label}
      onKeyDown={onKeyDown}
      style={pos ? { top: pos.top, left: pos.left } : { top: 0, left: 0, visibility: 'hidden' }}
      className={`fixed z-50 origin-top rounded-lg border border-hairline bg-surface p-1 text-primary shadow-popover transition-[opacity,scale] duration-fast ease-openbot starting:scale-97 starting:opacity-0 motion-reduce:starting:scale-100 ${className}`}
    >
      {children}
    </div>,
    document.body,
  );
}
