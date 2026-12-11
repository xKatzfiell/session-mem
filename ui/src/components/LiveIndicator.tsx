import { useLiveStatus } from '../api';
import type { LiveStatus } from '../api/events';

const DOT: Record<LiveStatus, string> = {
  connected: 'bg-live-green',
  reconnecting: 'bg-live-amber',
  offline: 'bg-tertiary',
};
const TITLE: Record<LiveStatus, string> = {
  connected: 'Connected to live session updates',
  reconnecting: 'Reconnecting to live session updates',
  offline: 'Live updates disconnected',
};

/** "Live" while the event stream is connected or retrying, "Paused" when it is closed (legacy parity). */
export function LiveIndicator() {
  const status = useLiveStatus();
  return (
    <span title={TITLE[status]} className="inline-flex items-center gap-1.5 text-11 text-tertiary">
      <span aria-hidden="true" className={`size-1.5 rounded-pill ${DOT[status]}`} />
      {status === 'offline' ? 'Paused' : 'Live'}
      <span className="sr-only">{TITLE[status]}</span>
    </span>
  );
}
