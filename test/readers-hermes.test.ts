import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hermesSessions } from '../src/readers/hermes.ts';

test('hermes: JSON session file gives title and messages', () => {
  const root = mkdtempSync(join(tmpdir(), 'hermes-'));
  try {
    const dir = join(root, 'sessions');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'h1.json'), '{"title":"Hermes Run","messages":[{"role":"user","content":"Deploy app"}]}');

    const sessions = hermesSessions(root);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].title, 'Hermes Run');
    assert.equal(sessions[0].origin, 'hermesFile');
    assert.deepEqual(sessions[0].messages.map((m) => m.text), ['Deploy app']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('hermes: state.db sessions group messages by session_id in id order', () => {
  const root = mkdtempSync(join(tmpdir(), 'hermes-'));
  const db = join(root, 'state.db');
  const writer = new DatabaseSync(db);
  try {
    writer.exec(`
      CREATE TABLE sessions (id TEXT, title TEXT, started_at TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT);
      INSERT INTO sessions VALUES ('s1', 'First', '2026-12-09 20:00:00');
      INSERT INTO sessions VALUES ('s2', '', '2026-12-09 21:00:00');
      INSERT INTO messages (session_id, role, content) VALUES ('s1', 'user', 'one');
      INSERT INTO messages (session_id, role, content) VALUES ('s2', 'user', 'two');
      INSERT INTO messages (session_id, role, content) VALUES ('s1', 'assistant', 'three');
    `);
    writer.close();

    const sessions = hermesSessions(root);
    assert.deepEqual(sessions.map((s) => s.sessionId), ['s1', 's2']);
    assert.deepEqual(sessions[0].messages.map((m) => m.text), ['one', 'three']);
    assert.equal(sessions[0].title, 'First');
    assert.equal(sessions[1].title, 'Two');
    assert.equal(sessions[0].modified.toISOString(), '2026-12-09T20:00:00.000Z');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
