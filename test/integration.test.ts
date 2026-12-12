// Reader-driven acceptance tests:
// real readers, real MCP server and real worker deps (cli.ts mcpDepsFor/workerDepsFor) over fixtures in
// a temp home. The live ~/.claude, ~/.codex and agent databases are never read.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mcpDepsFor, workerDepsFor } from '../src/cli.ts';
import { McpServer } from '../src/mcp.ts';
import { WorkerServer } from '../src/worker.ts';
import { paths, sessionLocations, type PlatformContext } from '../src/platform.ts';
import { TitleStore, emptyTitleFile, setHidden, unhideAll, writeTitleFile } from '../src/titles.ts';
import { loadAll } from '../src/sessions.ts';
import { AI_TOOLS, type AITool } from '../src/models.ts';

const TOKEN = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

/** A temp home laid out like a macOS user; every agent path resolves under it. */
function fixtureHome(): { ctx: PlatformContext; home: string; track: <T extends { close(): void }>(s: T) => T; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'sm-integration-'));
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

function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, 'utf8');
}

function writeTitles(ctx: PlatformContext, edit: (file: ReturnType<typeof emptyTitleFile>) => void): void {
  const file = emptyTitleFile();
  edit(file);
  writeTitleFile(paths(ctx).titlesPath, file);
}

/** Creates an OpenBot projection DB (shared, non-deletable) at its macOS location. */
function openbotDB(ctx: PlatformContext, schema: string): void {
  const dbPath = join(ctx.homeDir, 'Library', 'Application Support', 'OpenBot', 'openbot.db');
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(schema);
  db.close();
}

/** MCP over the real settings.json in the temp support dir; `hideOpenBotDuplicates` is written when given. */
function mcpServer(fx: ReturnType<typeof fixtureHome>, hideOpenBotDuplicates?: boolean): McpServer {
  if (hideOpenBotDuplicates !== undefined) {
    mkdirSync(paths(fx.ctx).supportDir, { recursive: true });
    writeFileSync(paths(fx.ctx).settingsPath, JSON.stringify({ hideOpenBotDuplicates }));
  }
  return fx.track(new McpServer(mcpDepsFor(fx.ctx)));
}

/** Sends one JSON-RPC request, returns the parsed response (null for notifications). */
async function rpc(server: McpServer, payload: Record<string, unknown>): Promise<Record<string, any> | null> {
  const raw = await server.handleRawLine(JSON.stringify(payload));
  return raw === null ? null : JSON.parse(raw) as Record<string, any>;
}

/** Calls a tool and returns its first text block. */
async function toolText(server: McpServer, name: string, args: Record<string, unknown>): Promise<string> {
  const response = await rpc(server, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const text = response?.result?.content?.[0]?.text;
  assert.equal(typeof text, 'string', `no text result for ${name}: ${JSON.stringify(response)}`);
  return text as string;
}

const CLAUDE_SESSION = `{"type":"user","cwd":"/Users/dev/SessionMem","message":{"content":"<openbot_saved_memories>hidden</openbot_saved_memories>\\nFix SQLite WAL read-only bug"}}
{"type":"assistant","message":{"content":"Added immutable=1 URI fallback for closed WAL databases."}}
{"type":"user","message":{"content":"Now add unit tests for WAL checkpointing"}}
{"type":"assistant","message":{"content":"Added closed and live WAL tests and verified 20/20 pass."}}
`;

test('mcpServerProtocolSearchReadAndBudget: initialize, tools/list, pinned list, AND search and read with injected context stripped', async () => {
  const fx = fixtureHome();
  try {
    write(join(fx.home, '.claude', 'projects', 'proj-a', 'sess-abcdef1234.jsonl'), CLAUDE_SESSION);
    writeTitles(fx.ctx, (file) => {
      file.custom.set('claude:standard:sess-abcdef1234', 'SQLite WAL Fix');
      file.pinned.add('claude:standard:sess-abcdef1234');
    });
    // The injected "<openbot_saved_memories>" prefix marks this Claude session as OpenBot-managed; the
    // The duplicate filter is turned off here, so the line stays visible too.
    const server = mcpServer(fx, false);

    const init = await rpc(server, {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test', version: '1' } },
    });
    assert.equal(init?.result?.protocolVersion, '2025-03-26');
    assert.equal(await server.handleRawLine('{"jsonrpc":"2.0","method":"notifications/initialized"}'), null);

    const list = await rpc(server, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.deepEqual((list?.result?.tools as Array<{ name: string }>).map((t) => t.name), ['sessions_list', 'sessions_search', 'sessions_read', 'notes']);

    const pinned = await toolText(server, 'sessions_list', { project: 'SessionMem', pinned_only: true });
    assert.match(pinned, /SQLite WAL Fix \[pinned\]/);
    assert.match(pinned, /claude:standard:sess-abcdef1234/);

    const search = await toolText(server, 'sessions_search', { query: 'immutable fallback' });
    assert.match(search, /#1 \(assistant\)/);
    assert.match(search, /immutable=1/);

    const read = await toolText(server, 'sessions_read', { session_id: 'sess-abcdef', around_message: 1, limit: 2 });
    assert.match(read, /Fix SQLite WAL read-only bug/);
    assert.doesNotMatch(read, /openbot_saved_memories/);
    assert.match(read, /Pagination:/);
  } finally {
    fx.cleanup();
  }
});

test('mcpOneCallListPreviewAndSearchContext: list previews and search context, and the preview cap flags truncation', async () => {
  const fx = fixtureHome();
  try {
    const longTail = `${'Z'.repeat(1_500)}LONG_TAIL_END`;
    write(join(fx.home, '.claude', 'projects', 'proj', 'recent-claude-9999.jsonl'), `{"type":"user","cwd":"/Users/dev/SessionMem","message":{"content":"MCP ne demek?"}}
{"type":"assistant","cwd":"/Users/dev/SessionMem","message":{"content":"Model Context Protocol connects agents to tools."}}
{"type":"user","cwd":"/Users/dev/SessionMem","message":{"content":"Nasil baglanacagim?"}}
{"type":"assistant","cwd":"/Users/dev/SessionMem","message":{"content":"Open /mcp menu and reconnect sessionmem. ${longTail}"}}
`);
    const server = mcpServer(fx);

    const plain = await toolText(server, 'sessions_list', { tool: 'claude', limit: 1 });
    assert.match(plain, /recent-claude-9999/);
    assert.doesNotMatch(plain, /Nasil baglanacagim\?/);

    const preview = await toolText(server, 'sessions_list', { tool: 'claude', limit: 1, preview_messages: 4, preview_max_chars: 1600 });
    assert.match(preview, /\[#0 user\] MCP ne demek\?/);
    assert.match(preview, /\[#2 user\] Nasil baglanacagim\?/);
    assert.match(preview, /\[#3 assistant\] Open \/mcp menu and reconnect sessionmem\./);
    assert.match(preview, /\[truncated /);

    const context = await toolText(server, 'sessions_search', { query: 'Nasil baglanacagim', limit: 1, context_messages: 1 });
    assert.match(context, /\[#1 assistant\] Model Context Protocol connects agents to tools\./);
    assert.match(context, /\[#2 user\] Nasil baglanacagim\?/);
    assert.match(context, /\[#3 assistant\] Open \/mcp menu and reconnect sessionmem\./);
  } finally {
    fx.cleanup();
  }
});

test('mcpSessionsReadIncludeToolsAcrossAgents: include_tools works across Claude, Codex, Antigravity and OpenBot', async () => {
  const fx = fixtureHome();
  try {
    write(join(fx.home, '.claude', 'projects', 'proj', 'claude-tool-1111.jsonl'), `{"type":"user","cwd":"/Users/dev/App","message":{"content":"Run tests and fix build"}}
{"type":"assistant","cwd":"/Users/dev/App","message":{"content":[{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"Sources/App.ts"}},{"type":"tool_use","id":"t2","name":"Bash","input":{"command":"npm test"}}]}}
{"type":"user","cwd":"/Users/dev/App","message":{"content":[{"type":"tool_result","tool_use_id":"t1","is_error":false,"content":"class App {}"},{"type":"tool_result","tool_use_id":"t2","is_error":true,"content":"error: Build failed at App.ts:12"}]}}
{"type":"assistant","cwd":"/Users/dev/App","message":{"content":[{"type":"text","text":"Fixed the compile error and tests pass."}]}}
`);
    write(join(fx.home, '.codex', 'sessions', '2026', '12', '10', 'rollout-codex-tool-2222.jsonl'), `{"type":"session_meta","payload":{"id":"codex-tool-2222","cwd":"/Users/dev/App"}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Check lint"}]}}
{"type":"response_item","payload":{"type":"function_call","call_id":"c1","name":"shell","arguments":"{\\"command\\":\\"eslint\\"}"}}
{"type":"response_item","payload":{"type":"function_call_output","call_id":"c1","output":"Command exited with code 1: line_length violation"}}
{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Found one lint violation."}]}}
`);
    const logs = join(fx.home, '.gemini', 'antigravity', 'brain', 'ag-tool-3333', '.system_generated', 'logs');
    write(join(fx.home, '.gemini', 'antigravity', 'conversations', 'ag-tool-3333.db'), '');
    write(join(logs, 'transcript_full.jsonl'), `{"step_index":0,"type":"USER_INPUT","content":"<USER_REQUEST>Build release</USER_REQUEST>"}
{"step_index":1,"type":"PLANNER_RESPONSE","content":"","tool_calls":[{"name":"run_command","args":{"CommandLine":"npm run build"}}]}
{"step_index":2,"type":"GENERIC","content":"Command exited with code 1","error":"missing module"}
{"step_index":3,"type":"PLANNER_RESPONSE","content":"Fixed module cache and built release."}
`);
    openbotDB(fx.ctx, `
      CREATE TABLE projection_agents (agent_id TEXT, agent_json TEXT);
      CREATE TABLE projection_threads (thread_id TEXT, agent_id TEXT, title TEXT, updated_at TEXT);
      CREATE TABLE projection_thread_messages (thread_id TEXT, created_at TEXT, ordinal INTEGER, author TEXT, item_type TEXT, message_json TEXT);
      INSERT INTO projection_agents VALUES ('a1', '{"workspacePath":"/Users/dev/App"}');
      INSERT INTO projection_threads VALUES ('ob-tool-4444', 'a1', 'OpenBot Test', '2026-12-10T10:00:00Z');
      INSERT INTO projection_thread_messages VALUES ('ob-tool-4444', '2026-12-10T10:00:01Z', 1, 'user', NULL, '{"text":"Check paper draft"}');
      INSERT INTO projection_thread_messages VALUES ('ob-tool-4444', '2026-12-10T10:00:02Z', 2, 'assistant', 'commentary', '{"text":"Inspecting draft word count"}');
      INSERT INTO projection_thread_messages VALUES ('ob-tool-4444', '2026-12-10T10:00:03Z', 3, 'system', 'no-answer-notice', '{"text":"Model timed out"}');
      INSERT INTO projection_thread_messages VALUES ('ob-tool-4444', '2026-12-10T10:00:04Z', 4, 'assistant', 'final_answer', '{"text":"Word count is 1143."}');
    `);
    const server = mcpServer(fx);
    const read = (args: Record<string, unknown>) => toolText(server, 'sessions_read', args);

    // Claude: default hides tools; "errors" shows only the failed Bash; "summary" shows Read and Bash.
    assert.doesNotMatch(await read({ session_id: 'claude-tool-1111' }), /\[tool/);
    const claudeErrors = await read({ session_id: 'claude-tool-1111', include_tools: 'errors' });
    assert.match(claudeErrors, /\[tool ERROR\] Bash: npm test/);
    assert.match(claudeErrors, /Build failed at App\.ts:12/);
    assert.doesNotMatch(claudeErrors, /Read: Sources\/App\.ts/);
    const claudeSummary = await read({ session_id: 'claude-tool-1111', include_tools: 'summary' });
    assert.match(claudeSummary, /\[tool\] Read: Sources\/App\.ts/);
    assert.match(claudeSummary, /\[tool ERROR\] Bash: npm test/);
    assert.match(await read({ session_id: 'claude-tool-1111', mode: 'outline', include_tools: 'errors' }), /Error turns: #0/);

    const codex = await read({ session_id: 'codex-tool-2222', include_tools: 'errors' });
    assert.match(codex, /\[tool ERROR\] shell: eslint/);
    assert.match(codex, /line_length violation/);

    const antigravity = await read({ session_id: 'ag-tool-3333', include_tools: 'errors' });
    assert.match(antigravity, /\[tool ERROR\] run_command: npm run build/);
    assert.match(antigravity, /missing module/);

    const openbot = await read({ session_id: 'ob-tool-4444', include_tools: 'summary' });
    assert.match(openbot, /\[tool\] commentary -> Inspecting draft word count/);
    assert.match(openbot, /\[tool ERROR\] no-answer-notice -> Model timed out/);
  } finally {
    fx.cleanup();
  }
});

test('antigravityJSONLAndProtobufReadersExtractFullTranscripts: sessions_search and read by sessions_read (JSONL and protobuf)', async () => {
  const fx = fixtureHome();
  try {
    const agDir = join(fx.home, '.gemini', 'antigravity');
    const logs = join(agDir, 'brain', 'conv-jsonl', '.system_generated', 'logs');
    write(join(agDir, 'conversations', 'conv-jsonl.db'), '');
    write(join(logs, 'transcript_full.jsonl'), `{"step_index":0,"type":"SYSTEM_MESSAGE","content":"<SYSTEM_MESSAGE>hidden system prompt</SYSTEM_MESSAGE>"}
{"step_index":1,"type":"USER_INPUT","content":"<USER_REQUEST>\\nAnalyze the Obsidian vault logs\\n</USER_REQUEST>\\n<ADDITIONAL_METADATA>The current local time is: 2026-12-10</ADDITIONAL_METADATA>"}
{"step_index":2,"type":"PLANNER_RESPONSE","content":"","thinking":"checking files","tool_calls":[{"name":"read_file"}]}
{"step_index":3,"type":"GENERIC","content":"raw tool output noise"}
{"step_index":4,"type":"PLANNER_RESPONSE","content":"I inspected the Obsidian vault and found 30 recorded decisions."}
`);

    // Protobuf fallback: a `steps` table with step_type 14 (user) and 15 (assistant / thinking).
    const pbPath = join(agDir, 'conversations', 'conv-pb.db');
    const db = new DatabaseSync(pbPath);
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB);');
    const insert = db.prepare('INSERT INTO steps VALUES (?, ?, ?)');
    insert.run(0, 14, protobufField(19, protobufField(2, Buffer.from('Protobuf fallback user prompt', 'utf8'))));
    insert.run(1, 15, protobufField(20, protobufField(3, Buffer.from('internal thinking only', 'utf8'))));
    insert.run(2, 15, protobufField(20, protobufField(1, Buffer.from('Decoded assistant answer from protobuf', 'utf8'))));
    db.close();

    const server = mcpServer(fx);
    const search = await rpc(server, {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sessions_search', arguments: { query: '30 recorded decisions' } },
    });
    const searchText = JSON.stringify(search);
    assert.match(searchText, /conv-jsonl/);
    assert.match(searchText, /#1 \(assistant\)/);

    const readPb = await toolText(server, 'sessions_read', { session_id: 'conv-pb' });
    assert.match(readPb, /Protobuf fallback user prompt/);
    assert.match(readPb, /Decoded assistant answer from protobuf/);
  } finally {
    fx.cleanup();
  }
});

/** Protobuf length-delimited field: tag varint (field << 3 | 2), length varint, payload. */
function protobufField(fieldNumber: number, payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from(varint((fieldNumber << 3) | 2)), Buffer.from(varint(payload.length)), payload]);
}

function varint(value: number): number[] {
  const out: number[] = [];
  let v = value;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
}

test('hiddenSessionsAreExcludedFromUIAndAllMCPToolsImmediately: OpenBot threads vanish from MCP list, search and read immediately, and unhide restores them', async () => {
  const fx = fixtureHome();
  try {
    openbotDB(fx.ctx, `
      CREATE TABLE projection_agents (agent_id TEXT, agent_json TEXT);
      CREATE TABLE projection_threads (thread_id TEXT, agent_id TEXT, title TEXT, updated_at TEXT);
      CREATE TABLE projection_thread_messages (thread_id TEXT, created_at TEXT, ordinal INTEGER, author TEXT, item_type TEXT, message_json TEXT);
      INSERT INTO projection_agents VALUES ('a1', '{"workspacePath":"/Users/dev/Homework"}');
      INSERT INTO projection_threads VALUES ('ob-keep', 'a1', 'A4 Assignment', '2026-12-10T10:00:00Z');
      INSERT INTO projection_threads VALUES ('ob-hide', 'a1', 'Noisy Draft', '2026-12-10T11:00:00Z');
      INSERT INTO projection_thread_messages VALUES ('ob-keep', '2026-12-10T10:00:01Z', 1, 'user', NULL, '{"text":"Keep this A4 thread"}');
      INSERT INTO projection_thread_messages VALUES ('ob-hide', '2026-12-10T11:00:01Z', 1, 'user', NULL, '{"text":"Secret noisy token sink"}');
    `);
    const server = mcpServer(fx);
    const hideId = 'openbot:openbotDB:ob-hide';

    const before = await toolText(server, 'sessions_list', {});
    assert.match(before, /ob-keep/);
    assert.match(before, /ob-hide/);

    const titlesPath = paths(fx.ctx).titlesPath;
    const store = new TitleStore(titlesPath);
    store.togglePin(hideId);
    assert.equal(store.isPinned(hideId), true);
    setHidden(true, [hideId], titlesPath);
    assert.equal(new TitleStore(titlesPath).isPinned(hideId), false);

    // The hidden state is read fresh on every call, so it applies before the 12s list cache expires.
    const afterList = await toolText(server, 'sessions_list', {});
    assert.match(afterList, /ob-keep/);
    assert.doesNotMatch(afterList, /ob-hide/);
    assert.doesNotMatch(await toolText(server, 'sessions_search', { query: 'token sink' }), /ob-hide/);
    assert.match(await toolText(server, 'sessions_read', { session_id: 'ob-hide' }), /Session not found/);

    assert.equal(unhideAll(titlesPath), 1);
    assert.match(await toolText(server, 'sessions_list', {}), /ob-hide/);
  } finally {
    fx.cleanup();
  }
});

// MARK: - Worker over real readers

function claudeTelemetryFixture(): string {
  return `{"type":"user","timestamp":"2026-12-10T10:00:00Z","cwd":"/tmp/demo-project","isMeta":false,"message":{"content":"Investigate GAMMA_VISIBLE_7733 in auth layer"}}
{"type":"assistant","timestamp":"2026-12-10T10:00:42Z","message":{"model":"claude-sonnet-4-20250514","usage":{"input_tokens":1200,"output_tokens":450,"cache_read_input_tokens":300,"cache_creation_input_tokens":100},"content":[{"type":"text","text":"Verified token checks and DNS rebinding protections."}]}}
{"type":"system","subtype":"turn_duration","durationMs":42000}
{"type":"ai-title","aiTitle":"Original Claude Title","sessionId":"claude-visible-1"}
`;
}

interface WorkerHarness {
  port: number;
  stop(): Promise<void>;
  get(path: string, auth?: boolean): Promise<{ status: number; json: Record<string, any> }>;
}

async function startWorker(fx: ReturnType<typeof fixtureHome>): Promise<WorkerHarness> {
  const server = new WorkerServer(
    { port: 0, token: TOKEN, version: 'test', homeDir: fx.home, watch: { roots: [] } },
    workerDepsFor(fx.ctx),
  );
  await server.start();
  const port = server.boundPort;
  return {
    port,
    stop: () => server.stop(),
    async get(path, auth = true) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        headers: auth ? { Authorization: `Bearer ${TOKEN}` } : {},
      });
      return { status: response.status, json: (await response.json().catch(() => ({}))) as Record<string, any> };
    },
  };
}

function seedWorkerFixtures(fx: ReturnType<typeof fixtureHome>): void {
  write(join(fx.home, '.claude', 'projects', 'demo-project', 'claude-visible-1.jsonl'), claudeTelemetryFixture());
  write(join(fx.home, '.claude', 'projects', 'demo-project', 'claude-hidden-3.jsonl'),
    `{"type":"user","timestamp":"2026-12-10T09:00:00Z","cwd":"/tmp/secret-project","isMeta":false,"message":{"content":"Do not leak GAMMA_HIDDEN_CONFIDENTIAL_7733"}}
{"type":"assistant","timestamp":"2026-12-10T09:00:10Z","message":{"content":[{"type":"text","text":"Kept hidden."}]}}
`);
  write(join(fx.home, '.codex', 'sessions', '2026', '12', '10', 'rollout-codex-visible-2.jsonl'),
    `{"type":"session_meta","payload":{"id":"codex-visible-2","cwd":"/tmp/codex-project"}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Review CODEX_VISIBLE_PHRASE"}]}}
{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Codex migration steps ready."}]}}
`);
  write(join(fx.home, '.codex', 'session_index.jsonl'), '{"id":"codex-visible-2","thread_name":"Codex Migration"}\n');
  writeTitles(fx.ctx, (file) => {
    file.custom.set('claude:standard:claude-visible-1', 'Visible Custom Title');
    file.pinned.add('claude:standard:claude-visible-1');
    file.hidden.add('claude:standard:claude-hidden-3');
  });
}

test('workerSessionsSearchAndDetailRespectTitlesHiddenAndTelemetry: list, search and detail respect titles, hidden sessions and telemetry', async () => {
  const fx = fixtureHome();
  const worker = await startWorker(fx);
  try {
    seedWorkerFixtures(fx);
    const list = await worker.get('/api/sessions');
    assert.equal(list.status, 200);
    const sessions = list.json.sessions as Array<Record<string, any>>;
    const ids = sessions.map((s) => s.id);
    assert.equal(sessions.length, 2);
    assert.ok(ids.includes('claude:standard:claude-visible-1'));
    assert.ok(ids.includes('codex:standard:codex-visible-2'));
    assert.ok(!ids.includes('claude:standard:claude-hidden-3'));
    assert.equal(sessions[0]?.id, 'claude:standard:claude-visible-1');
    assert.equal(sessions[0]?.title, 'Visible Custom Title');
    assert.equal(sessions[0]?.isPinned, true);
    const counts = new Map((list.json.tools as Array<{ id: string; count: number }>).map((t) => [t.id, t.count]));
    assert.equal(counts.get('claude'), 1);
    assert.equal(counts.get('codex'), 1);

    const codexOnly = await worker.get('/api/sessions?tool=codex');
    assert.deepEqual((codexOnly.json.sessions as Array<{ id: string }>).map((s) => s.id), ['codex:standard:codex-visible-2']);

    const search = await worker.get('/api/search?q=GAMMA_VISIBLE_7733');
    assert.equal(search.status, 200);
    const hits = search.json.hits as Array<Record<string, any>>;
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.id, 'claude:standard:claude-visible-1');
    assert.equal(hits[0]?.title, 'Visible Custom Title');
    assert.equal(hits[0]?.matchedIndex, 0);
    assert.match(String(hits[0]?.snippet), /GAMMA_VISIBLE_7733/);

    const hiddenSearch = await worker.get('/api/search?q=GAMMA_HIDDEN_CONFIDENTIAL_7733');
    assert.equal((hiddenSearch.json.hits as unknown[]).length, 0);

    const detail = await worker.get(`/api/sessions/${encodeURIComponent('claude:standard:claude-visible-1')}`);
    assert.equal(detail.status, 200);
    const session = detail.json.session as Record<string, any>;
    assert.equal(session.id, 'claude:standard:claude-visible-1');
    assert.equal(session.title, 'Visible Custom Title');
    assert.equal(session.messages.length, 2);
    assert.match(session.messages[0].text, /GAMMA_VISIBLE_7733/);
    assert.match(session.telemetry.model, /claude-sonnet-4/);
    assert.equal(session.telemetry.totalTokens, 2_050);
    assert.equal(session.telemetry.formattedDuration, '42s');
    assert.match(session.telemetry.tokenBreakdown, /Input:/);
    assert.ok(session.telemetry.formattedCost.length > 0);
  } finally {
    await worker.stop();
    fx.cleanup();
  }
});

test('workerUsageAnalyticsEndpointAndBuilder and workerUsageToolFilterReturnsOnlyThatAgentsProviders: auth, tool filter validation, 30 and 7 daily buckets and per-tool providers', async () => {
  const fx = fixtureHome();
  const worker = await startWorker(fx);
  try {
    seedWorkerFixtures(fx);
    assert.equal((await worker.get('/api/usage', false)).status, 401);
    assert.equal((await worker.get('/api/usage?tool=invalid-tool')).status, 400);

    const usage = await worker.get('/api/usage?days=30');
    assert.equal(usage.status, 200);
    const json = usage.json;
    assert.equal(json.days, 30);
    assert.ok(json.totalSessions >= 2);
    assert.ok(json.totalCostUSD > 0);
    assert.ok(json.tokensWithoutCacheReads > 0);
    assert.ok(json.processedTokensWithCacheReads >= json.tokensWithoutCacheReads);
    assert.ok(json.cacheHitRatePercent > 0);
    assert.ok((json.providers as Array<{ tool: string }>).some((p) => p.tool === 'claude'));
    assert.equal((json.daily as unknown[]).length, 30);

    const claudeOnly = await worker.get('/api/usage?days=7&tool=claude');
    assert.equal(claudeOnly.status, 200);
    assert.equal((claudeOnly.json.daily as unknown[]).length, 7);
    const claudeProviders = claudeOnly.json.providers as Array<{ tool: string }>;
    assert.ok(claudeProviders.length > 0);
    assert.ok(claudeProviders.every((p) => p.tool === 'claude'));

    const codex = await worker.get('/api/usage?days=30&tool=codex');
    assert.equal(codex.status, 200);
    assert.ok((codex.json.providers as Array<{ tool: string }>).every((p) => p.tool !== 'claude'));
  } finally {
    await worker.stop();
    fx.cleanup();
  }
});

test('loadAll merges every reader, sorts newest first, and an empty home yields no sessions', () => {
  const fx = fixtureHome();
  try {
    assert.deepEqual(loadAll(sessionLocations(fx.ctx)), []);
    seedWorkerFixtures(fx);
    const all = loadAll(sessionLocations(fx.ctx));
    assert.ok(all.length >= 3);
    for (let i = 1; i < all.length; i++) {
      assert.ok(all[i - 1]!.modified.getTime() >= all[i]!.modified.getTime());
    }
    const tools = new Set<AITool>(all.map((s) => s.tool));
    assert.ok(tools.has('claude') && tools.has('codex'));
    assert.ok(AI_TOOLS.length === 12);
  } finally {
    fx.cleanup();
  }
});

test('loadAll gives a copied session file a unique id: the newest keeps the composite id', () => {
  const fx = fixtureHome();
  try {
    const older = join(fx.home, '.claude', 'projects', 'proj-a', 'feb18ae5.jsonl');
    const newer = join(fx.home, '.claude', 'projects', 'proj-b', 'feb18ae5.jsonl');
    const line = (text: string) => `{"type":"user","cwd":"/Users/dev/A","message":{"content":"${text}"}}\n`;
    write(older, line('copy in project A'));
    write(newer, line('copy in project B'));
    utimesSync(older, new Date('2026-12-01T10:00:00Z'), new Date('2026-12-01T10:00:00Z'));
    utimesSync(newer, new Date('2026-12-10T10:00:00Z'), new Date('2026-12-10T10:00:00Z'));

    const dupes = loadAll(sessionLocations(fx.ctx)).filter((s) => s.sessionId === 'feb18ae5');
    assert.equal(dupes.length, 2);
    assert.equal(dupes[0]!.id, 'claude:standard:feb18ae5');
    assert.equal(dupes[0]!.path, newer);
    assert.match(dupes[1]!.id, /^claude:standard:feb18ae5#[0-9a-f]{8}$/);
    assert.equal(dupes[1]!.path, older);
    // The suffix is derived from the path, so it is the same on every load.
    assert.equal(loadAll(sessionLocations(fx.ctx)).find((s) => s.path === older)!.id, dupes[1]!.id);
  } finally {
    fx.cleanup();
  }
});

test('worker hides OpenBot-run Claude sessions like the shared cache', async () => {
  const fx = fixtureHome();
  write(join(fx.home, '.claude', 'projects', 'plain', 'plain-1.jsonl'),
    `{"type":"user","timestamp":"2026-12-10T10:00:00Z","cwd":"/tmp/plain","isMeta":false,"message":{"content":"Plain session"}}\n`);
  write(join(fx.home, '.claude', 'projects', 'ob', 'ob-1.jsonl'),
    `{"type":"user","timestamp":"2026-12-10T10:00:00Z","cwd":"/Users/x/OpenBot/Agents/agent-1","isMeta":false,"message":{"content":"Run by OpenBot"}}\n`);
  const worker = await startWorker(fx);
  try {
    const list = await worker.get('/api/sessions');
    const ids = (list.json.sessions as { id: string }[]).map((s) => s.id);
    assert.deepEqual(ids, ['claude:standard:plain-1']);
  } finally {
    await worker.stop();
    fx.cleanup();
  }
});
