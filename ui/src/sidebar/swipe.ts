const OVERSHOOT = 24; // px the row may stretch past the open position

/** Offset past either end resists the finger and stops after a short stretch, so the row never leaves the list. */
export function rubber(x: number, width: number): number {
  if (x > 0) return Math.min(x * 0.2, 8);
  if (x < -width) return -width - Math.min(-(x + width) * 0.3, OVERSHOOT);
  return x;
}
