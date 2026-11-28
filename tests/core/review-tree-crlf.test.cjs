'use strict';
require('../helpers/git-env.cjs'); // isolated git config for every fixture
// review-tree-crlf.test.cjs -- the Windows line-ending case, in real git with core.autocrlf=true: a tracked file whose working copy has CRLF endings is touched
// (modification time changed, content not) while the reviewer holds the lease, and the reviewer only ran `git status`. The hand-back reads as not an author.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const RT = require('../../src/core/review-tree.cjs');

const repo = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-crlf-')).replaceAll(path.sep, '/');
  const g = (...a) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8', windowsHide: true }); assert.strictEqual(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`); return r.stdout; };
  g('init', '-q'); g('config', 'core.autocrlf', 'true');
  fs.writeFileSync(`${dir}/a.txt`, 'one\r\ntwo\r\n'); fs.writeFileSync(`${dir}/b.txt`, 'one\ntwo\n');
  g('add', '-A'); g('commit', '-q', '-m', 'base');
  return { dir, g };
};
const touch = (file) => { const t = new Date(Date.now() + 5000); fs.utimesSync(file, t, t); };

test('a CRLF working copy touched by the reviewer, still listed at the hand-back, is not an author', async () => {
  const { dir, g } = repo();
  try {
    fs.writeFileSync(`${dir}/a.txt`, 'one\r\ntwo\r\nthree\r\n'); // the builder's uncommitted leftover, with Windows endings
    fs.writeFileSync(`${dir}/b.txt`, 'one\ntwo\nthree\n'); // and one with LF endings
    const grant = await RT.snapshot(dir, { blobs: true });
    assert.ok(grant.blobs && typeof grant.blobs['a.txt'] === 'string', 'the grant read the CRLF file');
    touch(`${dir}/a.txt`); touch(`${dir}/b.txt`); // the clock moves, the content does not
    g('status', '--porcelain'); // the reviewer's only act: git status (it refreshes the index's stat data)
    const now = await RT.handBackSnapshot(grant);
    const cmp = RT.compare(grant, now);
    assert.strictEqual(cmp.author, 'none', JSON.stringify({ author: cmp.author, left: cmp.left, cause: cmp.unread_cause }));
    assert.ok(grant.entries['a.txt'] !== now.entries['a.txt'], 'the status signature did change, so only the content can have cleared it');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a CRLF working copy that is clean in git and touched is not an author', async () => {
  const { dir, g } = repo();
  try {
    fs.writeFileSync(`${dir}/u.txt`, 'leftover\r\n');
    const grant = await RT.snapshot(dir, { blobs: true });
    touch(`${dir}/a.txt`); touch(`${dir}/u.txt`);
    g('status', '--porcelain');
    const cmp = RT.compare(grant, await RT.handBackSnapshot(grant));
    assert.strictEqual(cmp.author, 'none', JSON.stringify(cmp.left));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a CRLF file whose text the reviewer changed is still left', async () => {
  const { dir } = repo();
  try {
    fs.writeFileSync(`${dir}/a.txt`, 'one\r\ntwo\r\nthree\r\n');
    const grant = await RT.snapshot(dir, { blobs: true });
    fs.writeFileSync(`${dir}/a.txt`, 'one\r\ntwo\r\nREVIEWER\r\n');
    const cmp = RT.compare(grant, await RT.handBackSnapshot(grant));
    assert.strictEqual(cmp.author, 'left');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
