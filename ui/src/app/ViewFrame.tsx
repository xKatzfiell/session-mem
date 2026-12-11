import type { ReactNode } from 'react';

/**
 * Header bar and scrolling body for the secondary views (Usage, Links, Settings).
 * `fill` gives the body the whole height with no padding, for a canvas such as the Links graph.
 */
export function ViewFrame({ title, actions, fill = false, children }: { title: string; actions?: ReactNode; fill?: boolean; children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-hairline px-6">
        <h1 className="text-14 font-semibold">{title}</h1>
        {actions}
      </header>
      {fill ? (
        <div className="flex min-h-0 flex-1 flex-col">{children}</div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6">
          <div className="mx-auto flex w-full max-w-4xl flex-col gap-8">{children}</div>
        </div>
      )}
    </div>
  );
}
