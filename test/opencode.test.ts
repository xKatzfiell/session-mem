// OpenCode reader checks on a SQLite fixture, plus a legacy JSON storage case.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canDelete } from '../src/models.ts';
import { opencodeSessions } from '../src/readers/opencode.ts';

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'opencode-reader-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('opencode SQLite reader keeps live sessions, their text parts and cwd', () => {
  withTempDir((root) => {
    const dbPath = join(root, 'opencode.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
      INSERT INTO session VALUES ('ses_1', '/tmp/proj', 'Fix build script', 1796262202664, 1796262209368, NULL);
      INSERT INTO session VALUES ('ses_arch', '/tmp/proj', 'Archived', 1796262202664, 1796262209368, 1796262209999);
      INSERT INTO message VALUES ('m1', 'ses_1', 1000, '{"role":"user"}');
      INSERT INTO message VALUES ('m2', 'ses_1', 2000, '{"role":"assistant"}');
      INSERT INTO part VALUES ('p1', 'm1', 'ses_1', 1001, '{"type":"text","text":"Check Makefile"}');
      INSERT INTO part VALUES ('p2', 'm2', 'ses_1', 2001, '{"type":"text","text":"Updated Makefile"}');
    `);
    db.close();

    const sessions = opencodeSessions(dbPath, join(root, 'none'));
    assert.equal(sessions.length, 1, 'archived sessions are excluded');
    const [oc] = sessions;
    assert.ok(oc);
    assert.equal(oc.tool, 'opencode');
    assert.equal(oc.sessionId, 'ses_1');
    assert.equal(oc.title, 'Fix build script');
    assert.equal(oc.cwd, '/tmp/proj');
    assert.deepEqual(oc.messages.map((m) => m.text), ['Check Makefile', 'Updated Makefile']);
    assert.equal(oc.modified.getTime(), 1796262209368);
    assert.equal(canDelete(oc), false);
  });
});

test('opencode falls back to the legacy JSON storage tree when there is no DB', () => {
  withTempDir((root) => {
    const storage = join(root, 'storage');
    const write = (rel: string, obj: unknown): void => {
      mkdirSync(join(storage, rel, '..'), { recursive: true });
      writeFileSync(join(storage, rel), JSON.stringify(obj));
    };
    write('session/proj/ses_legacy.json', {
      id: 'ses_legacy', directory: '/tmp/legacy', title: 'Legacy', time: { updated: 1796262209368 },
    });
    write('message/ses_legacy/msg_1.json', { id: 'msg_1', role: 'user' });
    write('part/msg_1/p1.json', { type: 'text', text: 'Legacy prompt' });
    write('message/ses_legacy/msg_2.json', { id: 'msg_2', role: 'assistant', content: 'Legacy answer' });

    const sessions = opencodeSessions(join(root, 'absent.db'), storage);
    assert.equal(sessions.length, 1);
    const [s] = sessions;
    assert.ok(s);
    assert.equal(s.origin, 'opencodeJSON');
    assert.equal(s.cwd, '/tmp/legacy');
    assert.equal(s.title, 'Legacy');
    assert.deepEqual(s.messages.map((m) => m.text), ['Legacy prompt', 'Legacy answer']);
    assert.equal(canDelete(s), true);
  });
});

test('opencode returns [] when neither the DB nor the storage tree exists', () => {
  withTempDir((root) => {
    assert.deepEqual(opencodeSessions(join(root, 'a.db'), join(root, 'none')), []);
  });
});
