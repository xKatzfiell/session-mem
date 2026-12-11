import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session } from '../src/models.ts';
import { makeSession, titleOf } from '../src/session-helpers.ts';
import {
  buildNamingPrompt,
  removeSessionStates,
  sanitizeGeneratedTitle,
  setHidden,
  setPinned,
  TitleStore,
  unhideAll,
} from '../src/titles.ts';

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'titles-'));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function session(sessionId: string, text: string): Session {
  return makeSession({
    tool: 'claude',
    sessionId,
    path: `/tmp/${sessionId}.jsonl`,
    cwd: '/tmp/SessionMem',
    messages: [{ id: 0, role: 'user', text, isInjected: false }],
  });
}

test('sanitizeGeneratedTitle strips reasoning, labels, markdown and quotes', () => {
  assert.equal(sanitizeGeneratedTitle('<think>let me analyze this</think>\nTitle: "Sidebar Redesign."'), 'Sidebar Redesign');
  assert.equal(sanitizeGeneratedTitle('Başlık: **Ghostty ve cmux Desteği**'), 'Ghostty ve cmux Desteği');
  assert.equal(sanitizeGeneratedTitle('# Session Naming Engine\nExtra explanation line'), 'Session Naming Engine');
  assert.equal(sanitizeGeneratedTitle('<think>unfinished reasoning'), '');
});

test('buildNamingPrompt lists folder, up to three user turns and the first assistant turn', () => {
  const s = makeSession({
    tool: 'codex',
    sessionId: 'n',
    path: '/tmp/n',
    cwd: '/work/MyApp',
    messages: [
      { id: 0, role: 'user', text: '<system-reminder>x</system-reminder>', isInjected: true },
      { id: 1, role: 'user', text: 'first   question', isInjected: false },
      { id: 2, role: 'assistant', text: 'an answer', isInjected: false },
      { id: 3, role: 'user', text: 'second', isInjected: false },
      { id: 4, role: 'user', text: 'third', isInjected: false },
      { id: 5, role: 'user', text: 'fourth', isInjected: false },
    ],
  });
  assert.equal(buildNamingPrompt(s), 'Project folder: MyApp\nUser 1: first question\nUser 2: second\nUser 3: third\nAssistant: an answer');
});

test('TitleStore: generated, custom and pinned titles persist across reloads', () => {
  withTempDir((dir) => {
    const cacheURL = join(dir, 'titles.json');
    const s = session('abc', 'Fix sidebar layout');

    const store = new TitleStore(cacheURL);
    assert.equal(store.needsAutoNaming(s), true);
    assert.equal(store.titleSource(s), 'heuristic');

    store.setGeneratedTitle('Sidebar Layout Fix', 'Apple Intelligence', s.id);
    assert.equal(store.needsAutoNaming(s), false);
    assert.equal(store.displayTitle(s), 'Sidebar Layout Fix');
    assert.equal(store.titleSource(s), 'ai');
    assert.equal(store.providerLabel(s), 'Apple Intelligence');

    store.setCustomTitle('My Custom Name', s.id);
    assert.equal(store.displayTitle(s), 'My Custom Name');
    assert.equal(store.titleSource(s), 'custom');

    const reloaded = new TitleStore(cacheURL);
    assert.equal(reloaded.displayTitle(s), 'My Custom Name');
    assert.equal(reloaded.clearGeneratedTitles(), 1);
    assert.equal(reloaded.displayTitle(s), 'My Custom Name');

    assert.equal(reloaded.isPinned(s.id), false);
    assert.equal(reloaded.togglePin(s.id), true);
    assert.equal(new TitleStore(cacheURL).isPinned(s.id), true);
    reloaded.removeSessionState(s.id);
    assert.equal(reloaded.isPinned(s.id), false);
    assert.equal(reloaded.displayTitle(s), 'Fix sidebar layout');
  });
});

test('setCustomTitle trims, caps at 80 and treats blank as a reset', () => {
  withTempDir((dir) => {
    const store = new TitleStore(join(dir, 'titles.json'));
    const s = session('c', 'prompt');
    store.setCustomTitle('   ', s.id);
    assert.equal(store.hasOverride(s), false);
    store.setCustomTitle(`  ${'word '.repeat(30)}  `, s.id);
    assert.ok(store.displayTitle(s).length <= 81);
    assert.ok(store.displayTitle(s).endsWith('…'));
    store.resetTitle(s.id);
    assert.equal(store.hasOverride(s), false);
  });
});

test('setPinned pins and unpins by ID and reports only real changes', () => {
  withTempDir((dir) => {
    const path = join(dir, 'titles.json');
    assert.equal(setPinned(true, ['a', 'b'], path), 2);
    assert.equal(setPinned(true, ['a'], path), 0, 'already pinned counts as no change');
    assert.equal(new TitleStore(path).isPinned('b'), true);
    assert.equal(setPinned(false, ['a', 'zzz'], path), 1);
    assert.equal(new TitleStore(path).isPinned('a'), false);
    assert.equal(new TitleStore(path).isPinned('b'), true);
  });
});

test('hiding removes the pin and unhide restores the session, through both the store and the file helpers', () => {
  withTempDir((dir) => {
    const path = join(dir, 'titles.json');
    const store = new TitleStore(path);
    const id = 'openbot:openbotDB:ob-hide';
    store.togglePin(id);
    assert.equal(store.isPinned(id), true);
    store.setHidden(true, [id]);
    assert.equal(store.isHidden(id), true);
    assert.equal(store.isPinned(id), false);

    assert.equal(new TitleStore(path).isHidden(id), true);
    assert.equal(store.unhideAll(), 1);
    assert.equal(store.isHidden(id), false);

    assert.equal(setHidden(true, ['a', 'b'], path), 2);
    assert.equal(setHidden(true, ['a'], path), 0, 'already hidden counts as no change');
    assert.equal(setHidden(false, ['a', 'zzz'], path), 1);
    assert.equal(setHidden(true, [], path), 0);
    assert.equal(unhideAll(path), 1);
    assert.equal(unhideAll(path), 0);
  });
});

test('removeSessionStates drops every state for the IDs and writes only on change', () => {
  withTempDir((dir) => {
    const path = join(dir, 'titles.json');
    const store = new TitleStore(path);
    const keep = session('keep', 'x');
    const gone = session('gone', 'x');
    store.setCustomTitle('Keep me', keep.id);
    store.setCustomTitle('Drop me', gone.id);
    store.togglePin(gone.id);
    store.setHidden(true, [gone.id]);
    removeSessionStates([gone.id], path);
    const after = new TitleStore(path);
    assert.equal(after.hasOverride(gone), false);
    assert.equal(after.isPinned(gone.id), false);
    assert.equal(after.isHidden(gone.id), false);
    assert.equal(after.displayTitle(keep), 'Keep me');
  });
});

test('titles.json keeps its layout: four keys, sorted, dates in reference-date seconds', () => {
  withTempDir((dir) => {
    const path = join(dir, 'titles.json');
    const store = new TitleStore(path);
    store.setGeneratedTitle('Generated', 'Ollama (llama3)', 'z-session');
    store.setCustomTitle('Custom', 'a-session');
    store.setHidden(true, ['m-session']);
    const json = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(json), ['custom', 'generated', 'hidden', 'pinned']);
    assert.deepEqual(json.custom, { 'a-session': 'Custom' });
    assert.deepEqual(json.hidden, ['m-session']);
    assert.deepEqual(json.pinned, []);
    const generated = (json.generated as Record<string, { title: string; provider: string; updatedAt: number }>)['z-session'];
    assert.equal(generated.title, 'Generated');
    assert.equal(generated.provider, 'Ollama (llama3)');
    // Dates are encoded as seconds since 2001-01-01, so a 2026 date is well above 780 million.
    assert.ok(generated.updatedAt > 780_000_000 && generated.updatedAt < 1_000_000_000);
  });
});

test('a file in the titles.json layout is read back, and bad generated titles are dropped on load', () => {
  withTempDir((dir) => {
    const path = join(dir, 'titles.json');
    writeFileSync(path, JSON.stringify({
      custom: { a: 'Named' },
      generated: {
        'claude:standard:good': { title: 'Fine title', provider: 'Heuristic', updatedAt: 789_000_000 },
        'claude:standard:bad': { title: '<system-reminder>x</system-reminder>', provider: 'Ollama', updatedAt: 789_000_000 },
      },
      pinned: ['a'],
      hidden: ['h'],
    }));
    const store = new TitleStore(path);
    assert.equal(store.displayTitle(session('good', 'x')), 'Fine title');
    assert.equal(store.hasOverride(session('bad', 'x')), false);
    assert.equal(store.isPinned('a'), true);
    assert.equal(store.isHidden('h'), true);
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).generated['claude:standard:bad'], undefined, 'the cleaned file is saved');
  });
});

test('a missing or corrupt titles file reads as empty', () => {
  withTempDir((dir) => {
    const missing = new TitleStore(join(dir, 'none.json'));
    assert.equal(missing.isHidden('x'), false);
    const corrupt = join(dir, 'corrupt.json');
    writeFileSync(corrupt, '{not json');
    assert.equal(new TitleStore(corrupt).isPinned('x'), false);
  });
});

test('titleOf capitalizes the first letter of a plain prompt', () => {
  assert.equal(titleOf([{ id: 0, role: 'user', text: 'hello world', isInjected: false }]), 'Hello world');
});
