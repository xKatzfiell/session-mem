import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readMcpStats, recordMcpCall } from '../src/mcp-stats.ts';

test('mcp-stats adds calls per tool and reads a corrupt file as empty', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'sm-stats-')), 'mcp-stats.json');
  assert.equal(readMcpStats(file).calls, 0);
  recordMcpCall(file, 'sessions_search', 100, 4000, new Date('2026-12-11T10:00:00Z'));
  recordMcpCall(file, 'sessions_read', 50, 1000);
  const s = readMcpStats(file);
  assert.deepEqual([s.calls, s.sentChars, s.coveredChars, s.since], [2, 150, 5000, '2026-12-11T10:00:00.000Z']);
  assert.deepEqual(s.byTool.sessions_read, { calls: 1, sentChars: 50, coveredChars: 1000 });
  writeFileSync(file, '{oops');
  assert.equal(readMcpStats(file).calls, 0);
});
