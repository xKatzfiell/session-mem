import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ActionFailure, cmuxWorkspaceArguments, currentTerminal, defaultActionEnv, installedTerminals, invocation, launchTerminal, linuxTerminalArguments, makeLaunchScriptContent, openDesktopApp, psQuote, resolveCLI, sq, windowsTerminalArguments } from '../src/launcher.ts';
import { ctxFor, fakeEnv, tempHome } from './helpers/action-env.ts';

const LINUX_HOME = '/home/u';

test('sq and psQuote escape single quotes for POSIX and PowerShell', () => {
  assert.equal(sq("it's $HOME"), `'it'\\''s $HOME'`);
  assert.equal(psQuote("it's $env:HOME & `cmd`"), "'it''s $env:HOME & `cmd`'");
});

test('sq survives a real POSIX shell round trip', { skip: process.platform === 'win32' }, () => {
  const value = "a 'b' $c `d` \"e\"";
  const out = execFileSync('/bin/sh', ['-c', `printf '%s' ${sq(value)}`], { encoding: 'utf8' });
  assert.equal(out, value);
});

test('launch script self-deletes, changes to the folder and keeps the command', () => {
  const script = makeLaunchScriptContent({
    scriptPath: '/Users/me/Library/Application Support/SessionMem/launch/a.command',
    command: "claude --resume 'abc'",
    workingDirectory: '/tmp/my dir',
  });
  assert.ok(script.startsWith('#!/bin/zsh -li\n'));
  assert.ok(script.includes("rm -f '/Users/me/Library/Application Support/SessionMem/launch/a.command'"));
  assert.ok(script.includes("cd '/tmp/my dir' || {"));
  assert.ok(script.includes("claude --resume 'abc'"));
  assert.ok(script.includes('__sm_status=$?'));
  assert.ok(script.includes('\\n[SessionMem] Command exited with status %d.'), 'printf escapes are literal');
  assert.ok(script.endsWith('\nfi'), 'no trailing newline');
});

test('cmux workspace arguments collapse the title and quote a spaced script path', () => {
  assert.deepEqual(cmuxWorkspaceArguments({
    title: 'Claude · Fix\nnewlines',
    workingDirectory: '/tmp/project',
    scriptPath: '/Users/me/Library/Application Support/SessionMem/launch/run.command',
  }), [
    'new-workspace',
    '--name', 'Claude · Fix newlines',
    '--cwd', '/tmp/project',
    '--command', "'/Users/me/Library/Application Support/SessionMem/launch/run.command'",
    '--focus', 'true',
  ]);

  assert.deepEqual(cmuxWorkspaceArguments({
    title: 'Codex',
    workingDirectory: '/tmp/project',
    scriptPath: '/var/folders/tmp/sessionmem-launch/run.command',
  }), [
    'new-workspace',
    '--name', 'Codex',
    '--cwd', '/tmp/project',
    '--command', '/var/folders/tmp/sessionmem-launch/run.command',
    '--focus', 'true',
  ]);
});

test('cmux title is capped at 40 characters', () => {
  const args = cmuxWorkspaceArguments({ title: 'x'.repeat(60), workingDirectory: '/w', scriptPath: '/s' });
  assert.equal(args[2]?.length, 40);
});

test('linux emulator arguments per emulator', () => {
  assert.deepEqual(linuxTerminalArguments({
    emulator: '/usr/bin/gnome-terminal', workingDirectory: '/home/alice/proj', scriptPath: '/tmp/run.sh',
  }), ['--working-directory=/home/alice/proj', '--', '/bin/sh', '/tmp/run.sh']);

  assert.deepEqual(linuxTerminalArguments({
    emulator: '/usr/bin/x-terminal-emulator', workingDirectory: '/home/alice/proj', scriptPath: '/tmp/run.sh',
  }), ['-e', '/bin/sh', '/tmp/run.sh']);
});

test('windows terminal arguments prefer wt.exe and fall back to powershell.exe', () => {
  assert.deepEqual(windowsTerminalArguments({
    useWindowsTerminal: true, workingDirectory: 'C:\\dev\\app', command: "claude --resume 'id1'",
  }), {
    executable: 'wt.exe',
    arguments: ['-d', 'C:\\dev\\app', 'powershell.exe', '-NoExit', '-Command', "claude --resume 'id1'"],
  });
  assert.deepEqual(windowsTerminalArguments({
    useWindowsTerminal: false, workingDirectory: 'C:\\dev\\app', command: "claude --resume 'id1'",
  }), {
    executable: 'powershell.exe',
    arguments: ['-NoExit', '-Command', "claude --resume 'id1'"],
  });
});

test('binary resolver searches the standard login dirs and PATH, and invocation quotes non-default paths', () => {
  const ctx = ctxFor('linux', LINUX_HOME, { PATH: '/opt/tools' });
  const env = fakeEnv(ctx, { executables: ['/opt/tools/qwen', '/usr/bin/git'] });
  assert.equal(resolveCLI('qwen', env.ctx, env.isExecutable), '/opt/tools/qwen');
  assert.equal(resolveCLI('missing', env.ctx, env.isExecutable), undefined);
  assert.equal(invocation('git', env), 'git', 'standard login dir: bare name');
  assert.equal(invocation('qwen', env), "'/opt/tools/qwen'", 'outside default login PATH: quoted full path');
  assert.equal(invocation('nowhere', env), 'nowhere');
});

test('windows resolver uses PATH with .exe, .cmd and .bat names', () => {
  const ctx = ctxFor('windows', 'C:/Users/u', { PATH: 'C:\\tools' });
  const env = fakeEnv(ctx, { executables: ['C:\\tools/wt.cmd'] });
  assert.equal(resolveCLI('wt', env.ctx, env.isExecutable), 'C:\\tools/wt.cmd');
});

test('linux terminal launch picks the first installed emulator and writes a self-deleting script', async () => {
  const home = tempHome();
  const env = fakeEnv(ctxFor('linux', home), { executables: ['/usr/bin/konsole', '/usr/bin/xterm'] });
  const message = await launchTerminal({ command: "claude --resume 'x'", workingDirectory: home }, env);

  assert.equal(message, 'Launched in konsole');
  assert.equal(env.spawned.length, 1);
  const [call] = env.spawned;
  assert.equal(call?.executable, '/usr/bin/konsole');
  const scriptPath = call?.args.at(-1) ?? '';
  assert.deepEqual(call?.args, ['--workdir', home, '-e', '/bin/sh', scriptPath]);
  assert.ok(scriptPath.endsWith('.sh'));
  const body = readFileSync(scriptPath, 'utf8');
  assert.ok(body.startsWith('#!/bin/sh\n'));
  assert.ok(body.includes("claude --resume 'x'"));
});

test('linux terminal launch fails with a clear message when no emulator is installed', async () => {
  const env = fakeEnv(ctxFor('linux', tempHome()));
  await assert.rejects(
    launchTerminal({ command: 'true', workingDirectory: '/tmp' }, env),
    (error: unknown) => error instanceof ActionFailure
      && error.message.startsWith('No supported Linux terminal emulator found (tried x-terminal-emulator, gnome-terminal'),
  );
  assert.equal(env.spawned.length, 0);
});

test('macOS launches a .command file with the default terminal, never through osascript', async () => {
  const home = tempHome();
  const env = fakeEnv(ctxFor('macOS', home), { existing: ['/Applications/Ghostty.app'] });
  const message = await launchTerminal({ command: 'claude', workingDirectory: home }, env);

  assert.equal(message, 'Launched in Ghostty');
  const [call] = env.spawned;
  assert.equal(call?.executable, '/usr/bin/open');
  assert.deepEqual(call?.args.slice(0, 2), ['-a', '/Applications/Ghostty.app']);
  assert.ok(call?.args[2]?.endsWith('.command'));
  assert.equal(env.spawned.some((s) => s.executable.includes('osascript')), false);
});

test('macOS cmux launch uses the cmux CLI when it succeeds and falls back to open -a when it fails', async () => {
  const home = tempHome();
  const cmuxCLI = '/Applications/cmux.app/Contents/Resources/bin/cmux';
  const existing = ['/Applications/cmux.app'];

  const ok = fakeEnv(ctxFor('macOS', home), { existing, executables: [cmuxCLI], runExitCode: 0 });
  assert.equal(await launchTerminal({ command: 'claude', workingDirectory: home, title: 'Claude · t' }, ok), 'Launched in cmux');
  assert.equal(ok.runs.length, 1);
  assert.equal(ok.runs[0]?.executable, cmuxCLI);
  assert.equal(ok.runs[0]?.args[0], 'new-workspace');
  assert.equal(ok.spawned.length, 0);

  const failed = fakeEnv(ctxFor('macOS', home), { existing, executables: [cmuxCLI], runExitCode: 1 });
  assert.equal(await launchTerminal({ command: 'claude', workingDirectory: home }, failed), 'Launched in cmux');
  assert.equal(failed.spawned[0]?.executable, '/usr/bin/open');
});

test('a picked terminal is the one launched; only installed apps are listed; off macOS nothing is offered', async () => {
  const home = tempHome();
  const terminalApp = '/System/Applications/Utilities/Terminal.app';
  const existing = [terminalApp, '/Applications/Ghostty.app'];
  const env = fakeEnv(ctxFor('macOS', home), { existing });
  assert.deepEqual(installedTerminals(env), ['terminal', 'ghostty']);
  assert.equal(await launchTerminal({ command: 'claude', workingDirectory: home, preferredTerminal: 'terminal' }, env), 'Launched in Terminal');
  assert.deepEqual(env.spawned[0]?.args.slice(0, 2), ['-a', terminalApp]);

  assert.deepEqual(installedTerminals(fakeEnv(ctxFor('linux', home), { existing })), []);
  assert.equal(currentTerminal(fakeEnv(ctxFor('linux', home), { existing }), 'ghostty'), undefined);
});

test('the Resume terminal is the saved choice while it is installed, else the platform default', () => {
  const home = tempHome();
  const env = fakeEnv(ctxFor('macOS', home), { existing: ['/System/Applications/Utilities/Terminal.app', '/Applications/Ghostty.app'] });
  assert.equal(currentTerminal(env, null), 'ghostty');
  assert.equal(currentTerminal(env, 'terminal'), 'terminal');
  assert.equal(currentTerminal(env, 'kitty'), 'ghostty');
  assert.equal(currentTerminal(fakeEnv(ctxFor('macOS', home)), 'kitty'), 'terminal'); // nothing installed: the built-in Terminal
});

test('macOS launch fails when no terminal app is installed', async () => {
  const env = fakeEnv(ctxFor('macOS', tempHome()));
  await assert.rejects(
    launchTerminal({ command: 'claude', workingDirectory: '/tmp' }, env),
    (error: unknown) => error instanceof ActionFailure && error.message === 'No supported terminal app found on this Mac.',
  );
});

test('windows launch uses Windows Terminal when present, else PowerShell', async () => {
  const ctx = ctxFor('windows', 'C:/Users/u', { PATH: 'C:\\tools' });
  const withWt = fakeEnv(ctx, { executables: ['C:\\tools/wt.exe'] });
  assert.equal(
    await launchTerminal({ command: "claude --resume 'id1'", workingDirectory: 'C:\\dev\\app' }, withWt),
    'Launched in Windows Terminal',
  );
  assert.deepEqual(withWt.spawned[0], {
    executable: 'C:\\tools/wt.exe',
    args: ['-d', 'C:\\dev\\app', 'powershell.exe', '-NoExit', '-Command', "claude --resume 'id1'"],
    cwd: 'C:\\dev\\app',
  });

  const withoutWt = fakeEnv(ctx);
  assert.equal(
    await launchTerminal({ command: 'claude', workingDirectory: 'C:\\dev\\app' }, withoutWt),
    'Launched in PowerShell',
  );
  assert.equal(withoutWt.spawned[0]?.executable, 'powershell.exe');
});

test('openDesktopApp refuses missing apps and uses the platform opener', async () => {
  const mac = fakeEnv(ctxFor('macOS', tempHome()));
  await assert.rejects(openDesktopApp('/Applications/Missing.app', mac), /Missing\.app isn't installed/);
  await assert.rejects(
    openDesktopApp('', mac),
    (error: unknown) => error instanceof ActionFailure && error.message === "The target app isn't installed in /Applications.",
  );

  const linux = fakeEnv(ctxFor('linux', tempHome()));
  await assert.rejects(openDesktopApp('/x', linux), /xdg-open is not available/);
  const withOpener = fakeEnv(ctxFor('linux', tempHome()), { executables: ['/usr/bin/xdg-open'] });
  await openDesktopApp('/x', withOpener);
  assert.deepEqual(withOpener.spawned[0], { executable: '/usr/bin/xdg-open', args: ['/x'], cwd: undefined });
});

test('stale launch scripts are removed on the next launch and fresh ones are kept', async () => {
  const home = tempHome();
  const env = fakeEnv(ctxFor('linux', home), { executables: ['/usr/bin/xterm'] });
  mkdirSync(env.launchDir, { recursive: true });
  const stale = join(env.launchDir, 'old.sh');
  const fresh = join(env.launchDir, 'new.sh');
  writeFileSync(stale, 'x');
  writeFileSync(fresh, 'x');
  const twoHoursAgo = (Date.now() - 2 * 3600 * 1000) / 1000;
  utimesSync(stale, twoHoursAgo, twoHoursAgo);

  await launchTerminal({ command: 'true', workingDirectory: home }, env);
  assert.equal(existsSync(stale), false);
  assert.equal(existsSync(fresh), true);
  const scripts = readdirSync(env.launchDir).filter((n) => n.endsWith('.sh'));
  assert.equal(scripts.length, 2, 'fresh file plus the new launch script');
  const launchScript = scripts.find((n) => n !== 'new.sh') ?? '';
  // Windows has no exec bit; the launcher is only run on POSIX there.
  if (process.platform !== 'win32') assert.ok(statSync(join(env.launchDir, launchScript)).mode & 0o100, 'launch script is executable');
});

test('defaultActionEnv exposes the real launch dir under the OS temp folder', () => {
  const env = defaultActionEnv(ctxFor('linux', LINUX_HOME));
  assert.ok(env.launchDir.endsWith('sessionmem-launch'));
});
