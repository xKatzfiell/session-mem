import { useEffect, useRef, type KeyboardEvent } from 'react';
import { Popover } from '../components/ui';

export interface RowMenuItem {
  id: string;
  label: string;
  onSelect: () => void;
  danger?: boolean;
}

interface RowMenuProps {
  open: boolean;
  /** The row content the menu hangs under. */
  anchor: HTMLElement | null;
  label: string;
  items: RowMenuItem[];
  /** restoreFocus: put focus back on the row (keyboard closes and item picks), not after an outside click. */
  onClose: (restoreFocus: boolean) => void;
}

/** The row's right-click / Shift+F10 / ContextMenu-key menu. Same look and keys as the shared Menu, but controlled. */
export function RowMenu({ open, anchor, label, items, onClose }: RowMenuProps) {
  const panelRef = useRef<HTMLDivElement>(null);

  // Focus the first item on open so the keyboard works straight away.
  useEffect(() => {
    if (open) panelRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [open]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const list = Array.from(panelRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    const index = list.indexOf(document.activeElement as HTMLElement);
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
        onClose(true);
        break;
      default:
        break;
    }
  };

  return (
    <Popover
      open={open}
      anchor={anchor}
      onDismiss={() => onClose(panelRef.current?.contains(document.activeElement) ?? false)}
      placement="bottom-start"
      role="menu"
      label={label}
      panelRef={panelRef}
      onKeyDown={onKeyDown}
      className="min-w-44"
    >
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="menuitem"
          tabIndex={-1}
          onClick={() => {
            onClose(true);
            item.onSelect();
          }}
          className={`flex h-8 w-full cursor-pointer items-center rounded-md px-3 text-left text-13 hover:bg-active focus:bg-active focus:outline-none ${item.danger ? 'text-danger' : 'text-primary'}`}
        >
          {item.label}
        </button>
      ))}
    </Popover>
  );
}
