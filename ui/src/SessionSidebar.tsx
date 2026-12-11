import { AgentIcon } from './AgentIcon';
import { groupSessions } from './groupSessions';
import { useSessions } from './useSessions';

export function SessionSidebar() {
  const { data, error } = useSessions();

  return (
    <aside aria-label="Sessions" className="flex w-72 shrink-0 flex-col border-r border-neutral-800 bg-neutral-900/40">
      <header className="flex items-baseline justify-between px-4 py-3">
        <h2 className="text-sm font-semibold">Sessions</h2>
        {data && <span className="text-xs text-neutral-500">{data.sessions.length}</span>}
      </header>
      <div className="flex-1 overflow-y-auto px-2 pb-4">
        {error && <p role="alert" className="px-2 py-4 text-sm text-red-300">{error}</p>}
        {!error && !data && <p className="px-2 py-4 text-sm text-neutral-500">Loading...</p>}
        {data && groupSessions(data.sessions).map(([group, items]) => (
          <section key={group} className="mb-3">
            <h3 className="px-2 pb-1 pt-2 text-xs font-medium uppercase tracking-wide text-neutral-500">{group}</h3>
            <ul>
              {items.map((s) => (
                <li key={s.id}>
                  <button type="button" className="flex w-full items-start gap-2 rounded-md px-2 py-2 text-left hover:bg-neutral-800/70">
                    <span className="mt-0.5"><AgentIcon tool={s.tool} /></span>
                    <span className="min-w-0">
                      <span className="block truncate text-sm text-neutral-100">{s.title}</span>
                      <span className="block truncate text-xs text-neutral-500">{s.toolName} · {s.cwdShort}</span>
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
