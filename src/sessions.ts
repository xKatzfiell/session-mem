// loadAll: runs every agent reader and merges
// the results, newest first. A reader that throws is logged to stderr and skipped, never fatal.

import { createHash } from 'node:crypto';
import type { Session } from './models.ts';
import { sessionLocations, type SessionLocations } from './platform.ts';
import { claudeSessions } from './readers/claude.ts';
import { codexSessions } from './readers/codex.ts';
import { geminiSessions } from './readers/gemini.ts';
import { openbotSessions } from './readers/openbot.ts';
import { opencodeSessions } from './readers/opencode.ts';
import { copilotSessions } from './readers/copilot.ts';
import { qwenSessions } from './readers/qwen.ts';
import { ollamaSessions } from './readers/ollama.ts';
import { cursorSessions } from './readers/cursor.ts';
import { piSessions } from './readers/pi.ts';
import { hermesSessions } from './readers/hermes.ts';
import { gooseSessions } from './readers/goose.ts';

/** `claudeFolder` narrows the Claude reader to some project folders (the hook uses it to stay under 1 s). */
export function loadAll(
  locations: SessionLocations = sessionLocations(),
  options: { claudeFolder?: (folder: string) => boolean } = {},
): Session[] {
  const readers: Array<[string, () => Session[]]> = [
    ['claude', () => claudeSessions(locations.claudeProjectsDir, options.claudeFolder)],
    ['codex', () => codexSessions(locations.codexSessionsDir, locations.codexIndexPath)],
    ['gemini', () => geminiSessions(locations.geminiDir)],
    ['openbot', () => openbotSessions(locations.openbotDBPath)],
    ['opencode', () => opencodeSessions(locations.opencodeDBPath, locations.opencodeStorageDir)],
    ['copilot', () => copilotSessions(locations.copilotSessionStateDir, locations.vscodeUserDir)],
    ['qwen', () => qwenSessions(locations.qwenProjectsDir)],
    ['ollama', () => ollamaSessions(locations.ollamaDBPath)],
    ['cursor', () => cursorSessions(locations.cursorProjectsDir)],
    ['pi', () => piSessions(locations.piSessionsDir)],
    ['hermes', () => hermesSessions(locations.hermesDir)],
    ['goose', () => gooseSessions(locations.gooseSessionsDir)],
  ];
  const combined: Session[] = [];
  for (const [name, read] of readers) {
    try {
      combined.push(...read());
    } catch (error) {
      process.stderr.write(`sessionmem: ${name} reader failed: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
  const newestFirst = combined.sort((a, b) => b.modified.getTime() - a.modified.getTime());
  // The newest file keeps its composite id (so pins and titles still apply); later copies of the same id get a path-derived suffix.
  const seen = new Set<string>();
  return newestFirst.map((s) => {
    if (!seen.has(s.id)) {
      seen.add(s.id);
      return s;
    }
    return { ...s, id: `${s.id}#${createHash('sha256').update(s.path).digest('hex').slice(0, 8)}` };
  });
}
