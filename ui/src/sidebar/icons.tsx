import type { ReactNode } from 'react';

/** Small stroke icons for the sidebar. Decorative: the button that holds them carries the label. */
function Glyph({ children, size = 14 }: { children: ReactNode; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  );
}

export const SearchGlyph = () => (
  <Glyph>
    <circle cx="7" cy="7" r="4.8" />
    <path d="M10.7 10.7L14 14" />
  </Glyph>
);

export const ClearGlyph = () => (
  <Glyph size={12}>
    <path d="M4 4l8 8M12 4l-8 8" />
  </Glyph>
);

export const ChevronGlyph = ({ open }: { open: boolean }) => (
  <span className={`inline-flex transition-transform duration-fast ease-openbot ${open ? 'rotate-90' : ''}`}>
    <Glyph size={10}>
      <path d="M6 4l4 4-4 4" />
    </Glyph>
  </span>
);

export const CheckGlyph = () => (
  <Glyph size={11}>
    <path d="M3.2 8.4l3 3 6.6-6.6" />
  </Glyph>
);

export const MoreGlyph = () => (
  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="currentColor">
    <circle cx="3.5" cy="8" r="1.3" />
    <circle cx="8" cy="8" r="1.3" />
    <circle cx="12.5" cy="8" r="1.3" />
  </svg>
);

/** Pin, filled, as in the legacy UI. */
export const PinGlyph = () => (
  <svg aria-hidden="true" width="11" height="11" viewBox="0 0 16 16" fill="currentColor">
    <path d="M9.8 1.6l4.6 4.6-1.2 1.2-1.4-.4-2.5 2.5.4 2.8-1.2 1.2-2.7-2.7-3.4 3.4-1-1 3.4-3.4-2.7-2.7 1.2-1.2 2.8.4 2.5-2.5-.4-1.4 1.2-1.2z" />
  </svg>
);

export const HiddenGlyph = () => (
  <Glyph>
    <path d="M2 2l12 12" />
    <path d="M6.6 6.6a2 2 0 0 0 2.8 2.8" />
    <path d="M4.2 4.4C2.8 5.5 1.8 7 1.5 8c.9 2.6 3.5 4.5 6.5 4.5 1.3 0 2.5-.4 3.5-1" />
    <path d="M8 3.5c3 0 5.6 1.9 6.5 4.5-.4 1.1-1.2 2.2-2.3 3" />
  </Glyph>
);

export const RefreshGlyph = () => (
  <Glyph>
    <path d="M13.5 8a5.5 5.5 0 1 1-1.35-3.62" />
    <path d="M13.5 2.5v2.75h-2.75" />
  </Glyph>
);

export const SelectGlyph = () => (
  <Glyph>
    <rect x="2.2" y="2.2" width="11.6" height="11.6" rx="2.6" />
    <path d="M5.2 8.2l1.9 1.9 3.8-4" />
  </Glyph>
);

export const TrashGlyph = () => (
  <Glyph>
    <path d="M2.8 4.2h10.4" />
    <path d="M6.2 4.2V2.8h3.6v1.4" />
    <path d="M4.2 4.2l.6 9h6.4l.6-9" />
  </Glyph>
);
