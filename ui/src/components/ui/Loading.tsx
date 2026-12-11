/** Indeterminate spinner. The label is for screen readers only. Motion is reduced by the global rule in index.css. */
export function Spinner({ label = 'Loading', size = 16 }: { label?: string; size?: number }) {
  return (
    <span role="status" className="inline-flex">
      <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" className="animate-spin text-secondary">
        <path d="M21 12a9 9 0 1 1-6.2-8.55" />
      </svg>
      <span className="sr-only">{label}</span>
    </span>
  );
}

/** Placeholder block for content that is loading. Give it the size of what it stands for. */
export function Skeleton({ className = '' }: { className?: string }) {
  return <span aria-hidden="true" className={`block animate-pulse rounded-sm bg-active ${className}`} />;
}
