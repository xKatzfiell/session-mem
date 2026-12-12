import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NOTE_MAX_CHARS, addNote, deleteNote, editNote, notesForFolder, readNotes, validateNoteInput } from '../src/notes.ts';
import { McpServer } from '../src/mcp.ts';
import { EMPTY_MCP_TITLES } from '../src/mcp.ts';

const tmpFile = () => join(mkdtempSync(join(tmpdir(), 'sm-notes-')), 'notes.json');

test('notes: add, edit, delete, newest first, owner-only file', () => {
  const file = tmpFile();
  const a = addNote(file, { text: '  Use pnpm  ', project: 'app' }, new Date('2026-12-01T00:00:00Z'));
  const b = addNote(file, { text: 'Global rule' }, new Date('2026-12-02T00:00:00Z'));
  assert.ok(a.ok && b.ok);
  assert.deepEqual(readNotes(file).map((n) => n.text), ['Global rule', 'Use pnpm']);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(editNote(file, a.note.id, 'Use pnpm, never npm', new Date('2026-12-03T00:00:00Z')).ok);
  assert.equal(readNotes(file)[0]!.text, 'Use pnpm, never npm');
  assert.equal(editNote(file, 'missing', 'x').ok, false);
  assert.equal(deleteNote(file, b.note.id), true);
  assert.equal(deleteNote(file, b.note.id), false);
  assert.deepEqual(readNotes(file).map((n) => n.id), [a.note.id]);
});

test('notes: expired notes disappear, secrets are redacted, bad input is refused', () => {
  const file = tmpFile();
  const now = new Date('2026-12-01T00:00:00Z');
  assert.ok(addNote(file, { text: 'Temporary', expiresDays: 2 }, now).ok);
  assert.equal(readNotes(file, new Date('2026-12-02T00:00:00Z')).length, 1);
  assert.equal(readNotes(file, new Date('2026-12-04T00:00:00Z')).length, 0);
  const secret = addNote(file, { text: 'api_key=sk-ant-abcdefghijklmnopqrstuvwxyz0123456789' }, now);
  assert.ok(secret.ok && !secret.note.text.includes('abcdefghijklmnop'));
  for (const bad of [{ text: '' }, { text: 'x'.repeat(NOTE_MAX_CHARS + 1) }, { text: 'x', expiresDays: 0 }, { text: 'x', project: 5 }, []]) {
    assert.equal(validateNoteInput(bad).ok, false, JSON.stringify(bad));
  }
});

test('notesForFolder matches the path, the folder name, or notes for every project', () => {
  const n = (project: string | null) => ({ id: String(project), text: 't', project, createdAt: '', updatedAt: '', expiresAt: null });
  const ids = notesForFolder([n('/Work/App/'), n('app'), n('other'), n(null)], '/work/app').map((x) => x.id);
  assert.deepEqual(ids, ['/Work/App/', 'app', 'null']);
});

test('MCP notes tool: add, list by project and query, edit, delete; not counted in token stats', async () => {
  const file = tmpFile();
  const recorded: string[] = [];
  const server = new McpServer({
    homeDir: '/home/u',
    loadSessions: async () => [],
    loadTitles: async () => EMPTY_MCP_TITLES,
    preferences: async () => ({ disabledTools: new Set(), hideOpenBotDuplicates: false, mcpPerMessageMaxChars: 6_000, mcpMaxChars: 16_000 }),
    notesFile: file,
    recordCall: (tool) => recorded.push(tool),
  });
  const call = async (args: Record<string, unknown>) => {
    const raw = await server.handleRawLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'notes', arguments: args } }));
    const r = JSON.parse(raw!).result;
    return { text: r.content[0].text as string, isError: r.isError === true };
  };
  assert.match((await call({ action: 'add', text: 'Use pnpm', project: 'app' })).text, /^Saved note n[0-9a-f]{8}\.$/);
  await call({ action: 'add', text: 'Other repo', project: 'other' });
  const listed = await call({ project: '/work/app' });
  assert.match(listed.text, /Notes: showing 1 of 1\n- n[0-9a-f]{8} \| app \| \d{4}-\d{2}-\d{2} \| Use pnpm/);
  const id = readNotes(file).find((n) => n.text === 'Use pnpm')!.id;
  assert.equal((await call({ action: 'edit', id, text: 'Use pnpm 9' })).text, `Updated note ${id}.`);
  assert.match((await call({ query: 'PNPM' })).text, /Use pnpm 9/);
  assert.equal((await call({ action: 'delete', id })).text, `Deleted note ${id}.`);
  assert.equal((await call({ action: 'add', text: '' })).isError, true);
  assert.equal((await call({ action: 'nope' })).isError, true);
  assert.deepEqual(recorded, []);
});
