import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ApiError, errorText, request, type MutationResult } from './client';
import { getLiveStatus, subscribeLiveStatus, subscribeSessionsChanged, type LiveStatus } from './events';
import { readPaths } from './endpoints';
import type {
  Note,
  UpdateStatus,
  McpStats,
  AITool,
  HealthDTO,
  HiddenSessionsResponseDTO,
  LinksResponse,
  QuotasResponseDTO,
  SearchResponseDTO,
  SessionDetailDTO,
  SessionDetailEnvelopeDTO,
  SessionsListDTO,
  SettingsResponse,
  UsageAnalyticsSnapshot,
} from './types';

export interface Resource<T> {
  /** Last good data. Kept while a refetch runs, so lists do not flash. */
  data: T | null;
  /** Human text, or null. */
  error: string | null;
  /** HTTP status of the last failed request (404 means the item is gone), or null. */
  status: number | null;
  /** True until the first response (success or failure). */
  loading: boolean;
  reload: () => void;
}

interface ResourceOptions {
  /** Refetch on `sessions_changed`. Default true. */
  live?: boolean;
  /** Set false to skip the request (e.g. an empty search). */
  enabled?: boolean;
}

/**
 * The one data-fetching primitive. `path` is a readPaths URL. Pass null (or enabled: false) to skip.
 * Stale responses are dropped: an older request never overwrites a newer one.
 */
export function useResource<T>(path: string | null, options: ResourceOptions = {}): Resource<T> {
  const { live = true, enabled = true } = options;
  const active = enabled && path !== null;
  const [state, setState] = useState<{ data: T | null; error: string | null; status: number | null; loading: boolean }>({
    data: null,
    error: null,
    status: null,
    loading: active,
  });
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((n) => n + 1), []);
  const latest = useRef(0);

  useEffect(() => {
    if (!active) {
      setState((prev) => ({ ...prev, loading: false }));
      return;
    }
    const id = ++latest.current;
    const controller = new AbortController();
    setState((prev) => ({ ...prev, loading: true }));
    request<T>(path, { signal: controller.signal })
      .then((data) => {
        if (id === latest.current) setState({ data, error: null, status: null, loading: false });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || id !== latest.current) return;
        const status = error instanceof ApiError ? error.status : null;
        // A 404 means the item is gone: drop the stale data too. Other failures keep the last good data.
        setState((prev) => ({ data: status === 404 ? null : prev.data, error: errorText(error, 'Could not load data.'), status, loading: false }));
      });
    return () => controller.abort();
  }, [path, active, tick]);

  useEffect(() => {
    if (!active || !live) return;
    return subscribeSessionsChanged(reload);
  }, [active, live, reload]);

  return { ...state, reload };
}

/** Sessions list (GET /api/sessions). Defaults match the sidebar: up to 500 rows. */
export function useSessions(params: { q?: string; tool?: AITool | ''; limit?: number } = {}): Resource<SessionsListDTO> {
  return useResource<SessionsListDTO>(readPaths.sessions({ limit: 500, ...params }));
}

/** Live connection state for the indicator (connected, reconnecting, offline). */
export function useLiveStatus(): LiveStatus {
  return useSyncExternalStore(subscribeLiveStatus, getLiveStatus);
}

/** One session with its messages (GET /api/sessions/{id}). Pass null to skip. */
export function useSession(id: string | null): Resource<SessionDetailDTO> {
  const res = useResource<SessionDetailEnvelopeDTO>(id === null ? null : readPaths.session(id));
  return { ...res, data: res.data?.session ?? null };
}

/** Full-text search (GET /api/search). An empty query makes no request. */
export function useSearch(params: { q: string; tool?: AITool | ''; limit?: number; offset?: number }): Resource<SearchResponseDTO> {
  const q = params.q.trim();
  return useResource<SearchResponseDTO>(q === '' ? null : readPaths.search({ ...params, q }), { enabled: q !== '' });
}

export function useHiddenSessions(): Resource<HiddenSessionsResponseDTO> {
  return useResource<HiddenSessionsResponseDTO>(readPaths.hidden());
}

export function useQuotas(): Resource<QuotasResponseDTO> {
  return useResource<QuotasResponseDTO>(readPaths.quotas());
}

export function useUsage(params: { days?: number; tool?: AITool | '' } = {}): Resource<UsageAnalyticsSnapshot> {
  return useResource<UsageAnalyticsSnapshot>(readPaths.usage(params));
}

export function useLinks(): Resource<LinksResponse> {
  return useResource<LinksResponse>(readPaths.links());
}

/** GET /api/settings. Also drives the theme (see theme.ts useThemeSync). */
export function useSettings(): Resource<SettingsResponse> {
  return useResource<SettingsResponse>(readPaths.settings());
}

/** Health is not a session read: no live refetch. */
/** GET /api/update: the worker asks npm at most once a day, and never while updates are switched off. */
export function useUpdateStatus(): Resource<UpdateStatus> {
  return useResource<UpdateStatus>(readPaths.update(), { live: false });
}

/** GET /api/notes: every unexpired note, newest change first. Live: an agent's MCP add shows up without a reload. */
export function useNotes(): Resource<{ notes: Note[] }> {
  return useResource<{ notes: Note[] }>(readPaths.notes());
}

/** GET /api/mcp-stats: what the MCP tools sent versus the transcript text they covered. */
export function useMcpStats(): Resource<McpStats | null> {
  return useResource<McpStats | null>(readPaths.mcpStats());
}

export function useHealth(): Resource<HealthDTO> {
  return useResource<HealthDTO>(readPaths.health(), { live: false });
}

/**
 * Wraps a write for components: `run(...)` tracks `pending` and returns the MutationResult.
 * The worker sends `sessions_changed` after successful writes, so lists refresh on their own.
 */
export function useMutation<A extends unknown[], T>(
  fn: (...args: A) => Promise<MutationResult<T>>,
): { run: (...args: A) => Promise<MutationResult<T>>; pending: boolean } {
  const [pending, setPending] = useState(false);
  const run = useCallback(async (...args: A) => {
    setPending(true);
    try {
      return await fn(...args);
    } finally {
      setPending(false);
    }
  }, [fn]);
  return { run, pending };
}
