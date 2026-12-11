// Blue "updated" dot rule for sidebar rows (ui/src/sidebar/unread.ts); pure, no browser storage needed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { isUnread } from '../ui/src/sidebar/unread.ts';

test('a chat is updated only when it changed after it was last seen, or after the first visit', () => {
  const since = Date.parse('2026-12-11T10:00:00Z');
  const state = { since, at: { 'claude:a': Date.parse('2026-12-11T12:00:00Z') } };
  assert.equal(isUnread(state, 'claude:old', '2026-12-11T09:00:00Z'), false); // before the first visit
  assert.equal(isUnread(state, 'claude:new', '2026-12-11T11:00:00Z'), true); // never opened, changed since
  assert.equal(isUnread(state, 'claude:a', '2026-12-11T12:00:00Z'), false); // seen at this version
  assert.equal(isUnread(state, 'claude:a', '2026-12-11T12:05:00Z'), true); // changed after it was seen
  assert.equal(isUnread(state, 'claude:a', 'not a date'), false);
});
