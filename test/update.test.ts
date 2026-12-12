import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { Updater, compareVersions, untar } from '../src/update.ts';

/** Minimal ustar writer for fixtures. */
function tar(entries: Array<[string, string]>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, text] of entries) {
    const body = Buffer.from(text);
    const h = Buffer.alloc(512);
    h.write(name, 0, 100);
    h.write('0000644\0', 100);
    h.write('0000000\0', 108);
    h.write('0000000\0', 116);
    h.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
    h.write('00000000000\0', 136);
    h.write('        ', 148);
    h.write('0', 156);
    h.write('ustar\0', 257);
    h.write('00', 263);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

test('compareVersions orders releases and prereleases', () => {
  assert.equal(compareVersions('2.0.0-alpha.10', '2.0.0-alpha.9'), 1);
  assert.equal(compareVersions('2.0.0', '2.0.0-alpha.9'), 1);
  assert.equal(compareVersions('2.0.0-alpha.6', '2.0.0-alpha.6'), 0);
  assert.equal(compareVersions('1.9.9', '2.0.0-alpha.1'), -1);
  assert.equal(compareVersions('2.0.0-beta.1', '2.0.0-alpha.7'), 1);
});

test('untar keeps package files and rejects paths that escape the package', () => {
  const files = untar(tar([['package/package.json', '{}'], ['package/dist/cli.js', 'x']]));
  assert.deepEqual([...files.keys()], ['package.json', 'dist/cli.js']);
  assert.throws(() => untar(tar([['package/../evil.js', 'x']])), /Unexpected path/);
  assert.throws(() => untar(tar([['other/x.js', 'x']])), /Unexpected path/);
});

function fixture(version: string, opts: { badChecksum?: boolean; name?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sm-update-'));
  const appDir = join(dir, 'app');
  mkdirSync(join(appDir, 'dist'), { recursive: true });
  writeFileSync(join(appDir, 'dist', 'cli.js'), 'old');
  writeFileSync(join(appDir, 'stale.txt'), 'old');
  const tgz = gzipSync(tar([
    ['package/package.json', JSON.stringify({ name: opts.name ?? '@katzfiell/session-mem', version })],
    ['package/dist/cli.js', 'new'],
    ['package/web/app/index.html', '<html>'],
    ['package/README.md', 'skipped'],
  ]));
  const integrity = `sha512-${createHash('sha512').update(opts.badChecksum ? Buffer.from('x') : tgz).digest('base64')}`;
  const tarball = `https://registry.npmjs.org/@katzfiell/session-mem/-/session-mem-${version}.tgz`;
  const calls: string[] = [];
  const fetch = async (url: string) => {
    calls.push(url);
    if (url === tarball) return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => tgz.buffer.slice(tgz.byteOffset, tgz.byteOffset + tgz.byteLength) as ArrayBuffer };
    return { ok: true, status: 200, json: async () => ({ version, dist: { tarball, integrity } }), arrayBuffer: async () => new ArrayBuffer(0) };
  };
  let enabled = true;
  const updater = new Updater({ current: '2.0.0-alpha.6', appDir, cacheFile: join(dir, 'update-check.json'), enabled: () => enabled, fetch, now: () => 1000 });
  return { appDir, updater, calls, disable: () => (enabled = false) };
}

test('Updater reports a newer release, checks once a day, and installs it after verifying the checksum', async () => {
  const f = fixture('2.0.0-alpha.7');
  assert.deepEqual(await f.updater.status(), { current: '2.0.0-alpha.6', latest: '2.0.0-alpha.7', available: true, canApply: true });
  await f.updater.status();
  assert.equal(f.calls.length, 1, 'the second status comes from the day cache');

  assert.equal(await f.updater.apply(), '2.0.0-alpha.7');
  assert.equal(readFileSync(join(f.appDir, 'dist', 'cli.js'), 'utf8'), 'new');
  assert.equal(readFileSync(join(f.appDir, 'web', 'app', 'index.html'), 'utf8'), '<html>');
  assert.ok(!existsSync(join(f.appDir, 'README.md')) && !existsSync(join(f.appDir, 'stale.txt')));
  assert.ok(!existsSync(`${f.appDir}.old`) && !existsSync(`${f.appDir}.next`));
});

test('Updater refuses a download whose checksum or package name does not match, and leaves the install alone', async () => {
  for (const f of [fixture('2.0.0-alpha.7', { badChecksum: true }), fixture('2.0.0-alpha.7', { name: 'evil' })]) {
    await assert.rejects(f.updater.apply());
    assert.equal(readFileSync(join(f.appDir, 'dist', 'cli.js'), 'utf8'), 'old');
  }
});

test('Updater does not ask the registry when checks are off, or offer an older release', async () => {
  const off = fixture('2.0.0-alpha.7');
  off.disable();
  assert.equal((await off.updater.status()).available, false);
  assert.equal(off.calls.length, 0);
  const older = fixture('2.0.0-alpha.5');
  assert.equal((await older.updater.status()).available, false);
  await assert.rejects(older.updater.apply(), /No update available/);
});
