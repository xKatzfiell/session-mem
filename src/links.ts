// Connections between chats for the Links view. Pure: no I/O, so the worker passes in the visible list.
// Two kinds: a transfer (a handoff prompt started the chat from another one) and an MCP read
// (a chat called the SessionMem `sessions_read` tool on another chat).

import { HANDOFF_PROMPT_START, HANDOFF_SOURCE_PREFIX, handoffIdPrefix } from './actions.ts';
import { AI_TOOLS, DISTANT_PAST, type AITool, type Session } from './models.ts';

/** `from` is where the link starts: the transfer source, or the chat that was read. `at` is epoch seconds. */
export interface SessionLink {
  from: string;
  to: string;
  kind: 'transfer' | 'mcp-read';
  at?: number;
}

const HANDOFF_FILE_RE = /Read the transcript at `([^`]+)`/;
const HANDOFF_BASENAME_RE = /^([a-z]+)-(.+)-\d+\.md$/;

/** Source composite id from the `SessionMem source:` line, when the prompt carries one (newer transfers). */
function declaredSource(prompt: string): string | undefined {
  const at = prompt.indexOf(`\n${HANDOFF_SOURCE_PREFIX}`);
  if (at < 0) return undefined;
  return prompt.slice(at + 1 + HANDOFF_SOURCE_PREFIX.length).split('\n')[0]?.trim();
}

/**
 * Transfer source of a handoff prompt. Newer prompts name it by composite id. Older ones only have the
 * handoff file name (`<tool>-<8 id chars>-<stamp>.md`), which links only when exactly one session fits.
 */
function transferSource(prompt: string, sessions: readonly Session[], byId: ReadonlyMap<string, Session>): Session | undefined {
  const declared = declaredSource(prompt);
  if (declared !== undefined) return byId.get(declared);
  const path = HANDOFF_FILE_RE.exec(prompt)?.[1];
  if (path === undefined) return undefined;
  const match = HANDOFF_BASENAME_RE.exec(path.split(/[\\/]/).pop() ?? '');
  if (match === null || !(AI_TOOLS as readonly string[]).includes(match[1] ?? '')) return undefined;
  const tool = match[1] as AITool;
  const fits = sessions.filter((s) => s.tool === tool && handoffIdPrefix(s.sessionId) === match[2]);
  return fits.length === 1 ? fits[0] : undefined;
}

/** Target of a `sessions_read` call: the composite id, or a raw sessionId that names exactly one session. */
function readTarget(ref: string, sessions: readonly Session[], byId: ReadonlyMap<string, Session>): Session | undefined {
  const exact = byId.get(ref);
  if (exact !== undefined) return exact;
  const fits = sessions.filter((s) => s.sessionId === ref);
  if (fits.length > 0) return fits.length === 1 ? fits[0] : undefined;
  // Agents often pass the 8-character prefix that sessions_list prints; link it only when exactly one chat matches.
  if (ref.length < 8) return undefined;
  const prefixed = sessions.filter((s) => s.sessionId.startsWith(ref));
  return prefixed.length === 1 ? prefixed[0] : undefined;
}

/** Last activity of either end, or undefined when neither mtime is known. */
function linkTime(a: Session, b: Session): number | undefined {
  const t = Math.max(a.modified.getTime(), b.modified.getTime());
  return t > DISTANT_PAST.getTime() ? Math.floor(t / 1000) : undefined;
}

/** Deduplicated links between the given sessions; both ends must be in `sessions`. */
export function sessionLinks(sessions: readonly Session[]): SessionLink[] {
  const byId = new Map(sessions.map((s) => [s.id, s] as const));
  const out: SessionLink[] = [];
  const seen = new Set<string>();
  const add = (from: Session, to: Session, kind: SessionLink['kind']): void => {
    if (from === to) return;
    const key = `${kind}\u0000${from.id}\u0000${to.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    const at = linkTime(from, to);
    out.push(at === undefined ? { from: from.id, to: to.id, kind } : { from: from.id, to: to.id, kind, at });
  };

  for (const target of sessions) {
    // The handoff prompt is the first user message of the chat it started.
    const first = target.messages.find((m) => m.role === 'user');
    if (first !== undefined && first.text.includes(HANDOFF_PROMPT_START)) {
      const source = transferSource(first.text, sessions, byId);
      if (source !== undefined) add(source, target, 'transfer');
    }
    // Data flows from the read chat into the reader, so the read chat is the start of the link.
    for (const ref of target.readRefs ?? []) {
      const read = readTarget(ref, sessions, byId);
      if (read !== undefined) add(read, target, 'mcp-read');
    }
  }
  return out;
}
