import { useRef, type KeyboardEvent, type PointerEvent } from 'react';
import { SIDEBAR_DEFAULT, SIDEBAR_MAX, SIDEBAR_MIN } from '../app/sidebarWidth';

const STEP = 16;

/** Drag handle on the sidebar's right edge. Arrow keys resize too; double-click resets. */
export function SidebarResizer({ width, onWidth }: { width: number; onWidth: (w: number) => void }) {
  const start = useRef<{ x: number; w: number } | null>(null);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault(); // no text selection while dragging
    event.currentTarget.setPointerCapture(event.pointerId);
    start.current = { x: event.clientX, w: width };
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (start.current) onWidth(start.current.w + event.clientX - start.current.x);
  };
  const end = () => (start.current = null);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = { ArrowLeft: width - STEP, ArrowRight: width + STEP, Home: SIDEBAR_MIN, End: SIDEBAR_MAX }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    onWidth(next);
  };

  return (
    <div className="relative w-0 shrink-0 max-[860px]:hidden">
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize sidebar"
        aria-valuemin={SIDEBAR_MIN}
        aria-valuemax={SIDEBAR_MAX}
        aria-valuenow={width}
        tabIndex={0}
        title="Drag to resize · double-click to reset"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={end}
        onPointerCancel={end}
        onDoubleClick={() => onWidth(SIDEBAR_DEFAULT)}
        onKeyDown={onKeyDown}
        className="group absolute inset-y-0 -left-1 z-10 flex w-2 cursor-col-resize touch-none justify-center outline-none"
      >
        <span className="h-full w-0.5 bg-transparent transition-colors duration-fast group-hover:bg-accent/60 group-focus-visible:bg-accent group-active:bg-accent" />
      </div>
    </div>
  );
}
