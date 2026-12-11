import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { immutableUri, openReadOnly } from '../src/sqlite.ts';

function fixture(): { dir: string; db: string; writer: DatabaseSync } {
  const dir = mkdtempSync(join(tmpdir(), 'sqlite-'));
  const db = join(dir, 'x.db');
  const writer = new DatabaseSync(db);
  writer.exec('PRAGMA journal_mode=WAL; CREATE TABLE t(x); INSERT INTO t VALUES (1);');
  return { dir, db, writer };
}

test('reads rows that live only in the WAL while a writer is open, and never writes', () => {
  const { dir, db, writer } = fixture();
  try {
    writer.exec('INSERT INTO t VALUES (2);'); // stays in -wal (no checkpoint yet)
    const reader = openReadOnly(db);
    try {
      assert.equal(reader.prepare('SELECT count(*) AS n FROM t').get()?.n, 2);
      assert.throws(() => reader.exec('INSERT INTO t VALUES (3);'));
    } finally {
      reader.close();
    }
  } finally {
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('falls back to immutable=1 when sidecars cannot be created', { skip: process.getuid?.() === 0 }, () => {
  const { dir, db, writer } = fixture();
  writer.close(); // clean close removes -wal/-shm
  chmodSync(dir, 0o555);
  try {
    const reader = openReadOnly(db);
    assert.equal(reader.prepare('SELECT count(*) AS n FROM t').get()?.n, 1);
    reader.close();
  } finally {
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('immutable URI form carries mode=ro and immutable=1', () => {
  // Built with pathToFileURL so the expectation is the platform's file URL (Windows gets file:///C:/...).
  const path = join(tmpdir(), 'a b.db');
  assert.equal(immutableUri(path), `${pathToFileURL(path).href}?mode=ro&immutable=1`);
  assert.match(immutableUri(path), /a%20b\.db\?mode=ro&immutable=1$/);
});
