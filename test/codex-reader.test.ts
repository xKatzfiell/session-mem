import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
