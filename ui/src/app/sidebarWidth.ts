import { useState } from 'react';

// Sidebar width in px, dragged by the edge handle and kept in this browser.
const KEY = 'sessionmem.sidebarWidth';
export const SIDEBAR_MIN = 220;
export const SIDEBAR_MAX = 480;
export const SIDEBAR_DEFAULT = 288; // w-72

export const clampWidth = (w: number) => Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, w)));

function load(): number {
  try {
    const value = Number(localStorage.getItem(KEY));
    return value > 0 ? clampWidth(value) : SIDEBAR_DEFAULT;
  } catch {
    return SIDEBAR_DEFAULT;
  }
}

export function useSidebarWidth(): [number, (w: number) => void] {
  const [width, setWidth] = useState(load);
  const set = (w: number) => {
    const next = clampWidth(w);
    setWidth(next);
    try {
      localStorage.setItem(KEY, String(next));
    } catch {
      // Not saved; the width still applies for this visit.
    }
  };
  return [width, set];
}
