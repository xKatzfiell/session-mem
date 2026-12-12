import { useState, type KeyboardEvent } from 'react';
import { createNote, deleteNote, editNote, useNotes, type Note } from '../api';
import { ViewFrame } from '../app/ViewFrame';
import { Button, ConfirmDialog, EmptyState, Skeleton, useToast } from '../components/ui';
import { useDelayedFlag } from '../app/useDelayedFlag';

const FIELD = 'w-full rounded-md border border-hairline bg-canvas px-3 py-2 text-13 text-primary placeholder:text-tertiary';

/** Escape inside a field must not leave the view (Shell's Escape handler skips handled events). */
const keepEscape = (onEscape?: () => void) => (e: KeyboardEvent) => {
  if (e.key !== 'Escape') return;
  e.preventDefault();
  onEscape?.();
};

/** Notes and decisions saved by you or by an agent (MCP `notes`). Agents see the ones for their folder at session start. */
export function NotesView() {
  const { data, error, loading, reload } = useNotes();
  const toast = useToast();
  const [text, setText] = useState('');
  const [project, setProject] = useState('');
  const [busy, setBusy] = useState(false);
  const showSkeleton = useDelayedFlag(loading && data === null);

  async function add() {
    setBusy(true);
    const res = await createNote({ text, project: project.trim() || null });
    setBusy(false);
    if (!res.ok) return toast(res.message, 'error');
    setText('');
    reload();
  }

  const notes = data?.notes ?? [];
  return (
    <ViewFrame title="Notes">
      <form
        className="flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            keepEscape()(e);
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && text.trim()) void add();
          }}
          rows={3}
          maxLength={2000}
          placeholder="A decision or fact agents should remember, e.g. “Use pnpm in this repo”"
          aria-label="New note"
          className={`${FIELD} resize-y`}
        />
        <div className="flex items-center gap-2">
          <input
            value={project}
            onChange={(e) => setProject(e.target.value)}
            onKeyDown={keepEscape()}
            placeholder="Project folder or name (empty = all projects)"
            aria-label="Project"
            className={`${FIELD} h-8 flex-1 py-0`}
          />
          <Button type="submit" variant="primary" disabled={busy || text.trim() === ''}>
            Add note
          </Button>
        </div>
      </form>

      {showSkeleton && <Skeleton className="h-24" />}
      {error && <EmptyState title="Could not load notes" description={error} />}
      {data && notes.length === 0 && (
        <EmptyState title="No notes yet" description="Notes you or your agents save appear here. Agents read them with the notes MCP tool and at session start." />
      )}
      {notes.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-3 p-0">
          {notes.map((note) => (
            <NoteCard key={note.id} note={note} onChanged={reload} />
          ))}
        </ul>
      )}
    </ViewFrame>
  );
}

function NoteCard({ note, onChanged }: { note: Note; onChanged: () => void }) {
  const toast = useToast();
  const [draft, setDraft] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  async function save() {
    if (draft === null) return;
    setBusy(true);
    const res = await editNote(note.id, draft);
    setBusy(false);
    if (!res.ok) return toast(res.message, 'error');
    setDraft(null);
    onChanged();
  }

  async function remove() {
    setBusy(true);
    const res = await deleteNote(note.id);
    setBusy(false);
    setConfirming(false);
    if (!res.ok) return toast(res.message, 'error');
    onChanged();
  }

  const meta = [note.project ?? 'All projects', `updated ${new Date(note.updatedAt).toLocaleDateString()}`];
  if (note.expiresAt) meta.push(`expires ${new Date(note.expiresAt).toLocaleDateString()}`);

  return (
    <li className="flex flex-col gap-2 rounded-md border border-hairline bg-surface p-4">
      {draft === null ? (
        <p className="m-0 whitespace-pre-wrap text-13 text-primary">{note.text}</p>
      ) : (
        <textarea
          value={draft}
          autoFocus
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            keepEscape(() => setDraft(null))(e);
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void save();
          }}
          rows={3}
          maxLength={2000}
          aria-label="Edit note"
          className={`${FIELD} resize-y`}
        />
      )}
      <div className="flex items-center justify-between gap-2">
        <span className="text-12 text-tertiary">{meta.join(' · ')}</span>
        <span className="flex gap-1">
          {draft === null ? (
            <>
              <Button size="sm" onClick={() => setDraft(note.text)}>
                Edit
              </Button>
              <Button size="sm" onClick={() => setConfirming(true)}>
                Delete
              </Button>
            </>
          ) : (
            <>
              <Button size="sm" onClick={() => setDraft(null)}>
                Cancel
              </Button>
              <Button size="sm" variant="primary" disabled={busy || draft.trim() === ''} onClick={() => void save()}>
                Save
              </Button>
            </>
          )}
        </span>
      </div>
      {confirming && (
        <ConfirmDialog
          open
          title="Delete note?"
          message={<>Agents will no longer see this note.</>}
          confirmLabel="Delete"
          danger
          busy={busy}
          onConfirm={() => void remove()}
          onCancel={() => setConfirming(false)}
        />
      )}
    </li>
  );
}
