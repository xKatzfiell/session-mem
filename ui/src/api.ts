const TOKEN_KEY = 'sessionmem_local_token'; // Same key as the legacy UI, so both share one saved token.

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

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function api<T>(path: string): Promise<T> {
  if (!token) throw new ApiError(401, 'Missing session token');
  const headers = new Headers({ Authorization: `Bearer ${token}` });
  const res = await fetch(path, { headers });
  if (!res.ok) throw new ApiError(res.status, `Request failed: ${res.status}`);
  return (await res.json()) as T;
}
