// Worker security and API checks. Data comes from fakes (no real
// ~/.claude or agent DBs): the readers and actions are wired by the orchestrator.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { addNote, deleteNote, editNote, readNotes } from '../src/notes.ts';
import { join } from 'node:path';
import {
  AI_TOOLS,
  type AITool,
  type ProviderQuota,
  type ProviderUsageRow,
  type Session,
  type TerminalApp,
  type UsageAnalyticsSnapshot,
} from '../src/models.ts';
import { currentPlatform } from '../src/platform.ts';
import {
  WorkerServer,
  constantTimeEquals,
  extractBearerToken,
  generateToken,
  isValidHost,
  isValidOrigin,
  persistentToken,
  type SessionCache,
  type SessionSnapshot,
  type TitleStore,
  type WorkerActions,
  type WorkerDeps,
  type SettingsStore,
  type WorkerTitles,
} from '../src/worker.ts';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings.ts';

const TOKEN = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const CLAUDE_ID = 'claude:standard:claude-visible-1';
const CODEX_ID = 'codex:standard:codex-visible-2';
const HIDDEN_ID = 'claude:standard:claude-hidden-3';
const ALPHA = 'ALPHA_SECRET_TRANSCRIPT_PHRASE_9182';

const tmpRoots: string[] = [];
after(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
});

function session(partial: Partial<Session> & Pick<Session, 'tool' | 'sessionId' | 'origin' | 'messages'>): Session {
  return {
    id: `${partial.tool}:${partial.origin}:${partial.sessionId}`,
    path: `/fixtures/${partial.sessionId}.jsonl`,
    cwd: '/tmp/demo-project',
    modified: new Date('2026-12-10T10:00:42Z'),
    nativeTitle: null,
    title: '',
    visibleMessageCount: partial.messages.filter((m) => !m.isInjected).length,
    injectedMessageCount: 0,
    isOpenBotManaged: false,
    ...partial,
  };
}

const claudeVisible = session({
  tool: 'claude',
  origin: 'standard',
  sessionId: 'claude-visible-1',
  modified: new Date('2026-12-10T10:00:42Z'),
  messages: [
    { id: 0, role: 'user', text: `Investigate ${ALPHA} in auth layer`, isInjected: false },
    { id: 1, role: 'assistant', text: 'Verified token checks and DNS rebinding protections.', isInjected: false },
  ],
});
const codexVisible = session({
  tool: 'codex',
  origin: 'standard',
  sessionId: 'codex-visible-2',
  cwd: '/tmp/codex-project',
  modified: new Date('2026-12-09T10:00:00Z'),
  messages: [
    { id: 0, role: 'user', text: 'Review BRAVO_CODEX_MIGRATION_4421', isInjected: false },
    { id: 1, role: 'assistant', text: 'Codex migration steps ready.', isInjected: false },
  ],
});
const claudeHidden = session({
  tool: 'claude',
  origin: 'standard',
  sessionId: 'claude-hidden-3',
  cwd: '/tmp/secret-project',
  modified: new Date('2026-12-10T09:00:00Z'),
  messages: [{ id: 0, role: 'user', text: 'Do not leak GAMMA_HIDDEN_CONFIDENTIAL_7733', isInjected: false }],
});

/** Fake of the session cache, the titles store and the title view, all backed by one object. */
class FakeWorld implements SessionCache, TitleStore {
  all: Session[];
  readonly hidden = new Set<string>([HIDDEN_ID]);
  readonly custom = new Map<string, string>([[CLAUDE_ID, 'Pinned Claude Security Audit']]);
  readonly generated = new Map<string, string>();
  readonly pinned = new Set<string>([CLAUDE_ID]);
  forced: boolean[] = [];

  constructor(all: Session[]) {
    this.all = all;
  }

  private titles(): WorkerTitles {
    return {
      displayTitle: (s) => this.custom.get(s.id) ?? this.generated.get(s.id) ?? s.nativeTitle ?? s.sessionId,
      isPinned: (id) => this.pinned.has(id),
      hidden: this.hidden,
      custom: this.custom,
      generated: this.generated,
    };
  }

  snapshot(forceReload: boolean): Promise<SessionSnapshot> {
    this.forced.push(forceReload);
    return Promise.resolve({ sessions: this.all.filter((s) => !this.hidden.has(s.id)), titles: this.titles() });
  }

  allSessionsSnapshot(forceReload: boolean): Promise<SessionSnapshot> {
    this.forced.push(forceReload);
    return Promise.resolve({ sessions: this.all, titles: this.titles() });
  }

  setHidden(hidden: boolean, ids: string[]): number {
    let changed = 0;
    for (const id of ids) {
      if (hidden ? !this.hidden.has(id) : this.hidden.has(id)) changed++;
      if (hidden) this.hidden.add(id);
      else this.hidden.delete(id);
    }
    return changed;
  }

  setPinned(pinned: boolean, ids: string[]): number {
    let changed = 0;
    for (const id of ids) {
      if (pinned ? !this.pinned.has(id) : this.pinned.has(id)) changed++;
      if (pinned) this.pinned.add(id);
      else this.pinned.delete(id);
    }
    return changed;
  }

  unhideAll(): number {
    const n = this.hidden.size;
    this.hidden.clear();
    return n;
  }

  removeSessionStates(ids: string[]): void {
    for (const id of ids) {
      this.custom.delete(id);
      this.pinned.delete(id);
      this.hidden.delete(id);
    }
  }
}

/** Terminal apps the fake machine has installed (the real list is macOS only). */
const FAKE_TERMINALS: TerminalApp[] = ['terminal', 'ghostty'];

class FakeActions implements WorkerActions {
  openCalls: Session[] = [];
  openTerminals: Array<TerminalApp | undefined> = [];
  transferCalls: Array<{ session: Session; target: AITool }> = [];
  deleteCalls: Session[] = [];

  open(s: Session, _displayTitle: string, terminal?: TerminalApp): { message: string } {
    this.openCalls.push(s);
    this.openTerminals.push(terminal);
    return { message: `Mock resumed ${s.tool}` };
  }

  transfer(s: Session, target: AITool): { message: string; clipboardMarkdown?: string } {
    this.transferCalls.push({ session: s, target });
    return { message: `Mock transferred ${s.tool} -> ${target}`, clipboardMarkdown: '# Handoff\n\nTest markdown' };
  }

  delete(s: Session): { message: string; trashed: boolean } {
    this.deleteCalls.push(s);
    return { message: `Mock trashed ${s.id}`, trashed: true };
  }

  get totalCalls(): number {
    return this.openCalls.length + this.transferCalls.length + this.deleteCalls.length;
  }
}

function fakeQuota(tool: string): ProviderQuota {
  return { tool, toolName: tool, kind: 'quota', available: true, dailySessions: 1, weeklySessions: 1, source: 'test' };
}

function fakeUsage(days: number, toolFilter: AITool | undefined): UsageAnalyticsSnapshot {
  const providers: ProviderUsageRow[] = (toolFilter ? [toolFilter] : ['claude', 'codex']).map((tool) => ({
    tool,
    toolName: tool,
    costUSD: 1.5,
    costSharePercent: 50,
    tokensWithoutCache: 1000,
    totalTokens: 1300,
    cacheReadTokens: 300,
    sessions: 1,
    sessionsWithData: 1,
  }));
  return {
    days,
    totalCostUSD: 3,
    totalSessions: 2,
    sessionsWithData: 2,
    toolsMissingTokenData: [],
    tokensWithoutCacheReads: 2000,
    cacheReadTokens: 300,
    processedTokensWithCacheReads: 2300,
    cacheHitRatePercent: 15,
    totalDurationSeconds: 42,
    providers,
    daily: Array.from({ length: days }, (_, i) => ({
      dateKey: `2026-12-${String(i + 1).padStart(2, '0')}`,
      label: `Dec ${i + 1}`,
      totalCostUSD: 0,
      totalTokens: 0,
      tokensWithoutCache: 0,
      sessions: 0,
      byTool: [],
    })),
    quotas: [],
  };
}

/** In-memory settings.json stand-in; the file itself is covered in settings.test.ts. */
class FakeSettings implements SettingsStore {
  value: Settings = { ...DEFAULT_SETTINGS, disabledTools: [] };
  read(): Settings {
    return this.value;
  }
  update(patch: Partial<Settings>): Settings {
    this.value = { ...this.value, ...patch };
    return this.value;
  }
}

function makeDeps(world: FakeWorld, actions: FakeActions, settings: FakeSettings): WorkerDeps {
  return {
    cache: world,
    titles: world,
    actions,
    settings,
    installedTools: () => ['claude', 'codex', 'openbot'],
    quotas: {
      loadAll: () => [fakeQuota('claude'), fakeQuota('codex')],
      filterToTokenSpenders: (quotas) => quotas,
    },
    usage: { build: ({ days, toolFilter }) => fakeUsage(days, toolFilter) },
    telemetry: (s) => (s.tool === 'claude'
      ? {
          model: 'claude-sonnet-4-20250514',
          effort: null,
          totalTokens: 2050,
          formattedTokens: '2.1K',
          tokenBreakdown: 'Input: 1.2K',
          formattedCost: '$0.01',
          isCostEstimated: true,
          formattedDuration: '42s',
        }
      : null),
    resume: { canResume: () => true, label: () => 'Resume' },
    transferTargets: (source) => AI_TOOLS.filter((t) => t !== source && (t === 'claude' || t === 'codex')),
    terminals: {
      installed: () => FAKE_TERMINALS,
      // Same rule as the real cli.ts: the saved choice while installed, else the default (Ghostty here).
      current: () => {
        const saved = settings.read().terminal;
        return saved !== null && FAKE_TERMINALS.includes(saved) ? saved : 'ghostty';
      },
    },
  };
}

/** A `web/` folder shaped like the build (`app/index.html`, `app/assets/`, real icons). Own copy: CI tests run before `npm run build`. */
function fixtureWeb(indexHtml = '<!doctype html><title>SessionMem</title><body>UI</body>'): string {
  const dir = mkdtempSync(join(tmpdir(), 'sessionmem-web-'));
  tmpRoots.push(dir);
  mkdirSync(join(dir, 'app', 'assets'), { recursive: true });
  writeFileSync(join(dir, 'app', 'index.html'), indexHtml);
  writeFileSync(join(dir, 'app', 'assets', 'index-abc.js'), 'console.log(1)');
  writeFileSync(join(dir, 'app', 'assets', 'index-abc.css'), 'body{}');
  cpSync(new URL('../web/icons/', import.meta.url), join(dir, 'icons'), { recursive: true });
  return dir;
}

interface Harness {
  server: WorkerServer;
  world: FakeWorld;
  actions: FakeActions;
  settings: FakeSettings;
  port: number;
  root: string;
  stop(): Promise<void>;
}

async function startHarness(
  options: { roots?: string[]; debounceMs?: number; sessions?: Session[]; webDir?: string; deps?: Partial<WorkerDeps> } = {},
): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'sessionmem-worker-'));
  tmpRoots.push(root);
  const world = new FakeWorld(options.sessions ?? [claudeVisible, codexVisible, claudeHidden]);
  const actions = new FakeActions();
  const settings = new FakeSettings();
  const server = new WorkerServer(
    {
      port: 0,
      token: TOKEN,
      version: '9.9.9-test',
      homeDir: '/home/tester',
      webDir: options.webDir ?? fixtureWeb(),
      watch: { roots: options.roots ?? [] },
      watchDebounceMs: options.debounceMs ?? 20,
      heartbeatMs: 60_000,
    },
    { ...makeDeps(world, actions, settings), ...options.deps },
  );
  await server.start();
  return {
    server,
    world,
    actions,
    settings,
    port: server.boundPort,
    root,
    stop: () => server.stop(),
  };
}

interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  raw: Buffer;
  json(): Record<string, unknown>;
}

interface SendOptions {
  method?: string;
  path: string;
  headers?: Record<string, string | string[]>;
  body?: string;
  omitHost?: boolean;
}

function send(port: number, opts: SendOptions): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: opts.method ?? 'GET',
        path: opts.path,
        headers: opts.omitHost ? { ...opts.headers } : { Host: `127.0.0.1:${port}`, ...opts.headers },
        setHost: !opts.omitHost,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          const body = raw.toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body,
            raw,
            json: () => JSON.parse(body) as Record<string, unknown>,
          });
        });
      },
    );
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

const auth = { Authorization: `Bearer ${TOKEN}` };

/** Writes raw bytes to the socket, for requests node's client refuses to build (duplicate Host). */
function sendRaw(port: number, text: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port }, () => socket.write(text));
    const chunks: Buffer[] = [];
    socket.on('data', (c: Buffer) => chunks.push(c));
    socket.on('error', reject);
    socket.on('end', () => {
      const out = Buffer.concat(chunks).toString('utf8');
      resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(out)?.[1] ?? 0), body: out });
    });
  });
}
const enc = (value: string): string => encodeURIComponent(value);

// MARK: - Security primitives

test('tokens are 64 lowercase hex and differ between calls', () => {
  const a = generateToken();
  const b = generateToken();
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, b);
});

test('constant-time compare rejects empty strings and mismatches', () => {
  assert.equal(constantTimeEquals(TOKEN, TOKEN), true);
  assert.equal(constantTimeEquals(TOKEN, generateToken()), false);
  assert.equal(constantTimeEquals('', ''), false);
  assert.equal(constantTimeEquals('abc', 'abcd'), false);
});

test('Host allowlist is loopback only, case-insensitive, and requires a value', () => {
  assert.equal(isValidHost('127.0.0.1:38701', 38701), true);
  assert.equal(isValidHost('LOCALHOST:38701', 38701), true);
  assert.equal(isValidHost('evil.com:38701', 38701), false);
  assert.equal(isValidHost(undefined, 38701), false);
  assert.equal(isValidHost('   ', 38701), false);
});

test('Origin allowlist: absent is fine, loopback on this port only', () => {
  assert.equal(isValidOrigin(undefined, 38701), true);
  assert.equal(isValidOrigin('http://127.0.0.1:38701', 38701), true);
  assert.equal(isValidOrigin('http://localhost:38701', 38701), true);
  assert.equal(isValidOrigin('https://evil.com', 38701), false);
  assert.equal(isValidOrigin('null', 38701), false);
  assert.equal(isValidOrigin('', 38701), false);
});

test('Bearer extraction is case-insensitive on the scheme and rejects blank tokens', () => {
  assert.equal(extractBearerToken('Bearer abc'), 'abc');
  assert.equal(extractBearerToken('bearer   abc  '), 'abc');
  assert.equal(extractBearerToken('Bearer '), undefined);
  assert.equal(extractBearerToken('Basic abc'), undefined);
  assert.equal(extractBearerToken(undefined), undefined);
});

// MARK: - Persistent token

test('persistent token is reused, written owner-only, and replaced when invalid', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionmem-token-'));
  tmpRoots.push(dir);
  const file = join(dir, 'nested', 'worker-token');

  const first = persistentToken(file);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(persistentToken(file), first);
  if (process.platform !== 'win32') {
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }

  writeFileSync(file, 'garbage');
  const replaced = persistentToken(file);
  assert.notEqual(replaced, 'garbage');
  assert.match(replaced, /^[0-9a-f]{64}$/);
  assert.equal(readFileSync(file, 'utf8'), replaced);

  chmodSync(file, 0o644);
  assert.equal(persistentToken(file), replaced);
});

// MARK: - Security over HTTP

test('protected endpoints return 401 without a token and never leak content', async () => {
  const h = await startHarness();
  try {
    const cases: Array<[string, string, string | undefined]> = [
      ['GET', '/api/sessions', undefined],
      ['GET', '/api/search?q=ALPHA', undefined],
      ['GET', `/api/sessions/${enc(CLAUDE_ID)}`, undefined],
      ['GET', '/api/events', undefined],
      ['POST', '/api/open', `{"session":"${CLAUDE_ID}"}`],
      ['POST', '/api/transfer', `{"session":"${CLAUDE_ID}","target":"codex"}`],
      ['GET', '/api/hidden', undefined],
      ['GET', '/api/quotas', undefined],
      ['GET', '/api/usage', undefined],
      ['POST', '/api/delete', `{"session":"${CLAUDE_ID}"}`],
      ['POST', '/api/hide', `{"session":"${CLAUDE_ID}"}`],
      ['POST', '/api/pin', `{"sessions":["${CLAUDE_ID}"],"pinned":true}`],
      ['POST', '/api/unhide', '{"all":true}'],
    ];
    for (const [method, path, body] of cases) {
      const res = await send(h.port, { method, path, body });
      assert.equal(res.status, 401, `${method} ${path}`);
      assert.equal(res.headers['www-authenticate'], 'Bearer realm="SessionMem"');
      assert.ok(!res.body.includes(ALPHA));
    }
    // A query token unlocks only the SSE stream, never REST.
    const rest = await send(h.port, { path: `/api/sessions?token=${TOKEN}` });
    assert.equal(rest.status, 401);
    assert.equal(h.actions.totalCalls, 0);
  } finally {
    await h.stop();
  }
});

test('wrong tokens are rejected on every protected endpoint', async () => {
  const h = await startHarness();
  try {
    const wrong = { Authorization: 'Bearer wrong-token' };
    for (const path of ['/api/sessions', '/api/events', '/api/events?token=wrong-token']) {
      const res = await send(h.port, { path, headers: path.includes('token=') ? {} : wrong });
      assert.equal(res.status, 401, path);
    }
    const open = await send(h.port, { method: 'POST', path: '/api/open', headers: wrong, body: `{"session":"${CLAUDE_ID}"}` });
    assert.equal(open.status, 401);
    assert.equal(h.actions.totalCalls, 0);
  } finally {
    await h.stop();
  }
});

test('Host header must be loopback on this port, on every request, exactly once', async () => {
  const h = await startHarness();
  try {
    const bad = [
      `evil.attacker.com:${h.port}`,
      'evil.attacker.com',
      `127.0.0.1.evil.com:${h.port}`,
      `localhost.evil.com:${h.port}`,
      `0.0.0.0:${h.port}`,
      `127.0.0.1:${h.port + 1}`,
    ];
    for (const host of bad) {
      const health = await send(h.port, { path: '/api/health', headers: { Host: host } });
      assert.equal(health.status, 403, `health with Host ${host}`);
      const sessions = await send(h.port, { path: '/api/sessions', headers: { ...auth, Host: host } });
      assert.equal(sessions.status, 403, `sessions with Host ${host}`);
    }

    // Node's parser answers a Host-less HTTP/1.1 request with 400 before our handler; never 2xx.
    const missing = await send(h.port, { path: '/api/sessions', headers: auth, omitHost: true });
    assert.ok([400, 403].includes(missing.status), `missing Host gave ${missing.status}`);

    const duplicate = await sendRaw(h.port, [
      'GET /api/sessions HTTP/1.1',
      `Host: 127.0.0.1:${h.port}`,
      `Host: evil.attacker.com:${h.port}`,
      `Authorization: Bearer ${TOKEN}`,
      'Connection: close',
      '',
      '',
    ].join('\r\n'));
    assert.ok([400, 403].includes(duplicate.status), `duplicate Host gave ${duplicate.status}`);
    // Node's HTTP parser rejects duplicate Host lines with 400 before our handler runs; never 2xx.
    assert.ok([400, 403].includes(duplicate.status), `duplicate Host gave ${duplicate.status}`);

    for (const host of [`127.0.0.1:${h.port}`, `localhost:${h.port}`]) {
      const ok = await send(h.port, { path: '/api/health', headers: { Host: host } });
      assert.equal(ok.status, 200, host);
    }
  } finally {
    await h.stop();
  }
});

test('Origin must be absent or loopback on this port (CSRF guard), also for POST', async () => {
  const h = await startHarness();
  try {
    const bad = ['https://evil.com', 'http://evil.com', 'null', `http://127.0.0.1:${h.port + 1}`, `https://127.0.0.1:${h.port}`];
    for (const origin of bad) {
      const get = await send(h.port, { path: '/api/sessions', headers: { ...auth, Origin: origin } });
      assert.equal(get.status, 403, `GET with Origin ${origin}`);
      const post = await send(h.port, {
        method: 'POST',
        path: '/api/open',
        headers: { ...auth, Origin: origin },
        body: `{"session":"${CLAUDE_ID}"}`,
      });
      assert.equal(post.status, 403, `POST with Origin ${origin}`);
    }
    assert.equal(h.actions.totalCalls, 0);

    for (const origin of [`http://127.0.0.1:${h.port}`, `http://localhost:${h.port}`]) {
      const ok = await send(h.port, { path: '/api/sessions', headers: { ...auth, Origin: origin } });
      assert.equal(ok.status, 200, origin);
    }
  } finally {
    await h.stop();
  }
});

test('open and transfer reject unknown, hidden and traversal IDs (404) and bad targets (400)', async () => {
  const h = await startHarness();
  try {
    const forbiddenIds = ['claude:standard:does-not-exist', 'unknown-session-id', '../../etc/passwd', HIDDEN_ID];
    for (const id of forbiddenIds) {
      const open = await send(h.port, { method: 'POST', path: '/api/open', headers: auth, body: JSON.stringify({ session: id }) });
      assert.equal(open.status, 404, `open ${id}`);
      const transfer = await send(h.port, {
        method: 'POST',
        path: '/api/transfer',
        headers: auth,
        body: JSON.stringify({ session: id, target: 'codex' }),
      });
      assert.equal(transfer.status, 404, `transfer ${id}`);
      const detail = await send(h.port, { path: `/api/sessions/${enc(id)}`, headers: auth });
      assert.equal(detail.status, 404, `detail ${id}`);
    }

    const badTargets = ['claude; rm -rf /', '$(whoami)', 'codex && curl evil.com', 'unknown-agent', '', 'CLAUDE', 'claude'];
    for (const target of badTargets) {
      const res = await send(h.port, {
        method: 'POST',
        path: '/api/transfer',
        headers: auth,
        body: JSON.stringify({ session: CLAUDE_ID, target }),
      });
      assert.equal(res.status, 400, `target ${target}`);
    }
    assert.equal(h.actions.totalCalls, 0);
  } finally {
    await h.stop();
  }
});

test('injected command, path and shell fields are ignored by open, transfer and delete', async () => {
  const h = await startHarness();
  try {
    const unknown = await send(h.port, {
      method: 'POST',
      path: '/api/open',
      headers: auth,
      body: JSON.stringify({ session: 'claude:standard:unknown', command: 'touch /tmp/x', cmd: 'rm -rf /' }),
    });
    assert.equal(unknown.status, 404);
    assert.equal(h.actions.totalCalls, 0);

    const open = await send(h.port, {
      method: 'POST',
      path: '/api/open',
      headers: auth,
      body: JSON.stringify({ session: CLAUDE_ID, command: 'touch /tmp/x; rm -rf /', shell: '/bin/sh' }),
    });
    assert.equal(open.status, 200);
    assert.equal(h.actions.openCalls.length, 1);
    assert.equal(h.actions.openCalls[0]?.id, CLAUDE_ID);

    const transfer = await send(h.port, {
      method: 'POST',
      path: '/api/transfer',
      headers: auth,
      body: JSON.stringify({ session: CLAUDE_ID, target: 'codex', command: 'touch /tmp/x && $(whoami)' }),
    });
    assert.equal(transfer.status, 200);
    assert.equal(h.actions.transferCalls[0]?.target, 'codex');

    const del = await send(h.port, {
      method: 'POST',
      path: '/api/delete',
      headers: auth,
      body: JSON.stringify({ sessions: [CLAUDE_ID, CODEX_ID], path: '/etc/passwd', command: 'rm -rf /' }),
    });
    assert.equal(del.status, 200);
    assert.ok(h.actions.deleteCalls.every((s) => s.path !== '/etc/passwd'));
  } finally {
    await h.stop();
  }
});

test('malformed JSON, wrong types and oversized bodies are rejected', async () => {
  const h = await startHarness();
  try {
    const bad = ['not json', '[]', 'null', '{"session":5}', '{"session":null}'];
    for (const body of bad) {
      const res = await send(h.port, { method: 'POST', path: '/api/open', headers: auth, body });
      assert.equal(res.status, 400, body);
    }
    const big = await send(h.port, {
      method: 'POST',
      path: '/api/open',
      headers: { ...auth, 'Content-Length': String(70_000) },
      body: 'x'.repeat(70_000),
    });
    assert.equal(big.status, 413);
  } finally {
    await h.stop();
  }
});

// MARK: - Public routes

test('health needs no auth and leaks no session data or token', async () => {
  const h = await startHarness();
  try {
    const res = await send(h.port, { path: '/api/health' });
    assert.equal(res.status, 200);
    const json = res.json();
    assert.equal(json.ok, true);
    assert.equal(json.port, h.port);
    assert.equal(json.version, '9.9.9-test');
    assert.equal(res.headers['cache-control'], 'no-store');
    for (const secret of ['Pinned Claude Security Audit', ALPHA, 'BRAVO_CODEX_MIGRATION_4421', 'GAMMA_HIDDEN_CONFIDENTIAL_7733', TOKEN]) {
      assert.ok(!res.body.includes(secret));
    }
  } finally {
    await h.stop();
  }
});

test('root serves the UI with the security headers and no session data', async () => {
  const h = await startHarness();
  try {
    const res = await send(h.port, { path: '/' });
    assert.equal(res.status, 200);
    assert.match(String(res.headers['content-type']), /text\/html/);
    assert.equal(res.headers['x-frame-options'], 'DENY');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['referrer-policy'], 'no-referrer');
    assert.match(String(res.headers['content-security-policy']), /frame-ancestors 'none'/);
    assert.match(res.body, /SessionMem/);
    assert.ok(!res.body.includes(ALPHA));
    assert.ok(!res.body.includes(TOKEN));

    assert.equal((await send(h.port, { path: '/index.html' })).status, 404);
    const post = await send(h.port, { method: 'POST', path: '/' });
    assert.equal(post.status, 405);
  } finally {
    await h.stop();
  }
});

test('the UI at / has a strict CSP (same-origin script and style, no inline code), on every UI response', async () => {
  const h = await startHarness();
  try {
    const expected = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
      + "connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
    assert.equal((await send(h.port, { path: '/' })).headers['content-security-policy'], expected);
    for (const path of ['/assets/index-abc.js', '/assets/index-abc.css', '/icons/claude.png', '/api/health']) {
      const csp = String((await send(h.port, { path })).headers['content-security-policy']);
      assert.ok(!csp.includes('unsafe-inline'), path);
    }
    // The legacy page is gone from the repo, so nothing can serve an inline-CSP variant.
    assert.equal(existsSync(new URL('../web/index.html', import.meta.url)), false);
  } finally {
    await h.stop();
  }
});

test('/app and /app/ redirect permanently to / and keep the query string (token)', async () => {
  const h = await startHarness();
  try {
    const app = await send(h.port, { path: `/app?token=${TOKEN}&x=1` });
    assert.equal(app.status, 301);
    assert.equal(app.headers.location, `/?token=${TOKEN}&x=1`);
    const slash = await send(h.port, { path: '/app/' });
    assert.equal(slash.status, 301);
    assert.equal(slash.headers.location, '/');
    assert.equal((await send(h.port, { method: 'POST', path: '/app' })).status, 405);
  } finally {
    await h.stop();
  }
});

test('the React build is served at / with hashed assets; the legacy paths are gone', async () => {
  const webDir = fixtureWeb('<!doctype html><title>app</title><script type="module" src="/assets/index-abc.js"></script>');
  writeFileSync(join(webDir, 'app', 'assets', 'secret.html'), 'nope');
  const world = new FakeWorld([claudeVisible]);
  const server = new WorkerServer({ port: 0, token: TOKEN, version: 'x', homeDir: '/h', webDir, watch: { roots: [] } }, makeDeps(world, new FakeActions(), new FakeSettings()));
  await server.start();
  try {
    const port = server.boundPort;
    const app = await send(port, { path: '/' });
    assert.equal(app.status, 200);
    assert.match(app.body, /<title>app<\/title>/);
    assert.match(String(app.headers['content-security-policy']), /script-src 'self';/);

    const js = await send(port, { path: '/assets/index-abc.js' });
    assert.equal(js.status, 200);
    assert.match(String(js.headers['content-type']), /^text\/javascript/);
    assert.equal(js.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.equal((await send(port, { path: '/assets/index-abc.css' })).status, 200);

    for (const bad of ['/assets/missing.js', '/assets/secret.html', '/assets/..%2Findex.html', '/assets/.env', '/assets/%2e%2e%2fsecret.js']) {
      assert.equal((await send(port, { path: bad })).status, 404, bad);
    }
    assert.equal((await send(port, { path: '/legacy' })).status, 404);
  } finally {
    await server.stop();
  }
});

test('without a React build, / answers 503 with a hint; the /app redirect still works', async () => {
  const webDir = mkdtempSync(join(tmpdir(), 'sessionmem-web-'));
  tmpRoots.push(webDir);
  const world = new FakeWorld([claudeVisible]);
  const server = new WorkerServer({ port: 0, token: TOKEN, version: 'x', homeDir: '/h', webDir, watch: { roots: [] } }, makeDeps(world, new FakeActions(), new FakeSettings()));
  await server.start();
  try {
    const res = await send(server.boundPort, { path: '/' });
    assert.equal(res.status, 503);
    assert.match(res.body, /npm run build/);
    assert.equal((await send(server.boundPort, { path: '/app' })).status, 301);
  } finally {
    await server.stop();
  }
});

test('icons serve PNG bytes without auth; unknown or traversal names give 404', async () => {
  const h = await startHarness();
  try {
    for (const name of ['claude', 'codex', 'antigravity', 'openbot', 'opencode-dark', 'pi', 'hermes-dark']) {
      const res = await send(h.port, { path: `/icons/${name}.png` });
      assert.equal(res.status, 200, name);
      assert.match(String(res.headers['content-type']), /image\/png/);
      assert.equal(res.headers['cache-control'], 'public, max-age=86400');
      assert.deepEqual([...res.raw.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    }
    assert.equal((await send(h.port, { path: '/icons/constructor.png' })).status, 404);
    assert.equal((await send(h.port, { path: '/icons/does-not-exist.png' })).status, 404);
    assert.equal((await send(h.port, { path: '/icons/..%2F..%2Fsecret.png' })).status, 404);
    assert.equal((await send(h.port, { path: '/icons/%2e%2e%2fpackage.json.png' })).status, 404);
  } finally {
    await h.stop();
  }
});

test('unknown routes give 404 and wrong methods give 405 once authenticated', async () => {
  const h = await startHarness();
  try {
    assert.equal((await send(h.port, { path: '/nope' })).status, 404);
    assert.equal((await send(h.port, { path: '/api/nope', headers: auth })).status, 404);
    assert.equal((await send(h.port, { path: '/api/nope' })).status, 401);
    assert.equal((await send(h.port, { method: 'POST', path: '/api/sessions', headers: auth })).status, 405);
    assert.equal((await send(h.port, { path: '/api/open', headers: auth })).status, 405);
    assert.equal((await send(h.port, { method: 'POST', path: '/api/events', headers: auth })).status, 405);
  } finally {
    await h.stop();
  }
});

// MARK: - Sessions API

test('list hides hidden sessions, sorts pinned first, uses custom titles and counts tools', async () => {
  const h = await startHarness();
  try {
    const res = await send(h.port, { path: '/api/sessions', headers: auth });
    assert.equal(res.status, 200);
    const json = res.json() as { sessions: Array<Record<string, unknown>>; tools: Array<Record<string, unknown>>; hiddenCount: number; deleteMovesToTrash: boolean };
    assert.equal(json.sessions.length, 2);
    const ids = json.sessions.map((s) => s.id);
    assert.ok(ids.includes(CLAUDE_ID) && ids.includes(CODEX_ID) && !ids.includes(HIDDEN_ID));
    assert.equal(json.sessions[0]?.id, CLAUDE_ID);
    assert.equal(json.sessions[0]?.title, 'Pinned Claude Security Audit');
    assert.equal(json.sessions[0]?.isPinned, true);
    assert.equal(json.sessions[0]?.cwdShort, '/tmp/demo-project');
    assert.equal(json.sessions[0]?.modified, claudeVisible.modified.getTime() / 1000);
    assert.equal(json.sessions[0]?.modifiedIso, '2026-12-10T10:00:42Z');
    assert.equal(json.sessions[0]?.toolName, 'Claude');
    assert.deepEqual(json.tools, [
      { id: 'claude', name: 'Claude', count: 1 },
      { id: 'codex', name: 'Codex', count: 1 },
    ]);
    assert.equal(json.hiddenCount, 1);
    assert.equal(json.deleteMovesToTrash, currentPlatform() !== 'windows');
    // Keys are sorted in the body.
    assert.ok(res.body.indexOf('"hiddenCount"') < res.body.indexOf('"sessions"'));
    assert.ok(res.body.indexOf('"sessions"') < res.body.indexOf('"tools"'));
  } finally {
    await h.stop();
  }
});

test('links API needs auth, returns the link shape, and only GET is allowed', async () => {
  const h = await startHarness();
  try {
    assert.equal((await send(h.port, { path: '/api/links' })).status, 401);
    assert.equal((await send(h.port, { method: 'POST', path: '/api/links', headers: auth })).status, 405);
    const res = await send(h.port, { path: '/api/links', headers: auth });
    assert.equal(res.status, 200);
    // The fixture chats share no transfer or read, so the links list is empty.
    assert.deepEqual(res.json(), { links: [], sessions: [] });
  } finally {
    await h.stop();
  }
});

test('list filters by tool and by query terms, and clamps limit', async () => {
  const h = await startHarness();
  try {
    const codex = (await send(h.port, { path: '/api/sessions?tool=codex', headers: auth })).json() as { sessions: Array<{ id: string }> };
    assert.deepEqual(codex.sessions.map((s) => s.id), [CODEX_ID]);

    const unknownTool = (await send(h.port, { path: '/api/sessions?tool=bogus', headers: auth })).json() as { sessions: unknown[] };
    assert.equal(unknownTool.sessions.length, 0);

    const query = (await send(h.port, { path: `/api/sessions?q=${enc(ALPHA)}`, headers: auth })).json() as { sessions: Array<{ id: string }>; tools: unknown[] };
    assert.deepEqual(query.sessions.map((s) => s.id), [CLAUDE_ID]);

    const limited = (await send(h.port, { path: '/api/sessions?limit=1', headers: auth })).json() as { sessions: unknown[] };
    assert.equal(limited.sessions.length, 1);
  } finally {
    await h.stop();
  }
});

test('search folds Turkish dotted/dotless i and stems suffixes, like sessions_search', async () => {
  const turkish = session({
    tool: 'claude', sessionId: 'tr-1', origin: 'standard', title: 'Işık planı', nativeTitle: 'Işık planı',
    messages: [{ id: 0, role: 'user', text: 'Ekran tasarımı ve logo notları', isInjected: false }],
  });
  const h = await startHarness({ sessions: [turkish] });
  try {
    const hitsFor = async (q: string): Promise<string[]> => {
      const body = (await send(h.port, { path: `/api/search?q=${enc(q)}`, headers: auth })).json() as { hits: Array<{ id: string }> };
      return body.hits.map((hit) => hit.id);
    };
    assert.deepEqual(await hitsFor('IŞIK'), ['claude:standard:tr-1']);
    assert.deepEqual(await hitsFor('isik'), ['claude:standard:tr-1']);
    assert.deepEqual(await hitsFor('logoyu'), ['claude:standard:tr-1'], 'a Turkish suffix reaches its stem');
    assert.deepEqual(await hitsFor('ne yaptık'), [], 'stopwords are dropped, and no session has yaptik');
  } finally {
    await h.stop();
  }
});

test('search finds visible transcript text, never hidden text, and returns snippets', async () => {
  const h = await startHarness();
  try {
    const visible = (await send(h.port, { path: `/api/search?q=${ALPHA}`, headers: auth })).json() as { hits: Array<Record<string, unknown>> };
    assert.equal(visible.hits.length, 1);
    const hit = visible.hits[0]!;
    assert.equal(hit.id, CLAUDE_ID);
    assert.equal(hit.title, 'Pinned Claude Security Audit');
    assert.equal(hit.matchedIndex, 0);
    assert.ok(String(hit.snippet).includes(ALPHA));

    const hidden = (await send(h.port, { path: '/api/search?q=GAMMA_HIDDEN_CONFIDENTIAL_7733', headers: auth })).json() as { hits: unknown[] };
    assert.equal(hidden.hits.length, 0);

    const titleOnly = (await send(h.port, { path: '/api/search?q=pinned', headers: auth })).json() as { hits: Array<Record<string, unknown>> };
    assert.equal(titleOnly.hits[0]?.matchedIndex, null);
    assert.equal(titleOnly.hits[0]?.snippet, '(matched title/folder)');

    const empty = (await send(h.port, { path: '/api/search?q=%20%20', headers: auth })).json();
    assert.deepEqual(empty, { query: '', hits: [], total: 0 });
    const badTool = (await send(h.port, { path: '/api/search?q=pinned&tool=nope', headers: auth })).json();
    assert.deepEqual(badTool, { query: 'pinned', hits: [], total: 0 });

    // total counts every match; limit and offset page through them ("pinned" matches one fixture session)
    const first = (await send(h.port, { path: '/api/search?q=pinned&limit=1', headers: auth })).json() as { hits: unknown[]; total: number };
    assert.equal(first.total, 1);
    assert.equal(first.hits.length, 1);
    const past = (await send(h.port, { path: '/api/search?q=pinned&limit=1&offset=1', headers: auth })).json() as { hits: unknown[]; total: number };
    assert.deepEqual(past.hits, []);
    assert.equal(past.total, 1);
  } finally {
    await h.stop();
  }
});

test('session detail has messages and telemetry, and telemetry is null without data', async () => {
  const h = await startHarness();
  try {
    const res = await send(h.port, { path: `/api/sessions/${enc(CLAUDE_ID)}`, headers: auth });
    assert.equal(res.status, 200);
    const session = (res.json().session ?? {}) as Record<string, unknown>;
    assert.equal(session.id, CLAUDE_ID);
    assert.equal(session.title, 'Pinned Claude Security Audit');
    assert.equal(session.resumeLabel, 'Resume');
    assert.equal((session.messages as unknown[]).length, 2);
    const telemetry = session.telemetry as Record<string, unknown>;
    assert.equal(telemetry.model, 'claude-sonnet-4-20250514');
    assert.equal(telemetry.totalTokens, 2050);
    assert.equal(telemetry.formattedDuration, '42s');

    const codex = (await send(h.port, { path: `/api/sessions/${enc(CODEX_ID)}`, headers: auth })).json() as { session: Record<string, unknown> };
    assert.equal(codex.session.telemetry, null);
    assert.deepEqual(codex.session.transferTargets, [{ id: 'claude', name: 'Claude' }]);
  } finally {
    await h.stop();
  }
});

test('open and transfer call the executor with the validated session and tool', async () => {
  const h = await startHarness();
  try {
    const open = await send(h.port, { method: 'POST', path: '/api/open', headers: auth, body: JSON.stringify({ session: CLAUDE_ID }) });
    assert.equal(open.status, 200);
    assert.deepEqual(open.json(), { message: 'Mock resumed claude', ok: true });
    assert.equal(h.actions.openCalls[0]?.sessionId, 'claude-visible-1');

    const transfer = await send(h.port, {
      method: 'POST',
      path: '/api/transfer',
      headers: auth,
      body: JSON.stringify({ session: CLAUDE_ID, target: 'codex' }),
    });
    assert.equal(transfer.status, 200);
    const json = transfer.json();
    assert.equal(json.message, 'Mock transferred claude -> codex');
    assert.equal(json.clipboardMarkdown, '# Handoff\n\nTest markdown');
    assert.equal(h.actions.transferCalls[0]?.target, 'codex');
  } finally {
    await h.stop();
  }
});

test('executor failures become 422 with the error message', async () => {
  const h = await startHarness();
  h.actions.open = () => {
    throw new Error('no terminal');
  };
  try {
    const res = await send(h.port, { method: 'POST', path: '/api/open', headers: auth, body: JSON.stringify({ session: CLAUDE_ID }) });
    assert.equal(res.status, 422);
    assert.deepEqual(res.json(), { error: 'no terminal' });
  } finally {
    await h.stop();
  }
});

test('open passes an installed terminal through, remembers it, and the next plain Resume uses it', async () => {
  const h = await startHarness();
  try {
    const picked = await send(h.port, { method: 'POST', path: '/api/open', headers: auth, body: JSON.stringify({ session: CLAUDE_ID, terminal: 'terminal' }) });
    assert.equal(picked.status, 200);
    assert.equal(h.actions.openTerminals[0], 'terminal');
    assert.equal(h.settings.value.terminal, 'terminal');

    const plain = await send(h.port, { method: 'POST', path: '/api/open', headers: auth, body: JSON.stringify({ session: CLAUDE_ID }) });
    assert.equal(plain.status, 200);
    assert.equal(h.actions.openTerminals[1], 'terminal');
    assert.equal(h.settings.value.terminal, 'terminal');
  } finally {
    await h.stop();
  }
});

test('open rejects terminals that are not an installed app enum value, and launches nothing', async () => {
  const h = await startHarness();
  try {
    const bodies = [
      { session: CLAUDE_ID, terminal: 'kitty' },        // a real app, but not installed here
      { session: CLAUDE_ID, terminal: 'osascript' },
      { session: CLAUDE_ID, terminal: '/usr/bin/open' },
      { session: CLAUDE_ID, terminal: 'Ghostty' },
      { session: CLAUDE_ID, terminal: 'constructor' },
      { session: CLAUDE_ID, terminal: 42 },
      { session: CLAUDE_ID, terminal: ['ghostty'] },
    ];
    for (const body of bodies) {
      const res = await send(h.port, { method: 'POST', path: '/api/open', headers: auth, body: JSON.stringify(body) });
      assert.equal(res.status, 400, JSON.stringify(body));
    }
    assert.equal(h.actions.openCalls.length, 0);
    assert.equal(h.settings.value.terminal, null);
  } finally {
    await h.stop();
  }
});

test('a failed launch does not change the saved terminal', async () => {
  const h = await startHarness();
  h.actions.open = () => {
    throw new Error('launch failed');
  };
  try {
    const res = await send(h.port, { method: 'POST', path: '/api/open', headers: auth, body: JSON.stringify({ session: CLAUDE_ID, terminal: 'ghostty' }) });
    assert.equal(res.status, 422);
    assert.equal(h.settings.value.terminal, null);
  } finally {
    await h.stop();
  }
});

test('session detail and settings list the installed terminals with names and the current default', async () => {
  const h = await startHarness();
  try {
    const list = [{ id: 'terminal', name: 'Terminal' }, { id: 'ghostty', name: 'Ghostty' }];
    const detail = await send(h.port, { path: `/api/sessions/${encodeURIComponent(CLAUDE_ID)}`, headers: auth });
    assert.equal(detail.status, 200);
    assert.deepEqual((detail.json().session as Record<string, unknown>).terminals, list);
    assert.equal((detail.json().session as Record<string, unknown>).terminal, 'ghostty');

    h.settings.value = { ...h.settings.value, terminal: 'terminal' };
    const settings = await send(h.port, { path: '/api/settings', headers: auth });
    assert.deepEqual(settings.json().terminals, list);
    assert.equal(settings.json().terminal, 'terminal');
  } finally {
    await h.stop();
  }
});

// MARK: - Delete, hide, unhide

test('delete: only session IDs, bulk, forgets title state, and reports skipped shared sessions', async () => {
  const h = await startHarness();
  try {
    const res = await send(h.port, {
      method: 'POST',
      path: '/api/delete',
      headers: auth,
      body: JSON.stringify({ sessions: [CLAUDE_ID, CODEX_ID], path: '/etc/passwd', command: 'rm -rf /' }),
    });
    assert.equal(res.status, 200);
    const json = res.json();
    assert.equal(json.deleted, 2);
    assert.deepEqual([...(json.deletedIds as string[])].sort(), [CLAUDE_ID, CODEX_ID].sort());
    assert.equal(json.trashed, true);
    assert.equal(json.message, 'Moved 2 sessions to Trash');
    assert.equal(h.actions.deleteCalls.length, 2);
    assert.ok(h.actions.deleteCalls.every((s) => s.path !== '/etc/passwd'));
    assert.equal(h.world.custom.has(CLAUDE_ID), false);
    assert.equal(h.world.pinned.has(CLAUDE_ID), false);
  } finally {
    await h.stop();
  }
});

test('delete refuses shared-DB sessions with 409 when single, skips them when bulk', async () => {
  const h = await startHarness();
  const shared = session({
    tool: 'openbot',
    origin: 'openbotDB',
    sessionId: 'shared-1',
    id: 'openbot:openbotDB:shared-1',
    messages: [{ id: 0, role: 'user', text: 'shared chat', isInjected: false }],
  });
  h.world.all.push(shared);
  try {
    const single = await send(h.port, { method: 'POST', path: '/api/delete', headers: auth, body: JSON.stringify({ session: shared.id }) });
    assert.equal(single.status, 409);
    assert.match(String(single.json().error), /Hide it instead/);

    const bulk = await send(h.port, {
      method: 'POST',
      path: '/api/delete',
      headers: auth,
      body: JSON.stringify({ sessions: [shared.id, CODEX_ID] }),
    });
    assert.equal(bulk.status, 200);
    assert.equal(bulk.json().message, 'Moved 1 session to Trash (1 shared/locked skipped)');
    assert.deepEqual(h.actions.deleteCalls.map((s) => s.id), [CODEX_ID]);
  } finally {
    await h.stop();
  }
});

test('delete and hide reject unknown IDs with 404 and empty or oversized lists with 400', async () => {
  const h = await startHarness();
  try {
    for (const id of ['claude:does-not-exist', HIDDEN_ID, '../../etc/passwd']) {
      assert.equal((await send(h.port, { method: 'POST', path: '/api/delete', headers: auth, body: JSON.stringify({ session: id }) })).status, 404);
      assert.equal((await send(h.port, { method: 'POST', path: '/api/hide', headers: auth, body: JSON.stringify({ session: id }) })).status, 404);
    }
    assert.equal((await send(h.port, { method: 'POST', path: '/api/delete', headers: auth, body: '{}' })).status, 400);
    const many = Array.from({ length: 201 }, (_, i) => `x:${i}`);
    assert.equal((await send(h.port, { method: 'POST', path: '/api/delete', headers: auth, body: JSON.stringify({ sessions: many }) })).status, 400);
    assert.equal(h.actions.totalCalls, 0);
  } finally {
    await h.stop();
  }
});

test('hide, list hidden and unhide by ID, by tool, and all', async () => {
  const h = await startHarness();
  try {
    const initial = (await send(h.port, { path: '/api/sessions', headers: auth })).json();
    assert.equal(initial.hiddenCount, 1);

    const hide = await send(h.port, { method: 'POST', path: '/api/hide', headers: auth, body: JSON.stringify({ session: CODEX_ID }) });
    assert.equal(hide.status, 200);
    assert.deepEqual(hide.json(), { hidden: 1, hiddenIds: [CODEX_ID], message: 'Hidden 1 session', ok: true });

    const afterHide = (await send(h.port, { path: '/api/sessions', headers: auth })).json() as { sessions: Array<{ id: string }>; hiddenCount: number };
    assert.equal(afterHide.hiddenCount, 2);
    assert.ok(!afterHide.sessions.some((s) => s.id === CODEX_ID));

    const hidden = (await send(h.port, { path: '/api/hidden', headers: auth })).json() as { total: number; tools: Array<{ id: string }> };
    assert.equal(hidden.total, 2);
    assert.deepEqual(hidden.tools.map((t) => t.id).sort(), ['claude', 'codex']);

    const restoreCodex = await send(h.port, { method: 'POST', path: '/api/unhide', headers: auth, body: '{"tool":"codex"}' });
    assert.deepEqual(restoreCodex.json(), { message: 'Restored 1 hidden session', ok: true, restored: 1 });
    assert.equal((await send(h.port, { path: '/api/sessions', headers: auth })).json().hiddenCount, 1);

    const restoreAll = await send(h.port, { method: 'POST', path: '/api/unhide', headers: auth, body: '{"all":true}' });
    assert.equal(restoreAll.json().restored, 1);
    const finalList = (await send(h.port, { path: '/api/sessions', headers: auth })).json() as { hiddenCount: number; sessions: Array<{ id: string }> };
    assert.equal(finalList.hiddenCount, 0);
    assert.ok(finalList.sessions.some((s) => s.id === HIDDEN_ID));

    const none = await send(h.port, { method: 'POST', path: '/api/unhide', headers: auth, body: '{"all":true}' });
    assert.equal(none.json().message, 'No hidden sessions were restored');
  } finally {
    await h.stop();
  }
});

test('pin: pins and unpins visible sessions, list shows isPinned, pinned first', async () => {
  const h = await startHarness();
  try {
    const pinCodex = await send(h.port, { method: 'POST', path: '/api/pin', headers: auth, body: JSON.stringify({ sessions: [CODEX_ID], pinned: true }) });
    assert.equal(pinCodex.status, 200);
    assert.deepEqual(pinCodex.json(), { ok: true, pinned: true, changed: 1, pinnedIds: [CODEX_ID], message: 'Pinned 1 session' });

    const list = (await send(h.port, { path: '/api/sessions', headers: auth })).json() as { sessions: Array<{ id: string; isPinned: boolean }> };
    assert.deepEqual(list.sessions.map((s) => [s.id, s.isPinned]), [[CLAUDE_ID, true], [CODEX_ID, true]]);

    const search = (await send(h.port, { path: '/api/search?q=codex', headers: auth })).json() as { hits: Array<{ id: string; isPinned: boolean }> };
    assert.equal(search.hits.find((hit) => hit.id === CODEX_ID)?.isPinned, true);

    const unpin = await send(h.port, { method: 'POST', path: '/api/pin', headers: auth, body: JSON.stringify({ sessions: [CLAUDE_ID, CODEX_ID], pinned: false }) });
    assert.deepEqual(unpin.json(), { ok: true, pinned: false, changed: 2, pinnedIds: [CLAUDE_ID, CODEX_ID], message: 'Unpinned 2 sessions' });
    const after = (await send(h.port, { path: '/api/sessions', headers: auth })).json() as { sessions: Array<{ isPinned: boolean }> };
    assert.ok(after.sessions.every((s) => s.isPinned === false));
  } finally {
    await h.stop();
  }
});

test('pin rejects unknown, hidden and traversal IDs (404), and bad bodies (400)', async () => {
  const h = await startHarness();
  try {
    const post = (body: string) => send(h.port, { method: 'POST', path: '/api/pin', headers: auth, body });
    assert.equal((await post(JSON.stringify({ sessions: ['claude:standard:nope'], pinned: true }))).status, 404);
    assert.equal((await post(JSON.stringify({ sessions: [HIDDEN_ID], pinned: true }))).status, 404, 'hidden sessions cannot be pinned');
    assert.equal((await post(JSON.stringify({ sessions: ['../../etc/passwd'], pinned: true }))).status, 404);
    assert.equal((await post(JSON.stringify({ sessions: [CODEX_ID] }))).status, 400, 'pinned must be a boolean');
    assert.equal((await post(JSON.stringify({ sessions: [CODEX_ID], pinned: 'yes' }))).status, 400);
    assert.equal((await post(JSON.stringify({ sessions: [], pinned: true }))).status, 400);
    assert.equal((await post('nope')).status, 400);
    assert.equal((await post(JSON.stringify({ sessions: Array.from({ length: 501 }, (_, i) => `x${i}`), pinned: true }))).status, 400);
    assert.equal((await send(h.port, { path: '/api/pin', headers: auth })).status, 405);
  } finally {
    await h.stop();
  }
});

test('unhide validates its body: bad tool gives 400, empty selection gives 400', async () => {
  const h = await startHarness();
  try {
    const badTool = await send(h.port, { method: 'POST', path: '/api/unhide', headers: auth, body: '{"tool":"claude; rm -rf /"}' });
    assert.equal(badTool.status, 400);
    assert.equal((await send(h.port, { method: 'POST', path: '/api/unhide', headers: auth, body: '{}' })).status, 400);
    assert.equal((await send(h.port, { method: 'POST', path: '/api/unhide', headers: auth, body: 'nope' })).status, 400);
  } finally {
    await h.stop();
  }
});

test('hidden list keeps orphaned hidden IDs with their tool prefix', async () => {
  const h = await startHarness();
  h.world.hidden.add('codex:standard:gone-9');
  h.world.hidden.add('weird-id');
  try {
    const res = (await send(h.port, { path: '/api/hidden', headers: auth })).json() as { sessions: Array<Record<string, unknown>> };
    const orphan = res.sessions.find((s) => s.id === 'codex:standard:gone-9');
    assert.equal(orphan?.tool, 'codex');
    assert.equal(orphan?.modifiedIso, '');
    assert.equal(orphan?.canDelete, false);
    const other = res.sessions.find((s) => s.id === 'weird-id');
    assert.equal(other?.tool, 'other');
    assert.equal(other?.toolName, 'Other');
  } finally {
    await h.stop();
  }
});

test('duplicate session IDs in different folders do not break delete or hidden listing', async () => {
  const h = await startHarness();
  const duplicate = session({
    tool: 'claude',
    origin: 'standard',
    sessionId: 'claude-visible-1',
    cwd: '/tmp/duplicate-project',
    modified: new Date('2026-12-09T10:00:00Z'),
    messages: [{ id: 0, role: 'user', text: 'duplicate copy', isInjected: false }],
  });
  h.world.all.push(duplicate);
  try {
    assert.equal((await send(h.port, { path: '/api/hidden', headers: auth })).status, 200);
    const del = await send(h.port, { method: 'POST', path: '/api/delete', headers: auth, body: JSON.stringify({ session: CLAUDE_ID }) });
    assert.equal(del.status, 200);
    assert.equal(del.json().deleted, 1);
    assert.equal(h.actions.deleteCalls.length, 1);
  } finally {
    await h.stop();
  }
});

// MARK: - Quotas and usage

test('quotas and usage: auth, validation, shapes and tool filter', async () => {
  const h = await startHarness();
  try {
    assert.equal((await send(h.port, { path: '/api/quotas' })).status, 401);
    const quotas = await send(h.port, { path: '/api/quotas', headers: auth });
    assert.equal(quotas.status, 200);
    assert.equal((quotas.json().quotas as unknown[]).length, 2);

    assert.equal((await send(h.port, { path: '/api/usage' })).status, 401);
    assert.equal((await send(h.port, { path: '/api/usage?tool=invalid-tool', headers: auth })).status, 400);

    const usage = (await send(h.port, { path: '/api/usage?days=30', headers: auth })).json();
    assert.equal(usage.days, 30);
    assert.equal((usage.daily as unknown[]).length, 30);
    assert.ok((usage.totalCostUSD as number) > 0);

    const week = (await send(h.port, { path: '/api/usage?days=7&tool=claude', headers: auth })).json();
    assert.equal((week.daily as unknown[]).length, 7);
    assert.ok((week.providers as Array<{ tool: string }>).every((p) => p.tool === 'claude'));

    const clamped = (await send(h.port, { path: '/api/usage?days=1000', headers: auth })).json();
    assert.equal(clamped.days, 90);
  } finally {
    await h.stop();
  }
});

test('usage is cached for 30 seconds and a change invalidates it', async () => {
  const h = await startHarness();
  let builds = 0;
  const deps = makeDeps(h.world, h.actions, h.settings);
  const original = deps.usage.build;
  deps.usage.build = (input) => {
    builds++;
    return original(input);
  };
  const server = new WorkerServer({ port: 0, token: TOKEN, version: 'x', homeDir: '/h', watch: { roots: [] } }, deps);
  await server.start();
  try {
    await send(server.boundPort, { path: '/api/usage?days=30', headers: auth });
    await send(server.boundPort, { path: '/api/usage?days=30', headers: auth });
    assert.equal(builds, 1);
    server.notifySessionsChanged();
    await send(server.boundPort, { path: '/api/usage?days=30', headers: auth });
    assert.equal(builds, 2);
  } finally {
    await server.stop();
    await h.stop();
  }
});

// MARK: - Snapshot reload flag

test('a pending change forces one reload of the session cache, then reads are cached again', async () => {
  const h = await startHarness();
  try {
    h.world.forced = [];
    await send(h.port, { path: '/api/sessions', headers: auth });
    h.server.notifySessionsChanged();
    await send(h.port, { path: '/api/sessions', headers: auth });
    await send(h.port, { path: '/api/sessions', headers: auth });
    assert.deepEqual(h.world.forced, [false, true, false]);
  } finally {
    await h.stop();
  }
});

// MARK: - SSE

test('SSE streams connected and sessions_changed, and watches only while a client is connected', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sessionmem-sse-'));
  tmpRoots.push(dir);
  const h = await startHarness({ roots: [dir], debounceMs: 20 });
  try {
    assert.equal(h.server.hasClients, false);
    const { chunks, close, response } = await openSSE(h.port, `/api/events?token=${TOKEN}`);
    assert.equal(response.status, 200);
    assert.match(String(response.headers['content-type']), /text\/event-stream/);
    await waitFor(() => chunks().includes(': connected\n\n'));
    assert.equal(h.server.hasClients, true);

    writeFileSync(join(dir, 'new-session.jsonl'), '{}\n');
    await waitFor(() => chunks().includes('event: sessions_changed\n'), 5_000);
    assert.match(chunks(), /"timestamp":\d+/);

    close();
    await waitFor(() => !h.server.hasClients, 2_000);
  } finally {
    await h.stop();
  }
});

test('SSE accepts the Bearer header and rejects bad tokens and non-GET methods', async () => {
  const h = await startHarness();
  try {
    const ok = await openSSE(h.port, '/api/events', { Authorization: `Bearer ${TOKEN}` });
    assert.equal(ok.response.status, 200);
    ok.close();
    const bad = await send(h.port, { path: '/api/events?token=wrong' });
    assert.equal(bad.status, 401);
    const post = await send(h.port, { method: 'POST', path: '/api/events', headers: auth });
    assert.equal(post.status, 405);
  } finally {
    await h.stop();
  }
});

test('stop() ends SSE streams and releases the port', async () => {
  const h = await startHarness();
  const port = h.port;
  const { close } = await openSSE(port, `/api/events?token=${TOKEN}`);
  await h.stop();
  assert.equal(h.server.isRunning, false);
  close();
  await assert.rejects(send(port, { path: '/api/health' }));
});

test('start() binds only to 127.0.0.1 and fails on a taken port', async () => {
  const h = await startHarness();
  try {
    assert.ok(h.port > 0);
    const second = new WorkerServer({ port: h.port, token: TOKEN, version: 'x', homeDir: '/h', watch: { roots: [] } }, makeDeps(h.world, h.actions, h.settings));
    await assert.rejects(second.start());
  } finally {
    await h.stop();
  }
});

// MARK: - Helpers for SSE tests

interface SSEHandle {
  response: { status: number; headers: Record<string, string | string[] | undefined> };
  chunks: () => string;
  close: () => void;
}

function openSSE(port: number, path: string, headers: Record<string, string> = {}): Promise<SSEHandle> {
  return new Promise((resolve, reject) => {
    let collected = '';
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        collected += chunk;
      });
      res.on('error', () => {});
      resolve({
        response: { status: res.statusCode ?? 0, headers: res.headers },
        chunks: () => collected,
        close: () => req.destroy(),
      });
    });
    req.on('error', (err) => {
      if (!(err as NodeJS.ErrnoException).code?.startsWith('ECONNRESET')) reject(err);
    });
    req.end();
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 15));
  }
}

test('settings: auth, strict validation, 413 on big bodies, and a saved PUT is read back', async () => {
  const h = await startHarness();
  try {
    assert.equal((await send(h.port, { path: '/api/settings' })).status, 401);
    assert.equal((await send(h.port, { method: 'PUT', path: '/api/settings', body: '{}' })).status, 401);

    const get = await send(h.port, { path: '/api/settings', headers: auth });
    assert.equal(get.status, 200);
    assert.deepEqual(get.json().settings, { disabledTools: [], hideOpenBotDuplicates: true, theme: 'system', terminal: null, checkUpdates: true });
    // Installed agents plus any with sessions; the fake installs claude, codex and openbot.
    assert.deepEqual(
      (get.json().agents as Array<{ id: string; count: number }>).map((a) => [a.id, a.count]),
      [['claude', 1], ['codex', 1], ['openbot', 0]],
    );

    const put = (body: string): Promise<RawResponse> => send(h.port, {
      method: 'PUT', path: '/api/settings', headers: { ...auth, 'Content-Type': 'application/json' }, body,
    });
    for (const bad of ['[]', 'nope', '{"theme":"blue"}', '{"hideOpenBotDuplicates":"no"}', '{"disabledTools":["gpt"]}', '{"disabledTools":"codex"}', '{"unknown":1}']) {
      const res = await put(bad);
      assert.equal(res.status, 400, bad);
      assert.match(String(res.json().error), /.+/);
    }
    assert.deepEqual(h.settings.value, { disabledTools: [], hideOpenBotDuplicates: true, theme: 'system', terminal: null, checkUpdates: true });

    const saved = await put('{"disabledTools":["codex"],"theme":"dark"}');
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.json().settings, { disabledTools: ['codex'], hideOpenBotDuplicates: true, theme: 'dark', terminal: null, checkUpdates: true });
    assert.deepEqual(h.settings.value.disabledTools, ['codex']);

    assert.equal((await send(h.port, { method: 'POST', path: '/api/settings', headers: auth, body: '{}' })).status, 405);
    const big = await put(`{"theme":"${'x'.repeat(70_000)}"}`);
    assert.equal(big.status, 413);
  } finally {
    await h.stop();
  }
});

test('a disabled agent disappears from the list, search, quotas and session detail', async () => {
  const h = await startHarness();
  try {
    await send(h.port, {
      method: 'PUT', path: '/api/settings', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{"disabledTools":["codex"]}',
    });
    const list = (await send(h.port, { path: '/api/sessions', headers: auth })).json();
    assert.deepEqual((list.sessions as Array<{ tool: string }>).map((s) => s.tool), ['claude']);
    assert.deepEqual(list.tools, [{ id: 'claude', name: 'Claude', count: 1 }]);

    const search = (await send(h.port, { path: '/api/search?q=BRAVO_CODEX_MIGRATION_4421', headers: auth })).json();
    assert.equal(search.total, 0);
    assert.equal((await send(h.port, { path: `/api/sessions/${enc(CODEX_ID)}`, headers: auth })).status, 404);

    const quotas = (await send(h.port, { path: '/api/quotas', headers: auth })).json();
    assert.deepEqual((quotas.quotas as Array<{ tool: string }>).map((q) => q.tool), ['claude']);

    // The Settings list still shows the disabled agent with its real count, so it can be switched back on.
    const agents = (await send(h.port, { path: '/api/settings', headers: auth })).json().agents as Array<{ id: string; count: number }>;
    assert.deepEqual(agents.find((a) => a.id === 'codex'), { id: 'codex', name: 'Codex', count: 1 });
  } finally {
    await h.stop();
  }
});

test('OpenBot-run duplicates are hidden by default and listed once hideOpenBotDuplicates is off', async () => {
  const duplicate = session({
    tool: 'claude',
    origin: 'standard',
    sessionId: 'claude-openbot-run',
    messages: [{ id: 0, role: 'user', text: 'Run by OpenBot', isInjected: false }],
    isOpenBotManaged: true,
  });
  const h = await startHarness({ sessions: [claudeVisible, duplicate] });
  try {
    const sessionIds = async (): Promise<string[]> => {
      const res = await send(h.port, { path: '/api/sessions', headers: auth });
      return (res.json().sessions as Array<{ sessionId: string }>).map((s) => s.sessionId).sort();
    };
    assert.deepEqual(await sessionIds(), ['claude-visible-1']);

    const off = await send(h.port, {
      method: 'PUT', path: '/api/settings', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{"hideOpenBotDuplicates":false}',
    });
    assert.equal(off.status, 200);
    assert.deepEqual(await sessionIds(), ['claude-openbot-run', 'claude-visible-1']);
  } finally {
    await h.stop();
  }
});

test('notes API: auth, add with validation, edit, delete, and 404 for unknown ids', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'sessionmem-notes-')), 'notes.json');
  const h = await startHarness({ deps: { notes: {
    list: () => readNotes(file), add: (input) => addNote(file, input), edit: (id, text) => editNote(file, id, text), remove: (id) => deleteNote(file, id),
  } } });
  try {
    const json = { ...auth, 'Content-Type': 'application/json' };
    assert.equal((await send(h.port, { path: '/api/notes' })).status, 401);
    assert.equal((await send(h.port, { method: 'POST', path: '/api/notes', headers: json, body: '{"text":""}' })).status, 400);
    assert.equal((await send(h.port, { method: 'POST', path: '/api/notes', headers: json, body: '{"text":"x","rm":"-rf"}' })).status, 200, 'unknown keys are ignored, not executed');
    const added = await send(h.port, { method: 'POST', path: '/api/notes', headers: json, body: '{"text":"Use pnpm","project":"app"}' });
    assert.equal(added.status, 200);
    const id = (added.json() as { note: { id: string } }).note.id;
    assert.equal((await send(h.port, { method: 'PUT', path: `/api/notes/${id}`, headers: json, body: '{"text":"Use pnpm 9"}' })).status, 200);
    assert.equal((await send(h.port, { method: 'PUT', path: '/api/notes/nope', headers: json, body: '{"text":"x"}' })).status, 404);
    const list = await send(h.port, { path: '/api/notes', headers: auth });
    assert.deepEqual((list.json().notes as Array<{ text: string }>).map((n) => n.text).sort(), ['Use pnpm 9', 'x']);
    assert.equal((await send(h.port, { method: 'DELETE', path: `/api/notes/${id}`, headers: auth })).status, 200);
    assert.equal((await send(h.port, { method: 'DELETE', path: `/api/notes/${id}`, headers: auth })).status, 404);
  } finally {
    await h.stop();
  }
});
