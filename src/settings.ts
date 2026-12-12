// settings.json: the Settings view's preferences, kept in the support dir next to titles.json.
// A missing or corrupt file reads as the defaults. Writes are atomic and the file is mode 0600.
// Every consumer (worker, MCP, context hook) reads the file on each use: it is tiny, and that way
// a change applies without restarting anything.

import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { AI_TOOLS, TERMINAL_APP_DISPLAY_NAMES, isTerminalApp, type AITool, type TerminalApp } from './models.ts';

export const THEMES = ['system', 'light', 'dark'] as const;
export type Theme = (typeof THEMES)[number];

export interface Settings {
  /** Agent ids hidden from the UI, search, MCP and the context hook. */
  disabledTools: AITool[];
  /** Hide the Claude/Codex sessions that OpenBot ran (they show under the OpenBot row). */
  hideOpenBotDuplicates: boolean;
  theme: Theme;
  /** Terminal app for Resume (macOS). `null` = automatic (cmux, Ghostty, then Terminal). */
  terminal: TerminalApp | null;
  /** Ask the npm registry once a day whether a newer SessionMem exists. */
  checkUpdates: boolean;
}

export const DEFAULT_SETTINGS: Settings = { disabledTools: [], hideOpenBotDuplicates: true, theme: 'system', terminal: null, checkUpdates: true };

const KEYS: readonly string[] = ['disabledTools', 'hideOpenBotDuplicates', 'theme', 'terminal', 'checkUpdates'];

/** Reads settings.json. Any problem (missing, unreadable, not JSON, wrong types) falls back to the default per field. */
export function readSettings(file: string): Settings {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return { ...DEFAULT_SETTINGS, disabledTools: [] };
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ...DEFAULT_SETTINGS, disabledTools: [] };
  const obj = raw as Record<string, unknown>;
  const disabled = Array.isArray(obj.disabledTools) ? obj.disabledTools : [];
  return {
    disabledTools: AI_TOOLS.filter((tool) => disabled.includes(tool)),
    hideOpenBotDuplicates: typeof obj.hideOpenBotDuplicates === 'boolean'
      ? obj.hideOpenBotDuplicates
      : DEFAULT_SETTINGS.hideOpenBotDuplicates,
    theme: THEMES.find((t) => t === obj.theme) ?? DEFAULT_SETTINGS.theme,
    terminal: isTerminalApp(obj.terminal) ? obj.terminal : null,
    checkUpdates: typeof obj.checkUpdates === 'boolean' ? obj.checkUpdates : DEFAULT_SETTINGS.checkUpdates,
  };
}

export type SettingsPatchResult = { ok: true; patch: Partial<Settings> } | { ok: false; error: string };

/** Strict check of a PUT body: known keys only, each with its exact type. Returns the normalised patch. */
export function validateSettingsPatch(input: unknown): SettingsPatchResult {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, error: 'Settings must be a JSON object' };
  }
  const obj = input as Record<string, unknown>;
  const unknown = Object.keys(obj).filter((key) => !KEYS.includes(key));
  if (unknown.length > 0) return { ok: false, error: `Unknown setting '${unknown[0]}'` };

  const patch: Partial<Settings> = {};
  if (obj.disabledTools !== undefined) {
    const list = obj.disabledTools;
    if (!Array.isArray(list) || !list.every((id) => typeof id === 'string' && (AI_TOOLS as readonly string[]).includes(id))) {
      return { ok: false, error: `disabledTools must be a list of agent ids (${AI_TOOLS.join(', ')})` };
    }
    patch.disabledTools = AI_TOOLS.filter((tool) => list.includes(tool));
  }
  if (obj.hideOpenBotDuplicates !== undefined) {
    if (typeof obj.hideOpenBotDuplicates !== 'boolean') return { ok: false, error: 'hideOpenBotDuplicates must be a boolean' };
    patch.hideOpenBotDuplicates = obj.hideOpenBotDuplicates;
  }
  if (obj.theme !== undefined) {
    if (!THEMES.includes(obj.theme as Theme)) return { ok: false, error: `theme must be one of ${THEMES.join(', ')}` };
    patch.theme = obj.theme as Theme;
  }
  const terminal = obj.terminal;
  if (terminal !== undefined) {
    if (terminal !== null && !isTerminalApp(terminal)) {
      return { ok: false, error: `terminal must be null or one of ${Object.keys(TERMINAL_APP_DISPLAY_NAMES).join(', ')}` };
    }
    patch.terminal = terminal;
  }
  if (obj.checkUpdates !== undefined) {
    if (typeof obj.checkUpdates !== 'boolean') return { ok: false, error: 'checkUpdates must be a boolean' };
    patch.checkUpdates = obj.checkUpdates;
  }
  return { ok: true, patch };
}

/** Merges `patch` into the saved settings and writes the file atomically (temp file, then rename), mode 0600. */
export function updateSettings(file: string, patch: Partial<Settings>): Settings {
  const next: Settings = { ...readSettings(file), ...patch };
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    if (process.platform !== 'win32') chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  return next;
}
