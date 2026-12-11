// Copilot reader checks.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { canDelete } from '../src/models.ts';
import { copilotSessions } from '../src/readers/copilot.ts';

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'copilot-reader-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function write(path: string, content: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
}

test('copilot CLI session-state and VS Code chat sessions are both read', () => {
  withTempDir((root) => {
    const copDir = join(root, 'copilot', 'session-1');
    write(join(copDir, 'workspace.yaml'), [
      'id: cop-1',
      'cwd: /tmp/app',
      'summary: Fix Copilot auth',
      'updated_at: 2026-12-09T21:00:00Z',
    ].join('\n'));
    write(join(copDir, 'events.jsonl'), [
      '{"type":"user.message","data":{"content":"Why is auth failing?"}}',
      '{"type":"assistant.message","data":{"content":"Token expired."}}',
    ].join('\n'));

    const vsEmpty = join(root, 'vscode', 'globalStorage', 'emptyWindowChatSessions');
    write(join(vsEmpty, 'vs-1.jsonl'), [
      '{"kind":0,"v":{"sessionId":"vs-1","creationDate":1796262202664,"requests":[]}}',
      '{"kind":1,"k":["customTitle"],"v":"VS Code Chat"}',
      '{"kind":2,"k":["requests"],"v":[{"message":{"text":"Hello VS Code"},"response":[{"value":"Hi there"}]}]}',
    ].join('\n'));
    // No messages: dropped.
    write(join(vsEmpty, 'vs-empty.jsonl'), '{"kind":0,"v":{"sessionId":"vs-empty","creationDate":1796262202664,"requests":[]}}');

    const sessions = copilotSessions(join(root, 'copilot'), join(root, 'vscode'));
    assert.equal(sessions.length, 2);

    const cli = sessions.find((s) => s.origin === 'copilotCLI');
    assert.ok(cli);
    assert.equal(cli.sessionId, 'cop-1');
    assert.equal(cli.cwd, '/tmp/app');
    assert.equal(cli.title, 'Fix Copilot auth');
    assert.deepEqual(cli.messages.map((m) => m.text), ['Why is auth failing?', 'Token expired.']);
    assert.equal(cli.modified.toISOString(), '2026-12-09T21:00:00.000Z');
    assert.equal(canDelete(cli), true);

    const vs = sessions.find((s) => s.origin === 'copilotVSCode');
    assert.ok(vs);
    assert.equal(vs.sessionId, 'vs-1');
    assert.equal(vs.title, 'VS Code Chat');
    assert.deepEqual(vs.messages.map((m) => m.text), ['Hello VS Code', 'Hi there']);
    assert.equal(vs.modified.getTime(), 1796262202664);
  });
});

test('copilot VS Code JSON sessions take the workspace folder as cwd', () => {
  withTempDir((root) => {
    const vscode = join(root, 'vscode');
    // A real absolute path round-trips on every OS: file:///Users/... only parses as a path on POSIX.
    const project = join(root, 'My App');
    write(join(vscode, 'workspaceStorage', 'ws1', 'workspace.json'), JSON.stringify({ folder: pathToFileURL(project).href }));
    write(join(vscode, 'workspaceStorage', 'ws1', 'chatSessions', 'c1.json'), JSON.stringify({
      sessionId: 'json-1',
      requests: [{ message: { text: 'Refactor parser' }, response: [{ kind: 'markdownContent', value: 'Done.' }, { kind: 'codeblock', value: 'ignored' }] }],
    }));

    const [s] = copilotSessions(join(root, 'absent'), vscode);
    assert.ok(s);
    assert.equal(s.sessionId, 'json-1');
    assert.equal(s.cwd, project);
    assert.deepEqual(s.messages.map((m) => m.text), ['Refactor parser', 'Done.']);
  });
});

test('copilot returns [] when both roots are missing', () => {
  withTempDir((root) => {
    assert.deepEqual(copilotSessions(join(root, 'a'), join(root, 'b')), []);
  });
});
