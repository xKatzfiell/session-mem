// OpenBot reader checks on a SQLite fixture.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canDelete } from '../src/models.ts';
import { openbotSessions } from '../src/readers/openbot.ts';

test('openbot reader parses a closed WAL database without creating sidecars', () => {
  const root = mkdtempSync(join(tmpdir(), 'openbot-reader-'));
  try {
    // A path with a space, like "Application Support", and a closed WAL database (sidecars removed).
    const dir = join(root, 'Application Support', 'OpenBot');
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, 'openbot.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE projection_agents (agent_id TEXT, agent_json TEXT);
      CREATE TABLE projection_threads (thread_id TEXT, agent_id TEXT, title TEXT, updated_at TEXT);
      CREATE TABLE projection_thread_messages (thread_id TEXT, author TEXT, item_type TEXT, message_json TEXT, created_at TEXT, ordinal INTEGER);

      INSERT INTO projection_agents VALUES ('a1', '{"workspacePath":"/tmp/ws"}');
      INSERT INTO projection_threads VALUES ('t1', 'a1', 'CS1436 Final Prep', '2026-12-09T20:00:00Z');
      INSERT INTO projection_threads VALUES ('t2', 'a1', 'Claude', '2026-12-09T20:05:00Z');
      INSERT INTO projection_thread_messages VALUES ('t1', 'user', NULL, '{"text":"Hello agent"}', '2026-12-09T20:00:00Z', 1);
      INSERT INTO projection_thread_messages VALUES ('t1', 'assistant', 'commentary', '{"text":"thinking noise"}', '2026-12-09T20:00:01Z', 2);
      INSERT INTO projection_thread_messages VALUES ('t1', 'assistant', 'final_answer', '{"text":"All done"}', '2026-12-09T20:00:02Z', 3);
      INSERT INTO projection_thread_messages VALUES ('t2', 'user', NULL, '{"text":"Fix login redirect bug"}', '2026-12-09T20:05:00Z', 1);
      PRAGMA wal_checkpoint(TRUNCATE);
    `);
    db.close();
    for (const suffix of ['-wal', '-shm']) {
      if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
    }

    const sessions = openbotSessions(dbPath);
    assert.equal(sessions.length, 2);
    // Strictly read-only: reading must not create -shm or -wal sidecars.
    assert.equal(existsSync(dbPath + '-shm'), false);
    assert.equal(existsSync(dbPath + '-wal'), false);

    const named = sessions.find((s) => s.sessionId === 't1');
    assert.ok(named);
    assert.equal(named.cwd, '/tmp/ws');
    assert.equal(named.title, 'CS1436 Final Prep');
    assert.notEqual(named.nativeTitle, null);
    assert.notEqual(named.modified.getTime(), new Date(-8_640_000_000_000_000).getTime());
    assert.equal(canDelete(named), false);
    // Commentary is dropped; only user and final_answer rows are kept.
    assert.deepEqual(named.messages.map((m) => m.text), ['Hello agent', 'All done']);

    // The generic provider name "Claude" falls back to smart naming.
    const generic = sessions.find((s) => s.sessionId === 't2');
    assert.ok(generic);
    assert.equal(generic.nativeTitle, null);
    assert.equal(generic.title, 'Fix login redirect bug');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('openbot reader returns [] when the database is absent', () => {
  const root = mkdtempSync(join(tmpdir(), 'openbot-missing-'));
  try {
    assert.deepEqual(openbotSessions(join(root, 'none.db')), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
