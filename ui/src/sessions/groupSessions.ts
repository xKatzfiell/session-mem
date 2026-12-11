import type { SessionSummaryDTO as SessionItem } from '../api';

export const GROUP_ORDER = ['Pinned', 'Today', 'Yesterday', 'This Week', 'Earlier'] as const;
export type DateGroup = (typeof GROUP_ORDER)[number];

/** Same buckets as the legacy UI's dateGroupFor (local calendar days, 7-day week). */
export function dateGroupFor(session: SessionItem, now = new Date()): DateGroup {
  if (session.isPinned) return 'Pinned';
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const ts = session.modified * 1000;
  if (ts >= startToday) return 'Today';
  if (ts >= startToday - 86_400_000) return 'Yesterday';
  if (ts >= startToday - 6 * 86_400_000) return 'This Week';
  return 'Earlier';
}

export function groupSessions(sessions: SessionItem[], now = new Date()): [DateGroup, SessionItem[]][] {
  const groups = new Map<DateGroup, SessionItem[]>();
  for (const s of sessions) {
    const key = dateGroupFor(s, now);
    groups.set(key, [...(groups.get(key) ?? []), s]);
  }
  return GROUP_ORDER.flatMap((key) => {
    const items = groups.get(key);
    return items ? [[key, items] as [DateGroup, SessionItem[]]] : [];
  });
}
