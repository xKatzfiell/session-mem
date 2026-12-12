// SessionStart context hook (`sessionmem context`): matching, ordering, limits, exclusions and failure modes.
// Fixtures are in-memory sessions or a temp HOME, never the live ~/.claude.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DISTANT_PAST, type AITool, type Session } from '../src/models.ts';
import { makeMessage, makeSession } from '../src/session-helpers.ts';
import { emptyTitleFile, type TitleCacheFile } from '../src/titles.ts';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings.ts';
import { CONTEXT_MAX_CHARS, CONTEXT_MAX_SESSIONS, claudeFolderPrefix, relativeAge, sessionStartContext, type ContextDeps } from '../src/context.ts';

const NOW = new Date('2026-12-11T12:00:00Z');
const MIN = 60_000;

function session(opts: { id: string; cwd: string; minutesAgo: number; tool?: AITool; prompts?: string[]; sessionId?: string }): Session {
  const messages = (opts.prompts ?? ['Fix the login bug']).map((text, i) => makeMessage(i, 'user', text, false));
  return makeSession({
    tool: opts.tool ?? 'claude',
    sessionId: opts.sessionId ?? opts.id,
    path: `/tmp/${opts.id}.jsonl`,
    cwd: opts.cwd,
    messages,
    modified: new Date(NOW.getTime() - opts.minutesAgo * MIN),
  });
}

function deps(sessions: Session[], titles: TitleCacheFile = emptyTitleFile()): ContextDeps {
  return { loadSessions: () => sessions, titleFile: () => titles, now: NOW };
}

function payload(over: Record<string, unknown> = {}): string {
  return JSON.stringify({ session_id: 'current', cwd: '/work/app', source: 'startup', hook_event_name: 'SessionStart', ...over });
}

function outputLines(out: string): string[] {
  return (JSON.parse(out) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext.split('\n');
}

function sessionLines(out: string): string[] {
  return outputLines(out).filter((line) => line.startsWith('- '));
}

test('matches the hook cwd and folders below it, not siblings or parents, newest first, with agent names', () => {
  const sessions = [
    session({ id: 'old-api', cwd: '/work/app/api', minutesAgo: 60, tool: 'codex' }),
    session({ id: 'sibling', cwd: '/work/apple', minutesAgo: 1 }),
    session({ id: 'parent', cwd: '/work', minutesAgo: 1 }),
    session({ id: 'elsewhere', cwd: '/other/app', minutesAgo: 1 }),
    session({ id: 'new-app', cwd: '/work/app', minutesAgo: 5 }),
  ];
  const out = sessionStartContext(payload(), deps(sessions));
  const lines = sessionLines(out);
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /^- Claude, 5m ago: .* \[id claude:standard:new-app\]$/);
  assert.match(lines[1]!, /^- Codex, 1h ago: .* \[id codex:standard:old-api\]$/);
  assert.match(outputLines(out).at(-1)!, /sessions_read\(id\)/);
  assert.match(lines[0]!, /last prompt: "Fix the login bug"/);
});

test('output is the documented SessionStart hookSpecificOutput JSON', () => {
  const out = sessionStartContext(payload(), deps([session({ id: 'a', cwd: '/work/app', minutesAgo: 3 })]));
  const parsed = JSON.parse(out) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
  assert.equal(parsed.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.equal(typeof parsed.hookSpecificOutput.additionalContext, 'string');
});

test('lists at most 8 sessions and caps the whole block at 1500 characters', () => {
  const many = Array.from({ length: 12 }, (_, i) => session({ id: `s${i}`, cwd: '/work/app', minutesAgo: i + 1 }));
  const lines = sessionLines(sessionStartContext(payload(), deps(many)));
  assert.equal(lines.length, CONTEXT_MAX_SESSIONS);
  assert.match(lines[0]!, /\[id claude:standard:s0\]/);

  const long = Array.from({ length: 8 }, (_, i) => session({ id: `long${i}`, cwd: '/work/app', minutesAgo: i + 1, prompts: ['y'.repeat(400)] }));
  const capped = sessionStartContext(payload(), deps(long));
  const block = outputLines(capped).join('\n');
  assert.ok(block.length <= CONTEXT_MAX_CHARS, `block is ${block.length} chars`);
  assert.ok(sessionLines(capped).length >= 1 && sessionLines(capped).length < 8);
});

test('the last real user prompt is used (injected text skipped) and clipped to 140 characters', () => {
  const s = makeSession({
    tool: 'claude',
    sessionId: 'p1',
    path: '/tmp/p1.jsonl',
    cwd: '/work/app',
    modified: new Date(NOW.getTime() - MIN),
    messages: [
      makeMessage(0, 'user', 'first ask', false),
      makeMessage(1, 'user', '<system-reminder>ctx</system-reminder>', true),
      makeMessage(2, 'assistant', 'answer', false),
      makeMessage(3, 'user', 'z'.repeat(300), false),
      makeMessage(4, 'user', '<system-reminder>ctx again</system-reminder>', true),
    ],
  });
  const line = sessionLines(sessionStartContext(payload(), deps([s])))[0]!;
  assert.ok(line.includes(`last prompt: "${'z'.repeat(139)}…"`), line);
  assert.ok(!line.includes('first ask'));
});

test('a custom or generated title replaces the native title', () => {
  const titles = emptyTitleFile();
  titles.custom.set("claude:standard:named", 'My chosen name');
  const line = sessionLines(sessionStartContext(payload(), deps([session({ id: 'named', cwd: '/work/app', minutesAgo: 2 })], titles)))[0]!;
  assert.ok(line.includes(': My chosen name'), line);
});

test('resume, compact and fork print nothing', () => {
  const sessions = [session({ id: 'a', cwd: '/work/app', minutesAgo: 1 })];
  for (const source of ['resume', 'compact', 'fork']) {
    assert.equal(sessionStartContext(payload({ source }), deps(sessions)), '', source);
  }
});

test('startup and clear print the context', () => {
  const sessions = [session({ id: 'a', cwd: '/work/app', minutesAgo: 1 })];
  assert.notEqual(sessionStartContext(payload({ source: 'startup' }), deps(sessions)), '');
  assert.notEqual(sessionStartContext(payload({ source: 'clear' }), deps(sessions)), '');
});

test('hidden, current, OpenBot-run and empty results are excluded; no match prints nothing', () => {
  const current = session({ id: 'current', cwd: '/work/app', minutesAgo: 1 });
  const hidden = session({ id: 'hidden', cwd: '/work/app', minutesAgo: 2 });
  const openbot = { ...session({ id: 'ob', cwd: '/work/app', minutesAgo: 3 }), isOpenBotManaged: true };
  const titles = emptyTitleFile();
  titles.hidden.add('claude:standard:hidden');
  assert.equal(sessionStartContext(payload(), deps([current, hidden, openbot], titles)), '');

  const visible = session({ id: 'visible', cwd: '/work/app', minutesAgo: 4 });
  const out = sessionStartContext(payload(), deps([current, hidden, openbot, visible], titles));
  assert.deepEqual(sessionLines(out).map((l) => l.match(/\[id (.*)\]$/)?.[1]), ['claude:standard:visible']);

  assert.equal(sessionStartContext(payload({ cwd: '/nowhere' }), deps([visible])), '');
});

test('settings: disabled agents are left out, and OpenBot duplicates only when hideOpenBotDuplicates is on', () => {
  const codex = session({ id: 'cx', cwd: '/work/app', minutesAgo: 2, tool: 'codex' });
  const openbot = { ...session({ id: 'ob', cwd: '/work/app', minutesAgo: 3 }), isOpenBotManaged: true };
  const visible = session({ id: 'v', cwd: '/work/app', minutesAgo: 4 });
  const ids = (settings: Settings): Array<string | undefined> => {
    const d: ContextDeps = { ...deps([codex, openbot, visible]), settings: () => settings };
    return sessionLines(sessionStartContext(payload(), d)).map((l) => l.match(/\[id (.*)\]$/)?.[1]);
  };
  assert.deepEqual(ids({ ...DEFAULT_SETTINGS, disabledTools: ['codex'] }), ['claude:standard:v']);
  assert.deepEqual(ids({ ...DEFAULT_SETTINGS, hideOpenBotDuplicates: false }), [
    'codex:standard:cx', 'claude:standard:ob', 'claude:standard:v',
  ]);
});

test('the current session is only excluded for Claude (session IDs repeat across agents)', () => {
  const codexSame = session({ id: 'x', cwd: '/work/app', minutesAgo: 1, tool: 'codex', sessionId: 'current' });
  assert.equal(sessionLines(sessionStartContext(payload(), deps([codexSame]))).length, 1);
});

test('malformed stdin or a failing reader prints nothing and never throws', () => {
  const sessions = [session({ id: 'a', cwd: '/work/app', minutesAgo: 1 })];
  for (const stdin of ['', 'not json', 'null', '[]', '{"source":"startup"}', '{"cwd":42}', '{"cwd":""}']) {
    assert.equal(sessionStartContext(stdin, deps(sessions)), '', stdin);
  }
  const broken: ContextDeps = { loadSessions: () => { throw new Error('disk gone'); }, titleFile: () => emptyTitleFile(), now: NOW };
  assert.equal(sessionStartContext(payload(), broken), '');
});

test('relativeAge labels and the claudeFolderPrefix encoding', () => {
  assert.equal(relativeAge(NOW, NOW), 'just now');
  assert.equal(relativeAge(new Date(NOW.getTime() - 5 * MIN), NOW), '5m ago');
  assert.equal(relativeAge(new Date(NOW.getTime() - 3 * 60 * MIN), NOW), '3h ago');
  assert.equal(relativeAge(new Date(NOW.getTime() - 2 * 24 * 60 * MIN), NOW), '2d ago');
  assert.equal(relativeAge(DISTANT_PAST, NOW), 'unknown time');
  assert.equal(claudeFolderPrefix('/Users/me/.app/x/'), '-Users-me--app-x');
});

test('end to end: the CLI reads a temp HOME, prints the hook JSON, and survives malformed stdin', () => {
  const home = mkdtempSync(join(tmpdir(), 'sm-context-'));
  try {
    const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
    const projects = join(home, '.claude', 'projects');
    mkdirSync(join(projects, '-work-app'), { recursive: true });
    mkdirSync(join(projects, '-work-other'), { recursive: true });
    const record = (cwd: string, text: string) => JSON.stringify({ type: 'user', cwd, message: { content: text } });
    writeFileSync(join(projects, '-work-app', 's1.jsonl'), record('/work/app', 'Fix the login bug'));
    writeFileSync(join(projects, '-work-other', 'o1.jsonl'), record('/work/other', 'Unrelated work'));

    const env = { ...process.env, HOME: home, USERPROFILE: home };
    const run = (input: string) => spawnSync(process.execPath, [cli, 'context'], { input, env, encoding: 'utf8' });

    const ok = run(payload({ session_id: 'current' }));
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /Fix the login bug/);
    assert.ok(!ok.stdout.includes('Unrelated work'));

    const resumed = run(payload({ source: 'resume' }));
    assert.equal(resumed.status, 0);
    assert.equal(resumed.stdout, '');

    const bad = run('{not json');
    assert.equal(bad.status, 0);
    assert.equal(bad.stdout, '');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('saved notes for the folder come first, by path or folder name, and still print with no sessions', () => {
  const note = (id: string, text: string, project: string | null) => ({ id, text, project, createdAt: '', updatedAt: '', expiresAt: null });
  const notes = [note('n1', 'Use pnpm here', 'app'), note('n2', 'Other repo rule', '/work/other'), note('n3', 'Global rule', null)];
  const withSessions = outputLines(sessionStartContext(payload(), { ...deps([session({ id: 'a', cwd: '/work/app', minutesAgo: 3 })]), notes: () => notes }));
  assert.deepEqual(withSessions.slice(0, 3), ['Saved notes for this project:', '- Use pnpm here', '- Global rule']);
  assert.ok(withSessions.includes('SessionMem: recent sessions from all agents in this folder (newest first):'));
  assert.equal(withSessions.filter((l) => l.startsWith('- ')).length, 3);
  const onlyNotes = outputLines(sessionStartContext(payload(), { ...deps([]), notes: () => notes }));
  assert.deepEqual(onlyNotes, ['Saved notes for this project:', '- Use pnpm here', '- Global rule']);
});
