import { useEffect, useRef } from 'react';
import { applyUpdate, useUpdateStatus } from '../api';
import { useToast, type ShowToast } from '../components/ui';

const INSTALL_COMMAND = 'npx @katzfiell/session-mem@latest install';

/** Installs the update, waits for the restarted worker to report the new version, then reloads the page. */
export async function runUpdate(toast: ShowToast): Promise<void> {
  toast('Updating SessionMem…');
  const res = await applyUpdate();
  if (!res.ok) {
    toast(res.message, 'error');
    return;
  }
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 700));
    try {
      const health = (await (await fetch('/api/health')).json()) as { version?: string };
      if (health.version === res.data.version) {
        window.location.reload();
        return;
      }
    } catch {
      // The worker is restarting.
    }
  }
  toast(`Updated to ${res.data.version}. Reload the page if it does not come back.`, 'error');
}

/** Once per page load: a toast when a newer SessionMem is on npm, with an Update button when it can install itself. */
export function UpdateNotice() {
  const status = useUpdateStatus().data;
  const toast = useToast();
  const shown = useRef(false);
  useEffect(() => {
    if (!status?.available || shown.current) return;
    shown.current = true;
    if (status.canApply) toast(`SessionMem ${status.latest} is available.`, 'info', { label: 'Update', onClick: () => void runUpdate(toast) });
    else toast(`SessionMem ${status.latest} is available. Run: ${INSTALL_COMMAND}`);
  }, [status, toast]);
  return null;
}

