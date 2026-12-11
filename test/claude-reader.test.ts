import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeSessions, isClaudeMemObserverPath } from '../src/readers/claude.ts';

function withTempDir(run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'claude-reader-'));
  try {
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('parses depth-two transcripts, skips subagents and flags OpenBot-managed sessions', () => {
  withTempDir((root) => {
    const project = join(root, 'my-project');
    const subagents = join(project, 'sess-1', 'subagents');
    mkdirSync(subagents, { recursive: true });
    writeFileSync(join(project, 'sess-1.jsonl'), [
      '{"type":"user","cwd":"/Users/test/OpenBot/Agents/a1","isMeta":false,"message":{"content":"<system-reminder>ctx</system-reminder>"}}',
      '{"type":"user","cwd":"/Users/test/OpenBot/Agents/a1","isMeta":true,"message":{"content":"meta should skip"}}',
      '{"type":"user","cwd":"/Users/test/OpenBot/Agents/a1","isMeta":false,"message":{"content":[{"type":"text","text":"<openbot_saved_memories>notes</openbot_saved_memories>"},{"type":"text","text":"<openbot_turn_style>brief</openbot_turn_style>"},{"type":"text","text":"Build the feature"}]}}',
      '{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"secret"},{"type":"text","text":"Done."}]}}',
      '{"type":"ai-title","aiTitle":"SessionMem Feature Build","sessionId":"sess-1"}',
    ].join('\n'));
    writeFileSync(join(subagents, 'sub.jsonl'), '{"type":"user","message":{"content":"nested subagent"}}');

    const sessions = claudeSessions(root);
    assert.equal(sessions.length, 1);
    const s = sessions[0];
    assert.equal(s.id, 'claude:standard:sess-1');
    assert.equal(s.sessionId, 'sess-1');
    assert.equal(s.nativeTitle, 'SessionMem Feature Build');
    assert.equal(s.title, 'SessionMem Feature Build');
    assert.equal(s.visibleMessageCount, 2);
    assert.equal(s.injectedMessageCount, 2);
    assert.deepEqual(s.messages.filter((x) => !x.isInjected).map((x) => x.text), ['Build the feature', 'Done.']);
    assert.equal(s.isOpenBotManaged, true);
  });
});

test('nativeTitle falls back custom -> ai -> summary, and generic native titles are dropped', () => {
  withTempDir((root) => {
    const project = join(root, 'p');
    mkdirSync(project);
    writeFileSync(join(project, 'a.jsonl'), [
      '{"type":"summary","summary":"From summary"}',
      '{"type":"ai-title","aiTitle":"AI name"}',
      '{"type":"user","cwd":"/x","message":{"content":"hello there friend"}}',
    ].join('\n'));
    writeFileSync(join(project, 'b.jsonl'), '{"type":"summary","summary":"From summary"}\n{"type":"user","message":{"content":"Ask"}}');
    writeFileSync(join(project, 'c.jsonl'), '{"type":"ai-title","aiTitle":"Claude"}\n{"type":"user","message":{"content":"Real prompt"}}');

    const byId = new Map(claudeSessions(root).map((s) => [s.sessionId, s]));
    assert.equal(byId.get('a')?.nativeTitle, 'AI name');
    assert.equal(byId.get('b')?.nativeTitle, 'From summary');
    assert.equal(byId.get('c')?.nativeTitle, null, 'a generic native title is dropped once there are messages');
    assert.equal(byId.get('c')?.title, 'Real prompt');
  });
});

test('claude-mem observer sessions are dropped by folder and by cwd, real projects are kept', () => {
  withTempDir((root) => {
    const obsFolder = join(root, '-Users-dev--claude-mem-observer-sessions--85');
    mkdirSync(obsFolder);
    writeFileSync(join(obsFolder, 'obs-1.jsonl'), '{"type":"user","cwd":"/Users/dev/.claude-mem/observer-sessions/85","message":{"content":"Observe"}}');

    const altFolder = join(root, 'misc-folder');
    mkdirSync(altFolder);
    writeFileSync(join(altFolder, 'obs-2.jsonl'), '{"type":"user","cwd":"/Users/dev/.claude-mem/observer-sessions/90","message":{"content":"Observe hidden cwd"}}');

    const realProject = join(root, '-Users-dev-Desktop-Coding-claude-mem');
    mkdirSync(realProject);
    writeFileSync(join(realProject, 'real-1.jsonl'), '{"type":"user","cwd":"/Users/dev/Desktop/Coding/claude-mem","message":{"content":"Real user chat"}}');

    const loaded = claudeSessions(root);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].sessionId, 'real-1');
    assert.equal(isClaudeMemObserverPath('/x/.claude-mem/observer-sessions/1'), true);
    assert.equal(isClaudeMemObserverPath('/Users/dev/claude-mem'), false);
  });
});

test('malformed lines are skipped and a line with a wrong-typed field is dropped whole', () => {
  withTempDir((root) => {
    const project = join(root, 'p');
    mkdirSync(project);
    writeFileSync(join(project, 'bad.jsonl'), [
      'not json at all',
      '["an","array"]',
      '{"type":"user","cwd":42,"message":{"content":"dropped: cwd is not a string"}}',
      '{"type":"user","cwd":"/work","message":{"content":[{"text":"kept"},{"text":3}]}}',
      '{"type":"user","message":{"content":"kept too"}}',
    ].join('\n'));
    const [s] = claudeSessions(root);
    assert.deepEqual(s.messages.map((x) => x.text), ['kept too']);
    assert.equal(s.cwd, '/work', 'the line with a bad content array still sets cwd');
  });
});

test('the same session id in two folders is returned twice (no dedupe by id)', () => {
  withTempDir((root) => {
    for (const folder of ['one', 'two']) {
      mkdirSync(join(root, folder));
      writeFileSync(join(root, folder, 'same.jsonl'), `{"type":"user","cwd":"/${folder}","message":{"content":"from ${folder}"}}`);
    }
    const sessions = claudeSessions(root);
    assert.equal(sessions.length, 2);
    assert.deepEqual(sessions.map((s) => s.cwd).sort(), ['/one', '/two']);
  });
});

test('cache refreshes when the transcript grows', () => {
  withTempDir((root) => {
    const project = join(root, '-Users-dev-cache');
    mkdirSync(project);
    const file = join(project, 'cache-1.jsonl');
    const firstLine = '{"type":"user","cwd":"/Users/dev/cache","message":{"content":"first prompt"}}';
    writeFileSync(file, firstLine);

    const first = claudeSessions(root)[0];
    assert.equal(first.messages.length, 1);
    assert.deepEqual(claudeSessions(root)[0], first);

    writeFileSync(file, `${firstLine}\n{"type":"user","cwd":"/Users/dev/cache","message":{"content":"second prompt"}}`);
    const updated = claudeSessions(root)[0];
    assert.equal(updated.messages.length, 2);
  });
});

test('a missing projects directory gives no sessions', () => {
  withTempDir((root) => {
    assert.deepEqual(claudeSessions(join(root, 'nope')), []);
  });
});

test('folderFilter skips other project folders before any file is parsed', () => {
  withTempDir((root) => {
    for (const name of ['-work-app', '-work-other']) {
      mkdirSync(join(root, name), { recursive: true });
      writeFileSync(join(root, name, 's.jsonl'), `{"type":"user","cwd":"/${name}","message":{"content":"hi"}}`);
    }
    const sessions = claudeSessions(root, (folder) => folder.startsWith('-work-app'));
    assert.deepEqual(sessions.map((s) => s.cwd), ['/-work-app']);
  });
});

test('records session_id of SessionMem sessions_read tool calls, and nothing from other tools', () => {
  withTempDir((root) => {
    const project = join(root, 'my-project');
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, 'reader-1.jsonl'), [
      '{"type":"user","cwd":"/tmp/p","message":{"content":"look at the other chat"}}',
      '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"mcp__sessionmem__sessions_read","input":{"session_id":"claude:standard:abc"}},{"type":"tool_use","name":"mcp__sessionmem__sessions_search","input":{"session_id":"nope"}},{"type":"tool_use","name":"Bash","input":{"session_id":"nope"}}]}}',
      '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"mcp__sessionmem__sessions_read","input":{}}]}}',
    ].join('\n'));
    const [session] = claudeSessions(root);
    assert.deepEqual(session?.readRefs, ['claude:standard:abc']);
  });
});
