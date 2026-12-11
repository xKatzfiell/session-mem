export const TOKEN_KEY = 'sessionmem_local_token'; // Same key as the legacy UI, so both share one saved token.

/** Token from `?token=` (removed from the URL), else the one saved by a previous visit. */
function readToken(): string {
  try {
    const url = new URL(window.location.href);
    const fromUrl = url.searchParams.get('token')?.trim();
    if (fromUrl) {
      localStorage.setItem(TOKEN_KEY, fromUrl);
      url.searchParams.delete('token');
      window.history.replaceState(null, '', url.pathname + url.search + url.hash);
      return fromUrl;
    }
    return localStorage.getItem(TOKEN_KEY)?.trim() ?? '';
  } catch {
    return '';
  }
}

export const token = readToken();

/** Fired on window when the token is missing or rejected. The app shows the token dialog. */
export const AUTH_REQUIRED = 'sessionmem:auth-required';

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

/** Result of a write. Failures carry the server's `error` text, so callers never need try/catch. */
export type MutationResult<T> = { ok: true; data: T } | { ok: false; status: number; message: string };

/** Human text for a failed request. 401 means the token is missing or stale. */
export function errorText(error: unknown, fallback: string): string {
  if (error instanceof ApiError && error.status === 401) return 'Open the tokenized URL printed by `sessionmem serve`.';
  if (error instanceof ApiError && error.message) return error.message;
  return fallback;
}

/** GET-style request. Throws ApiError on any non-2xx status. */
export async function request<T>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  if (!token) {
    window.dispatchEvent(new Event(AUTH_REQUIRED));
    throw new ApiError(401, 'Missing session token');
  }
  const headers = new Headers({ Authorization: `Bearer ${token}` });
  let body: string | undefined;
  if (init.body !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(init.body);
  }
  const res = await fetch(path, { method: init.method ?? 'GET', headers, body, signal: init.signal });
  const json: unknown = await res.json().catch(() => null);
  if (res.status === 401) window.dispatchEvent(new Event(AUTH_REQUIRED));
  if (!res.ok) {
    const server = json && typeof json === 'object' && 'error' in json && typeof json.error === 'string' ? json.error : '';
    throw new ApiError(res.status, server || `Request failed (${res.status})`);
  }
  return json as T;
}

/** Write helper: never throws, returns a typed result the UI can branch on. */
export async function mutate<T>(path: string, init: { method: 'POST' | 'PUT' | 'DELETE'; body?: unknown }): Promise<MutationResult<T>> {
  try {
    return { ok: true, data: await request<T>(path, init) };
  } catch (error) {
    if (error instanceof ApiError) return { ok: false, status: error.status, message: errorText(error, 'Request failed') };
    return { ok: false, status: 0, message: 'Could not reach SessionMem.' };
  }
}
