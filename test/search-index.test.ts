import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EMPTY_MCP_TITLES, DEFAULT_MCP_MAX_CHARS, DEFAULT_MCP_PER_MESSAGE_MAX_CHARS, McpServer, type McpDeps } from '../src/mcp.ts';
import { makeSession } from '../src/session-helpers.ts';
import type { Message, Session } from '../src/models.ts';
import { SearchIndex, fold, indexRanks, normalizeTerms, searchIndexPath, searchKey, splitAgentTerm, termStem, type SearchHits, type SearchRanks } from '../src/search-index.ts';

const FAKE_KEY = 'sk-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKE0123456789';

function msg(id: number, role: string, text: string, isInjected = false): Message {
  return { id, role, text, isInjected };
}

/** A session backed by a real file, so the index sees a real mtime and size. */
function fileSession(dir: string, name: string, messages: Message[], cwd = '/work/alpha', modified = new Date('2026-12-10T10:00:00Z')): Session {
  const path = join(dir, `${name}.jsonl`);
  writeFileSync(path, messages.map((m) => m.text).join('\n'));
  // A fixed native title keeps body words out of the title (the title is indexed too).
  return makeSession({ tool: 'claude', sessionId: name, path, cwd, messages, modified, nativeTitle: 'Fixture title' });
}

/** Runs `fn` with a fresh temp dir and an index inside it. */
function withIndex(fn: (index: SearchIndex, dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'search-index-'));
  const index = new SearchIndex(join(dir, 'search-v2.sqlite'));
  try {
    fn(index, dir);
  } finally {
    index.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const titleOf = (s: Session): string => s.title;

test('indexes visible text and the title, and skips injected text', () => {
  withIndex((index, dir) => {
    const a = fileSession(dir, 'a', [msg(0, 'user', 'deploy the kubernetes cluster'), msg(1, 'user', 'SYSTEMONLY_TOKEN', true)]);
    index.sync([a], titleOf);
    // Node 22 truncates SQLite TEXT at a NUL, so the stored key must never contain one.
    assert.equal(searchKey(a).includes('\0'), false);
    assert.deepEqual([...(index.query(['kubernetes']) ?? new Map()).keys()], [searchKey(a)]);
    assert.equal(index.query(['systemonly_token'])?.size, 0);
  });
});

test('sessions that share a composite id (different files) are indexed separately', () => {
  withIndex((index, dir) => {
    const first = fileSession(dir, 'first', [msg(0, 'user', 'firstfile marker')], '/work/one');
    const second = { ...fileSession(dir, 'second', [msg(0, 'user', 'secondfile marker')], '/work/two'), id: first.id, sessionId: first.sessionId };
    index.sync([first, second], titleOf);
    assert.equal(index.query(['firstfile'])?.size, 1);
    assert.equal(index.query(['secondfile'])?.size, 1, 'the second file is not dropped');
  });
});

test('query is undefined before any sync and for terms without letters or digits', () => {
  withIndex((index, dir) => {
    const a = fileSession(dir, 'a', [msg(0, 'user', 'hello world')]);
    assert.equal(index.query(['hello']), undefined);
    index.sync([a], titleOf);
    assert.equal(index.query(['--']), undefined);
    assert.equal(index.query(['*']), undefined);
    assert.equal(index.query(['hello'])?.size, 1);
  });
});

test('incremental sync re-indexes only sessions whose file stamp or title changed', () => {
  withIndex((index, dir) => {
    const a = fileSession(dir, 'a', [msg(0, 'user', 'original alphatext')]);
    const b = fileSession(dir, 'b', [msg(0, 'user', 'original betatext')]);
    index.sync([a, b], titleOf);

    // Same file stamp: the new in-memory text is not written, so the index keeps the old text.
    const aEdited = { ...a, messages: [msg(0, 'user', 'changed gammatext')] };
    index.sync([aEdited, b], titleOf);
    assert.equal(index.query(['gammatext'])?.size, 0);
    assert.equal(index.query(['alphatext'])?.size, 1);

    // A new mtime on the file re-indexes the session.
    const path = join(dir, 'a.jsonl');
    utimesSync(path, new Date(), new Date(Date.now() + 5_000));
    index.sync([aEdited, b], titleOf);
    assert.equal(index.query(['gammatext'])?.size, 1);
    assert.equal(index.query(['alphatext'])?.size, 0);

    // A changed title re-indexes too (titles are indexed).
    index.sync([aEdited, b], (s) => (s.id === a.id ? 'Renamed session' : s.title));
    assert.equal(index.query(['renamed'])?.size, 1);
  });
});

test('sessions that disappeared are deleted from the index', () => {
  withIndex((index, dir) => {
    const a = fileSession(dir, 'a', [msg(0, 'user', 'keepme zebra')]);
    const b = fileSession(dir, 'b', [msg(0, 'user', 'dropme zebra')]);
    index.sync([a, b], titleOf);
    assert.equal(index.query(['zebra'])?.size, 2);
    index.sync([a], titleOf);
    assert.deepEqual([...(index.query(['zebra']) ?? new Map()).keys()], [searchKey(a)]);
    assert.equal(index.query(['dropme'])?.size, 0);
  });
});

test('bm25 ranks the session with more occurrences first', () => {
  withIndex((index, dir) => {
    const filler = 'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod';
    const many = fileSession(dir, 'many', [msg(0, 'user', `zebra zebra zebra zebra ${filler}`)]);
    const once = fileSession(dir, 'once', [msg(0, 'user', `zebra ${filler} ${filler}`)]);
    index.sync([once, many], titleOf);
    const ranks = index.query(['zebra']) as SearchRanks;
    assert.ok((ranks.get(searchKey(many)) ?? 0) > (ranks.get(searchKey(once)) ?? 0), 'higher score for more occurrences');
  });
});

test('user input is quoted: " * NEAR - are plain characters, and terms are not prefixes', () => {
  withIndex((index, dir) => {
    const a = fileSession(dir, 'a', [msg(0, 'user', 'the NEAR field has a "quoted" word and foobar')]);
    index.sync([a], titleOf);
    assert.equal(index.query(['NEAR'])?.size, 1, 'NEAR is a plain word');
    assert.equal(index.query(['"quoted"'])?.size, 1, 'quotes are stripped by the tokenizer');
    assert.equal(index.query(['foo*'])?.size, 1, 'a * is stripped by the tokenizer, so foo* is the term foo');
    assert.equal(index.query(['foob'])?.size, 1, 'a term of 3+ chars matches as a prefix, like the old substring scan');
    assert.equal(index.query(['fo'])?.size, 0, 'a term of 2 chars or fewer matches whole words only');
    assert.equal(index.query(['obar'])?.size, 0, 'not a suffix or mid-word match');
    assert.equal(index.query(['-foobar'])?.size, 1, 'a leading - does not exclude');
    assert.equal(index.query(['quoted', 'a"b'])?.size, 0, 'a " inside a term does not break the query');
    assert.doesNotThrow(() => index.query(['NEAR(foo bar)', '^x', 'a"b""c']));
  });
});

test('a secret or <private> block is never written to the index file', () => {
  withIndex((index, dir) => {
    const a = fileSession(dir, 'a', [
      msg(0, 'user', `use this key ${FAKE_KEY} for the api`),
      msg(1, 'assistant', 'before <private>PRIVATE_NOTE_XYZ</private> after visible'),
    ]);
    index.sync([a], titleOf);
    index.close();
    const dbPath = join(dir, 'search-v2.sqlite');
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        const bytes = readFileSync(dbPath + suffix);
        assert.equal(bytes.includes(FAKE_KEY), false, `key in ${dbPath + suffix}`);
        assert.equal(bytes.includes('PRIVATE_NOTE_XYZ'), false, `private block in ${dbPath + suffix}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    // Reopen to check the visible marker is still searchable while the secret is not.
    const reopened = new SearchIndex(join(dir, 'search-v2.sqlite'));
    try {
      reopened.sync([a], titleOf);
      assert.equal(reopened.query(['visible'])?.size, 1);
      assert.equal(reopened.query(['FAKEFAKEFAKEFAKEFAKEFAKE0123456789'])?.size, 0);
      assert.equal(reopened.query(['PRIVATE_NOTE_XYZ'])?.size, 0);
    } finally {
      reopened.close();
    }
  });
});

test('the index file and its sidecars are owner-only (0600)', { skip: process.platform === 'win32' }, () => {
  withIndex((index, dir) => {
    index.sync([fileSession(dir, 'a', [msg(0, 'user', 'modecheck')])], titleOf);
    const mode = (path: string): number => statSync(path).mode & 0o777;
    assert.equal(mode(join(dir, 'search-v2.sqlite')), 0o600);
    for (const suffix of ['-wal', '-shm']) {
      try {
        assert.equal(mode(join(dir, `search-v2.sqlite${suffix}`)), 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  });
});

test('a corrupt index file is dropped and rebuilt', () => {
  const dir = mkdtempSync(join(tmpdir(), 'search-index-corrupt-'));
  try {
    const path = join(dir, 'search-v2.sqlite');
    writeFileSync(path, 'this is not a sqlite database at all '.repeat(200));
    const index = new SearchIndex(path);
    try {
      const a = fileSession(dir, 'a', [msg(0, 'user', 'rebuilt marker')]);
      index.sync([a], titleOf);
      assert.equal(index.query(['rebuilt'])?.size, 1);
    } finally {
      index.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fold maps Turkish dotted and dotless i and keeps the length', () => {
  assert.equal(fold('IŞIK'), 'isik');
  assert.equal(fold('Işık İstanbul ĞÇÖÜ'), 'isik istanbul gcou');
  assert.equal(fold('İ').length, 1);
});

test('normalizeTerms drops stopwords, keeps an all-stopword query, and de-duplicates', () => {
  assert.deepEqual(normalizeTerms('claude ile en son logo'), ['claude', 'logo']);
  assert.deepEqual(normalizeTerms('What did we LOGO logo'), ['logo']);
  assert.deepEqual(normalizeTerms('the'), ['the']);
});

test('a title hit outranks the same word repeated in a body', () => {
  withIndex((index, dir) => {
    const body = fileSession(dir, 'body', [msg(0, 'user', 'zebra zebra zebra zebra zebra')], '/work/a');
    const title = fileSession(dir, 'title', [msg(0, 'user', 'unrelated text')], '/work/b');
    index.sync([body, title], (s) => (s.sessionId === 'title' ? 'Zebra plan' : 'Notes'));
    const ranks = index.query(['zebra']) as SearchRanks;
    assert.ok((ranks.get(searchKey(title)) ?? 0) > (ranks.get(searchKey(body)) ?? 0));
  });
});

test('search: AND first, then OR over the terms when no session has them all', () => {
  withIndex((index, dir) => {
    const a = fileSession(dir, 'a', [msg(0, 'user', 'claude wrote the logo')]);
    const b = fileSession(dir, 'b', [msg(0, 'user', 'kubernetes only')]);
    index.sync([a, b], titleOf);
    const or = index.search(['claude', 'kubernetes']) as SearchHits;
    assert.equal(or.or, true);
    assert.equal(or.ranks.size, 2);
    const and = index.search(['claude', 'logo']) as SearchHits;
    assert.equal(and.or, false);
    assert.deepEqual([...and.ranks.keys()], [searchKey(a)]);
    assert.equal((index.search(['nothing']) as SearchHits).ranks.size, 0);
  });
});

test('Turkish dotted and dotless i match each other in the index and in the query', () => {
  withIndex((index, dir) => {
    const a = fileSession(dir, 'a', [msg(0, 'user', 'Işık tasarımı')]);
    index.sync([a], () => 'Işık planı');
    assert.equal(index.query(['IŞIK'])?.size, 1);
    assert.equal(index.query(['isik'])?.size, 1);
    assert.equal(index.query(['ışık'])?.size, 1);
  });
});

test('termStem strips one Turkish suffix, keeping at least 4 chars, and leaves short or stemless words alone', () => {
  assert.equal(termStem(fold('logoyu')), 'logo');
  assert.equal(termStem(fold('sohbetteki')), 'sohbet');
  assert.equal(termStem(fold('dosyaları')), 'dosya');
  assert.equal(termStem('sonlar'), undefined, 'stem would be 3 chars');
  assert.equal(termStem('logo'), undefined, 'short terms are unchanged');
  assert.equal(termStem('yolda'), undefined, 'short terms are unchanged');
  assert.equal(termStem('kubernetes'), undefined);
});

test('suffixed Turkish query words find their stem in the index, and short words are unchanged', () => {
  withIndex((index, dir) => {
    const logo = fileSession(dir, 'logo', [msg(0, 'user', 'unrelated body')]);
    const chat = fileSession(dir, 'chat', [msg(0, 'user', 'eski sohbet notları')]);
    const files = fileSession(dir, 'files', [msg(0, 'user', 'dosya listesi')]);
    index.sync([logo, chat, files], (s) => (s.sessionId === 'logo' ? 'SessionMem logo promptu' : 'Notes'));
    assert.deepEqual([...(index.query(['logoyu']) as SearchRanks).keys()], [searchKey(logo)]);
    assert.deepEqual([...(index.query(['sohbetteki']) as SearchRanks).keys()], [searchKey(chat)]);
    assert.deepEqual([...(index.query(['dosyaları']) as SearchRanks).keys()], [searchKey(files)]);
    assert.equal(index.query(['yolda'])?.size, 0);
  });
});

test('indexRanks falls back (undefined) when the index throws', () => {
  const throwing = { query: (): SearchRanks | undefined => { throw new Error('boom'); }, search: () => { throw new Error('boom'); }, sync: () => {} };
  assert.equal(indexRanks(throwing, ['anything']), undefined);
  assert.equal(indexRanks(undefined, ['anything']), undefined);
});

test('MCP sessions_search gives the same result with a throwing index as without one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'search-index-mcp-'));
  try {
    const sessions = [
      fileSession(dir, 'one', [msg(0, 'user', 'immutable sqlite fallback notes')], '/work/alpha', new Date('2026-12-10T10:00:00Z')),
      fileSession(dir, 'two', [msg(0, 'user', 'immutable fallback again')], '/work/beta', new Date('2026-12-11T10:00:00Z')),
      fileSession(dir, 'three', [msg(0, 'user', 'nothing relevant here')], '/work/gamma'),
    ];
    const baseDeps = (search?: McpDeps['search']): McpDeps => ({
      homeDir: '/Users/dev',
      loadSessions: async () => sessions,
      loadTitles: async () => EMPTY_MCP_TITLES,
      preferences: async () => ({
        disabledTools: new Set(),
        hideOpenBotDuplicates: true,
        mcpPerMessageMaxChars: DEFAULT_MCP_PER_MESSAGE_MAX_CHARS,
        mcpMaxChars: DEFAULT_MCP_MAX_CHARS,
      }),
      search,
    });
    const call = async (server: McpServer, query: string): Promise<string> => {
      const raw = await server.handleRawLine(JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sessions_search', arguments: { query } },
      }));
      return (JSON.parse(raw ?? '{}') as { result: { content: Array<{ text: string }> } }).result.content[0].text;
    };
    const indexed = new SearchIndex(join(dir, 'search-v2.sqlite'));
    const throwing = { sync: (): void => { throw new Error('boom'); }, search: (): SearchHits | undefined => { throw new Error('boom'); } };
    try {
      for (const query of ['immutable fallback', 'nothing', 'missingword', 'what did we immutable fallback', 'immutable kubernetes']) {
        const memory = await call(new McpServer(baseDeps()), query);
        assert.equal(await call(new McpServer(baseDeps(indexed)), query), memory, `indexed: ${query}`);
        assert.equal(await call(new McpServer(baseDeps(throwing)), query), memory, `throwing: ${query}`);
      }
    } finally {
      indexed.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('searchIndexPath lives in the support dir as search-v3.sqlite', () => {
  const path = searchIndexPath({ platform: 'linux', homeDir: '/home/dev', env: {} });
  assert.equal(path, join('/home/dev', '.config', 'sessionmem', 'search-v3.sqlite'));
});

test('splitAgentTerm turns one named agent into a filter, and leaves other queries alone', () => {
  assert.deepEqual(splitAgentTerm(['claude', 'logo', 'yaptik']), { tool: 'claude', terms: ['logo', 'yaptik'] });
  assert.deepEqual(splitAgentTerm(fold('Antigravity notes').split(' ')), { tool: 'gemini', terms: ['notes'] });
  assert.deepEqual(splitAgentTerm(['claude']), { terms: ['claude'] }, 'a lone agent name stays a search word');
  assert.deepEqual(splitAgentTerm(['claude', 'codex', 'logo']), { terms: ['claude', 'codex', 'logo'] }, 'two agents: no filter');
  assert.deepEqual(splitAgentTerm(['logo', 'pi']), { terms: ['logo', 'pi'] }, 'names under 3 chars are plain words');
});

test('three or more terms rank by bm25 (ranked, OR); one or two keep AND', () => {
  withIndex((index, dir) => {
    const partial = fileSession(dir, 'partial', [msg(0, 'user', 'alpha yaptik')], '/work/a');
    const all = fileSession(dir, 'all', [msg(0, 'user', 'alpha logo yaptik')], '/work/b');
    // Filler gives bm25 a real IDF; with two documents every term weighs almost nothing.
    const filler = Array.from({ length: 6 }, (_, i) => fileSession(dir, `filler-${i}`, [msg(0, 'user', `unrelated words ${i}`)], '/work/c'));
    index.sync([partial, all, ...filler], (s) => (s.sessionId === 'all' ? 'Logo prompt' : 'Plain'));
    const three = index.search(['alpha', 'logo', 'yaptik']) as SearchHits;
    assert.equal(three.ranked, true);
    assert.equal(three.or, true);
    assert.equal(three.ranks.size, 2);
    assert.ok((three.ranks.get(searchKey(all)) ?? 0) > (three.ranks.get(searchKey(partial)) ?? 0), 'the session with every term ranks first');
    const two = index.search(['alpha', 'yaptik']) as SearchHits;
    assert.equal(two.ranked, false);
    assert.equal(two.or, false);
    assert.deepEqual(new Set(two.ranks.keys()), new Set([searchKey(partial), searchKey(all)]), 'both sessions hold alpha and yaptik');
    assert.equal(index.search(['alpha', 'zebra'])?.or, true, 'no session holds both: OR fallback');
  });
});
