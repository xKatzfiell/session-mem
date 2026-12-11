import { useSessions } from '../api';
import { groupSessions } from '../sessions/groupSessions';
import { EmptyState, Skeleton } from './ui';
import { AgentIcon } from './AgentIcon';

export function SessionSidebar() {
  const { data, error, loading } = useSessions();

  return (
    <aside id="session-sidebar" aria-label="Sessions" className="flex w-72 shrink-0 flex-col border-r border-hairline bg-surface">
      <header className="flex items-baseline justify-between px-4 py-3">
        <h2 className="text-14 font-semibold">Sessions</h2>
        {data && <span className="text-12 tabular-nums text-tertiary">{data.sessions.length}</span>}
      </header>
      <div className="flex-1 overflow-y-auto px-2 pb-4">
        {error && <p role="alert" className="px-2 py-4 text-13 text-danger">{error}</p>}
        {!error && loading && !data && (
          <div aria-busy="true" className="flex flex-col gap-3 px-2 py-2">
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-4/5" />
          </div>
        )}
        {data && data.sessions.length === 0 && <EmptyState title="No sessions yet" />}
        {data && groupSessions(data.sessions).map(([group, items]) => (
          <section key={group} className="mb-3">
            <h3 className="px-2 pb-1 pt-2 text-11 font-medium uppercase tracking-wide text-tertiary">{group}</h3>
            <ul>
              {items.map((s) => (
                <li key={s.id}>
                  <button type="button" className="flex w-full cursor-pointer items-start gap-2 rounded-md px-2 py-2 text-left hover:bg-active">
                    <span className="mt-0.5"><AgentIcon tool={s.tool} /></span>
                    <span className="min-w-0">
                      <span className="block truncate text-13 text-primary">{s.title}</span>
                      <span className="block truncate text-12 text-tertiary">{s.toolName} · {s.cwdShort}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </aside>
  );
}
