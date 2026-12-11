import { readPaths, unhideSessions, useResource, type HiddenSessionsResponseDTO } from '../api';
import { Button, Dialog, useToast } from '../components/ui';
import { AgentIcon } from '../components/AgentIcon';
import { folderLabel } from './format';

interface HiddenDialogProps {
  open: boolean;
  onClose: () => void;
  /** Called after a restore, so the list and counts refresh now (not only on the next live event). */
  onChanged: () => void;
}

/** Hidden sessions with Unhide per row and Unhide all. Fetched only while open. */
export function HiddenDialog({ open, onClose, onChanged }: HiddenDialogProps) {
  const hidden = useResource<HiddenSessionsResponseDTO>(open ? readPaths.hidden() : null);
  const toast = useToast();
  const items = hidden.data?.sessions ?? [];

  const restore = async (body: Parameters<typeof unhideSessions>[0]) => {
    const res = await unhideSessions(body);
    if (!res.ok) {
      toast(res.message || 'Could not restore session', 'error');
      return;
    }
    toast(res.data.message || 'Restored session');
    hidden.reload();
    onChanged();
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Hidden sessions"
      description="Hidden sessions are excluded from this UI, search, and all agents. Restore one session or all of them at any time."
      footer={
        <>
          {items.length > 0 && (
            <Button variant="secondary" onClick={() => restore({ all: true })}>
              Unhide all
            </Button>
          )}
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        </>
      }
    >
      {hidden.error && (
        <p role="alert" className="text-13 text-danger">
          {hidden.error}
        </p>
      )}
      {hidden.data && items.length === 0 && <p className="text-13 text-tertiary">No hidden sessions.</p>}
      <ul className="flex max-h-[50vh] flex-col gap-1 overflow-y-auto">
        {items.map((item) => (
          <li key={item.id} className="flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-subtle">
            <AgentIcon tool={item.tool} size={14} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-13 text-primary">{item.title || item.id}</span>
              <span className="block truncate text-12 text-tertiary">
                {item.toolName}
                {item.cwdShort ? ` · ${folderLabel(item.cwdShort)}` : ''}
              </span>
            </span>
            <Button size="sm" onClick={() => restore({ session: item.id })}>
              Unhide
            </Button>
          </li>
        ))}
      </ul>
    </Dialog>
  );
}
