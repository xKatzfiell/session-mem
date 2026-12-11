import { Button } from '../components/ui';

interface BulkBarProps {
  count: number;
  allSelected: boolean;
  /** Selected sessions that can be moved to Trash. The rest can only be hidden. */
  deletable: number;
  trash: boolean;
  onToggleAll: () => void;
  onDone: () => void;
  onHide: () => void;
  onDelete: () => void;
}

/** Footer of the sidebar while multi-select is on: count, select all, hide and delete for the checked rows. */
export function BulkBar({ count, allSelected, deletable, trash, onToggleAll, onDone, onHide, onDelete }: BulkBarProps) {
  const skipped = count - deletable;
  return (
    <div className="flex flex-col gap-2 border-t border-hairline bg-surface p-3">
      <div className="flex items-center justify-between text-12">
        <span className="tabular-nums text-secondary">{count} selected</span>
        <span className="flex gap-3">
          <button type="button" onClick={onToggleAll} className="cursor-pointer text-accent hover:underline">
            {allSelected ? 'Clear' : 'Select all'}
          </button>
          <button type="button" onClick={onDone} className="cursor-pointer text-accent hover:underline">
            Done
          </button>
        </span>
      </div>
      <div className="flex gap-2">
        <Button size="sm" className="flex-1" disabled={count === 0} onClick={onHide}>
          Hide{count > 0 ? ` (${count})` : ''}
        </Button>
        <Button size="sm" variant="danger" className="flex-1" disabled={deletable === 0} onClick={onDelete}>
          {trash ? 'Move to Trash' : 'Delete'}
          {deletable > 0 ? ` (${deletable})` : ''}
        </Button>
      </div>
      {skipped > 0 && (
        <p className="text-11 text-tertiary">
          {skipped} shared-database session{skipped === 1 ? '' : 's'} can only be hidden.
        </p>
      )}
    </div>
  );
}
