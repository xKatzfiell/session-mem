// Ports geminiReaderPreservesCwdAndSeparatesOrigins, antigravityJSONLAndProtobufReadersExtractFullTranscripts
// and the Gemini CLI reader checks.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canDelete } from '../src/models.ts';
import {
  antigravityProtobufMessages, extractAntigravityUserText, geminiCLISessions, geminiSessions,
  parseWorkspaceURI, protobufLengthDelimitedField,
} from '../src/readers/gemini.ts';

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-reader-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function touch(path: string, content = ''): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
}

// Protobuf encoders for the fixtures (wire types 0 and 2 only).
function varint(value: number): number[] {
  const out: number[] = [];
  let v = value;
  do {
    let byte = v % 128;
    v = Math.floor(v / 128);
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

function bytesField(fieldNumber: number, payload: Uint8Array): Uint8Array {
  return Uint8Array.from([...varint((fieldNumber << 3) | 2), ...varint(payload.length), ...payload]);
}

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

test('gemini reader keeps cwd per conversation and separates origins by directory', () => {
  withTempDir((root) => {
    const appConv = join(root, 'antigravity', 'conversations');
    const cliConv = join(root, 'antigravity-cli', 'conversations');
    // Same conversation UUID in both directories must give distinct session ids.
    touch(join(appConv, 'shared-cid.db'));
    touch(join(appConv, 'gui-only.db'));
    touch(join(cliConv, 'shared-cid.db'));

    const summaries = new DatabaseSync(join(root, 'antigravity', 'conversation_summaries.db'));
    summaries.exec(`
      CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT);
      INSERT INTO conversation_summaries VALUES ('gui-only', 'Obsidian Log Vault Analizi', '["file:///Users/test/SessionMem"]');
    `);
    summaries.close();

    // The second history line has no workspace and must not overwrite the earlier cwd.
    touch(join(root, 'antigravity-cli', 'history.jsonl'), [
      '{"conversationId":"shared-cid","display":"First prompt","workspace":"/tmp/project"}',
      '{"conversationId":"shared-cid","display":"Second prompt"}',
      '{"conversationId":"hist-only","display":"Orphan prompt","workspace":"/tmp/orphan"}',
    ].join('\n'));

    const sessions = geminiSessions(root);
    assert.equal(sessions.length, 4);
    assert.equal(new Set(sessions.map((s) => s.id)).size, 4);

    const gui = sessions.find((s) => s.sessionId === 'gui-only');
    assert.ok(gui);
    assert.equal(gui.title, 'Obsidian Log Vault Analizi');
    assert.equal(gui.cwd, '/Users/test/SessionMem');
    assert.notEqual(gui.nativeTitle, null);

    const cli = sessions.find((s) => s.origin === 'antigravityCLI');
    assert.ok(cli);
    assert.equal(cli.cwd, '/tmp/project');
    assert.equal(cli.messages.length, 2);
    assert.equal(canDelete(cli), true);

    const histOnly = sessions.find((s) => s.origin === 'antigravityHistory');
    assert.ok(histOnly);
    assert.equal(histOnly.sessionId, 'hist-only');
    assert.equal(canDelete(histOnly), false);
  });
});

test('transcript logs and protobuf steps both yield full conversations', () => {
  withTempDir((root) => {
    const agDir = join(root, 'antigravity');
    const convDir = join(agDir, 'conversations');
    mkdirSync(convDir, { recursive: true });

    // 1. Structured transcript under brain/<cid>/.system_generated/logs.
    touch(join(convDir, 'conv-jsonl.db'));
    touch(join(agDir, 'brain', 'conv-jsonl', '.system_generated', 'logs', 'transcript_full.jsonl'), [
      '{"step_index":0,"type":"SYSTEM_MESSAGE","content":"<SYSTEM_MESSAGE>hidden system prompt</SYSTEM_MESSAGE>"}',
      '{"step_index":1,"type":"USER_INPUT","content":"<USER_REQUEST>\\nAnalyze the Obsidian vault logs\\n</USER_REQUEST>\\n<ADDITIONAL_METADATA>The current local time is: 2026-12-10</ADDITIONAL_METADATA>"}',
      '{"step_index":2,"type":"PLANNER_RESPONSE","content":"","thinking":"checking files","tool_calls":[{"name":"read_file"}]}',
      '{"step_index":3,"type":"GENERIC","content":"raw tool output noise"}',
      '{"step_index":4,"type":"PLANNER_RESPONSE","content":"I inspected the Obsidian vault and found 30 recorded decisions."}',
      '{"step_index":5,"type":"USER_INPUT","content":"<USER_REQUEST></USER_REQUEST><ADDITIONAL_METADATA>image uploaded</ADDITIONAL_METADATA>","media":[{}]}',
    ].join('\n'));

    // 2. No transcript: protobuf `steps` rows (type 14 = user, 15 = planner) are the fallback.
    const pbPath = join(convDir, 'conv-pb.db');
    const db = new DatabaseSync(pbPath);
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB);');
    const insert = db.prepare('INSERT INTO steps VALUES (?, ?, ?)');
    insert.run(0, 14, bytesField(19, bytesField(2, utf8('Protobuf fallback user prompt'))));
    insert.run(1, 15, bytesField(20, bytesField(3, utf8('internal thinking only'))));
    insert.run(2, 15, bytesField(20, bytesField(1, utf8('Decoded assistant answer from protobuf'))));
    db.close();

    const sessions = geminiSessions(root);

    const jsonl = sessions.find((s) => s.sessionId === 'conv-jsonl');
    assert.ok(jsonl);
    assert.equal(jsonl.messages.length, 3);
    assert.equal(jsonl.messages[0]?.role, 'user');
    assert.equal(jsonl.messages[0]?.text, 'Analyze the Obsidian vault logs');
    assert.equal(jsonl.messages[1]?.role, 'assistant');
    assert.ok(jsonl.messages[1]?.text.includes('30 recorded decisions'));
    assert.equal(jsonl.messages[2]?.text, '[Attachment]');

    const pb = sessions.find((s) => s.sessionId === 'conv-pb');
    assert.ok(pb);
    assert.deepEqual(pb.messages.map((m) => [m.role, m.text]), [
      ['user', 'Protobuf fallback user prompt'],
      ['assistant', 'Decoded assistant answer from protobuf'],
    ]);
  });
});

test('antigravity text helpers: envelopes, workspace URIs and protobuf field lookup', () => {
  assert.equal(extractAntigravityUserText('<USER_REQUEST>\n  Fix it \n</USER_REQUEST><SKILL>x</SKILL>'), 'Fix it');
  assert.equal(extractAntigravityUserText('<SKILL>s</SKILL>plain prompt'), 'plain prompt');
  assert.equal(parseWorkspaceURI('["file:///Users/a/My%20Repo"]'), '/Users/a/My Repo');
  assert.equal(parseWorkspaceURI('["/plain/path"]'), '/plain/path');
  assert.equal(parseWorkspaceURI('[1]'), '');
  assert.equal(parseWorkspaceURI('not json'), '');

  const blob = bytesField(5, bytesField(7, utf8('deep')));
  const f5 = protobufLengthDelimitedField(blob, 5);
  assert.ok(f5);
  assert.equal(new TextDecoder().decode(protobufLengthDelimitedField(f5, 7)), 'deep');
  assert.equal(protobufLengthDelimitedField(blob, 9), undefined);
  // A truncated payload is rejected rather than read past the end.
  assert.equal(protobufLengthDelimitedField(Uint8Array.from([0x0a, 0x05, 0x61]), 1), undefined);
});

test('antigravityProtobufMessages returns nothing for a missing database', () => {
  withTempDir((root) => {
    assert.deepEqual(antigravityProtobufMessages(join(root, 'missing.db')), []);
  });
});

test('Gemini CLI chats are read from tmp/<project>/chats', () => {
  withTempDir((root) => {
    touch(join(root, 'gemini', 'tmp', 'hash1', 'chats', 'session-1.json'),
      '{"sessionId":"gem-cli-1","lastUpdated":"2026-12-09T20:00:00Z","messages":[{"type":"user","content":"List tests"},{"type":"gemini","content":"Found 18 tests"}]}');

    const sessions = geminiCLISessions(join(root, 'gemini'));
    assert.equal(sessions.length, 1);
    const [s] = sessions;
    assert.ok(s);
    assert.equal(s.origin, 'geminiCLI');
    assert.equal(s.title, 'List tests');
    assert.deepEqual(s.messages.map((m) => m.role), ['user', 'assistant']);
    assert.equal(s.modified.toISOString(), '2026-12-09T20:00:00.000Z');
    assert.equal(canDelete(s), true);
  });
});
