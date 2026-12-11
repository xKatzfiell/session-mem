// Row text helpers. Same rules as the legacy UI (formatRelativeTime, folderLabel).

/** Age as "now", "5m", "3h", "2d", then a short date. */
export function ageLabel(iso: string, now = Date.now()): string {
  const date = iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) return '';
  const diff = Math.floor((now - date.getTime()) / 1000);
  if (diff < 60) return 'now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86_400) return `${Math.floor(diff / 3600)}h`;
  if (diff < 604_800) return `${Math.floor(diff / 86_400)}d`;
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString(
    undefined,
    sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: '2-digit' },
  );
}

/** Temp folders read as "Temp folder · name" instead of the raw /var/folders path. */
export function folderLabel(path: string): string {
  if (!/^(\/private)?\/(var\/folders|tmp)(\/|$)/.test(path)) return path;
  return `Temp folder · ${path.split('/').filter(Boolean).pop() ?? ''}`;
}
