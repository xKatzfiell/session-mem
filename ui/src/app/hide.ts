import { hideSessions, unhideSessions, type HideResponseDTO, type MutationResult } from '../api';
import type { ShowToast } from '../components/ui';

/** Hides sessions and shows "Hidden" with Undo for a few seconds, as the legacy UI does. */
export async function hideWithUndo(ids: string[], toast: ShowToast, reload: () => void): Promise<MutationResult<HideResponseDTO>> {
  const res = await hideSessions(ids);
  if (!res.ok) {
    toast(res.message || 'Could not hide session', 'error');
    return res;
  }
  const hidden = res.data.hiddenIds;
  if (hidden.length > 0) {
    toast(hidden.length === 1 ? 'Session hidden' : `${hidden.length} sessions hidden`, 'info', {
      label: 'Undo',
      onClick: () => void restore(hidden, toast, reload),
    });
    reload();
  }
  return res;
}

async function restore(ids: string[], toast: ShowToast, reload: () => void): Promise<void> {
  const res = await unhideSessions({ sessions: ids });
  if (res.ok) toast(res.data.message || 'Restored session');
  else toast(res.message || 'Could not restore session', 'error');
  reload();
}
