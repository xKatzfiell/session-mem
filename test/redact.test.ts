// Secret redaction: each pattern, the false-positive guards, the 1 MB time budget, and end-to-end
// checks of MCP sessions_read, GET /api/sessions/<id> and the transfer Markdown over a temp home
// with the real readers. The live agent folders are never read.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { mcpDepsFor, workerDepsFor } from '../src/cli.ts';
import { handoffMarkdown, writeHandoffFile } from '../src/actions.ts';
import { McpServer } from '../src/mcp.ts';
import { redact } from '../src/redact.ts';
import { loadAll } from '../src/sessions.ts';
import { sessionLocations, type PlatformContext } from '../src/platform.ts';
import { WorkerServer } from '../src/worker.ts';

// MARK: - Patterns

const FAKE_ANTHROPIC = 'sk-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE';

const CREDENTIALS: Array<[string, string, string]> = [
  ['anthropic', `key ${FAKE_ANTHROPIC} end`, 'anthropic'],
  ['openai (sk-)', 'use sk-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH now', 'openai'],
  ['openai (sk-proj-)', 'sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF', 'openai'],
  ['github ghp_', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'github'],
  ['github gho_', 'gho_abcdefghijklmnopqrstuvwxyz0123456789', 'github'],
  ['github ghu_', 'ghu_abcdefghijklmnopqrstuvwxyz0123456789', 'github'],
  ['github ghs_', 'ghs_abcdefghijklmnopqrstuvwxyz0123456789', 'github'],
  ['github ghr_', 'ghr_abcdefghijklmnopqrstuvwxyz0123456789', 'github'],
  ['github_pat_', 'github_pat_11ABCDEFG0123456789_abcdefghijklmnop', 'github'],
  ['gitlab glpat-', 'glpat-abcdefghij0123456789', 'gitlab'],
  ['aws AKIA', 'id AKIAIOSFODNN7EXAMPLE here', 'aws'],
  ['aws ASIA', 'ASIAIOSFODNN7EXAMPLE', 'aws'],
  ['google AIza', 'AIzaSyA1234567890abcdefghijklmnopqrstuvw', 'google'],
  ['slack xoxb-', 'xoxb-1234567890-abcdefghij', 'slack'],
  ['slack xoxp-', 'xoxp-1234567890-abcdefghij', 'slack'],
  ['stripe sk_live_', 'sk_live_abcdefghijklmnop1234', 'stripe'],
  ['stripe rk_live_', 'rk_live_abcdefghijklmnop1234', 'stripe'],
  ['npm', 'npm_abcdefghijklmnopqrstuvwxyz0123456789', 'npm'],
  ['huggingface', 'hf_abcdefghijklmnopqrstuvwxyz0123456789', 'huggingface'],
  ['jwt', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U', 'jwt'],
];

for (const [name, input, kind] of CREDENTIALS) {
  test(`redact masks the ${name} credential shape as [redacted:${kind}]`, () => {
    const out = redact(input);
    assert.ok(out.includes(`[redacted:${kind}]`), `expected a ${kind} mask in: ${out}`);
    assert.doesNotMatch(out, /abcdefghij|FAKEFAKE|IOSFODNN7EXAMPLE|eyJzdWIi/);
  });
}

test('redact masks a PEM private key block, including an unterminated one to end of text', () => {
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----';
  assert.equal(redact(`before\n${pem}\nafter`), 'before\n[redacted:private-key]\nafter');
  assert.equal(redact('-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjE'), '[redacted:private-key]');
  assert.equal(redact('-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----'), '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----');
});

test('redact masks only the token of an Authorization Bearer header', () => {
  assert.equal(
    redact('curl -H "Authorization: Bearer abcdef123456TOKEN" https://x'),
    'curl -H "Authorization: Bearer [redacted:bearer]" https://x',
  );
  assert.equal(redact('authorization:bearer zz9999yyyy'), 'authorization:bearer [redacted:bearer]');
});

test('redact masks only the value of secret-named key=value pairs', () => {
  assert.equal(redact('{"api_key": "supersecretvalue1", "name": "demo"}'), '{"api_key": "[redacted:secret]", "name": "demo"}');
  assert.equal(redact("password: 'hunter2hunter2'"), "password: '[redacted:secret]'");
  assert.equal(redact('"clientSecret":"abcdefghi1"'), '"clientSecret":"[redacted:secret]"');
  assert.equal(redact('API_KEY=abcdefghijklmnopqrstu'), 'API_KEY=[redacted:secret]');
  assert.equal(redact('GITHUB_TOKEN=abcdefghijklmnopqrstuvwx'), 'GITHUB_TOKEN=[redacted:secret]');
});

test('redact masks <private> blocks: case-insensitive, multiline, and unclosed to end of text', () => {
  assert.equal(redact('a <private>hidden</private> b'), 'a [private] b');
  assert.equal(redact('a <PRIVATE>line one\nline two</Private> b'), 'a [private] b');
  assert.equal(redact('one <private>two <private>three</private> four'), 'one [private] four');
  assert.equal(redact('open <private>never closed\nsecret tail'), 'open [private]');
  assert.equal(redact('x <private>a</private> <private>b</private>'), 'x [private] [private]');
});

test('redact masks a credential that is inside a <private> block only as [private]', () => {
  assert.equal(redact(`<private>${FAKE_ANTHROPIC}</private>`), '[private]');
});

// MARK: - False-positive guards

test('redact leaves git SHAs, UUIDs and base64 images alone', () => {
  const text = [
    'commit 3f4a9c1d2e8b7a6f5e4d3c2b1a0998877665544 fixed it',
    'session 123e4567-e89b-12d3-a456-426614174000',
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  ].join('\n');
  assert.equal(redact(text), text);
});

test('redact leaves normal code with token and secret variable names alone', () => {
  const code = [
    'const token = getToken();',
    'if (token) { return token.length; }',
    'const secret = await vault.read(path);',
    'token=getToken()',
    'let passwordHint = "use a long phrase";',
    '"total_tokens": 12345678901234567890',
    'function refreshToken(session: Session): Promise<void> {}',
  ].join('\n');
  assert.equal(redact(code), code);
});

test('redact leaves "sk-" inside prose and identifiers alone', () => {
  const prose = 'Use the sk- prefix, see sk-learn and task-management-system-configuration and disk-io-scheduler-tuning.';
  assert.equal(redact(prose), prose);
});

test('redact leaves plain prose, markdown and ordinary tags alone', () => {
  const text = '## Plan\n\n- Fix the <div class="x">layout</div>\n- Ship v2.0.0 on Monday';
  assert.equal(redact(text), text);
});

// MARK: - Time budget

// 250 ms, not 50: shared CI runners add noise (one run hit 52 ms); backtracking blowups take seconds.
test('redact keeps a 1 MB input under 250 ms, including adversarial shapes', () => {
  const mb = 1_000_000;
  const inputs: Record<string, string> = {
    mixed: ('Fix the bug in src/foo.ts, const token = getToken(); sk-ant-api03-' + 'a'.repeat(40)
      + ' 3f4a9c1d2e8b7a6f5e4d3c2b1a0998877665544 <private>x</private> ').repeat(10_000).slice(0, mb),
    longWord: 'x'.repeat(mb),
    repeatedKeyword: 'token'.repeat(mb / 5),
    repeatedKeyValue: '"token":'.repeat(mb / 8),
    repeatedPrivateOpen: '<private>'.repeat(mb / 9),
    repeatedPemStart: '-----BEGIN PRIVATE KEY-----'.repeat(mb / 27),
    repeatedPrefixes: 'sk-'.repeat(mb / 3),
  };
  redact('warm-up');
  for (const [name, input] of Object.entries(inputs)) {
    const started = performance.now();
    redact(input);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 250,`${name} (${input.length} chars) took ${elapsed.toFixed(1)} ms`);
  }
});

// MARK: - End-to-end over a temp home

const TOKEN = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const SESSION_FILE = 'redact-claude-1';

function fixtureHome(): { ctx: PlatformContext; home: string; track: <T extends { close(): void }>(s: T) => T; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'sm-redact-'));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const tracked: Array<{ close(): void }> = [];
  return {
    ctx: { platform: 'macOS', homeDir: home, env: {} },
    home,
    // Closes the search index handle first: Windows cannot delete the folder while the SQLite file is open.
    track: (server) => {
      tracked.push(server);
      return server;
    },
    cleanup: () => {
      for (const server of tracked) server.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function seedTranscript(home: string): void {
  const file = join(home, '.claude', 'projects', 'proj-redact', `${SESSION_FILE}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, [
    `{"type":"user","cwd":"/Users/dev/app","message":{"content":"Deploy with ${FAKE_ANTHROPIC} now"}}`,
    `{"type":"assistant","cwd":"/Users/dev/app","message":{"content":"VISIBLE_MARKER_42 and <private>PRIVATE_NOTE_42 internal</private>"}}`,
    '',
  ].join('\n'));
}

async function toolText(server: McpServer, name: string, args: Record<string, unknown>): Promise<string> {
  const raw = await server.handleRawLine(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
  }));
  const response = JSON.parse(raw ?? 'null') as { result?: { content?: Array<{ text: string }> } };
  const text = response.result?.content?.[0]?.text;
  assert.equal(typeof text, 'string', `no text result for ${name}`);
  return text as string;
}

function assertNoLeak(text: string, label: string): void {
  assert.doesNotMatch(text, /FAKEFAKEFAKE/, `${label} leaked the key`);
  assert.doesNotMatch(text, /PRIVATE_NOTE_42/, `${label} leaked the <private> block`);
  assert.match(text, /VISIBLE_MARKER_42/, `${label} lost visible text`);
}

test('MCP sessions_read and sessions_list redact the key and <private> block from the transcript', async () => {
  const fx = fixtureHome();
  try {
    seedTranscript(fx.home);
    const server = fx.track(new McpServer(mcpDepsFor(fx.ctx)));
    const read = await toolText(server, 'sessions_read', { session_id: SESSION_FILE });
    assertNoLeak(read, 'sessions_read');
    assert.match(read, /\[redacted:anthropic\]/);
    assert.match(read, /\[private\]/);

    const outline = await toolText(server, 'sessions_read', { session_id: SESSION_FILE, mode: 'outline' });
    assert.doesNotMatch(outline, /FAKEFAKEFAKE/);

    const list = await toolText(server, 'sessions_list', { tool: 'claude', preview_messages: 2 });
    assert.doesNotMatch(list, /FAKEFAKEFAKE/, 'title or preview leaked the key');
    assert.doesNotMatch(list, /PRIVATE_NOTE_42/);
  } finally {
    fx.cleanup();
  }
});

test('GET /api/sessions/<id> redacts the key, <private> block and the prompt-derived title', async () => {
  const fx = fixtureHome();
  const server = new WorkerServer(
    { port: 0, token: TOKEN, version: 'test', homeDir: fx.home, watch: { roots: [] } },
    workerDepsFor(fx.ctx),
  );
  try {
    seedTranscript(fx.home);
    await server.start();
    const id = encodeURIComponent(`claude:standard:${SESSION_FILE}`);
    const response = await fetch(`http://127.0.0.1:${server.boundPort}/api/sessions/${id}`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(response.status, 200);
    const body = await response.text();
    assertNoLeak(body, '/api/sessions/<id>');
    assert.match(body, /\[redacted:anthropic\]/);
    assert.doesNotMatch(body, /Deploy with sk-ant/, 'title derived from the prompt leaked the key');
  } finally {
    await server.stop();
    fx.cleanup();
  }
});

test('transfer Markdown (clipboard and handoff file) redacts the key and <private> block', () => {
  const fx = fixtureHome();
  try {
    seedTranscript(fx.home);
    const [session] = loadAll(sessionLocations(fx.ctx)).filter((s) => s.sessionId === SESSION_FILE);
    assert.ok(session, 'fixture session should load');

    const markdown = handoffMarkdown(session);
    assertNoLeak(markdown, 'handoffMarkdown');

    const dir = join(fx.home, 'handoffs');
    const file = writeHandoffFile(session, dir);
    assert.deepEqual(readdirSync(dir), [basename(file)]);
    assertNoLeak(readFileSync(file, 'utf8'), 'handoff file');
  } finally {
    fx.cleanup();
  }
});
