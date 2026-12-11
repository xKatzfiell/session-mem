import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Popover } from './Popover';

/** Hover (after a short delay) or keyboard focus shows the label. Escape and pointer down hide it. */
export function Tooltip({ label, children }: { label: string; children: ReactNode }) {
  const [anchor, setAnchor] = useState<HTMLSpanElement | null>(null);
  const [open, setOpen] = useState(false);
  const timer = useRef<number | undefined>(undefined);

  const clear = () => window.clearTimeout(timer.current);
  const show = (delay: number) => {
    clear();
    timer.current = window.setTimeout(() => setOpen(true), delay);
  };
  const hide = () => {
    clear();
    setOpen(false);
  };
  useEffect(() => clear, []);

  return (
    <>
      <span
        ref={setAnchor}
        className="inline-flex"
        onPointerEnter={() => show(350)}
        onPointerLeave={hide}
        onPointerDown={hide}
        onFocus={(event) => {
          if (event.target.matches(':focus-visible')) show(0);
        }}
        onBlur={hide}
      >
        {children}
      </span>
      <Popover
        open={open}
        anchor={anchor}
        onDismiss={hide}
        placement="top"
        role="tooltip"
        dismissOnOutside={false}
        className="pointer-events-none border-transparent bg-solid px-2 py-1 text-11 font-medium text-on-solid shadow-none"
      >
        {label}
      </Popover>
    </>
  );
}
