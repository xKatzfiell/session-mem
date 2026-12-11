export type Placement = 'bottom-start' | 'bottom-end' | 'top';

const GAP = 6;
const PAD = 8;

/**
 * Top-left of a fixed panel beside `anchor`, kept inside the viewport. Flips to the other side
 * when the preferred side has no room.
 */
export function placeFloating(
  anchor: DOMRect,
  panel: { width: number; height: number },
  placement: Placement,
): { top: number; left: number } {
  const below = anchor.bottom + GAP;
  const above = anchor.top - panel.height - GAP;
  const fitsBelow = below + panel.height <= window.innerHeight - PAD;
  const fitsAbove = above >= PAD;
  const useBelow = placement === 'top' ? !fitsAbove && fitsBelow : fitsBelow || !fitsAbove;
  const top = useBelow ? below : above;

  let left = anchor.left;
  if (placement === 'bottom-end') left = anchor.right - panel.width;
  if (placement === 'top') left = anchor.left + anchor.width / 2 - panel.width / 2;
  left = Math.min(Math.max(PAD, left), window.innerWidth - panel.width - PAD);
  return { top: Math.max(PAD, top), left };
}
