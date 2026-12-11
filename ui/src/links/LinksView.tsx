import type { ReactNode } from 'react';
import { useLinks } from '../api';
import { ViewFrame } from '../app/ViewFrame';
import { useDelayedFlag } from '../app/useDelayedFlag';
import { Button, EmptyState, Skeleton } from '../components/ui';
import { LinksGraph } from './LinksGraph';

export function LinksView() {
  const { data, error, loading, reload } = useLinks();
  const showSkeleton = useDelayedFlag(loading && data === null);
  const graph = data !== null && data.links.length > 0;

  let body: ReactNode;
  if (graph) {
    body = <LinksGraph data={data} />;
  } else if (!data) {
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
  } else {
    body = <EmptyState title="No linked chats yet." description="Transfers and SessionMem MCP reads show up here." />;
  }

  return (
    <ViewFrame title="Links" fill={graph}>
      {body}
    </ViewFrame>
  );
}
