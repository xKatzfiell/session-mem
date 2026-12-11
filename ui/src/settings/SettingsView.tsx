import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { saveSettings, useHealth, useSettings, type AITool, type Settings, type SettingsPatch } from '../api';
import { ViewFrame } from '../app/ViewFrame';
import { useDelayedFlag } from '../app/useDelayedFlag';
import { AgentIcon } from '../components/AgentIcon';
import { Button, EmptyState, Menu, Segmented, Skeleton } from '../components/ui';
import { applyTheme } from '../theme';
import { Switch } from './Switch';

type Status = { kind: 'saving' } | { kind: 'saved' } | { kind: 'error'; message: string; retry: () => void } | null;

const THEMES: ReadonlyArray<{ value: Settings['theme']; label: string }> = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

export function SettingsView() {
  const { data, error, loading, reload } = useSettings();
  const health = useHealth();
  // Optimistic value: shown until the server answers, and ignored once `data` changes (a reload replaces it).
  const [pending, setPending] = useState<{ base: Settings; value: Settings } | null>(null);
  const [status, setStatus] = useState<Status>(null);
  const seq = useRef(0);
  const savedTimer = useRef<number | undefined>(undefined);
  const showSkeleton = useDelayedFlag(loading && data === null);

  useEffect(() => () => window.clearTimeout(savedTimer.current), []);

  const base = data?.settings ?? null;
  const shown = base && pending && pending.base === base ? pending.value : base;

  async function save(from: Settings, patch: SettingsPatch) {
    const id = ++seq.current;
    setPending({ base: from, value: { ...from, ...patch } });
    setStatus({ kind: 'saving' });
    const res = await saveSettings(patch);
    if (id !== seq.current) return; // A newer save owns the status line.
    if (res.ok) {
      setPending({ base: from, value: res.data.settings });
      setStatus({ kind: 'saved' });
      window.clearTimeout(savedTimer.current);
      savedTimer.current = window.setTimeout(() => setStatus(null), 2500);
      reload();
    } else {
      setPending(null);
      setStatus({ kind: 'error', message: res.message, retry: () => void save(from, patch) });
    }
  }

  const toggleAgent = (tool: AITool, on: boolean) => {
    if (!base || !shown) return;
    const off = new Set<AITool>(shown.disabledTools);
    if (on) off.delete(tool);
    else off.add(tool);
    void save(base, { disabledTools: [...off] });
  };

  const actions = (
    <div role="status" aria-live="polite" className="flex items-center gap-2 text-12">
      {status?.kind === 'saving' && <span className="text-secondary">Saving…</span>}
      {status?.kind === 'saved' && <span className="text-live-green">Saved</span>}
      {status?.kind === 'error' && (
        <>
          <span className="text-danger">{status.message}</span>
          <Button size="sm" onClick={status.retry}>Retry</Button>
        </>
      )}
    </div>
  );

  if (!base || !shown) {
    return (
      <ViewFrame title="Settings">
        {error ? (
          <div role="alert">
            <EmptyState title="Couldn't load settings" description={error} action={<Button onClick={reload}>Try again</Button>} />
          </div>
        ) : showSkeleton ? (
          <div aria-busy="true" className="flex flex-col gap-3">
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </div>
        ) : null}
      </ViewFrame>
    );
  }

  const off = new Set(shown.disabledTools);

  return (
    <ViewFrame title="Settings" actions={actions}>
      {data && data.terminals.length > 0 && (
        <Section title="Terminal" help="Resume opens a session in this app. Automatic uses the first installed of cmux, Ghostty or Terminal.">
          <SettingRow
            title="Resume in"
            description="Also the default for the Resume button's menu."
            control={() => {
              const saved = data.terminals.find((t) => t.id === shown.terminal);
              const automatic = data.terminals.find((t) => t.id === data.terminal)?.name;
              return (
                <Menu
                  label="Resume in"
                  variant="secondary"
                  items={[
                    {
                      id: 'automatic',
                      label: automatic ? `Automatic (${automatic})` : 'Automatic',
                      checked: saved === undefined,
                      onSelect: () => void save(base, { terminal: null }),
                    },
                    ...data.terminals.map((t) => ({
                      id: t.id,
                      label: t.name,
                      checked: saved?.id === t.id,
                      onSelect: () => void save(base, { terminal: t.id }),
                    })),
                  ]}
                >
                  {saved?.name ?? 'Automatic'}
                </Menu>
              );
            }}
          />
        </Section>
      )}

      <Section title="Agents" help="A switched-off agent is hidden from the session list, quota rings, search and MCP results. Its files are not touched.">
        {data?.agents.length ? (
          data.agents.map((agent) => (
            <SettingRow
              key={agent.id}
              icon={<AgentIcon tool={agent.id} size={16} />}
              title={agent.name}
              description={`${agent.count} session${agent.count === 1 ? '' : 's'}`}
              control={(labelledBy) => (
                <Switch checked={!off.has(agent.id)} labelledBy={labelledBy} onChange={(on) => toggleAgent(agent.id, on)} />
              )}
            />
          ))
        ) : (
          <p className="py-3 text-13 text-secondary">No agents found on this machine yet.</p>
        )}
      </Section>

      <Section title="Duplicates">
        <SettingRow
          title="Hide OpenBot duplicates"
          description="Claude and Codex sessions that OpenBot ran are listed once, under OpenBot."
          control={(labelledBy) => (
            <Switch
              checked={shown.hideOpenBotDuplicates}
              labelledBy={labelledBy}
              onChange={(on) => void save(base, { hideOpenBotDuplicates: on })}
            />
          )}
        />
      </Section>

      <Section title="Appearance">
        <SettingRow
          title="Theme"
          description="System follows the operating system."
          control={() => (
            <Segmented
              label="Theme"
              value={shown.theme}
              options={THEMES}
              onChange={(theme) => {
                applyTheme(theme);
                void save(base, { theme });
              }}
            />
          )}
        />
      </Section>

      <Section title="About">
        <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-3 py-3 text-13">
          <dt className="text-tertiary">Version</dt>
          <dd>{health.data?.version ?? (health.error ? 'unknown' : '…')}</dd>
          <dt className="text-tertiary">Server</dt>
          <dd><code className="text-12">{window.location.origin}</code></dd>
          <dt className="text-tertiary">Context hook</dt>
          <dd className="text-secondary">
            Opt-in. Run <code className="text-12 text-primary">sessionmem install --context-hook</code> to add recent sessions from the current folder when Claude Code starts.
          </dd>
        </dl>
      </Section>
    </ViewFrame>
  );
}

function Section({ title, help, children }: { title: string; help?: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <h2 id={id} className="text-14 font-semibold">{title}</h2>
      {help && <p className="text-12 text-secondary">{help}</p>}
      <div className="flex flex-col divide-y divide-hairline rounded-md border border-hairline bg-surface px-4">{children}</div>
    </section>
  );
}

function SettingRow({
  icon,
  title,
  description,
  control,
}: {
  icon?: ReactNode;
  title: string;
  description?: string;
  control: (labelledBy: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div className="flex items-center gap-3 py-3">
      {icon && <span className="flex shrink-0">{icon}</span>}
      <div className="flex min-w-0 flex-1 flex-col">
        <span id={id} className="text-13 font-medium">{title}</span>
        {description && <span className="text-12 text-secondary">{description}</span>}
      </div>
      {control(id)}
    </div>
  );
}
