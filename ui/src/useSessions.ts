import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, token } from './api';
import type { SessionsResponse } from './types';

/** Live event stream. EventSource cannot send headers, so the token goes in the query (as the worker allows for /api/events). */
export function useSessionsChanged(onChange: () => void): void {
  useEffect(() => {
    if (!token) return;
    const es = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);
    es.addEventListener('sessions_changed', onChange);
    return () => es.close();
  }, [onChange]);
}

export function useSessions(): { data: SessionsResponse | null; error: string | null } {
  const [data, setData] = useState<SessionsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    api<SessionsResponse>('/api/sessions?limit=500')
      .then((next) => {
        setData(next);
        setError(null);
      })
      .catch((err: unknown) => {
        setError(err instanceof ApiError && err.status === 401
          ? 'Open the tokenized URL printed by `sessionmem serve`.'
          : 'Could not load sessions.');
      });
  }, []);

  useEffect(() => {
    load();
  }, [load]);
  useSessionsChanged(load);

  return { data, error };
}
