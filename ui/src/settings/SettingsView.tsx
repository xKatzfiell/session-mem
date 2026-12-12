import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { saveSettings, useHealth, useHiddenSessions, useSettings, useUpdateStatus, type Settings, type SettingsPatch } from '../api';
import { runUpdate } from '../app/update';
import { useSidebar } from '../app/sidebarContext';
import { useDelayedFlag } from '../app/useDelayedFlag';
import { Button, EmptyState, Skeleton, useToast } from '../components/ui';
import { SearchGlyph } from '../sidebar/icons';
import { SECTIONS, SECTION_IDS, matchesQuery, sectionLabel, useSettingsSection, type SectionId, type SettingCard, type SettingItem } from './model';
import { SECTION_ICONS, buildSection, type SectionContext } from './sections';

type Status = { kind: 'saving' } | { kind: 'saved' } | { kind: 'error'; message: string; retry: () => void } | null;

export function SettingsView() {
  const { data, error, loading, reload } = useSettings();
  const health = useHealth();
  const hidden = useHiddenSessions();
  const update = useUpdateStatus();
  const toast = useToast();
  const { openHidden } = useSidebar();
  const section = useSettingsSection();
  const [query, setQuery] = useState('');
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

  const q = query.trim().toLowerCase();
  const searching = q !== '';

  // Every section's cards, filtered by the search. Built only when the data is in.
  const cardsBySection = new Map<SectionId, SettingCard[]>();
  if (data && base && shown) {
    const ctx: SectionContext = {
      data,
      shown,
      health: health.data,
      healthFailed: Boolean(health.error),
      hiddenCount: hidden.data?.total ?? 0,
      save: (patch) => void save(base, patch),
      openHidden,
      update: update.data,
      onUpdate: () => void runUpdate(toast),
    };
    for (const id of SECTION_IDS) {
      const cards = buildSection(id, ctx)
        .map((card) => ({ ...card, items: card.items.filter((item) => matchesQuery(item, q)) }))
        .filter((card) => card.items.length > 0);
      cardsBySection.set(id, cards);
    }
  }

  const navSections = SECTIONS.filter((s) => !searching || (cardsBySection.get(s.id)?.length ?? 0) > 0);
  const navGroups = groupNav(navSections);
  const matchCount = SECTION_IDS.filter((id) => (cardsBySection.get(id)?.length ?? 0) > 0).length;

  return (
    <div className={`flex min-h-0 flex-1 flex-col min-[861px]:flex-row`}>
      <aside className={`flex shrink-0 flex-col gap-3 border-b border-hairline bg-surface p-3 min-[861px]:w-(--sidebar-w) min-[861px]:min-h-0 min-[861px]:border-r min-[861px]:border-b-0`}>
        <h2 className="hidden text-14 font-semibold min-[861px]:block">Settings</h2>
        <SearchField value={query} onChange={setQuery} />
        <nav aria-label="Settings sections" className={`flex min-w-0 gap-1 overflow-x-auto min-[861px]:flex-1 min-[861px]:flex-col min-[861px]:overflow-visible`}>
          {navGroups.map((group, index) => (
            <div key={index} className={`flex shrink-0 gap-1 min-[861px]:flex-col ${group.bottom ? `min-[861px]:mt-auto` : ''}`}>
              {group.heading && <p className={`hidden px-2 pt-3 text-11 text-tertiary min-[861px]:block`}>{group.heading}</p>}
              {group.ids.map((id) => {
                const Icon = SECTION_ICONS[id];
                const active = id === section;
                return (
                  <a
                    key={id}
                    href={`#/settings/${id}`}
                    aria-current={active ? 'page' : undefined}
                    className={`flex shrink-0 items-center gap-2 rounded-md px-2 py-1.5 text-13 transition-colors duration-fast ease-openbot ${active ? 'bg-active font-medium text-primary' : 'text-secondary hover:bg-active hover:text-primary'}`}
                  >
                    <Icon size={16} />
                    {sectionLabel(id)}
                  </a>
                );
              })}
            </div>
          ))}
        </nav>
      </aside>

      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-8 px-6 py-8">
          <header className="flex flex-wrap items-center justify-between gap-3">
            <h1 className="text-20 font-semibold">{searching ? 'Search results' : sectionLabel(section)}</h1>
            <StatusLine status={status} />
          </header>

          {!data || !shown ? (
            error ? (
              <div role="alert">
                <EmptyState title="Couldn't load settings" description={error} action={<Button onClick={reload}>Try again</Button>} />
              </div>
            ) : showSkeleton ? (
              <div aria-busy="true" className="flex flex-col gap-3">
                <Skeleton className="h-12 w-full" />
                <Skeleton className="h-12 w-full" />
              </div>
            ) : null
          ) : searching ? (
            matchCount === 0 ? (
              <EmptyState
                title="No settings match"
                description={`Nothing matches "${query.trim()}".`}
                action={<Button onClick={() => setQuery('')}>Clear search</Button>}
              />
            ) : (
              SECTION_IDS.map((id) => {
                const cards = cardsBySection.get(id) ?? [];
                if (cards.length === 0) return null;
                return (
                  <ResultSection key={id} title={sectionLabel(id)}>
                    <Cards cards={cards} level={3} searching />
                  </ResultSection>
                );
              })
            )
          ) : (
            <div key={section} className="flex flex-col gap-8">
              <Cards cards={cardsBySection.get(section) ?? []} level={2} searching={false} />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function SearchField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <div className="flex h-8 shrink-0 items-center gap-2 rounded-md bg-raised px-2 text-tertiary focus-within:text-secondary">
      <SearchGlyph />
      <input
        type="search"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          // Escape clears the search first. With nothing typed it falls through to the app, which leaves Settings.
          if (event.key === 'Escape' && value) {
            event.preventDefault();
            onChange('');
          }
        }}
        placeholder="Search settings…"
        aria-label="Search settings"
        autoComplete="off"
        spellCheck={false}
        className="min-w-0 flex-1 bg-transparent text-13 text-primary outline-none placeholder:text-tertiary [&::-webkit-search-cancel-button]:hidden"
      />
    </div>
  );
}

/** Consecutive sections with the same `group` share a heading. The About block sits at the bottom of the nav. */
function groupNav(sections: ReadonlyArray<(typeof SECTIONS)[number]>): Array<{ heading?: string; bottom: boolean; ids: SectionId[] }> {
  const groups: Array<{ heading?: string; bottom: boolean; ids: SectionId[] }> = [];
  for (const s of sections) {
    const last = groups[groups.length - 1];
    if (last && last.heading === s.group && !last.bottom && s.group !== undefined) last.ids.push(s.id);
    else groups.push({ heading: s.group, bottom: s.id === 'about', ids: [s.id] });
  }
  return groups;
}

function ResultSection({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-6">
      <h2 id={id} className="text-14 font-semibold">{title}</h2>
      {children}
    </section>
  );
}

function Cards({ cards, level, searching }: { cards: SettingCard[]; level: 2 | 3; searching: boolean }) {
  const Heading = level === 2 ? 'h2' : 'h3';
  return (
    <>
      {cards.map((card) => (
        <div key={card.id} className="flex flex-col gap-2">
          {card.title && <Heading className="px-1 text-13 font-medium text-secondary">{card.title}</Heading>}
          {card.help && !searching && <p className="px-1 text-12 text-secondary">{card.help}</p>}
          <div className="flex flex-col divide-y divide-hairline rounded-lg border border-hairline bg-surface px-4">
            {card.items.map((item) => (
              <SettingRow key={item.id} item={item} />
            ))}
          </div>
        </div>
      ))}
    </>
  );
}

/** Title and description on the left, control on the right. A body (such as a command) goes under them. */
function SettingRow({ item }: { item: SettingItem }) {
  const id = useId();
  return (
    <div className="flex flex-col gap-3 py-3">
      <div className="flex items-center gap-3">
        {item.icon && <span className="flex shrink-0">{item.icon}</span>}
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span id={id} className="text-13 font-medium">{item.title}</span>
          {item.description && <span className="text-12 text-secondary">{item.description}</span>}
        </div>
        {item.control?.(id)}
      </div>
      {item.body}
    </div>
  );
}

function StatusLine({ status }: { status: Status }) {
  return (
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
}
