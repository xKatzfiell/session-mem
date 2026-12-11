import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Button, type ButtonVariant } from './Button';
import { Popover } from './Popover';
import type { Placement } from './floating';

export interface MenuItem {
  id: string;
  label: string;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
  /** Set on a choice list: shows a checkmark when true. Leave unset for plain actions. */
  checked?: boolean;
}

interface MenuProps {
  /** Accessible name of the trigger. */
  label: string;
  items: MenuItem[];
  /** Trigger content (text or an icon). */
  children: ReactNode;
  variant?: ButtonVariant;
  placement?: Placement;
  /** Extra classes for the trigger (for example to join it to a neighbouring button). */
  triggerClassName?: string;
}

/**
 * Button that opens a list of actions. Keyboard: ArrowDown/ArrowUp on the trigger opens it,
 * arrows move between items, Home/End jump, Enter/Space choose, Escape or Tab close it.
 */
export function Menu({ label, items, children, variant = 'ghost', placement = 'bottom-end', triggerClassName }: MenuProps) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  const enabledItems = useCallback(
    () => Array.from(panelRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []),
    [],
  );

  // Focus the first item on open, so the keyboard works without another key press.
  useEffect(() => {
    if (open) enabledItems()[0]?.focus();
  }, [open, enabledItems]);

  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) anchor?.focus();
  }, [anchor]);

  // Escape (from the panel) returns focus to the trigger. An outside click keeps the focus where the user put it.
  const dismiss = useCallback(() => close(panelRef.current?.contains(document.activeElement) ?? false), [close]);

  const onPanelKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const list = enabledItems();
    const index = list.indexOf(document.activeElement as HTMLButtonElement);
    const focusAt = (i: number) => list[(i + list.length) % list.length]?.focus();
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        focusAt(index + 1);
        break;
      case 'ArrowUp':
        event.preventDefault();
        focusAt(index <= 0 ? list.length - 1 : index - 1);
        break;
      case 'Home':
        event.preventDefault();
        list[0]?.focus();
        break;
      case 'End':
        event.preventDefault();
        list[list.length - 1]?.focus();
        break;
      case 'Tab':
        event.preventDefault();
        close(true);
        break;
      default:
        break;
    }
  };

  return (
    <>
      <Button
        ref={setAnchor}
        variant={variant}
        size="md"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        className={triggerClassName}
        onClick={() => setOpen((value) => !value)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        {children}
      </Button>
      <Popover
        open={open}
        anchor={anchor}
        onDismiss={dismiss}
        placement={placement}
        role="menu"
        label={label}
        id={panelId}
        panelRef={panelRef}
        onKeyDown={onPanelKeyDown}
        className="min-w-44"
      >
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            tabIndex={-1}
            disabled={item.disabled}
            onClick={() => {
              close(true);
              item.onSelect();
            }}
            className={`flex h-8 w-full cursor-pointer items-center rounded-md px-3 text-left text-13 hover:bg-active focus:bg-active focus:outline-none disabled:pointer-events-none disabled:opacity-50 ${item.danger ? 'text-danger' : 'text-primary'}`}
          >
            <span className="flex-1">{item.label}</span>
            {item.checked !== undefined && (
              <span className="ml-3 flex w-3 justify-end text-secondary">
                {item.checked && (
                  <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M5 12l5 5L20 7" />
                  </svg>
                )}
              </span>
            )}
          </button>
        ))}
      </Popover>
    </>
  );
}
