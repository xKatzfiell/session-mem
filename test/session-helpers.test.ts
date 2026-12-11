import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from '../src/models.ts';
import {
  appendUserMessages,
  sessionsReadRef,
  cleanNativeTitle,
  cleanPromptForTitle,
  extractTextContent,
  isInjected,
  makeMessage,
  makeSession,
  parseFlexibleTimestamp,
  parseISO8601Date,
  smartFallbackTitle,
  splitInjectedUserText,
  sqliteRows,
  textOf,
  titleOf,
  trimAtWordBoundary,
} from '../src/session-helpers.ts';

// Message(role:text:) default: user turns are injected when their text is.
const m = (role: string, text: string): Message => makeMessage(0, role, text);
const msg = m;

test('textOf joins text parts and ignores other shapes', () => {
  assert.equal(textOf('hi'), 'hi');
  assert.equal(textOf([{ type: 'text', text: 'a' }, { type: 'tool_use' }, { type: 'input_text', text: 'b' }]), 'a\nb');
  assert.equal(textOf(42), '');
});

test('isInjected detects wrapper blocks and leaves real prompts alone', () => {
  assert.ok(isInjected('<system-reminder>x</system-reminder>'));
  assert.ok(isInjected('\n# Files mentioned by the user'));
  assert.ok(isInjected('# AGENTS.md instructions'));
  assert.ok(isInjected('<environment_context><cwd>/tmp</cwd></environment_context>'));
  assert.ok(isInjected('   \n  '));
  assert.ok(isInjected('<openbot_saved_memories>mem</openbot_saved_memories>'));
  assert.ok(isInjected('<openbot_turn_style>concise</openbot_turn_style>'));
  assert.ok(isInjected('<openbot_section_teammates>team</openbot_section_teammates>'));
  assert.ok(!isInjected('fix the bug'));
});

test('real user prompts that start with "<" stay visible', () => {
  assert.ok(!isInjected('<div class="card">Why isn\'t this centered?</div>'));
  assert.ok(!isInjected('<T: Codable> constraint fails to compile'));
});

test('splitInjectedUserText peels leading wrapper blocks', () => {
  const split = splitInjectedUserText(
    '<openbot_saved_memories>pref</openbot_saved_memories>\n<openbot_turn_style>short</openbot_turn_style>\n\nFix login screen',
  );
  assert.equal(split.injected.length, 2);
  assert.equal(split.visible, 'Fix login screen');

  const unclosed = splitInjectedUserText('<openbot_turn_style>never closed');
  assert.deepEqual(unclosed, { injected: ['<openbot_turn_style>never closed'], visible: '' });
});

test('appendUserMessages splits injected and visible parts, and titleOf uses the visible one', () => {
  const msgs: Message[] = [];
  appendUserMessages([
    '<openbot_saved_memories>memory block</openbot_saved_memories>',
    '<openbot_turn_style>style block</openbot_turn_style>',
    'Refactor networking layer',
  ], msgs);
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].isInjected, true);
  assert.equal(msgs[1].isInjected, false);
  assert.equal(msgs[1].text, 'Refactor networking layer');
  assert.equal(titleOf(msgs), 'Refactor networking layer');
  assert.deepEqual(msgs.map((x) => x.id), [0, 1]);
});

test('titles: fallbacks, greetings, filler, paths and URLs', () => {
  assert.equal(titleOf([m('user', '<system-reminder>x</system-reminder>'), m('assistant', 'ok'), m('user', 'real   prompt')]), 'Real prompt');
  assert.equal(titleOf([m('user', '<system-reminder>x</system-reminder>')]), '(context only, no prompt)');
  assert.equal(titleOf([]), '(no messages)');
  assert.equal(smartFallbackTitle([], '/Users/dev/Desktop/App'), 'Session in App');

  assert.equal(
    titleOf([m('user', 'merhaba'), m('user', 'lütfen /Users/dev/Desktop/Coding/App.ts içindeki bugı düzelt')]),
    'App.ts içindeki bugı düzelt',
  );
  assert.equal(
    titleOf([m('user', '/compact'), m('user', 'Hey can you please check https://github.com/org/repo/pull/42 for errors?')]),
    'Check github.com/org/repo for errors?',
  );
  assert.equal(cleanPromptForTitle('```python\nx = 1\n```'), 'Python code snippet');
  assert.equal(cleanPromptForTitle('```\n```'), 'Code snippet');
});

test('cleanPromptForTitle caps long prompts at a sentence or word boundary', () => {
  const title = cleanPromptForTitle('Please make the sidebar collapse on small screens. Then also check the tests for it and report back');
  assert.equal(title, 'Make the sidebar collapse on small screens');
  assert.ok(trimAtWordBoundary('alpha beta gamma delta epsilon zeta eta theta', 20).endsWith('…'));
  assert.equal(trimAtWordBoundary('short', 20), 'short');
});

test('cleanNativeTitle drops empty, injected and generic titles', () => {
  assert.equal(cleanNativeTitle(null, true), null);
  assert.equal(cleanNativeTitle('  \n ', true), null);
  assert.equal(cleanNativeTitle('<system-reminder>x</system-reminder>', true), null);
  assert.equal(cleanNativeTitle('Claude', true), null);
  assert.equal(cleanNativeTitle('Claude', false), 'Claude');
  assert.equal(cleanNativeTitle('My   title\nline two', true), 'My title line two');
});

test('makeSession derives id, title, counts and OpenBot flag', () => {
  const s = makeSession({
    tool: 'claude',
    sessionId: 'abc',
    path: '/tmp/abc.jsonl',
    cwd: '/Users/test/OpenBot/Agents/a1',
    messages: [
      { id: 0, role: 'user', text: '<openbot_turn_style>x</openbot_turn_style>', isInjected: true },
      { id: 1, role: 'user', text: 'Build it', isInjected: false },
    ],
    nativeTitle: 'Native name',
  });
  assert.equal(s.id, 'claude:standard:abc');
  assert.equal(s.title, 'Native name');
  assert.equal(s.visibleMessageCount, 1);
  assert.equal(s.injectedMessageCount, 1);
  assert.equal(s.isOpenBotManaged, true);
  assert.equal(makeSession({ tool: 'pi', sessionId: 'p', path: '', cwd: '', messages: [] }).isOpenBotManaged, false);
});

test('parseISO8601Date accepts whole and fractional UTC stamps only', () => {
  assert.ok(parseISO8601Date('2026-12-09T21:52:10.123Z') instanceof Date);
  assert.ok(parseISO8601Date('2026-12-09T21:52:10Z') instanceof Date);
  assert.equal(parseISO8601Date('not-a-date'), undefined);
  assert.equal(parseISO8601Date('2026-12-09'), undefined);
});

test('parseFlexibleTimestamp: epoch seconds, epoch ms, ISO 8601 and SQLite UTC text', () => {
  assert.equal(parseFlexibleTimestamp('1796262202')?.toISOString(), '2026-12-03T01:43:22.000Z');
  assert.equal(parseFlexibleTimestamp('1796262202664')?.toISOString(), '2026-12-03T01:43:22.664Z');
  assert.equal(parseFlexibleTimestamp('2026-12-09T20:00:00Z')?.toISOString(), '2026-12-09T20:00:00.000Z');
  assert.equal(parseFlexibleTimestamp('2026-12-09 20:00:00')?.toISOString(), '2026-12-09T20:00:00.000Z');
  assert.equal(parseFlexibleTimestamp(''), undefined);
  assert.equal(parseFlexibleTimestamp('yesterday'), undefined);
  assert.equal(parseFlexibleTimestamp('1e400'), undefined, 'overflowing number is not a date');
});

test('extractTextContent skips reasoning/tool parts and follows parts, content, text', () => {
  assert.equal(extractTextContent('plain'), 'plain');
  assert.equal(extractTextContent([{ type: 'text', text: 'a' }, { type: 'thinking', text: 'x' }, { value: 'b' }]), 'a\nb');
  assert.equal(extractTextContent({ parts: [{ text: 'p' }] }), 'p');
  assert.equal(extractTextContent({ parts: null }), '');
  assert.equal(extractTextContent(['not', 'objects']), '');
  assert.equal(extractTextContent(42), '');
});

test('isInjected and cleanNativeTitle drop injected blocks and generic titles', () => {
  assert.equal(isInjected('<system-reminder>x</system-reminder>'), true);
  assert.equal(isInjected('   '), true);
  assert.equal(isInjected('Fix the bug'), false);
  assert.equal(cleanNativeTitle('  New   chat ', true), null);
  assert.equal(cleanNativeTitle('New chat', false), 'New chat');
  assert.equal(cleanNativeTitle('Line one\nline two', false), 'Line one line two');
});

test('cleanPromptForTitle: first line, filler stripped, code fences, link and URL compaction', () => {
  assert.equal(cleanPromptForTitle('can you please fix the login redirect bug'), 'Fix the login redirect bug');
  assert.equal(cleanPromptForTitle('```python\nx = 1\n```'), 'Python code snippet');
  assert.equal(cleanPromptForTitle('Review [this PR](https://github.com/org/repo/pull/123)'), 'Review this PR');
  assert.equal(cleanPromptForTitle('Open https://github.com/org/repo/pull/123 now'), 'Open github.com/org/repo now');
  assert.equal(cleanPromptForTitle('Check /Users/me/Desktop/App.ts please'), 'Check App.ts please');
});

test('trimAtWordBoundary cuts at a word boundary and appends an ellipsis', () => {
  assert.equal(trimAtWordBoundary('short', 60), 'short');
  assert.equal(trimAtWordBoundary('alpha beta gamma', 10), 'alpha…');
  assert.equal(trimAtWordBoundary('abcdefghijklmnop', 4), 'abcd…');
});

test('injected detection and splitting rules', () => {
  assert.ok(isInjected('<system-reminder>x</system-reminder>'));
  assert.ok(isInjected('\n# Files mentioned by the user'));
  assert.ok(isInjected('# AGENTS.md instructions'));
  assert.ok(isInjected('<environment_context><cwd>/tmp</cwd></environment_context>'));
  assert.ok(isInjected('   \n  '));
  assert.ok(isInjected('<openbot_saved_memories>mem</openbot_saved_memories>'));

  // Real prompts that start with `<` are not injected context.
  assert.equal(isInjected('<div class="card">Why isn\'t this centered?</div>'), false);
  assert.equal(isInjected('<T: Codable> constraint fails to compile'), false);
  assert.equal(isInjected('fix the bug'), false);

  const inline = splitInjectedUserText(
    '<openbot_saved_memories>pref</openbot_saved_memories>\n<openbot_turn_style>short</openbot_turn_style>\n\nFix login screen',
  );
  assert.equal(inline.injected.length, 2);
  assert.equal(inline.visible, 'Fix login screen');
});

test('appendUserMessages splits injected context from the visible prompt', () => {
  const msgs: Message[] = [];
  appendUserMessages([
    '<openbot_saved_memories>memory block</openbot_saved_memories>',
    '<openbot_turn_style>style block</openbot_turn_style>',
    'Refactor networking layer',
  ], msgs);
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0]?.isInjected, true);
  assert.equal(msgs[1]?.isInjected, false);
  assert.equal(msgs[1]?.text, 'Refactor networking layer');
  assert.equal(titleOf(msgs), 'Refactor networking layer');
});

test('smart titles skip injected context, greetings and slash commands', () => {
  assert.equal(titleOf([msg('user', '<system-reminder>x</system-reminder>'), msg('assistant', 'ok'), msg('user', 'real   prompt')]), 'Real prompt');
  assert.equal(titleOf([msg('user', '<system-reminder>x</system-reminder>')]), '(context only, no prompt)');
  assert.equal(titleOf([]), '(no messages)');
  assert.equal(
    titleOf([msg('user', 'merhaba'), msg('user', 'lütfen /Users/dev/Desktop/Coding/App.ts içindeki bugı düzelt')]),
    'App.ts içindeki bugı düzelt',
  );
  assert.equal(
    titleOf([msg('user', '/compact'), msg('user', 'Hey can you please check https://github.com/org/repo/pull/42 for errors?')]),
    'Check github.com/org/repo for errors?',
  );
  assert.equal(cleanPromptForTitle('```python\nx = 1\n```'), 'Python code snippet');
});

test('native titles drop generic and injected names; word-boundary trimming', () => {
  assert.equal(cleanNativeTitle('Claude', true), null);
  assert.equal(cleanNativeTitle('Claude', false), 'Claude');
  assert.equal(cleanNativeTitle('<system-reminder>x</system-reminder>', true), null);
  assert.equal(cleanNativeTitle('  two\nlines  ', true), 'two lines');
  assert.equal(trimAtWordBoundary('alpha beta gamma delta', 12), 'alpha beta…');
});

test('ISO8601 and flexible timestamps accept only the supported formats', () => {
  assert.ok(parseISO8601Date('2026-12-09T21:52:10.123Z'));
  assert.ok(parseISO8601Date('2026-12-09T21:52:10Z'));
  assert.equal(parseISO8601Date('not-a-date'), undefined);
  assert.equal(parseISO8601Date('2026-12-09T21:52:10'), undefined, 'no timezone designator');

  assert.equal(parseFlexibleTimestamp('1796262209368')?.getTime(), 1796262209368);
  assert.equal(parseFlexibleTimestamp('1796262209')?.getTime(), 1796262209000);
  assert.equal(parseFlexibleTimestamp('2026-12-09 20:00:00')?.toISOString(), '2026-12-09T20:00:00.000Z');
  assert.equal(parseFlexibleTimestamp('0x1F'), undefined);
});

test('makeSession derives title, counts and origin id', () => {
  const s = makeSession({
    tool: 'gemini', sessionId: 'abc', origin: 'antigravityApp', path: '/p', cwd: '/w',
    messages: [makeMessage(0, 'user', '<system-reminder>ctx</system-reminder>'), makeMessage(1, 'user', 'Fix sidebar layout')],
  });
  assert.equal(s.id, 'gemini:antigravityApp:abc');
  assert.equal(s.title, 'Fix sidebar layout');
  assert.equal(s.nativeTitle, null);
  assert.equal(s.visibleMessageCount, 1);
  assert.equal(s.injectedMessageCount, 1);
  assert.equal(s.isOpenBotManaged, false);
});

test('sqliteRows reads rows that live only in the WAL while a writer is open', () => {
  const dir = mkdtempSync(join(tmpdir(), 'shared-wal-'));
  const dbPath = join(dir, 'live-wal.db');
  const writer = new DatabaseSync(dbPath);
  try {
    writer.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA wal_autocheckpoint=0;
      CREATE TABLE items (id TEXT, label TEXT);
      INSERT INTO items VALUES ('1', 'checkpointed');
      PRAGMA wal_checkpoint(TRUNCATE);
      INSERT INTO items VALUES ('2', 'live-in-wal');
    `);
    assert.deepEqual(sqliteRows(dbPath, 'SELECT id, label FROM items ORDER BY id'), [
      ['1', 'checkpointed'],
      ['2', 'live-in-wal'],
    ]);
  } finally {
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sqliteRows returns [] for a missing database or a bad query, never throws', () => {
  const dir = mkdtempSync(join(tmpdir(), 'shared-missing-'));
  try {
    assert.deepEqual(sqliteRows(join(dir, 'nope.db'), 'SELECT 1'), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sessionsReadRef matches every SessionMem sessions_read spelling and reads the id from object or JSON args', () => {
  const args = { session_id: 'claude:standard:abc' };
  for (const name of ['mcp__sessionmem__sessions_read', 'mcp_sessionmem_sessions_read', 'sessionmem__sessions_read', 'sessionmem.sessions_read']) {
    assert.equal(sessionsReadRef(name, args), 'claude:standard:abc', name);
    assert.equal(sessionsReadRef(name, JSON.stringify(args)), 'claude:standard:abc', `${name} as JSON text`);
  }
  assert.equal(sessionsReadRef('mcp__sessionmem__sessions_search', args), undefined);
  assert.equal(sessionsReadRef('mcp__othersessionmem__sessions_read', args), undefined);
  assert.equal(sessionsReadRef('sessions_read', args), undefined);
  assert.equal(sessionsReadRef(undefined, args), undefined);
  assert.equal(sessionsReadRef('mcp__sessionmem__sessions_read', {}), undefined);
  assert.equal(sessionsReadRef('mcp__sessionmem__sessions_read', { session_id: '' }), undefined);
  assert.equal(sessionsReadRef('mcp__sessionmem__sessions_read', '{not json'), undefined);
  assert.equal(sessionsReadRef('mcp__sessionmem__sessions_read', '["a"]'), undefined);
});
