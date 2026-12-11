import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AITool, AI_TOOLS, AI_TOOL_INFO, DISTANT_PAST, SessionOrigin } from '../src/models.ts';

test('AITool raw values and declaration order', () => {
  assert.deepEqual(AI_TOOLS, [
    'claude', 'codex', 'gemini', 'openbot', 'copilot', 'opencode',
    'qwen', 'ollama', 'cursor', 'pi', 'hermes', 'goose',
  ]);
  assert.deepEqual(Object.values(AITool), [...AI_TOOLS]);
});

test('every tool has display info; gemini is shown as Antigravity', () => {
  for (const tool of AI_TOOLS) {
    assert.ok(AI_TOOL_INFO[tool].displayName.length > 0, tool);
  }
  assert.equal(AI_TOOL_INFO.gemini.displayName, 'Antigravity');
  assert.deepEqual(AI_TOOL_INFO.openbot.cliBinaryNames, []);
});

test('origin raw values are their own names and DISTANT_PAST is the earliest JS date', () => {
  assert.equal(SessionOrigin.antigravityApp, 'antigravityApp');
  assert.equal(DISTANT_PAST.getTime(), -8_640_000_000_000_000);
});
