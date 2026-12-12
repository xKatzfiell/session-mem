// MCP protocol, list/search/read, budget and include_tools checks
// (mcpServerProtocolSearchReadAndBudget, mcpPerMessageCapPreferencesAndToolOverride,
// mcpInitializeInstructionsAndGlobalRuleInstaller, mcpSessionsReadIncludeToolsAcrossAgents,
// hiddenSessionsAreExcludedFromUIAndAllMCPToolsImmediately, mcpOneCallListPreviewAndSearchContext).
// Sessions are in-memory fakes: the readers are not part of this module.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { DISTANT_PAST, type AITool, type Message, type Session } from '../src/models.ts';
import {
  EMPTY_MCP_TITLES,
  McpServer,
  SERVER_INSTRUCTIONS,
  runStdio,
  type McpDeps,
  type McpPreferences,
  type McpTitles,
  type McpToolActivity,
} from '../src/mcp.ts';
import { SearchIndex } from '../src/search-index.ts';

const HOME = '/Users/dev';

function msg(id: number, role: string, text: string, isInjected = false): Message {
  return { id, role, text, isInjected };
}

function sess(
  sessionId: string,
  messages: Message[],
  over: Partial<Session> = {},
): Session {
  const tool: AITool = over.tool ?? 'claude';
  const origin = over.origin ?? 'standard';
  return {
    id: `${tool}:${origin}:${sessionId}`,
    sessionId,
    tool,
    origin,
    path: `/fixtures/${sessionId}.jsonl`,
    cwd: '/Users/dev/SessionMem',
    messages,
    modified: new Date('2026-12-10T10:00:00Z'),
    nativeTitle: null,
    title: 'Untitled',
    visibleMessageCount: messages.filter((m) => !m.isInjected).length,
    injectedMessageCount: messages.filter((m) => m.isInjected).length,
    isOpenBotManaged: false,
    ...over,
  };
}

interface Fixture {
  sessions: Session[];
  titles?: Partial<McpTitles>;
  prefs?: Partial<McpPreferences>;
  activity?: Record<string, McpToolActivity[]>;
  ttlMs?: number;
}

function makeServer(f: Fixture) {
  let loads = 0;
  const titles: McpTitles = { ...EMPTY_MCP_TITLES, ...f.titles };
  const prefs: McpPreferences = {
    disabledTools: new Set(),
    hideOpenBotDuplicates: false,
    mcpPerMessageMaxChars: 6_000,
    mcpMaxChars: 16_000,
    ...f.prefs,
  };
  const deps: McpDeps = {
    homeDir: HOME,
    loadSessions: async () => {
      loads += 1;
      return f.sessions;
    },
    loadTitles: async () => titles,
    preferences: async () => prefs,
    toolActivity: (s) => f.activity?.[s.sessionId] ?? [],
  };
  const server = new McpServer(deps, { cacheTtlMs: f.ttlMs ?? 60_000 });
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<string> => {
    const raw = await server.handleRawLine(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    );
    assert.ok(raw, 'tools/call must answer');
    const result = JSON.parse(raw).result;
    return result.content[0].text as string;
  };
  return { server, call, titles, prefs, loads: () => loads };
}

const claudeSession = sess('sess-abcdef1234', [
  msg(0, 'user', '<openbot_saved_memories>hidden</openbot_saved_memories>', true),
  msg(1, 'user', 'Fix SQLite WAL read-only bug'),
  msg(2, 'assistant', 'Added immutable=1 URI fallback for closed WAL databases.'),
  msg(3, 'user', 'Now add unit tests for WAL checkpointing'),
  msg(4, 'assistant', 'Added closed and live WAL tests and verified 20/20 pass.'),
], { cwd: '/Users/dev/SessionMem', modified: new Date('2026-12-10T10:00:00Z') });

test('protocol: initialize negotiates the version, notifications get no reply, tools/list has the 4 tools', async () => {
  const { server } = makeServer({ sessions: [] });
  const init = JSON.parse((await server.handleRawLine(
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","clientInfo":{"name":"t","version":"1"}}}',
  ))!);
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.equal(init.result.serverInfo.name, 'sessionmem');
  assert.equal(init.result.capabilities.tools.listChanged, false);
  assert.equal(init.result.instructions, SERVER_INSTRUCTIONS);

  const fallback = JSON.parse((await server.handleRawLine(
    '{"jsonrpc":"2.0","id":2,"method":"initialize","params":{"protocolVersion":"1999-01-01"}}',
  ))!);
  assert.equal(fallback.result.protocolVersion, '2025-03-26');

  assert.equal(await server.handleRawLine('{"jsonrpc":"2.0","method":"notifications/initialized"}'), null);

  const list = JSON.parse((await server.handleRawLine('{"jsonrpc":"2.0","id":3,"method":"tools/list"}'))!);
  assert.deepEqual(list.result.tools.map((t: { name: string }) => t.name), [
    'sessions_list', 'sessions_search', 'sessions_read', 'notes',
  ]);
  const read = list.result.tools.find((t: { name: string }) => t.name === 'sessions_read');
  assert.deepEqual(read.inputSchema.required, ['session_id']);
  assert.deepEqual(read.inputSchema.properties.include_tools.enum, ['none', 'errors', 'summary']);
});

test('protocol: parse errors, missing method, unknown method and unknown tool', async () => {
  const { server, call } = makeServer({ sessions: [] });
  assert.equal(JSON.parse((await server.handleRawLine('{not json}'))!).error.code, -32700);
  assert.equal(JSON.parse((await server.handleRawLine('[1,2]'))!).error.code, -32700);
  assert.equal(JSON.parse((await server.handleRawLine('{"jsonrpc":"2.0","id":7}'))!).error.code, -32600);
  assert.equal(await server.handleRawLine('{"jsonrpc":"2.0","params":{}}'), null);
  const unknown = JSON.parse((await server.handleRawLine('{"jsonrpc":"2.0","id":8,"method":"nope"}'))!);
  assert.equal(unknown.error.code, -32601);
  assert.equal(unknown.error.message, 'Method not found: nope');
  assert.equal(await call('bogus'), 'Unknown tool: bogus');
  assert.deepEqual(JSON.parse((await server.handleRawLine('{"jsonrpc":"2.0","id":9,"method":"ping"}'))!).result, {});
});

test('sessions_list shows custom title, pinned badge, composite id and the date format', async () => {
  const { call, titles } = makeServer({
    sessions: [claudeSession],
    titles: { custom: new Map([[claudeSession.id, 'SQLite WAL Fix']]), pinned: new Set([claudeSession.id]) },
  });
  const text = await call('sessions_list', { project: 'sessionmem', pinned_only: true });
  assert.ok(text.includes('SQLite WAL Fix [pinned]'));
  assert.ok(text.includes('claude:standard:sess-abcdef1234'));
  // Local wall time plus offset, timezone-independent: the regex shape, and the instant round-trips.
  const stamp = /\| ~\/SessionMem \| (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d) \| 4 msgs/.exec(text)?.[1];
  assert.ok(stamp, `no local-offset timestamp in: ${text}`);
  assert.equal(Date.parse(stamp), claudeSession.modified.getTime());
  assert.ok(text.startsWith('Sessions: showing 1 of 1'));
  assert.ok(titles.pinned.has(claudeSession.id));
});

test('sessions_list: agent filter errors, empty results and the 1-call preview', async () => {
  const { call } = makeServer({ sessions: [claudeSession] });
  assert.equal(
    await call('sessions_list', { tool: 'nope' }),
    "Unknown agent 'nope'. Valid agents: claude, codex, gemini, openbot, copilot, opencode, qwen, ollama, cursor, pi, hermes, goose.",
  );
  assert.equal(await call('sessions_list', { tool: 'codex' }), 'No matching sessions found.');

  const preview = await call('sessions_list', { tool: 'claude', limit: 1, preview_messages: 2 });
  assert.ok(preview.includes('  [#2 user] Now add unit tests for WAL checkpointing'));
  assert.ok(preview.includes('  [#3 assistant] Added closed and live WAL tests and verified 20/20 pass.'));
  assert.ok(!preview.includes('openbot_saved_memories'));
});

test('built-in defaults: sessions_list 8 rows, sessions_search 5 hits, sessions_read 8 messages', async () => {
  const many = Array.from({ length: 10 }, (_, i) => sess(`many-${i}`, [
    msg(0, 'user', 'token question'), msg(1, 'assistant', 'token answer'),
  ]));
  const { call } = makeServer({ sessions: many });
  assert.ok((await call('sessions_list', {})).startsWith('Sessions: showing 8 of 10'));
  assert.ok((await call('sessions_search', { query: 'token' })).startsWith("Search 'token': showing 5 of 10"));
  const long = sess('long-defaults-1', Array.from({ length: 10 }, (_, i) => msg(i, 'user', `turn ${i}`)));
  const read = await makeServer({ sessions: [long] }).call('sessions_read', { session_id: 'long-defaults-1' });
  assert.ok(read.includes('Messages: #2..#9 of 10'));
});

test('sessions_list hides disabled agents and OpenBot duplicates', async () => {
  const codex = sess('cx-1', [msg(0, 'user', 'hello')], { tool: 'codex', cwd: '' });
  const obDup = sess('ob-dup', [msg(0, 'user', 'dup')], { tool: 'openbot', isOpenBotManaged: true, modified: DISTANT_PAST });
  const { call } = makeServer({
    sessions: [claudeSession, codex, obDup],
    prefs: { disabledTools: new Set<AITool>(['codex']), hideOpenBotDuplicates: true },
  });
  const text = await call('sessions_list', {});
  assert.ok(text.includes('showing 1 of 1'));
  assert.ok(!text.includes('cx-1'));
  assert.ok(!text.includes('ob-dup'));
});

test('a preference change applies to the next call without waiting for the session cache to expire', async () => {
  const codex = sess('cx-2', [msg(0, 'user', 'hello')], { tool: 'codex', cwd: '' });
  const { call, prefs } = makeServer({ sessions: [claudeSession, codex], ttlMs: 60_000 });
  assert.ok((await call('sessions_list', {})).includes('cx-2'));
  (prefs.disabledTools as Set<AITool>).add('codex');
  assert.ok(!(await call('sessions_list', {})).includes('cx-2'));
});

test('sessions_search: multi-word AND match, #N snippet index, char count', async () => {
  const { call } = makeServer({ sessions: [claudeSession] });
  const text = await call('sessions_search', { query: 'immutable fallback' });
  assert.ok(text.includes('#1 (assistant) [56 chars]'));
  assert.ok(text.includes('immutable=1'));
  // No session has both words, so the OR fallback finds the one with "immutable".
  const fallback = await call('sessions_search', { query: 'immutable kubernetes' });
  assert.ok(fallback.includes('OR fallback, ranked by terms matched'));
  assert.ok(fallback.includes('[matched 1 of 2 terms]'));
  assert.equal(await call('sessions_search', {}), "Missing required parameter 'query'.");
});

test('sessions_search: context_messages inlines the matched turn with neighbours', async () => {
  const { call } = makeServer({ sessions: [claudeSession] });
  const text = await call('sessions_search', { query: 'immutable', context_messages: 1 });
  assert.ok(text.includes('  [#0 user] Fix SQLite WAL read-only bug'));
  assert.ok(text.includes('  [#1 assistant] Added immutable=1 URI fallback'));
  assert.ok(text.includes('  [#2 user] Now add unit tests'));
});

test('sessions_search snippet is a window around the first hit with ellipses', async () => {
  const long = `${'x '.repeat(200)}needle here ${'y '.repeat(200)}`;
  const s = sess('long-1', [msg(0, 'assistant', long)]);
  const { call } = makeServer({ sessions: [s] });
  const text = await call('sessions_search', { query: 'needle' });
  const matchLine = text.split('\n').find((l) => l.startsWith('  match:'))!;
  // Window starts 50 chars before the hit, so the snippet opens with an ellipsis and filler words.
  assert.ok(matchLine.includes('#0 (assistant) ['));
  assert.ok(matchLine.includes(': …x x '));
  assert.ok(matchLine.includes('needle here'));
  assert.ok(matchLine.endsWith('…'));
});

test('sessions_read: an ambiguous raw id or prefix errors and names the full ids; a full id still reads', async () => {
  const a = sess('dup-session-1', [msg(0, 'user', 'first copy')], { id: 'claude:standard:dup-session-1' });
  const b = sess('dup-session-1', [msg(0, 'user', 'second copy')], { id: 'claude:standard:dup-session-1#0badf00d' });
  const { call } = makeServer({ sessions: [a, b] });
  const raw = await call('sessions_read', { session_id: 'dup-session-1' });
  assert.ok(raw.startsWith("Ambiguous session 'dup-session-1' matches 2 sessions:"), raw);
  assert.ok(raw.includes('claude:standard:dup-session-1#0badf00d'));
  assert.ok((await call('sessions_read', { session_id: 'dup-sess' })).startsWith("Ambiguous session 'dup-sess'"));
  assert.ok((await call('sessions_read', { session_id: 'claude:standard:dup-session-1#0badf00d' })).includes('second copy'));
  assert.ok((await call('sessions_read', { session_id: 'claude:standard:dup-session-1' })).includes('first copy'));
});

test('empty sessions (no visible messages) are hidden from sessions_list and sessions_search but readable by id', async () => {
  const empty = sess('empty-sess-0001', [msg(0, 'user', '<openbot_context>only context</openbot_context>', true)], {
    title: 'Context only',
  });
  const { call } = makeServer({ sessions: [claudeSession, empty] });
  assert.ok(!(await call('sessions_list', { limit: 25 })).includes('empty-sess-0001'));
  // OR fallback may still match other sessions on one term; the empty session itself must never appear.
  assert.ok(!(await call('sessions_search', { query: 'context only' })).includes('empty-sess-0001'));
  const read = await call('sessions_read', { session_id: 'empty-sess-0001', include_injected: true });
  assert.ok(read.includes('only context'));
});

test('sessions_read: prefix id, injected context stripped, around_message and Pagination', async () => {
  const { call } = makeServer({ sessions: [claudeSession] });
  const text = await call('sessions_read', { session_id: 'sess-abcdef', around_message: 1, limit: 2 });
  assert.ok(text.includes('Fix SQLite WAL read-only bug'));
  assert.ok(!text.includes('openbot_saved_memories'));
  assert.ok(text.includes('Pagination:'));
  assert.ok(text.includes('Title: Untitled'));
  assert.ok(text.includes('Messages: #0..#1 of 4'));

  assert.equal(await call('sessions_read', { session_id: 'nope' }),
    "Session not found: 'nope'. Call sessions_list or sessions_search first.");
});

test('sessions_read: include_injected returns the wrapper and labels it system', async () => {
  const { call } = makeServer({ sessions: [claudeSession] });
  const text = await call('sessions_read', { session_id: claudeSession.id, include_injected: true });
  assert.ok(text.includes('[#0 user/system]'));
  assert.ok(text.includes('(including system)'));
});

const longBody = `${'A'.repeat(5_500)}TAIL_MARKER_END`;
const hugeBody = `${'B'.repeat(60_000)}HUGE_END_NEVER_SHOWN`;
const budgetSession = sess('long-session-1234', [
  msg(0, 'user', 'Show full report'),
  msg(1, 'assistant', longBody),
  msg(2, 'assistant', hugeBody),
]);

test('per-message cap truncates with the exact ratio and a hint, outline shows sizes only', async () => {
  const { call } = makeServer({
    sessions: [budgetSession],
    prefs: { mcpPerMessageMaxChars: 3_000, mcpMaxChars: 12_000 },
  });
  const truncated = await call('sessions_read', { session_id: 'long-session-1234', mode: 'head', offset: 0, limit: 2 });
  assert.ok(truncated.includes('truncated 3000/5515 chars'));
  assert.ok(!truncated.includes('TAIL_MARKER_END'));

  const outline = await call('sessions_read', { session_id: 'long-session-1234', mode: 'outline' });
  assert.ok(outline.includes('[outline]'));
  assert.ok(outline.includes('#1 assistant | 5515 chars'));
  assert.ok(outline.includes('#2 assistant | 60020 chars'));
  assert.ok(!outline.includes('TAIL_MARKER_END'));
  assert.ok(!outline.includes('HUGE_END_NEVER_SHOWN'));

  const search = await call('sessions_search', { query: 'TAIL_MARKER_END' });
  assert.ok(search.includes('#1 (assistant) [5515 chars]'));
});

test('per_message_max_chars=0 returns the full message, and the 48000 ceiling caps max_chars', async () => {
  const { call } = makeServer({
    sessions: [budgetSession],
    prefs: { mcpPerMessageMaxChars: 3_000, mcpMaxChars: 12_000 },
  });
  const override = await call('sessions_read', {
    session_id: 'long-session-1234', around_message: 1, limit: 1, per_message_max_chars: 0,
  });
  assert.ok(!override.includes('truncated'));
  assert.ok(override.includes('TAIL_MARKER_END'));

  const ceiling = await call('sessions_read', {
    session_id: 'long-session-1234', around_message: 2, limit: 1, per_message_max_chars: 0, max_chars: 500_000,
  });
  assert.ok(ceiling.includes('[budget reached 48000 chars]'));
  assert.ok(!ceiling.includes('HUGE_END_NEVER_SHOWN'));
});

test('a user preference larger than the message shows the full text without an override', async () => {
  const { call } = makeServer({
    sessions: [budgetSession],
    prefs: { mcpPerMessageMaxChars: 8_000, mcpMaxChars: 12_000 },
  });
  const text = await call('sessions_read', { session_id: 'long-session-1234', around_message: 1, limit: 1 });
  assert.ok(!text.includes('truncated'));
  assert.ok(text.includes('TAIL_MARKER_END'));
});

const toolSession = sess('tool-1111', [
  msg(0, 'user', 'Run tests and fix build'),
  msg(1, 'assistant', 'Running the tests now.'),
  msg(2, 'user', 'Build failed at App.ts:12'),
  msg(3, 'assistant', 'Fixed the compile error and tests pass.'),
]);
const toolActivity: Record<string, McpToolActivity[]> = {
  'tool-1111': [
    { anchorMessageIndex: 1, isError: false, formattedLine: '[tool] Read: Sources/App.ts' },
    { anchorMessageIndex: 1, isError: true, formattedLine: '[tool ERROR] Bash: npm test -> Build failed at App.ts:12' },
  ],
};

test('include_tools: none hides tool events, errors shows only failures, summary shows all', async () => {
  const { call } = makeServer({ sessions: [toolSession], activity: toolActivity });
  const none = await call('sessions_read', { session_id: 'tool-1111' });
  assert.ok(!none.includes('[tool'));

  const errors = await call('sessions_read', { session_id: 'tool-1111', include_tools: 'errors' });
  assert.ok(errors.includes('[tool ERROR] Bash: npm test -> Build failed at App.ts:12'));
  assert.ok(!errors.includes('Read: Sources/App.ts'));
  assert.ok(errors.includes('Tools (errors): 1 shown-scope event(s) (1 error(s) / 2 total calls)'));

  const summary = await call('sessions_read', { session_id: 'tool-1111', include_tools: 'summary' });
  assert.ok(summary.includes('  [tool] Read: Sources/App.ts'));
  assert.ok(summary.includes('  [tool ERROR] Bash: npm test'));

  const outline = await call('sessions_read', { session_id: 'tool-1111', mode: 'outline', include_tools: 'errors' });
  assert.ok(outline.includes('#1 assistant | 22 chars (~6 tok) | 1 tool(s), 1 err'));
  assert.ok(outline.includes('Error turns: #1'));
});

test('include_tools: true is the same as summary', async () => {
  const { call } = makeServer({ sessions: [toolSession], activity: toolActivity });
  const text = await call('sessions_read', { session_id: 'tool-1111', include_tools: true });
  assert.ok(text.includes('  [tool] Read: Sources/App.ts'));
});

test('hidden sessions are excluded from list, search and read immediately, and restored on unhide', async () => {
  const hiddenSession = sess('ob-hide', [msg(0, 'user', 'Secret noisy token sink')], { tool: 'openbot' });
  const keep = sess('ob-keep', [msg(0, 'user', 'Keep this A4 thread')], { tool: 'openbot' });
  const hidden = new Set<string>();
  const { call } = makeServer({ sessions: [keep, hiddenSession], titles: { hidden }, ttlMs: 60_000 });

  assert.ok((await call('sessions_list', {})).includes('ob-hide'));
  assert.ok((await call('sessions_search', { query: 'token sink' })).includes('ob-hide'));

  // Same server, cache still warm: hide must take effect without waiting for the TTL.
  hidden.add(hiddenSession.id);
  assert.ok(!(await call('sessions_list', {})).includes('ob-hide'));
  assert.ok((await call('sessions_search', { query: 'token sink' })).startsWith("No sessions matched 'token sink'."));
  assert.ok((await call('sessions_read', { session_id: 'ob-hide' })).startsWith("Session not found: 'ob-hide'."));

  hidden.delete(hiddenSession.id);
  assert.ok((await call('sessions_list', {})).includes('ob-hide'));
});

test('the session cache is reused within the TTL and reloaded after it expires', async () => {
  const { call, loads } = makeServer({ sessions: [claudeSession], ttlMs: 60_000 });
  await call('sessions_list', {});
  await call('sessions_list', {});
  assert.equal(loads(), 1);

  const short = makeServer({ sessions: [claudeSession], ttlMs: 0 });
  await short.call('sessions_list', {});
  await short.call('sessions_list', {});
  assert.equal(short.loads(), 2);
});

test('instructions point agents at outline mode and the list/search tools', () => {
  assert.ok(SERVER_INSTRUCTIONS.includes('sessions_list'));
  assert.ok(SERVER_INSTRUCTIONS.includes('sessions_search'));
  assert.ok(SERVER_INSTRUCTIONS.includes('outline'));
});

test('composite id and raw sessionId resolve; a prefix shorter than 6 chars does not', async () => {
  const { call } = makeServer({ sessions: [claudeSession] });
  assert.ok((await call('sessions_read', { session_id: 'sess-' })).startsWith("Session not found: 'sess-'."));
  assert.ok((await call('sessions_read', { session_id: 'sess-abcdef' })).includes('ID: claude:standard:sess-abcdef1234'));
  assert.ok((await call('sessions_read', { session_id: 'sess-abcdef1234' })).includes('ID: claude:standard:sess-abcdef1234'));
});

test('stdio loop answers each line in order, skips blanks and notifications, and handles a last line without newline', async () => {
  const { server } = makeServer({ sessions: [claudeSession] });
  const input = Readable.from([
    '{"jsonrpc":"2.0","id":1,"method":"ping"}\n\n',
    '{"jsonrpc":"2.0","method":"notifications/initialized"}\r\n',
    '{"jsonrpc":"2.0","id":2,"method":"tools/list"}',
  ]);
  const written: string[] = [];
  await runStdio(server, input, { write: (chunk) => written.push(chunk) });
  assert.equal(written.length, 2);
  assert.equal(JSON.parse(written[0]).id, 1);
  assert.equal(JSON.parse(written[1]).id, 2);
  assert.ok(written.every((w) => w.endsWith('\n')));
});

// since/until: local-time date or datetime on Session.modified (the only time a session has).
// Expected instants use local constructors, so the assertions hold in any zone.
function at(y: number, mo: number, d: number, h = 0, mi = 0, s = 0): Date {
  return new Date(y, mo - 1, d, h, mi, s);
}

function timeFixture() {
  const mk = (id: string, modified: Date, tool: AITool = 'claude') => sess(id, [msg(0, 'user', 'hello world')], { modified, tool });
  return [
    mk('before-day', at(2026, 12, 10, 23, 59, 59)),
    mk('day-start', at(2026, 12, 11, 0, 0, 0)),
    mk('day-end', at(2026, 12, 11, 23, 59, 59)),
    mk('next-day', at(2026, 12, 12, 0, 0, 0)),
  ];
}

async function listedIds(server: McpServer, args: Record<string, unknown>): Promise<string[]> {
  const raw = await server.handleRawLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sessions_list', arguments: { limit: 50, ...args } } }));
  const text = JSON.parse(raw!).result.content[0].text as string;
  return [...text.matchAll(/^- [^:\s]+:[^:\s]+:(\S+) \|/gm)].map((m) => m[1]).sort();
}

test('since/until: date-only covers whole local days, end-exclusive at the next midnight', async () => {
  const { server } = makeServer({ sessions: timeFixture() });
  assert.deepEqual(await listedIds(server, { since: '2026-12-11', until: '2026-12-11' }), ['day-end', 'day-start']);
  assert.deepEqual(await listedIds(server, { since: '2026-12-11' }), ['day-end', 'day-start', 'next-day']);
  assert.deepEqual(await listedIds(server, { until: '2026-12-10' }), ['before-day']);
});

test('since/until: datetime at minute precision; until covers its whole minute', async () => {
  const sessions = [
    sess('m-0159', [msg(0, 'user', 'x')], { modified: at(2026, 12, 11, 1, 59, 59) }),
    sess('m-0200', [msg(0, 'user', 'x')], { modified: at(2026, 12, 11, 2, 0, 0) }),
    sess('m-0200-30', [msg(0, 'user', 'x')], { modified: at(2026, 12, 11, 2, 0, 30) }),
    sess('m-0201', [msg(0, 'user', 'x')], { modified: at(2026, 12, 11, 2, 1, 0) }),
  ];
  const { server } = makeServer({ sessions });
  assert.deepEqual(await listedIds(server, { since: '2026-12-11T02:00', until: '2026-12-11T02:00' }), ['m-0200', 'm-0200-30']);
  assert.deepEqual(await listedIds(server, { since: '2026-12-11T02:00:30' }), ['m-0200-30', 'm-0201']);
});

test('since/until: explicit offset is an exact instant; overlap is judged on last activity (boundaries inclusive at since)', async () => {
  const sessions = [sess('edge', [msg(0, 'user', 'x')], { modified: at(2026, 12, 11, 2, 0, 0) })];
  const { server } = makeServer({ sessions });
  // Same instant written as UTC, so the local-time reading and the offset reading must agree.
  const utc = at(2026, 12, 11, 2, 0, 0).toISOString();
  assert.deepEqual(await listedIds(server, { since: utc }), ['edge']);
  assert.deepEqual(await listedIds(server, { until: utc }), ['edge']);
  assert.deepEqual(await listedIds(server, { until: at(2026, 12, 11, 1, 59, 59).toISOString() }), []);
  assert.deepEqual(await listedIds(server, { since: '2026-12-11T02:00:00.001' }), []);
  assert.deepEqual(await listedIds(server, { since: '2026-12-11T02:00' }), ['edge']);
});

test('since/until: invalid input is a clear tool error', async () => {
  const { server } = makeServer({ sessions: timeFixture() });
  const err = async (args: Record<string, unknown>) => {
    const raw = await server.handleRawLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sessions_search', arguments: { query: 'hello', ...args } } }));
    return JSON.parse(raw!).result;
  };
  for (const bad of ['2026-02-30', '2026-12-11T25:00', '2026-12-11T02:60', 'yesterday', '20261211', '2026-12-11 02:00', '2026-12-11T02:00+5', '', 5, null]) {
    const r = await err({ since: bad });
    assert.equal(r.isError, true, `since ${JSON.stringify(bad)} must be rejected`);
    assert.match(r.content[0].text, /^Invalid 'since': use a local ISO date or datetime/);
  }
  const untilBad = await err({ until: '2026-13-01' });
  assert.equal(untilBad.isError, true);
  assert.match(untilBad.content[0].text, /^Invalid 'until'/);
  const reversed = await err({ since: '2026-12-12', until: '2026-12-11' });
  assert.equal(reversed.isError, true);
  assert.match(reversed.content[0].text, /earlier than 'until'/);
  // Tool-level error for list too, not just search.
  const raw = await server.handleRawLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'sessions_list', arguments: { since: 'nope' } } }));
  assert.equal(JSON.parse(raw!).result.isError, true);
});

test('since/until combine with the tool filter in list and search', async () => {
  const sessions = [
    ...timeFixture(),
    sess('codex-in', [msg(0, 'user', 'hello world')], { tool: 'codex', modified: at(2026, 12, 11, 10) }),
    sess('codex-out', [msg(0, 'user', 'hello world')], { tool: 'codex', modified: at(2026, 12, 9, 10) }),
  ];
  const { server, call } = makeServer({ sessions });
  assert.deepEqual(await listedIds(server, { tool: 'codex', since: '2026-12-11' }), ['codex-in']);
  assert.deepEqual(await listedIds(server, { tool: 'claude', since: '2026-12-11', until: '2026-12-11' }), ['day-end', 'day-start']);
  const hits = await call('sessions_search', { query: 'hello', tool: 'codex', since: '2026-12-11', until: '2026-12-11' });
  assert.ok(hits.includes('- codex:standard:codex-in |'), hits);
  assert.ok(!hits.includes('codex-out'), hits);
  assert.ok(!hits.includes('claude:standard:day-start'), 'tool filter still applies');
});

test('since/until: no filter args keeps the old behaviour; tools/list schema stays small', async () => {
  const { server } = makeServer({ sessions: timeFixture() });
  assert.equal((await listedIds(server, {})).length, 4);
  const list = JSON.parse((await server.handleRawLine('{"jsonrpc":"2.0","id":9,"method":"tools/list"}'))!);
  assert.ok(JSON.stringify(list.result.tools).length < 2500);
  assert.ok(list.result.tools[0].inputSchema.properties.since);
  assert.ok(list.result.tools[1].inputSchema.properties.until);
});

test('sessions_search: stopwords are dropped, so a natural-language question still finds the session', async () => {
  const { call } = makeServer({ sessions: [claudeSession] });
  const text = await call('sessions_search', { query: 'what did we add to the immutable fallback' });
  assert.ok(text.includes('#1 (assistant) [56 chars]'), text);
});

test('sessions_search: a title hit outranks a body-only hit, with and without the index', async () => {
  const body = sess('body-only', [msg(0, 'user', 'zebra zebra zebra zebra zebra')], { title: 'Notes' });
  const title = sess('title-hit', [msg(0, 'user', 'unrelated text')], { title: 'Zebra plan' });
  const { call } = makeServer({ sessions: [body, title] });
  const text = await call('sessions_search', { query: 'zebra' });
  assert.ok(text.indexOf('title-hit') < text.indexOf('body-only'), text);
});

test('sessions_search: Turkish dotless and dotted i fold both ways', async () => {
  const turkish = sess('tr-1', [msg(0, 'user', 'Ekran tasarımı')], { title: 'Işık planı' });
  const { call } = makeServer({ sessions: [turkish] });
  assert.ok((await call('sessions_search', { query: 'IŞIK' })).includes('tr-1'));
  assert.ok((await call('sessions_search', { query: 'isik' })).includes('tr-1'));
});

test('sessions_search: suffixed Turkish words find the stem, with the index and in memory alike', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'search-tr-'));
  const logo = sess('logo-1', [msg(0, 'user', 'Ekran görüntüsünü ekledik')], { title: 'SessionMem logo promptu' });
  const files = sess('files-1', [msg(0, 'user', 'Dosyaların listesi')], { title: 'dosya düzeni' });
  const sessions = [logo, files];
  const deps = (search?: McpDeps['search']): McpDeps => ({
    homeDir: HOME,
    loadSessions: async () => sessions,
    loadTitles: async () => EMPTY_MCP_TITLES,
    preferences: async () => ({
      disabledTools: new Set(),
      hideOpenBotDuplicates: false,
      mcpPerMessageMaxChars: 6_000,
      mcpMaxChars: 16_000,
    }),
    search,
  });
  const indexed = new SearchIndex(join(dir, 'search-v3.sqlite'));
  const call = async (server: McpServer, query: string): Promise<string> => {
    const raw = await server.handleRawLine(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sessions_search', arguments: { query } },
    }));
    return (JSON.parse(raw ?? '{}') as { result: { content: Array<{ text: string }> } }).result.content[0].text;
  };
  try {
    for (const [query, expected] of [['claude ile en son logoyu ne yaptık', 'logo-1'], ['dosyaları', 'files-1']] as const) {
      const memory = await call(new McpServer(deps()), query);
      assert.ok(memory.includes(expected), `in memory: ${memory}`);
      assert.equal(await call(new McpServer(deps(indexed)), query), memory, `indexed: ${query}`);
    }
  } finally {
    indexed.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sessions_search: an empty result names up to 3 closest titles, under 300 chars', async () => {
  const sessions = [
    sess('a1', [msg(0, 'user', 'x')], { title: 'Logo redesign for claude' }),
    sess('a2', [msg(0, 'user', 'x')], { title: 'Logo export' }),
    sess('a3', [msg(0, 'user', 'x')], { title: 'Database migration' }),
    sess('a4', [msg(0, 'user', 'x')], { title: 'Kubernetes notes' }),
  ];
  const { call } = makeServer({ sessions });
  // No codex session exists, so the tool filter empties the result; the closest titles still come from all sessions.
  const text = await call('sessions_search', { query: 'logo', tool: 'codex' });
  assert.ok(text.startsWith("No sessions matched 'logo'."), text);
  assert.ok(text.endsWith(' Closest: "Logo redesign for claude", "Logo export", "Database migration"'), text);
  assert.ok(text.length < 300, `length ${text.length}`);
});

/** One sessions_search call on a fresh server; `search` is the FTS index, or undefined for the in-memory scan. */
async function searchText(sessions: Session[], args: Record<string, unknown>, search?: SearchIndex): Promise<string> {
  const server = new McpServer({
    homeDir: HOME,
    loadSessions: async () => sessions,
    loadTitles: async () => EMPTY_MCP_TITLES,
    preferences: async () => ({ disabledTools: new Set(), hideOpenBotDuplicates: false, mcpPerMessageMaxChars: 6_000, mcpMaxChars: 16_000 }),
    search,
  });
  const raw = await server.handleRawLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sessions_search', arguments: args } }));
  return (JSON.parse(raw ?? '{}') as { result: { content: Array<{ text: string }> } }).result.content[0].text;
}

/** The first hit line ("- id | tool | ...") of a sessions_search result. */
function firstHit(text: string): string {
  return text.split('\n').find((line) => line.startsWith('- ')) ?? '';
}

/** Runs `fn` on the same sessions through the in-memory scan and through a fresh index. */
async function bothPaths(sessions: Session[], fn: (search: SearchIndex | undefined, label: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'search-both-'));
  const index = new SearchIndex(join(dir, 'search.sqlite'));
  try {
    await fn(undefined, 'memory');
    await fn(index, 'index');
  } finally {
    index.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('sessions_search: a named agent is a tool filter, not a search word; with a tool arg the name is a word', async () => {
  const sessions = [
    sess('a-1', [msg(0, 'user', 'logo review notes')], { title: 'Logo review' }),
    sess('b-2', [msg(0, 'user', 'claude logo review notes')], { tool: 'codex', title: 'Codex chat' }),
  ];
  await bothPaths(sessions, async (search, label) => {
    const filtered = await searchText(sessions, { query: 'claude logo' }, search);
    assert.ok(filtered.includes("(agent: claude)"), `${label}: ${filtered}`);
    assert.ok(filtered.includes('a-1') && !filtered.includes('b-2'), `${label}: ${filtered}`);

    const explicit = await searchText(sessions, { query: 'claude logo', tool: 'codex' }, search);
    assert.ok(explicit.includes('b-2') && !explicit.includes('a-1'), `${label}: ${explicit}`);
    assert.ok(!explicit.includes('(agent:'), `${label}: ${explicit}`);

    const lone = await searchText(sessions, { query: 'claude' }, search);
    assert.ok(lone.includes('b-2') && !lone.includes('(agent:'), `${label}: ${lone}`);
  });
});

test('sessions_search: two-term queries still need every term when some session has them all', async () => {
  const sessions = [
    sess('p-1', [msg(0, 'user', 'zebra kubernetes')]),
    sess('q-1', [msg(0, 'user', 'zebra only')]),
  ];
  await bothPaths(sessions, async (search, label) => {
    const text = await searchText(sessions, { query: 'zebra kubernetes' }, search);
    assert.ok(text.includes('p-1') && !text.includes('q-1'), `${label}: ${text}`);
    assert.ok(!text.includes('OR fallback') && !text.includes('ranked'), `${label}: ${text}`);
  });
});

test('sessions_search: the logo question finds the logo session first, and both paths agree', async () => {
  const sessions = [
    sess('n-1', [msg(0, 'user', 'claude ile test yaptık')], { title: 'Notes one' }),
    sess('n-2', [msg(0, 'user', 'claude yaptık hakkında notlar')], { title: 'Notes two' }),
    sess('n-3', [msg(0, 'user', 'claude ile yaptık')], { title: 'Notes three' }),
    sess('logo', [msg(0, 'user', 'Ekran görüntüsünü ekledik')], { title: 'SessionMem logo promptu' }),
    sess('codex-1', [msg(0, 'user', 'claude logo yaptık')], { tool: 'codex', title: 'Codex talk' }),
  ];
  const query = 'claude ile en son logoyu ne yaptık';
  const texts: string[] = [];
  await bothPaths(sessions, async (search, label) => {
    const text = await searchText(sessions, { query }, search);
    texts.push(text);
    assert.ok(text.includes('(agent: claude)'), `${label}: ${text}`);
    assert.ok(!text.includes('codex-1'), `${label}: ${text}`);
    assert.match(firstHit(text), /claude:standard:logo /, `${label}: ${text}`);
  });
  // Ties among equal matches are broken by different (bm25 vs approximate) scores, so compare the header and the set.
  const headerOf = (text: string): string => text.split('\n')[0] ?? '';
  const hitsOf = (text: string): string[] => text.split('\n').filter((line) => line.startsWith('- ')).sort();
  assert.equal(headerOf(texts[1]), headerOf(texts[0]), 'same header');
  assert.deepEqual(hitsOf(texts[1]), hitsOf(texts[0]), 'same sessions');
});

test('sessions_search: a prefix hit ("Logout") does not outrank a whole-word hit ("logo")', async () => {
  const sessions = [
    sess('out', [msg(0, 'user', 'signing off for the day')], { title: 'Logout from Katzfiell project' }),
    sess('exact', [msg(0, 'user', 'the logo is ready')], { title: 'Icon work' }),
  ];
  await bothPaths(sessions, async (search, label) => {
    const text = await searchText(sessions, { query: 'logo' }, search);
    assert.match(firstHit(text), /exact/, `${label}: ${text}`);
    assert.ok(text.includes('out'), `${label}: ${text}`);
  });
});

test('sessions_search: a term of 2 chars or fewer matches whole words only ("ci" is not "cilt")', async () => {
  const sessions = [
    sess('cilt-1', [msg(0, 'user', 'cilt bakimi notes')], { title: 'Skin notes' }),
    sess('ci-1', [msg(0, 'user', 'the ci pipeline notes')], { title: 'Build notes' }),
  ];
  await bothPaths(sessions, async (search, label) => {
    const text = await searchText(sessions, { query: 'ci' }, search);
    assert.ok(text.includes('ci-1') && !text.includes('cilt-1'), `${label}: ${text}`);
  });
});

test('sessions_search: English suffixes match the stem ("failures" finds "failure"; "failed" finds "failure" and "failing")', async () => {
  const sessions = [
    sess('f-1', [msg(0, 'user', 'the build failed twice')], { title: 'Build' }),
    sess('f-2', [msg(0, 'user', 'a failure in the cache')], { title: 'Cache' }),
    sess('f-3', [msg(0, 'user', 'nothing relevant')], { title: 'Other' }),
    sess('f-4', [msg(0, 'user', 'two failing jobs and some failures')], { title: 'Jobs' }),
  ];
  await bothPaths(sessions, async (search, label) => {
    const plural = await searchText(sessions, { query: 'failures' }, search);
    assert.ok(plural.includes('f-2') && plural.includes('f-4') && !plural.includes('f-3'), `${label}: ${plural}`);
    const past = await searchText(sessions, { query: 'failed' }, search);
    assert.ok(past.includes('f-1') && past.includes('f-2') && past.includes('f-4') && !past.includes('f-3'), `${label}: ${past}`);
  });
});

test('sessions_search: "how did we fix the windows ci failures" ranks the CI session above "Fix mission spec numbers"', async () => {
  const sessions = [
    sess('mission', [msg(0, 'user', 'numbers for the spec')], { title: 'Fix mission spec numbers' }),
    sess('ci', [msg(0, 'user', 'the windows ci build had failures, fixed the runner')], { title: 'Windows CI fix' }),
    sess('other', [msg(0, 'user', 'ci for linux only')], { title: 'Linux CI' }),
    ...Array.from({ length: 5 }, (_, i) => sess(`pad-${i}`, [msg(0, 'user', `unrelated text ${i}`)], { title: `Pad ${i}` })),
  ];
  await bothPaths(sessions, async (search, label) => {
    const text = await searchText(sessions, { query: 'how did we fix the windows ci failures' }, search);
    assert.match(firstHit(text), /:ci /, `${label}: ${text}`);
    assert.ok(text.indexOf(':ci ') < text.indexOf(':mission '), `${label}: ${text}`);
  });
});

test('token stats: each call reports characters sent and the visible transcript text it covered', async () => {
  const calls: Array<[string, number, number]> = [];
  const server = new McpServer({
    homeDir: HOME,
    loadSessions: async () => [claudeSession],
    loadTitles: async () => EMPTY_MCP_TITLES,
    preferences: async () => ({ disabledTools: new Set(), hideOpenBotDuplicates: false, mcpPerMessageMaxChars: 6_000, mcpMaxChars: 16_000 }),
    recordCall: (tool, sent, covered) => calls.push([tool, sent, covered]),
  });
  const visible = claudeSession.messages.filter((m) => !m.isInjected).reduce((n, m) => n + m.text.length, 0);
  await server.handleRawLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sessions_list', arguments: {} } }));
  await server.handleRawLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'sessions_read', arguments: { session_id: 'nope' } } }));
  assert.equal(calls.length, 1, 'errors are not counted');
  assert.equal(calls[0]![0], 'sessions_list');
  assert.ok(calls[0]![1] > 0);
  assert.equal(calls[0]![2], visible);
});
