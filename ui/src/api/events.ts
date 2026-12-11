import { token } from './client';

// One EventSource shared by every subscriber. It opens with the first listener and closes with the last,
// so the worker's watcher runs only while the app is open (worker.ts onFirstClient / onLastClient).
const listeners = new Set<() => void>();
let source: EventSource | null = null;

/** Calls `onChange` when the worker reports `sessions_changed`. Returns the unsubscribe function. */
export function subscribeSessionsChanged(onChange: () => void): () => void {
  if (!token) return () => {};
  listeners.add(onChange);
  if (!source) {
    // EventSource cannot send headers, so the token goes in the query (the worker allows it for /api/events only).
    const es = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);
    es.addEventListener('sessions_changed', () => {
      for (const listener of listeners) listener();
    });
    source = es;
  }
  return () => {
    listeners.delete(onChange);
    if (listeners.size === 0 && source) {
      source.close();
      source = null;
    }
  };
}
