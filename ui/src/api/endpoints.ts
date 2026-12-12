// Every endpoint the UI uses. Reads are URL builders (hooks.ts fetches them); writes are typed functions
// that return a MutationResult. Each route is listed in src/worker.ts route().
import { mutate, type MutationResult } from './client';
import type {
  Note,
  AITool,
  DeleteResponseDTO,
  HideResponseDTO,
  OpenResponseDTO,
  PinResponse,
  SettingsPatch,
  SettingsSaveResponse,
  TerminalApp,
  TransferResponseDTO,
  UnhideRequestDTO,
  UnhideResponseDTO,
} from './types';

type Params = Record<string, string | number | boolean | undefined | null>;

function withQuery(path: string, params?: Params): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params ?? {})) {
    if (value === undefined || value === null || value === '') continue;
    search.set(key, String(value));
  }
  const qs = search.toString();
  return qs ? `${path}?${qs}` : path;
}

/** GET paths. Pass them to useResource / the hooks in hooks.ts. */
export const readPaths = {
  health: () => '/api/health',
  /** GET /api/sessions: `tool` is an agent id, `q` the search text (both optional). */
  sessions: (params: { q?: string; tool?: AITool | ''; limit?: number } = {}) =>
    withQuery('/api/sessions', params),
  /** GET /api/sessions/{id}: returns { session } (see SessionDetailEnvelopeDTO). */
  session: (id: string) => `/api/sessions/${encodeURIComponent(id)}`,
  /** GET /api/search: empty `q` is valid and returns no hits. */
  search: (params: { q: string; tool?: AITool | ''; limit?: number; offset?: number }) =>
    withQuery('/api/search', params),
  hidden: () => '/api/hidden',
  quotas: () => '/api/quotas',
  usage: (params: { days?: number; tool?: AITool | '' } = {}) => withQuery('/api/usage', params),
  links: () => '/api/links',
  settings: () => '/api/settings',
  update: () => '/api/update',
  mcpStats: () => '/api/mcp-stats',
  notes: () => '/api/notes',
} as const;

// Writes. Session IDs only: the worker never accepts a path or command from the client.

/** POST /api/open: opens (resumes) a session in its agent. */
/** POST /api/open. With `terminal`, resumes there (an installed app) and makes it the default. */
export function openSession(id: string, terminal?: TerminalApp): Promise<MutationResult<OpenResponseDTO>> {
  return mutate('/api/open', { method: 'POST', body: terminal ? { session: id, terminal } : { session: id } });
}

/** POST /api/transfer: hands the session to another agent. `clipboardMarkdown` is set when a handoff was made. */
export function transferSession(id: string, target: AITool): Promise<MutationResult<TransferResponseDTO>> {
  return mutate('/api/transfer', { method: 'POST', body: { session: id, target } });
}

/** POST /api/delete: moves to Trash (or removes on Windows). Shared-database sessions are refused. */
export function deleteSessions(ids: string[]): Promise<MutationResult<DeleteResponseDTO>> {
  return mutate('/api/delete', { method: 'POST', body: { sessions: ids } });
}

/** POST /api/hide: hides sessions (titles.json). Reversible with unhideSessions. */
export function hideSessions(ids: string[]): Promise<MutationResult<HideResponseDTO>> {
  return mutate('/api/hide', { method: 'POST', body: { sessions: ids } });
}

/** POST /api/unhide: pass `{ sessions }`, `{ session }`, `{ tool }` or `{ all: true }`. */
export function unhideSessions(body: UnhideRequestDTO): Promise<MutationResult<UnhideResponseDTO>> {
  return mutate('/api/unhide', { method: 'POST', body });
}

/** POST /api/pin: pins or unpins sessions. */
export function setPinned(ids: string[], pinned: boolean): Promise<MutationResult<PinResponse>> {
  return mutate('/api/pin', { method: 'POST', body: { sessions: ids, pinned } });
}

/** POST /api/notes: text, optional project (folder path or name, a label only) and expiresDays. */
export function createNote(input: { text: string; project?: string | null; expiresDays?: number | null }): Promise<MutationResult<{ ok: boolean; note: Note }>> {
  return mutate('/api/notes', { method: 'POST', body: input });
}

export function editNote(id: string, text: string): Promise<MutationResult<{ ok: boolean; note: Note }>> {
  return mutate(`/api/notes/${encodeURIComponent(id)}`, { method: 'PUT', body: { text } });
}

export function deleteNote(id: string): Promise<MutationResult<{ ok: boolean }>> {
  return mutate(`/api/notes/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** POST /api/update: installs the registry's latest release (no input), then the worker restarts itself. */
export function applyUpdate(): Promise<MutationResult<{ ok: boolean; version: string }>> {
  return mutate('/api/update', { method: 'POST' });
}

/** PUT /api/settings: partial update (known keys only, strictly typed on the server). */
export function saveSettings(patch: SettingsPatch): Promise<MutationResult<SettingsSaveResponse>> {
  return mutate('/api/settings', { method: 'PUT', body: patch });
}

// Note: the server has no rename endpoint yet. The legacy UI does not rename either.
