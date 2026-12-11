import type { ReactNode } from 'react';
import { useLinks, type LinksResponse } from '../api';
import { useSelection } from '../app/selection';
import { ViewFrame } from '../app/ViewFrame';
import { useDelayedFlag } from '../app/useDelayedFlag';
import { Button, EmptyState, Skeleton } from '../components/ui';

type LinkSession = LinksResponse['sessions'][number];

const DATE = { year: 'numeric', month: 'short', day: 'numeric' } as const;

export function LinksView() {
  const { data, error, loading, reload } = useLinks();
  const showSkeleton = useDelayedFlag(loading && data === null);

  let body: ReactNode;
  if (!data) {
    body = error ? (
      <div role="alert">
        <EmptyState title="Couldn't load linked chats" description={error} action={<Button onClick={reload}>Try again</Button>} />
      </div>
    ) : showSkeleton ? (
      <div aria-busy="true" className="flex flex-col gap-2">
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-12 w-full" />
      </div>
    ) : null;
  } else if (data.links.length === 0) {
    body = <EmptyState title="No linked chats yet." description="Transfers and SessionMem MCP reads show up here." />;
  } else {
    const byId = new Map<string, LinkSession>(data.sessions.map((s) => [s.id, s]));
    body = (
      <ul className="flex flex-col gap-2">
        {data.links.map((link) => (
          <li key={`${link.kind}:${link.from}:${link.to}:${link.at ?? ''}`} className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-hairline bg-surface px-4 py-3 text-13">
            <SessionEnd id={link.from} byId={byId} />
            <span aria-hidden="true" className="text-tertiary">→</span>
            <SessionEnd id={link.to} byId={byId} />
            <span className="rounded-pill bg-active px-2 text-12 leading-5 text-secondary">
              {link.kind === 'transfer' ? 'Transfer' : 'MCP read'}
            </span>
            {link.at !== undefined && (
              <span className="text-12 text-tertiary">{new Date(link.at * 1000).toLocaleDateString(undefined, DATE)}</span>
            )}
          </li>
        ))}
      </ul>
    );
  }

  return (
    <ViewFrame title="Links">
      {body}
    </ViewFrame>
  );
}

/** One end of a link: the session title (opens it) and its agent in brackets. */
function SessionEnd({ id, byId }: { id: string; byId: ReadonlyMap<string, LinkSession> }) {
  const { select } = useSelection();
  const session = byId.get(id);
  const title = session ? session.title || 'Untitled session' : id;
  return (
    <span className="inline-flex min-w-0 items-baseline gap-1">
      <button type="button" onClick={() => select(id)} className="cursor-pointer truncate text-left font-semibold text-primary hover:underline">
        {title}
      </button>
      {session && <span className="text-12 text-tertiary">({session.toolName || session.tool})</span>}
    </span>
  );
}
