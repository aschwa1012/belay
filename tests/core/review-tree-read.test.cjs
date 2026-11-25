'use strict';
// review-tree-read.test.cjs -- what a snapshot reads of each listed path: one unreadable file leaves only itself unread (a failed batch hash is retried one file at a
// time), a directory is not read, a conflicted path keeps every stage of its index entry.
require('../helpers/git-env.cjs');
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const RT = require('../../src/core/review-tree.cjs');
const { prepare } = require('../../src/core/git-safe.cjs');

const run = (cwd, ...a) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8', windowsHide: true }); return r; };
const ok = (cwd, ...a) => { const r = run(cwd, ...a); assert.strictEqual(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'belay-read-')).split('\\').join('/');
const repo = () => { const wt = tmp(); ok(wt, 'init', '-q'); fs.writeFileSync(`${wt}/a.txt`, 'one\n'); ok(wt, 'add', 'a.txt'); ok(wt, 'commit', '-q', '-m', 'base'); return wt; };
const prep = (wt) => prepare(wt, 15000, process.env, { lineEndings: true });

test('blobsOf: one unreadable file leaves only itself unread; a directory is not read; a removed file is deleted', async () => {
  const wt = repo(), bad = `${wt}/bad.txt`;
  try {
    fs.writeFileSync(`${wt}/ok.txt`, 'fine\n'); fs.writeFileSync(bad, 'x\n'); fs.mkdirSync(`${wt}/dir`);
    const r = spawnSync('icacls', [bad, '/deny', `${process.env.USERNAME}:(R)`], { encoding: 'utf8', windowsHide: true });
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    const out = await RT.blobsOf(wt, ['ok.txt', 'bad.txt', 'dir', 'gone.txt'], await prep(wt));
    assert.match(out['ok.txt'], /^[0-9a-f]{40,64}$/, 'the failed batch does not null the readable file');
    assert.strictEqual(out['bad.txt'], null);
    assert.strictEqual(out.dir, null);
    assert.strictEqual(out['gone.txt'], 'deleted');
  } finally {
    spawnSync('icacls', [bad, '/remove:d', process.env.USERNAME], { windowsHide: true });
    fs.rmSync(wt, { recursive: true, force: true });
  }
});

test('snapshot: a rename in the working tree (an intent-to-add path, status code " R") names its origin once and does not invent a path from it', async () => {
  const wt = tmp();
  try {
    ok(wt, 'init', '-q'); fs.writeFileSync(`${wt}/a.txt`, 'line one\nline two\nline three\nline four\n'); ok(wt, 'add', 'a.txt'); ok(wt, 'commit', '-q', '-m', 'base');
    fs.renameSync(`${wt}/a.txt`, `${wt}/b.txt`); ok(wt, 'add', '-N', 'b.txt');
    const s = await RT.snapshot(wt, { blobs: true });
    assert.deepStrictEqual(Object.keys(s.blobs).sort(), ['a.txt', 'b.txt'], 'the origin and the new path, and nothing parsed out of the origin');
    assert.strictEqual(s.blobs['a.txt'], 'deleted');
    assert.deepStrictEqual(Object.keys(s.entries).sort(), ['b.txt']);
  } finally { fs.rmSync(wt, { recursive: true, force: true }); }
});

test('indexOf: a conflicted path keeps every stage, a normal one its mode and blob, an unknown one is absent', async () => {
  const wt = repo();
  try {
    const main = ok(wt, 'rev-parse', '--abbrev-ref', 'HEAD');
    ok(wt, 'checkout', '-q', '-b', 'other'); fs.writeFileSync(`${wt}/a.txt`, 'theirs\n'); ok(wt, 'commit', '-qam', 'theirs');
    ok(wt, 'checkout', '-q', main); fs.writeFileSync(`${wt}/a.txt`, 'ours\n'); ok(wt, 'commit', '-qam', 'ours');
    assert.notStrictEqual(run(wt, 'merge', 'other').status, 0, 'a conflict');
    const idx = await RT.indexOf(wt, ['a.txt', 'nope.txt'], await prep(wt));
    assert.match(idx['a.txt'], /^1:100644 [0-9a-f]{40,64},2:100644 [0-9a-f]{40,64},3:100644 [0-9a-f]{40,64}$/);
    assert.strictEqual(idx['nope.txt'], 'absent');
    ok(wt, 'checkout', '--theirs', 'a.txt'); ok(wt, 'add', 'a.txt');
    assert.match((await RT.indexOf(wt, ['a.txt'], await prep(wt)))['a.txt'], /^100644 [0-9a-f]{40,64}$/);
  } finally { fs.rmSync(wt, { recursive: true, force: true }); }
});
