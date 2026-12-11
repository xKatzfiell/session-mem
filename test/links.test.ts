// sessionLinks on in-memory fixtures (no ~/.claude or agent DBs).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handoffPrompt } from '../src/actions.ts';
import { sessionLinks } from '../src/links.ts';
import type { AITool, Session } from '../src/models.ts';
import { makeSession } from '../src/session-helpers.ts';

const WHEN = new Date('2026-12-10T10:00:00Z');

function chat(tool: AITool, sessionId: string, texts: string[], readRefs: string[] = []): Session {
  return makeSession({
    tool,
    sessionId,
    path: `/fixtures/${sessionId}.jsonl`,
    cwd: '/tmp/demo',
    messages: texts.map((text, i) => ({ id: i, role: i % 2 === 0 ? 'user' : 'assistant', text, isInjected: false })),
    modified: WHEN,
    readRefs,
  });
}

test('a handoff prompt with a source line links source to the new chat as a transfer', () => {
  const source = chat('claude', 'aaaa1111-src', ['first question', 'an answer']);
  const file = '/Users/a/handoffs/claude-aaaa1111-1765360000.md';
  const target = chat('codex', 'bbbb2222', [handoffPrompt(source, file)]);
  const links = sessionLinks([source, target]);
  assert.deepEqual(links, [{ from: source.id, to: target.id, kind: 'transfer', at: Math.floor(WHEN.getTime() / 1000) }]);
});

test('an older handoff prompt without the source line links by a unique tool and id prefix', () => {
  const source = chat('claude', 'aaaa1111-src', ['hello']);
  const other = chat('claude', 'aaaa1111-other', ['hi']);
  const target = chat('codex', 'bbbb2222', [
    'This continues a conversation I had in Claude. Read the transcript at `/Users/a/handoffs/claude-aaaa1111-1765360000.md`, then summarize.',
  ]);
  // Two sessions share the 8-char prefix, so the file name is ambiguous and nothing links.
  assert.deepEqual(sessionLinks([source, other, target]), []);
  const links = sessionLinks([source, target]);
  assert.deepEqual(links.map((l) => [l.from, l.to, l.kind]), [[source.id, target.id, 'transfer']]);
});

test('a declared source that is not in the list gives no link', () => {
  const target = chat('codex', 'bbbb2222', [handoffPrompt(chat('claude', 'gone', ['x']), '/h/claude-gone-1.md')]);
  assert.deepEqual(sessionLinks([target]), []);
});

test('sessions_read with a composite id or a unique raw sessionId links reader to read chat as mcp-read', () => {
  const read = chat('claude', 'cccc3333', ['data']);
  const reader = chat('codex', 'dddd4444', ['look it up'], [read.id]);
  const byRaw = chat('copilot', 'eeee5555', ['again'], ['cccc3333']);
  const links = sessionLinks([read, reader, byRaw]);
  assert.deepEqual(links.map((l) => [l.from, l.to, l.kind]), [
    [read.id, reader.id, 'mcp-read'],
    [read.id, byRaw.id, 'mcp-read'],
  ]);
});

test('unknown read ids, ambiguous raw ids and self reads make no link; duplicates collapse', () => {
  const a = chat('claude', 'same', ['x']);
  const b = chat('codex', 'same', ['y']);
  const reader = chat('pi', 'ffff6666', ['z'], ['same', 'missing-id', 'pi:standard:ffff6666', 'pi:standard:ffff6666']);
  assert.deepEqual(sessionLinks([a, b, reader]), []);
  const self = chat('pi', 'ffff6666', ['z'], [reader.id]);
  assert.deepEqual(sessionLinks([self]), []);
  const one = chat('claude', 'gggg7777', ['x']);
  const twice = chat('codex', 'hhhh8888', ['y'], [one.id, one.id]);
  assert.equal(sessionLinks([one, twice]).length, 1);
});

test('a session with no messages or unknown mtime yields no time and no crash', () => {
  const read = makeSession({ tool: 'claude', sessionId: 'iiii9999', path: '/f', cwd: '', messages: [] });
  const reader = makeSession({ tool: 'codex', sessionId: 'jjjj0000', path: '/g', cwd: '', messages: [], readRefs: [read.id] });
  assert.deepEqual(sessionLinks([read, reader]), [{ from: read.id, to: reader.id, kind: 'mcp-read' }]);
});

test('an 8-character id prefix links only when exactly one chat starts with it', () => {
  const read = chat('codex', '0123abcd-1111-2222-3333-444455556666', ['hello']);
  const twinA = chat('claude', 'ffff0000-aaaa', ['a']);
  const twinB = chat('claude', 'ffff0000-bbbb', ['b']);
  const reader = chat('claude', 'reader-1', ['question'], ['0123abcd', 'ffff0000', '0123']);
  const links = sessionLinks([read, twinA, twinB, reader]);
  assert.deepEqual(links.map((l) => [l.from, l.to, l.kind]), [[read.id, reader.id, 'mcp-read']]);
});
