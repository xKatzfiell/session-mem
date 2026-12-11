// Number formats shared by the Usage view. Same rules as the legacy UI, so both show the same text.

export function formatUSD(amount: number): string {
  const value = Number.isFinite(amount) ? amount : 0;
  return '$' + value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Axis labels: whole dollars at or above $1, cents below. */
export function formatAxisUSD(amount: number): string {
  if (amount >= 1) return '$' + Math.round(amount).toLocaleString();
  return '$' + amount.toFixed(2);
}

/** 1.2K, 3.4M, 5B (two decimals, trailing zeros dropped). */
export function formatTokens(n: number): string {
  const v = Number.isFinite(n) ? n : 0;
  if (v >= 1e9) return (v / 1e9).toFixed(2).replace(/\.00$/, '') + 'B';
  if (v >= 1e6) return (v / 1e6).toFixed(2).replace(/\.00$/, '') + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(v >= 1e5 ? 1 : 2).replace(/\.0+$/, '') + 'K';
  return String(Math.round(v));
}

/** 2h 5m, 3h, 12m, 40s. */
export function formatDuration(seconds: number): string {
  const s = Math.round(Number.isFinite(seconds) ? seconds : 0);
  if (s <= 0) return '0m';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

/** A round axis step (1, 2, 2.5, 5, 7 or 10 times a power of ten) that puts about four steps under `max`. */
export function niceStep(max: number): number {
  if (max <= 0) return 1;
  const raw = max / 4;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const nice = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : norm <= 7 ? 7 : 10;
  return nice * mag;
}
