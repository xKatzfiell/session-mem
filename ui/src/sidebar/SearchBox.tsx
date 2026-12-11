import type { RefObject } from 'react';
import { ClearGlyph, SearchGlyph } from './icons';
import { IconButton } from '../components/ui';

const SHORTCUT = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl K';

interface SearchBoxProps {
  value: string;
  onChange: (value: string) => void;
  onClear: () => void;
  inputRef: RefObject<HTMLInputElement | null>;
}

/** Search field. Escape clears it (handled by the sidebar). The shortcut hint shows while empty. */
export function SearchBox({ value, onChange, onClear, inputRef }: SearchBoxProps) {
  return (
    <div className="flex h-8 items-center gap-2 rounded-md bg-raised px-2 text-tertiary focus-within:text-secondary">
      <SearchGlyph />
      <input
        ref={inputRef}
        type="search"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder="Search sessions & transcripts"
        aria-label="Search sessions and transcripts"
        autoComplete="off"
        spellCheck={false}
        className="min-w-0 flex-1 bg-transparent text-13 text-primary outline-none placeholder:text-tertiary [&::-webkit-search-cancel-button]:hidden"
      />
      {value ? (
        <IconButton size="sm" label="Clear search" onClick={onClear}>
          <ClearGlyph />
        </IconButton>
      ) : (
        <kbd aria-hidden="true" className="shrink-0 rounded-xs bg-active px-1.5 text-11 text-tertiary">
          {SHORTCUT}
        </kbd>
      )}
    </div>
  );
}
