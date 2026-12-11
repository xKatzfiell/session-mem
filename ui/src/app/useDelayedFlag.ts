import { useEffect, useState } from 'react';

/** True only after `active` has stayed true for `delay` ms, so a fast load never flashes a skeleton. */
export function useDelayedFlag(active: boolean, delay = 250): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!active) {
      setShown(false);
      return;
    }
    const id = window.setTimeout(() => setShown(true), delay);
    return () => window.clearTimeout(id);
  }, [active, delay]);
  return shown;
}
