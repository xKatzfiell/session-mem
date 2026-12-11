import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  clearHandoffFiles, combinedHandoffMarkdown, deletablePaths, handoffMarkdown, handoffPrompt,
  handoffStorageStats, prefersClipboardDesktopTransfer, resolvedResumeDirectory, resumeCommand, resumeLabel,
  resumeSession, transferCommand, transferSession, trashOrRemoveSession, windowsResumeCommand,
  windowsTransferCommand, writeHandoffFile, appPath,
} from '../src/actions.ts';
import { ActionFailure, defaultActionEnv, psQuote } from '../src/launcher.ts';
import { AITool, canDelete, SessionOrigin, type Message } from '../src/models.ts';
import { paths } from '../src/platform.ts';
import { ctxFor, fakeEnv, makeSession, tempHome } from './helpers/action-env.ts';

const linuxCtx = ctxFor('linux', '/home/u');

test('only files owned by one session are deletable', () => {
  const home = tempHome();
  const dir = join(home, 'proj');
  mkdirSync(join(dir, 'abc'), { recursive: true });
  const file = join(dir, 'abc.jsonl');
  writeFileSync(file, '');
  const env = defaultActionEnv(ctxFor('linux', home));

  assert.deepEqual(
    deletablePaths(makeSession(AITool.claude, 'abc', { path: file }), env),
    [file, join(dir, 'abc')],
    'claude: transcript plus sibling folder',
  );
  assert.equal(deletablePaths(makeSession(AITool.openbot, 't1', { origin: SessionOrigin.openbotDB, path: '/x/openbot.db' }), env), undefined);
  assert.equal(deletablePaths(makeSession(AITool.gemini, 'c1', { origin: SessionOrigin.antigravityHistory, path: '/x/history.jsonl' }), env), undefined);
  assert.deepEqual(deletablePaths(makeSession(AITool.gemini, 'c1', { origin: SessionOrigin.antigravityCLI, path: '/nope/c1.db' }), env), []);
});

test('copilot CLI folders with an in-use lock are never deletable', () => {
  const home = tempHome();
  const workspace = join(home, 'session-state', 'ws1');
  mkdirSync(workspace, { recursive: true });
  const env = defaultActionEnv(ctxFor('linux', home));
  const session = makeSession(AITool.copilot, 'ws1', { origin: SessionOrigin.copilotCLI, path: workspace });
  assert.deepEqual(deletablePaths(session, env), [workspace]);

  writeFileSync(join(workspace, 'inuse.4242.lock'), '');
  assert.equal(deletablePaths(session, env), undefined);
});

test('canDelete covers the owned-file origins only', () => {
  assert.equal(canDelete(makeSession(AITool.codex, 'a')), true);
  assert.equal(canDelete(makeSession(AITool.gemini, 'a', { origin: SessionOrigin.antigravityApp })), true);
  assert.equal(canDelete(makeSession(AITool.opencode, 'a', { origin: SessionOrigin.opencodeDB })), false);
  assert.equal(canDelete(makeSession(AITool.ollama, 'a', { origin: SessionOrigin.ollamaDB })), false);
});

test('macOS delete moves files to ~/.Trash and renames on collision', () => {
  const home = tempHome();
  const file = join(home, 'work', 'session.jsonl');
  mkdirSync(join(home, 'work'));
  writeFileSync(file, 'one');
  const env = defaultActionEnv(ctxFor('macOS', home));
  const session = makeSession(AITool.codex, 'a', { path: file });

  const first = trashOrRemoveSession(session, env);
  assert.deepEqual(first, { paths: [file], trashed: true });
  assert.equal(existsSync(file), false);
  assert.equal(readFileSync(join(home, '.Trash', 'session.jsonl'), 'utf8'), 'one');

  writeFileSync(file, 'two');
  trashOrRemoveSession(session, env);
  assert.equal(readFileSync(join(home, '.Trash', 'session 2.jsonl'), 'utf8'), 'two');
});

test('linux delete follows the freedesktop Trash spec', { skip: process.platform === 'win32' && 'Trash info paths are POSIX' }, () => {
  const home = tempHome();
  const file = join(home, 'work', 'my session.jsonl');
  mkdirSync(join(home, 'work'));
  writeFileSync(file, 'hi');
  const ctx = ctxFor('linux', home, { XDG_DATA_HOME: join(home, 'share') });
  const env = defaultActionEnv(ctx);

  const outcome = trashOrRemoveSession(makeSession(AITool.codex, 'a', { path: file }), env);
  assert.deepEqual(outcome, { paths: [file], trashed: true });
  assert.equal(existsSync(file), false);
  const trashed = join(home, 'share', 'Trash', 'files', 'my session.jsonl');
  assert.equal(readFileSync(trashed, 'utf8'), 'hi');
  const info = readFileSync(join(home, 'share', 'Trash', 'info', 'my session.jsonl.trashinfo'), 'utf8');
  assert.match(info, /^\[Trash Info\]\nPath=/);
  assert.ok(info.includes(`Path=${home}/work/my%20session.jsonl\n`));
  assert.match(info, /\nDeletionDate=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\n$/);
});

test('windows delete removes files permanently', () => {
  const home = tempHome();
  const file = join(home, 'a.jsonl');
  writeFileSync(file, '');
  const outcome = trashOrRemoveSession(
    makeSession(AITool.codex, 'a', { path: file }),
    defaultActionEnv(ctxFor('windows', home)),
  );
  assert.deepEqual(outcome, { paths: [file], trashed: false });
  assert.equal(existsSync(file), false);
});

test('shared or locked sessions are refused with the Hide hint', () => {
  assert.throws(
    () => trashOrRemoveSession(makeSession(AITool.openbot, 't1', { origin: SessionOrigin.openbotDB, path: '/x/openbot.db' }), fakeEnv(linuxCtx)),
    (error: unknown) => error instanceof ActionFailure
      && error.message === 'This OpenBot session cannot be deleted because it lives in a shared database or is actively locked. Hide it instead.',
  );
});

test('resume commands for POSIX shells', () => {
  const env = fakeEnv(linuxCtx);
  assert.equal(resumeCommand(makeSession(AITool.claude, 'id1'), env), "claude --resume 'id1'");
  assert.equal(resumeCommand(makeSession(AITool.codex, 'id2'), env), "codex resume 'id2'");
  assert.equal(
    resumeCommand(makeSession(AITool.gemini, 'id3', { origin: SessionOrigin.antigravityCLI }), env),
    "agy --conversation 'id3'",
  );
  assert.equal(resumeCommand(makeSession(AITool.gemini, 'id4', { origin: SessionOrigin.antigravityApp }), env), undefined);
  assert.equal(resumeCommand(makeSession(AITool.pi, 'p', { path: '/s/p.jsonl' }), env), "pi --session '/s/p.jsonl'");
  assert.equal(resumeCommand(makeSession(AITool.goose, 'g'), env), "goose session -r -n 'g'");
  assert.equal(resumeCommand(makeSession(AITool.copilot, 'c', { origin: SessionOrigin.copilotCLI }), env), undefined, 'copilot CLI not installed');
  assert.equal(resumeLabel(makeSession(AITool.openbot, 't', { origin: SessionOrigin.openbotDB }), undefined, env), 'Open in OpenBot');
  assert.equal(resumeLabel(makeSession(AITool.claude, 'id1'), 'ghostty', env), 'Resume in Ghostty');
  assert.equal(resumeLabel(makeSession(AITool.claude, 'id1'), undefined, env), 'Resume');
});

test('resume commands for Windows PowerShell', () => {
  assert.equal(windowsResumeCommand(makeSession(AITool.claude, "abc'123")), "claude --resume 'abc''123'");
  assert.equal(windowsResumeCommand(makeSession(AITool.codex, 'id-2')), "codex resume 'id-2'");
  assert.equal(windowsResumeCommand(makeSession(AITool.gemini, 'id-3', { origin: SessionOrigin.antigravityApp })), undefined);
  assert.equal(windowsResumeCommand(makeSession(AITool.pi, 'p', { path: "C:\\it's.jsonl" })), "pi --session 'C:\\it''s.jsonl'");
});

test('resume directory: claude needs its folder, other tools fall back to home', () => {
  const env = fakeEnv(linuxCtx);
  assert.throws(
    () => resolvedResumeDirectory(makeSession(AITool.claude, 'id1', { cwd: '' }), env),
    (error: unknown) => error instanceof ActionFailure
      && error.message === "This Claude session has no recorded folder, so Claude can't resume it.",
  );
  assert.throws(
    () => resolvedResumeDirectory(makeSession(AITool.claude, 'id1', { cwd: '/home/u/gone' }), env),
    (error: unknown) => error instanceof ActionFailure
      && error.message === "The session's folder ~/gone no longer exists, so Claude can't resume it there.",
  );
  assert.equal(resolvedResumeDirectory(makeSession(AITool.codex, 'id2', { cwd: '/missing' }), env), '/home/u');
  const present = fakeEnv(linuxCtx, { existing: ['/work'] });
  assert.equal(resolvedResumeDirectory(makeSession(AITool.codex, 'id2', { cwd: '/work' }), present), '/work');
});

test('desktop app paths follow macOS bundles and the fallbacks', () => {
  const mac = fakeEnv(ctxFor('macOS', '/Users/u'), { existing: ['/Applications/Codex.app'] });
  assert.equal(appPath(makeSession(AITool.codex, 'a'), mac), '/Applications/Codex.app');
  assert.equal(appPath(makeSession(AITool.goose, 'a'), mac), '/Applications/Goose.app');
  assert.equal(appPath(makeSession(AITool.codex, 'a'), fakeEnv(linuxCtx)), '/Applications/ChatGPT.app');
  assert.equal(appPath(makeSession(AITool.qwen, 'a'), mac), '');
});

test('clipboard targets and transfer commands', () => {
  const none = fakeEnv(linuxCtx);
  assert.equal(prefersClipboardDesktopTransfer(AITool.openbot, none), true);
  assert.equal(prefersClipboardDesktopTransfer(AITool.copilot, none), true, 'copilot CLI missing');
  assert.equal(prefersClipboardDesktopTransfer(AITool.claude, none), false);

  assert.equal(transferCommand(AITool.claude, 'hello', none), "claude 'hello'");
  assert.equal(transferCommand(AITool.codex, 'hello', none), "codex 'hello'");
  assert.equal(transferCommand(AITool.gemini, 'hello', none), "agy -i 'hello'");
  assert.equal(transferCommand(AITool.goose, 'hello', none), "goose run -t 'hello'");
  assert.throws(() => transferCommand(AITool.openbot, 'hello', none), (e: unknown) => e instanceof ActionFailure && e.message === "OpenBot doesn't accept CLI launch commands.");
  assert.throws(() => transferCommand(AITool.copilot, 'hello', none), (e: unknown) => e instanceof ActionFailure && e.message.includes('clipboard transfer'));
  assert.equal(transferCommand(AITool.cursor, 'hi', fakeEnv(linuxCtx, { executables: ['/usr/bin/cursor-agent'] })), "cursor-agent 'hi'");
});

test('windows transfer commands', () => {
  assert.equal(windowsTransferCommand(AITool.claude, "don't expand $x"), "claude 'don''t expand $x'");
  assert.equal(windowsTransferCommand(AITool.gemini, 'hi', { agy: false, gemini: true }), "gemini -i 'hi'");
  assert.equal(windowsTransferCommand(AITool.gemini, 'hi', { agy: true, gemini: true }), "agy -i 'hi'");
  assert.throws(() => windowsTransferCommand(AITool.openbot, 'hi'), ActionFailure);
  assert.equal(psQuote('x'), "'x'");
});

test('handoff Markdown drops injected messages unless asked for', () => {
  const messages: Message[] = [
    { id: 0, role: 'user', text: '<system-reminder>hidden</system-reminder>', isInjected: true },
    { id: 1, role: 'user', text: 'hi', isInjected: false },
    { id: 2, role: 'assistant', text: 'yo', isInjected: false },
  ];
  const s = makeSession(AITool.codex, 'id', { cwd: '/w', messages });

  assert.equal(handoffMarkdown(s), '# Codex session id\n\nFolder: /w\n\n## user\n\nhi\n\n## assistant\n\nyo\n');
  assert.ok(handoffMarkdown(s, true).includes('<system-reminder>hidden</system-reminder>'));
  assert.equal(
    handoffMarkdown(makeSession(AITool.codex, 'id', { cwd: '' })).split('\n')[2],
    'Folder: unknown',
  );
  assert.equal(combinedHandoffMarkdown([s, s]), `${handoffMarkdown(s)}\n---\n\n${handoffMarkdown(s)}`);
  assert.ok(handoffPrompt(s, '/Users/a/Library/Application Support/f.md').includes('`/Users/a/Library/Application Support/f.md`'));
});

test('handoff files are written with the standard name pattern and skip injected-only sessions', () => {
  const dir = join(tempHome(), 'handoffs');
  const messages: Message[] = [{ id: 0, role: 'user', text: 'hello', isInjected: false }];
  const file = writeHandoffFile(makeSession(AITool.codex, 'abcdef1234-xyz', { messages }), dir);
  assert.match(file, /codex-abcdef12-\d+\.md$/);
  assert.equal(readFileSync(file, 'utf8'), handoffMarkdown(makeSession(AITool.codex, 'abcdef1234-xyz', { messages })));

  const injectedOnly: Message[] = [{ id: 0, role: 'user', text: 'x', isInjected: true }];
  assert.throws(
    () => writeHandoffFile(makeSession(AITool.codex, 'id', { messages: injectedOnly }), dir),
    (e: unknown) => e instanceof ActionFailure && e.message === 'This session has no readable messages to transfer.',
  );
});

test('handoff storage counts and clears only .md files', () => {
  const dir = join(tempHome(), 'handoffs');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'a.md'), 'hello');
  writeFileSync(join(dir, 'b.md'), 'world!');
  writeFileSync(join(dir, 'note.txt'), 'ignore');

  assert.deepEqual(handoffStorageStats(dir), { fileCount: 2, totalBytes: 11 });
  assert.equal(clearHandoffFiles(dir), 2);
  assert.deepEqual(handoffStorageStats(dir), { fileCount: 0, totalBytes: 0 });
  assert.ok(existsSync(join(dir, 'note.txt')));
  assert.deepEqual(handoffStorageStats(join(dir, 'missing')), { fileCount: 0, totalBytes: 0 });
});

test('transfer writes the handoff into the injected support dir and launches the target', async () => {
  const home = tempHome();
  const cwd = join(home, 'project');
  const ctx = ctxFor('linux', home, { XDG_CONFIG_HOME: join(home, 'config') });
  const env = fakeEnv(ctx, { existing: [cwd], executables: ['/usr/bin/xterm'] });
  const session = makeSession(AITool.codex, 'sess-1', {
    cwd,
    messages: [{ id: 0, role: 'user', text: 'hello', isInjected: false }],
  });

  const result = await transferSession(session, AITool.claude, { env });
  const handoffDir = paths(ctx).handoffsDir;
  const [file] = readdirSync(handoffDir);
  assert.ok(file?.startsWith('codex-sess-1-') && file.endsWith('.md'));
  assert.equal(result.command?.startsWith("claude 'This continues a conversation I had in Codex."), true);
  assert.ok(result.command?.includes(join(handoffDir, file ?? '')));
  assert.equal(result.workingDirectory, cwd);
  assert.equal(result.message, 'Launched in xterm');
  assert.equal(env.spawned[0]?.executable, '/usr/bin/xterm');
  assert.deepEqual(env.spawned[0]?.args.slice(0, 2), ['-e', '/bin/sh']);
});

test('transfer to a target without a CLI fails before launching anything', async () => {
  const home = tempHome();
  const env = fakeEnv(ctxFor('linux', home, { XDG_CONFIG_HOME: join(home, 'c') }), { executables: ['/usr/bin/xterm'] });
  const session = makeSession(AITool.codex, 'x', { messages: [{ id: 0, role: 'user', text: 'hi', isInjected: false }] });
  await assert.rejects(transferSession(session, AITool.openbot, { env }), ActionFailure);
  assert.equal(env.spawned.length, 0);
});

test('resume launches the terminal for CLI sessions and opens the desktop app on macOS otherwise', async () => {
  const home = tempHome();
  const cwd = join(home, 'proj');
  const linux = fakeEnv(ctxFor('linux', home), { existing: [cwd], executables: ['/usr/bin/gnome-terminal'] });
  const claude = makeSession(AITool.claude, 'id1', { cwd, title: 'Fix bug' });
  const result = await resumeSession(claude, { env: linux });
  assert.equal(result.message, 'Launched in gnome-terminal');
  assert.equal(result.command, "claude --resume 'id1'");
  assert.equal(result.workingDirectory, cwd);

  await assert.rejects(
    resumeSession(makeSession(AITool.gemini, 'x', { origin: SessionOrigin.antigravityApp }), { env: linux }),
    (e: unknown) => e instanceof ActionFailure && e.message === 'Antigravity sessions cannot be resumed via CLI on this platform.',
  );

  const mac = fakeEnv(ctxFor('macOS', home), { existing: ['/Applications/OpenBot.app'] });
  const opened = await resumeSession(makeSession(AITool.openbot, 't', { origin: SessionOrigin.openbotDB }), { env: mac });
  assert.equal(opened.message, 'Opened OpenBot');
  assert.equal(opened.command, undefined);
  assert.deepEqual(mac.spawned[0], { executable: '/usr/bin/open', args: ['/Applications/OpenBot.app'], cwd: undefined });
});

test('windows resume uses the PowerShell command and the session title', async () => {
  const home = tempHome();
  const env = fakeEnv(ctxFor('windows', home, { PATH: 'C:\\tools' }), { executables: ['C:\\tools/wt.exe'] });
  const result = await resumeSession(makeSession(AITool.codex, 'id-2', { cwd: home, title: 'T' }), { env });
  assert.equal(result.command, "codex resume 'id-2'");
  assert.equal(env.spawned[0]?.args.at(-1), "codex resume 'id-2'");
  await assert.rejects(
    resumeSession(makeSession(AITool.gemini, 'x', { origin: SessionOrigin.antigravityApp }), { env }),
    (e: unknown) => e instanceof ActionFailure && e.message.includes('reopened in the desktop app'),
  );
});
