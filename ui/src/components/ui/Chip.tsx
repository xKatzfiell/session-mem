import { useRef, type ComponentProps, type KeyboardEvent } from 'react';

interface ChipProps extends ComponentProps<'button'> {
  selected?: boolean;
  /** Shown after the label, e.g. a session count. */
  count?: number;
}

/** Toggle pill (filter chips). aria-pressed carries the state. */
export function Chip({ selected = false, count, children, className = '', type = 'button', ...rest }: ChipProps) {
  return (
    <button
      type={type}
      aria-pressed={selected}
      className={`inline-flex h-6 cursor-pointer items-center gap-2 rounded-pill border px-3 text-12 transition-colors duration-fast ease-openbot ${selected ? 'border-strong bg-active text-primary' : 'border-transparent text-secondary hover:bg-raised hover:text-primary'} ${className}`}
      {...rest}
    >
      {children}
      {count !== undefined && <span className="tabular-nums text-tertiary">{count}</span>}
    </button>
  );
}

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
}

interface SegmentedProps<T extends string> {
  label: string;
  value: T;
  options: ReadonlyArray<SegmentedOption<T>>;
  onChange: (value: T) => void;
}

/** One choice out of a few (radio group). Arrow keys, Home and End move and select, as in a native radio group. */
export function Segmented<T extends string>({ label, value, options, onChange }: SegmentedProps<T>) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number | undefined;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (index + 1) % options.length;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (index - 1 + options.length) % options.length;
    if (event.key === 'Home') next = 0;
    if (event.key === 'End') next = options.length - 1;
    if (next === undefined) return;
    event.preventDefault();
    const option = options[next];
    if (!option) return;
    onChange(option.value);
    refs.current[next]?.focus();
  };

  return (
    <div role="radiogroup" aria-label={label} className="inline-flex items-center gap-1 rounded-md bg-subtle p-1">
      {options.map((option, index) => {
        const checked = option.value === value;
        return (
          <button
            key={option.value}
            ref={(el) => {
              refs.current[index] = el;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            onClick={() => onChange(option.value)}
            onKeyDown={(event) => onKeyDown(event, index)}
            className={`h-6 cursor-pointer rounded-sm px-3 text-12 transition-colors duration-fast ease-openbot ${checked ? 'bg-canvas font-medium text-primary shadow-popover' : 'text-secondary hover:text-primary'}`}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
