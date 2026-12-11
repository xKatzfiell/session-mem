import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ollamaSessions } from '../src/readers/ollama.ts';

test('ollama: reads chats and messages from db.sqlite (title, messages, latest timestamp)', () => {
  const root = mkdtempSync(join(tmpdir(), 'ollama-'));
  const db = join(root, 'db.sqlite');
  const writer = new DatabaseSync(db);
  try {
    writer.exec(`
      CREATE TABLE chats (id TEXT PRIMARY KEY, title TEXT, created_at TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT, role TEXT, content TEXT, created_at TEXT, updated_at TEXT);
      INSERT INTO chats VALUES ('c1', 'Local Qwen Chat', '2026-12-09 20:00:00');
      INSERT INTO chats VALUES ('empty', '', '2026-12-09 21:00:00');
      INSERT INTO messages (chat_id, role, content, created_at, updated_at) VALUES ('c1', 'user', 'Explain actors', '2026-12-09 20:00:00', '2026-12-09 20:00:00');
      INSERT INTO messages (chat_id, role, content, created_at, updated_at) VALUES ('c1', 'assistant', 'Actors isolate mutable state.', '2026-12-09 20:00:05', '2026-12-09 20:00:05');
    `);
    writer.close();

    const sessions = ollamaSessions(db);
    assert.equal(sessions.length, 1);
    const [s] = sessions;
    assert.equal(s.tool, 'ollama');
    assert.equal(s.title, 'Local Qwen Chat');
    assert.equal(s.messages.length, 2);
    assert.equal(s.modified.toISOString(), '2026-12-09T20:00:05.000Z');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ollama: missing database yields no sessions and does not create it', () => {
  const root = mkdtempSync(join(tmpdir(), 'ollama-'));
  try {
    const missing = join(root, 'none.db');
    assert.deepEqual(ollamaSessions(missing), []);
    assert.throws(() => new DatabaseSync(missing, { readOnly: true }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
