import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sessionLinks } from '../src/links.ts';
import { makeSession } from '../src/session-helpers.ts';
import { codexSessions, codexSessionTitles } from '../src/readers/codex.ts';

function withTempDir(run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'codex-reader-'));
  try {
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('reads session_meta, messages and index titles', () => {
  withTempDir((root) => {
    const dir = join(root, 'sessions', '2026', '12', '09');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'rollout-codex.jsonl'), [
      '{"type":"session_meta","payload":{"id":"codex-uuid-1234","cwd":"/tmp/demo"}}',
      '{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Refactor parser"}]}}',
      '{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"All set."}]}}',
    ].join('\n'));
    const indexPath = join(root, 'session_index.jsonl');
    writeFileSync(indexPath, '{"id":"codex-uuid-1234","thread_name":"Parser Refactoring"}\n');

    const sessions = codexSessions(join(root, 'sessions'), indexPath);
    assert.equal(sessions.length, 1);
    const s = sessions[0];
    assert.equal(s.id, 'codex:standard:codex-uuid-1234');
    assert.equal(s.cwd, '/tmp/demo');
    assert.equal(s.nativeTitle, 'Parser Refactoring');
    assert.equal(s.title, 'Parser Refactoring');
    assert.deepEqual(s.messages.map((x) => x.text), ['Refactor parser', 'All set.']);
  });
});

test('default index path is session_index.jsonl next to the sessions directory', () => {
  withTempDir((root) => {
    const dir = join(root, 'sessions', 'd');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'x.jsonl'), '{"type":"session_meta","payload":{"id":"sid-1"}}');
    writeFileSync(join(root, 'session_index.jsonl'), '{"id":"sid-1","thread_name":"Named"}');
    assert.equal(codexSessions(join(root, 'sessions'))[0].title, 'Named');
  });
});

test('session id falls back to the last 36 characters of the file name when there is no meta line', () => {
  withTempDir((root) => {
    const dir = join(root, 'sessions');
    mkdirSync(dir);
    const id = '019b9c3e-1111-7222-8333-444455556666';
    writeFileSync(join(dir, `rollout-2026-12-09-${id}.jsonl`), '{"type":"response_item","payload":{"type":"message","role":"user","content":"Hi there"}}');
    const [s] = codexSessions(dir, join(root, 'none.jsonl'));
    assert.equal(s.sessionId, id);
    assert.equal(s.messages[0].text, 'Hi there');
  });
});

test('index titles: later lines win, and entries with the wrong types or empty values are skipped', () => {
  withTempDir((root) => {
    const indexPath = join(root, 'index.jsonl');
    writeFileSync(indexPath, [
      '{"id":"a","thread_name":"First"}',
      '{"id":"a","thread_name":"Second"}',
      '{"id":"b","thread_name":""}',
      '{"id":7,"thread_name":"Number id"}',
      'garbage',
    ].join('\n'));
    const titles = codexSessionTitles(indexPath);
    assert.equal(titles.get('a'), 'Second');
    assert.equal(titles.has('b'), false);
    assert.equal(titles.size, 1);
  });
});

test('a renamed thread refreshes the cached session without a transcript change', () => {
  withTempDir((root) => {
    const dir = join(root, 'sessions');
    mkdirSync(dir);
    writeFileSync(join(dir, 'r.jsonl'), '{"type":"session_meta","payload":{"id":"rename-me"}}\n{"type":"response_item","payload":{"type":"message","role":"user","content":"Do the thing"}}');
    const indexPath = join(root, 'session_index.jsonl');
    writeFileSync(indexPath, '{"id":"rename-me","thread_name":"Old name"}');
    assert.equal(codexSessions(dir, indexPath)[0].title, 'Old name');

    writeFileSync(indexPath, '{"id":"rename-me","thread_name":"New name"}');
    assert.equal(codexSessions(dir, indexPath)[0].title, 'New name');
  });
});

test('a completed sessionmem sessions_read McpToolCall is recorded as a read ref and links the read chat', () => {
  withTempDir((root) => {
    const dir = join(root, 'sessions', '2026', '12', '10');
    mkdirSync(dir, { recursive: true });
    // Shape as Codex writes it (ids redacted): event_msg / item_completed / McpToolCall.
    writeFileSync(join(dir, 'rollout-reader.jsonl'), [
      '{"type":"session_meta","payload":{"id":"codex-reader-1","cwd":"/tmp/demo"}}',
      '{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"what did the other chat decide?"}]}}',
      '{"type":"event_msg","payload":{"type":"item_completed","thread_id":"t1","turn_id":"u1","item":{"type":"McpToolCall","id":"exec-1","server":"sessionmem","tool":"sessions_read","arguments":{"session_id":"claude:standard:abc-1234","mode":"head","limit":4},"status":"completed"},"started_at_ms":1,"completed_at_ms":2}}',
      '{"type":"event_msg","payload":{"type":"item_completed","thread_id":"t1","turn_id":"u1","item":{"type":"McpToolCall","id":"exec-2","server":"sessionmem","tool":"sessions_list","arguments":{"tool":"claude"},"status":"completed"}}}',
      '{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"McpToolCall","server":"other","tool":"sessions_read","arguments":{"session_id":"nope"}}}}',
      '{"type":"response_item","payload":{"type":"custom_tool_call","name":"exec","input":"tools.mcp__sessionmem__sessions_read({session_id:\\\"quoted\\\"})"}}',
    ].join('\n'));
    const [reader] = codexSessions(join(root, 'sessions'), join(root, 'missing-index.jsonl'));
    assert.deepEqual(reader?.readRefs, ['claude:standard:abc-1234']);

    const read = makeSession({ tool: 'claude', sessionId: 'abc-1234', path: '/f', cwd: '', messages: [] });
    assert.deepEqual(sessionLinks([read, reader!]).map((l) => [l.from, l.to, l.kind]), [[read.id, reader!.id, 'mcp-read']]);
  });
});
