import { token } from './client';

// One EventSource shared by every subscriber. It opens with the first listener and closes with the last,
// so the worker's watcher runs only while the app is open (worker.ts onFirstClient / onLastClient).
export type LiveStatus = 'connected' | 'reconnecting' | 'offline';

// Same timing as the legacy UI: a burst of changes becomes one refresh, and a change that arrives
// while the tab is hidden waits until the tab is shown again.
const DEBOUNCE_MS = 1500;

const listeners = new Set<() => void>();
const statusListeners = new Set<() => void>();
let source: EventSource | null = null;
let status: LiveStatus = 'offline';
let timer = 0;
let deferred = false;

function setStatus(next: LiveStatus): void {
  if (next === status) return;
  status = next;
  for (const listener of statusListeners) listener();
}

function emit(): void {
  for (const listener of listeners) listener();
}

function onVisibility(): void {
  if (!document.hidden && deferred) {
    deferred = false;
    emit();
  }
}

function open(): void {
  // EventSource cannot send headers, so the token goes in the query (the worker allows it for /api/events only).
  const es = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);
  setStatus('reconnecting');
  es.onopen = () => setStatus('connected');
  es.addEventListener('sessions_changed', () => {
    if (document.hidden) {
      deferred = true;
      return;
    }
    window.clearTimeout(timer);
    timer = window.setTimeout(emit, DEBOUNCE_MS);
  });
  // The browser retries on its own unless it gave up (CLOSED): then the app is offline until reloaded.
  es.onerror = () => setStatus(es.readyState === EventSource.CLOSED ? 'offline' : 'reconnecting');
  document.addEventListener('visibilitychange', onVisibility);
  source = es;
}

function close(): void {
  window.clearTimeout(timer);
  deferred = false;
  document.removeEventListener('visibilitychange', onVisibility);
  source?.close();
  source = null;
  setStatus('offline');
}

/** Calls `onChange` when the worker reports `sessions_changed` (debounced). Returns the unsubscribe function. */
export function subscribeSessionsChanged(onChange: () => void): () => void {
  if (!token) return () => {};
  listeners.add(onChange);
  if (!source) open();
  return () => {
    listeners.delete(onChange);
    if (listeners.size === 0) close();
  };
}

/** Connection state for the live indicator. */
export function subscribeLiveStatus(onChange: () => void): () => void {
  statusListeners.add(onChange);
  return () => {
    statusListeners.delete(onChange);
  };
}

export function getLiveStatus(): LiveStatus {
  return status;
}
