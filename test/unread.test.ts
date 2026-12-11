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

test('a swiped row stretches at most a little past either end', async () => {
  const { rubber } = await import('../ui/src/sidebar/swipe.ts');
  assert.equal(rubber(-100, 216), -100);
  assert.equal(rubber(-5000, 216), -216 - 24);
  assert.equal(rubber(5000, 216), 8);
});

test('sidebar width stays between its limits', async () => {
  const { clampWidth } = await import('../ui/src/app/sidebarWidth.ts');
  assert.equal(clampWidth(100), 220);
  assert.equal(clampWidth(300.4), 300);
  assert.equal(clampWidth(9999), 480);
});

test('the anniversary cake shows only on the same local day, a year or more later', async () => {
  const { anniversaryYears } = await import('../ui/src/sidebar/format.ts');
  const created = new Date(2025, 11, 11, 9, 30).toISOString();
  assert.equal(anniversaryYears(created, new Date(2026, 11, 11, 18, 0)), 1);
  assert.equal(anniversaryYears(created, new Date(2027, 11, 11, 8, 0)), 2);
  assert.equal(anniversaryYears(created, new Date(2026, 11, 12, 9, 30)), 0);
  assert.equal(anniversaryYears(created, new Date(2025, 11, 11, 20, 0)), 0); // the day it began
  assert.equal(anniversaryYears('', new Date()), 0);
});
