// CLI argument parsing and usage text (parseServeOptions and printUsage).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseServeOptions, usageText } from '../src/cli.ts';

test('serve options default to the deterministic port, browser open, host check on', () => {
  assert.deepEqual(parseServeOptions([], 38701), { port: 38701, noOpen: false, hostCheck: true, showHelp: false });
});

test('serve options accept --port N, --port=N, --no-open and --host-check', () => {
  assert.deepEqual(parseServeOptions(['--port', '38712', '--no-open'], 38701), {
    port: 38712, noOpen: true, hostCheck: true, showHelp: false,
  });
  assert.deepEqual(parseServeOptions(['--port=0'], 38701), { port: 0, noOpen: false, hostCheck: true, showHelp: false });
  const hostCheck = parseServeOptions(['--host-check'], 1);
  assert.ok(!('error' in hostCheck) && hostCheck.hostCheck);
});

test('serve options report bad ports and unknown flags', () => {
  assert.deepEqual(parseServeOptions(['--port'], 1), { error: 'Missing value for --port' });
  assert.deepEqual(parseServeOptions(['--port', 'abc'], 1), { error: "Invalid port 'abc' (expected 0-65535)" });
  assert.deepEqual(parseServeOptions(['--port=70000'], 1), { error: "Invalid port '70000' (expected 0-65535)" });
  assert.deepEqual(parseServeOptions(['--bogus'], 1), { error: "Unknown serve option '--bogus'" });
});

test('help flag short-circuits parsing', () => {
  const parsed = parseServeOptions(['--help', '--bogus'], 1);
  assert.ok(!('error' in parsed));
  assert.equal(parsed.showHelp, true);
});

test('usage text lists every command and the serve options', () => {
  const text = usageText(38701);
  for (const command of ['mcp', 'serve', 'quota-hook', 'install-quota-hook', 'install', 'uninstall', 'version', 'help']) {
    assert.match(text, new RegExp(`sessionmem ${command}`));
  }
  assert.match(text, /--port <N>/);
  assert.match(text, /--no-open/);
  assert.match(text, /127\.0\.0\.1:38701/);
});
