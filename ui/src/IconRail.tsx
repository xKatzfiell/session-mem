export function IconRail() {
  return (
    <nav aria-label="Main" className="flex w-14 shrink-0 flex-col items-center gap-2 border-r border-neutral-800 py-3">
      <div aria-hidden="true" className="mb-2 flex h-8 w-8 items-center justify-center rounded-lg bg-neutral-900 text-xs font-bold text-violet-300">
        SM
      </div>
      <button type="button" aria-label="Sessions" aria-current="page" title="Sessions"
        className="flex h-9 w-9 items-center justify-center rounded-lg bg-neutral-800 text-neutral-100">
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <path d="M4 6h16M4 12h16M4 18h10" />
        </svg>
      </button>
      <button type="button" aria-label="Settings (coming soon)" title="Settings (coming soon)" disabled
        className="mt-auto flex h-9 w-9 items-center justify-center rounded-lg text-neutral-500 disabled:cursor-not-allowed">
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <circle cx="12" cy="12" r="3" />
          <path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1" />
        </svg>
      </button>
    </nav>
  );
}
