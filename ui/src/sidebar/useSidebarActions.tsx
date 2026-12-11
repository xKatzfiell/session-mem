import { useState, type ReactNode } from 'react';
import { deleteSessions, hideSessions, setPinned, type SessionSummaryDTO } from '../api';
import { ConfirmDialog, useToast } from '../components/ui';

interface PendingDelete {
  ids: string[];
  titles: string[];
  skipped: number;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Pin, hide and delete for sidebar rows. Shared-database sessions (canDelete false) can only be hidden.
 * `dialog` must be rendered once by the caller (the Move to Trash confirmation).
 */
export function useSidebarActions(
  known: Map<string, SessionSummaryDTO>,
  onRemoved: (ids: string[]) => void,
  trash: boolean,
): {
  pin: (ids: string[], pinned: boolean) => Promise<void>;
  hide: (ids: string[]) => Promise<void>;
  askDelete: (ids: string[]) => void;
  dialog: ReactNode;
} {
  const toast = useToast();
  const [pending, setPending] = useState<PendingDelete | null>(null);
  const [busy, setBusy] = useState(false);

  const pin = async (ids: string[], pinned: boolean) => {
    const res = await setPinned(ids, pinned);
    if (!res.ok) toast(res.message || 'Could not update the pin', 'error');
  };

  const hide = async (ids: string[]) => {
    const res = await hideSessions(ids);
    if (!res.ok) {
      toast(res.message || 'Could not hide session', 'error');
      return;
    }
    onRemoved(res.data.hiddenIds);
    toast(ids.length === 1 ? 'Session hidden' : `${ids.length} sessions hidden`);
  };

  const askDelete = (ids: string[]) => {
    const unique = [...new Set(ids)];
    const deletable = unique.filter((id) => known.get(id)?.canDelete !== false);
    if (deletable.length === 0) {
      toast('Shared database sessions cannot be deleted. Use Hide instead.', 'error');
      return;
    }
    setPending({
      ids: deletable,
      titles: deletable.map((id) => known.get(id)?.title || id),
      skipped: unique.length - deletable.length,
    });
  };

  const confirm = async () => {
    if (!pending) return;
    setBusy(true);
    const res = await deleteSessions(pending.ids);
    setBusy(false);
    setPending(null);
    if (!res.ok) {
      toast(res.message || 'Delete failed', 'error');
      return;
    }
    onRemoved(res.data.deletedIds);
    toast(res.data.message || 'Session moved to Trash');
  };

  const n = pending?.ids.length ?? 0;
  const dialog = (
    <ConfirmDialog
      open={pending !== null}
      title={trash ? `Move ${n === 1 ? 'session' : plural(n, 'session')} to Trash?` : `Delete ${plural(n, 'session')} permanently?`}
      confirmLabel={trash ? 'Move to Trash' : 'Delete permanently'}
      danger
      busy={busy}
      onConfirm={confirm}
      onCancel={() => setPending(null)}
      message={
        pending && (
          <>
            <ul className="max-h-40 overflow-y-auto">
              {pending.titles.slice(0, 8).map((title, i) => (
                <li key={i} className="truncate py-0.5 text-primary">
                  {title}
                </li>
              ))}
              {n > 8 && <li className="text-tertiary">and {n - 8} more</li>}
            </ul>
            {pending.skipped > 0 && (
              <p className="pt-2">{plural(pending.skipped, 'shared-database session')} skipped. They can only be hidden.</p>
            )}
          </>
        )
      }
    />
  );

  return { pin, hide, askDelete, dialog };
}
