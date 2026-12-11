import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gooseSessions } from '../src/readers/goose.ts';

test('goose: JSONL session gives description as title and working_dir as cwd', () => {
  const root = mkdtempSync(join(tmpdir(), 'goose-'));
  try {
    writeFileSync(join(root, 'g1.jsonl'), [
      '{"description":"Goose Session","working_dir":"/tmp/g"}',
      '{"role":"user","content":[{"type":"text","text":"Audit deps"}]}',
    ].join('\n'));
    const sessions = gooseSessions(root);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].title, 'Goose Session');
    assert.equal(sessions[0].cwd, '/tmp/g');
    assert.deepEqual(sessions[0].messages.map((m) => m.text), ['Audit deps']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('goose: sessions.db parses content_json and ignores files in subfolders', () => {
  const root = mkdtempSync(join(tmpdir(), 'goose-'));
  const db = join(root, 'sessions.db');
  const writer = new DatabaseSync(db);
  try {
    writer.exec(`
      CREATE TABLE sessions (id TEXT, working_dir TEXT, description TEXT, updated_at TEXT, created_at TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content_json TEXT);
      INSERT INTO sessions VALUES ('d1', '/work', '', NULL, '2026-12-09 20:00:00');
      INSERT INTO messages (session_id, role, content_json) VALUES ('d1', 'user', '[{"type":"text","text":"Hi from db"}]');
      INSERT INTO messages (session_id, role, content_json) VALUES ('d1', 'assistant', 'plain text');
    `);
    writer.close();
    mkdirSync(join(root, 'nested'));
    writeFileSync(join(root, 'nested', 'deep.jsonl'), '{"role":"user","content":"skip me"}');

    const sessions = gooseSessions(root);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].origin, 'gooseDB');
    assert.equal(sessions[0].cwd, '/work');
    assert.equal(sessions[0].title, 'Hi from db');
    assert.deepEqual(sessions[0].messages.map((m) => m.text), ['Hi from db', 'plain text']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
